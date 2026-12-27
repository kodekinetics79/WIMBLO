// The attention views as the runtime role on real PostgreSQL: the SQL itself, and that reading it waits for no writer.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createMembershipService} from '../../server/production/membershipService.js';
import {createMembershipDuesService} from '../../server/production/membershipDues.js';
import {mergeFixture,reason} from './partyMergeFixture.js';

const day=n=>new Date(Date.now()+n*86400000).toISOString().slice(0,10);

test('each attention view runs in a read-only snapshot and does not queue behind a save',async t=>{
 const f=await mergeFixture(t),w=await f.world();
 const membership=createMembershipService(f.deps),dues=createMembershipDuesService(f.deps);
 const call=fn=>w.run(fn),body=extra=>({requestId:randomUUID(),...extra});
 const enroll=async(name,graceDays,endsOn)=>{
  const partyId=await w.person(name),partyVersion=await w.partyVersion(partyId);
  const {planId}=await call(auth=>membership.savePlan({auth,body:body({expectedVersion:0,name,description:'Members',active:true,graceDays})}));
  return (await call(auth=>membership.mutate({auth,action:'enroll',
   body:body({planId,planVersion:1,partyId,partyVersion,startsOn:day(-40),endsOn,reason})}))).enrollmentId;
 };
 const ending=await enroll('Ending soon',0,day(5)),grace=await enroll('In grace',30,day(-1)),lapsed=await enroll('Lapsed',0,day(-1));
 await call(auth=>dues.record({auth,enrollmentId:grace,termVersion:1,body:body({expectedTermVersion:1,expectedVersion:0,action:'assess',
  amountMinor:5000,currency:'USD',currencyScale:2,reason})}));
 const view=name=>call(auth=>membership.attention({auth,view:name,page:1}));
 const ids=result=>result.enrollments.map(row=>row.enrollmentId);

 // A save holds the tenant write gate for its whole transaction. The views must answer while it is still open.
 await w.tx(async()=>{
  let timer;
  const read=(async()=>({ending:await view('ending'),grace:await view('grace'),lapsed:await view('lapsed'),overdue:await view('overdue')}))();
  read.catch(()=>{});
  const views=await Promise.race([read,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('The attention read queued behind a save')),5000);})])
   .finally(()=>clearTimeout(timer));
  assert.deepEqual(ids(views.ending),[ending]);
  assert.deepEqual(ids(views.grace),[grace]);
  assert.deepEqual(ids(views.lapsed),[lapsed]);
  assert.equal(views.overdue.paymentsKnown,true);
  assert.deepEqual(ids(views.overdue),[grace]);
  assert.equal(views.overdue.enrollments[0].overdueSince,day(-40));
 });

 // The role checks behind row security answer the same in a read-only snapshot, where they take no row locks.
 const checks=async identity=>(await f.tenantPool.withTransaction(w.tenantId,db=>db.query(
  'SELECT public.wimblo_crm_customization_role($1::uuid) AS role,public.wimblo_crm_event_helper_version($1::uuid) AS helper',[identity]),
  {readOnlySnapshot:true})).rows[0];
 assert.deepEqual(await checks(w.identityId),{role:'owner',helper:null});
 assert.deepEqual(await checks(w.helperId),{role:null,helper:w.helperAuth.membership.version});
 assert.deepEqual(await checks(randomUUID()),{role:null,helper:null});

 await f.owner.withAdminSession(s=>s.query("UPDATE wimblo_platform.tenant_modules SET state='suspended' WHERE tenant_id=$1 AND module_key='payments'",[w.tenantId]));
 const unknown=await view('overdue');
 assert.equal(unknown.paymentsKnown,false);assert.deepEqual(unknown.enrollments,[]);
});
