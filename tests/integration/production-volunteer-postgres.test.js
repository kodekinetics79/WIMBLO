import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';
import {fullDetail} from '../e2e/volunteer-reads.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
async function login(t,origin,{email,password,secret}){
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const client=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,extraHTTPHeaders:{Origin:origin},maxRedirects:0});
 t.after(()=>client.dispose());
 const {challengeToken}=await (await client.post('/api/auth/login',{data:{email,password}})).json();
 const verified=await client.post('/api/auth/mfa/verify',{data:{challengeToken,code:totp(secret)}});
 assert.equal(verified.status(),200);
 let {csrfToken}=await verified.json();
 return async(url,data,expected=200,method=data?'POST':'GET',extraHeaders={})=>{
  const response=await client.fetch(url,{method,data,headers:{'X-CSRF-Token':csrfToken,...extraHeaders}});
  const status=response.status(),body=await response.json();
  if(expected?.status)return assert.deepEqual({status,body},expected);
  if(expected!==null)assert.equal(status,expected,method+' '+url+' '+JSON.stringify(body));
  if(status>=400&&status<500)assert.deepEqual(body,{error:'This could not be done. Refresh the page, check what you entered and try again. If it still fails, ask your workspace owner.',code:'REQUEST_REFUSED'});
  if(url==='/api/auth/tenant'&&status===200)csrfToken=body.csrfToken;
  return expected===null?{status,body}:body;
 };
}

const base='/api/volunteer/opportunities';
const key=()=>({requestId:randomUUID()});
const signup=partyId=>({...key(),partyId});
const close=(expectedVersion=1)=>({...key(),expectedVersion});
const cancellation=(expectedVersion=1)=>({...close(expectedVersion),reason:'Private scheduling change'});
const opportunity=name=>({...key(),name,location:'Community hall',description:'Prepare and sort donated books.'});
const time=hour=>'2025-07-01T'+String(hour).padStart(2,'0')+':00:00.000Z';
const shift=(name,start,end,capacity=1)=>({...key(),name,startsAt:time(start),endsAt:time(end),capacity});
const signupUrl=(path,shiftId)=>path+'/shifts/'+shiftId+'/signups';
const cancelUrl=(url,id)=>url+'/'+id+'/cancel';
const find=(detail,id)=>detail.signups.find(s=>s.signupId===id);
const totals=({opportunity:o})=>[o.shiftCount,o.confirmedCount,o.waitlistedCount];

test('Volunteer scheduling, overlap, waitlist and retained history over authenticated HTTPS and PostgreSQL',async t=>{
 const {origin,accounts,tenantPool,grantMembership,database}=await createProductionHarness(root,cleanup=>t.after(cleanup),
  {includeVolunteer:true,includeStaff:true,includeHelper:true});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [owner,staff,viewer,helper,other]=await Promise.all([a.owner,a.staff,a.viewer,a.helper,b.owner].map(user=>login(t,origin,user)));
 const rows=async(sql,...params)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...params]))).rows;
 const person=async(name,fields={},actor=owner)=>(await actor('/api/crm/people',{firstName:name,lastName:'Local',
  displayName:name+' Local',status:'active',...fields},201)).party.partyId;
 const [ada,bea,cal,dia,eli,fay]=await Promise.all(['Ada','Bea','Cal','Dia','Eli','Fay'].map(name=>person(name)));
 const inactive=await person('Inactive',{status:'inactive'}),deceased=await person('Deceased',{isDeceased:true}),foreign=await person('Foreign',{},other);
 const {party:org}=await owner('/api/crm/organizations',{legalName:'Synthetic group',displayName:'Synthetic group'},201);
 const email='private-volunteer@example.invalid';
 await owner('/api/crm/parties/'+ada+'/contacts',{type:'email',value:email},201);
 const logs=async()=>({
  keys:await rows('SELECT * FROM volunteer_requests WHERE tenant_id=$1 ORDER BY request_id'),
  activity:await rows('SELECT * FROM volunteer_activities WHERE tenant_id=$1 ORDER BY activity_id'),
  audit:await rows("SELECT transaction_key,actor_identity_id,action,target_type,target_id,details FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND action LIKE 'volunteer.%' ORDER BY audit_id")
 });
 const sideEffects=()=>rows(`SELECT
  (SELECT count(*) FROM wimblo_platform.durable_jobs WHERE tenant_id=$1) AS jobs,
  (SELECT count(*) FROM crm_notices WHERE tenant_id=$1) AS notices,
  (SELECT count(*) FROM crm_tasks WHERE tenant_id=$1) AS tasks,
  (SELECT count(*) FROM fundraising_gifts WHERE tenant_id=$1) AS gifts`);
 const before=await sideEffects(),input=opportunity('Library preparation');
 await t.test('authenticated volunteer access, strict creation and CSRF',async()=>{
  const guest=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,maxRedirects:0});
  try{assert.equal((await guest.get(base)).status(),401);}finally{await guest.dispose();}
  assert.deepEqual(await viewer(base),{items:[],nextCursor:null});
  await helper(base,undefined,403);
  await viewer(base,input,403);
  await helper(base,input,403);
  await staff(base,input,403,'POST',{'X-CSRF-Token':'wrong'});
  for(const fields of [{name:' '},{description:''},{location:'x'.repeat(201)},{hours:2}]){
   await owner(base,{...opportunity('Invalid'),...fields},400);
  }
  assert.deepEqual(await logs(),{keys:[],activity:[],audit:[]});
 });

 const created=await staff(base,input,201),{opportunityId}=created;
 const path=base+'/'+opportunityId;
 const morning=shift('Sorting',9,11);
 const slot=await staff(path+'/shifts',morning,201),{shiftId}=slot;
 const url=signupUrl(path,shiftId);
 const second=await owner(base,opportunity('Shelving and pickup'),201),south=base+'/'+second.opportunityId;
 const overlap=await owner(south+'/shifts',shift('Shelving',10,12,2),201);
 const adjacent=await owner(south+'/shifts',shift('Pickup',11,12,2),201);
 const overlapUrl=signupUrl(south,overlap.shiftId),adjacentUrl=signupUrl(south,adjacent.shiftId);

 await t.test('actor and input bind each receipt, and volunteers must be active people in this tenant',async()=>{
  assert.deepEqual(created,{requestId:input.requestId,opportunityId,replayed:false});
  assert.deepEqual(slot,{requestId:morning.requestId,opportunityId,shiftId,replayed:false});
  assert.deepEqual(await staff(base,input),{...created,replayed:true});
  assert.deepEqual(await staff(path+'/shifts',morning),{...slot,replayed:true});
  await owner(base,input,409);
  await staff(base,{...input,name:'Different'},409);
  await staff(south+'/shifts',morning,409);
  const detail=await fullDetail(viewer,path);
  assert.deepEqual(detail.opportunity,{opportunityId,name:input.name,location:input.location,description:input.description,status:'open',
   version:1,shiftCount:1,confirmedCount:0,waitlistedCount:0});
  assert.deepEqual(detail.shifts,[{shiftId,name:morning.name,startsAt:morning.startsAt,endsAt:morning.endsAt,capacity:1,confirmedCount:0,waitlistedCount:0}]);
  assert.deepEqual((await owner(base)).items.map(item=>item.opportunityId),[second.opportunityId,opportunityId]);
  for(const draft of [shift('Empty',9,9),shift('Reversed',10,9),shift('Small',9,11,0),shift('Large',9,11,10001)]){
   await owner(path+'/shifts',draft,400);
  }
  await other(path,undefined,404);
  await other(url,signup(foreign),404);
  await owner(url,signup(foreign),404);
  await owner(signupUrl(south,shiftId),signup(ada),404);
  await owner(url,signup(org.partyId),409);
  await owner(url,signup(inactive),409);
  await owner(url,signup(deceased),409);
  await viewer(url,signup(ada),403);
  await helper(path,undefined,403);
  assert.deepEqual(await fullDetail(viewer,path),detail);
 });

 await t.test('simultaneous overlapping requests across opportunities can reserve only one slot',async()=>{
  const commands=[signup(cal),signup(cal)];
  const attempts=await Promise.all([owner(url,commands[0],null),staff(overlapUrl,commands[1],null)]);
  assert.deepEqual(attempts.map(r=>r.status).sort(),[201,409],JSON.stringify(attempts));
  const index=attempts.findIndex(r=>r.status===201),winner=attempts[index].body;
  assert.equal(winner.status,'confirmed');
  const active=await rows("SELECT signup_id FROM volunteer_signups WHERE tenant_id=$1 AND party_id=$2 AND status<>'cancelled'",cal);
  assert.deepEqual(active,[{signup_id:winner.signupId}]);
  const cancelled=await owner(cancelUrl([url,overlapUrl][index],winner.signupId),cancellation());
  assert.equal(cancelled.promotedSignupId,null);
 });

 const commands=[signup(ada),signup(bea)];
 const pair=await Promise.all([staff(url,commands[0],201),owner(url,commands[1],201)]);
 const confirmed=pair.find(r=>r.status==='confirmed'),waiting=pair.find(r=>r.status==='waitlisted');
 await t.test('a last-seat race enforces capacity and both waitlisted and confirmed assignments block overlap',async()=>{
  assert.deepEqual(pair.map(r=>r.status).sort(),['confirmed','waitlisted']);
  for(const [i,item] of pair.entries()){
   assert.deepEqual(item,{requestId:commands[i].requestId,opportunityId,shiftId,signupId:item.signupId,status:item.status,replayed:false});
   assert.deepEqual(await [staff,owner][i](url,commands[i]),{...item,replayed:true});
   await owner(url,signup(commands[i].partyId),409);
   await owner(overlapUrl,signup(commands[i].partyId),409);
   await owner(cancelUrl(overlapUrl,item.signupId),cancellation(),404);
  }
  const detail=await fullDetail(viewer,path);
  assert.deepEqual(totals(detail),[1,1,1]);
  assert.equal(detail.shifts[0].confirmedCount,1);
  assert.equal(detail.shifts[0].waitlistedCount,1);
  assert.equal(JSON.stringify(detail).includes(email),false);
  const adjacentBooking=signup(ada);
  const concurrent=await Promise.all([owner(adjacentUrl,adjacentBooking,null),owner(adjacentUrl,adjacentBooking,null)]);
  assert.deepEqual(concurrent.map(r=>r.status).sort(),[200,201]);
  const saved=concurrent.find(r=>r.status===201).body;
  assert.equal(saved.status,'confirmed');
  assert.deepEqual(concurrent.find(r=>r.status===200).body,{...saved,replayed:true});
 });

 await t.test('tenant SQL cannot bypass isolation, immutable activity, or full capacity',async()=>{
  for(const table of ['volunteer_opportunities','volunteer_shifts','volunteer_signups','volunteer_activities','volunteer_requests']){
   const hidden=await tenantPool.withTenantSession(b.tenantId,db=>db.query('SELECT tenant_id FROM '+table));
   assert.deepEqual(hidden.rows,[]);
  }
  const deny=(sql,code,...args)=>assert.rejects(()=>tenantPool.withTransaction(tenantId,async db=>{
   await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[a.staff.identityId]);
   await db.query(sql,[tenantId,...args]);
   await db.query('SET CONSTRAINTS ALL IMMEDIATE');
  }),error=>error.detail?.pgCode===code);
  await deny('DELETE FROM volunteer_activities WHERE tenant_id=$1','42501');
  await deny('DELETE FROM volunteer_requests WHERE tenant_id=$1','42501');
  await deny('UPDATE volunteer_shifts SET capacity=100 WHERE tenant_id=$1','42501');
  await deny("UPDATE volunteer_signups SET status='confirmed',version=version+1 WHERE tenant_id=$1 AND signup_id=$2",'23514',waiting.signupId);
 });

 await t.test('deferred SQL guard refuses a logged cancellation that leaves an eligible volunteer waiting',async()=>{
  const prior=await logs(),detail=await fullDetail(viewer,path);
  const signups=()=>rows('SELECT * FROM volunteer_signups WHERE tenant_id=$1 AND shift_id=$2 ORDER BY queue_number',shiftId);
  const saved=await signups();
  assert.equal(find(detail,waiting.signupId).eligible,true);
  let reachedDeferredCheck=false;
  await assert.rejects(()=>tenantPool.withTransaction(tenantId,async db=>{
   await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[a.staff.identityId]);
   const changed=await db.query(`UPDATE volunteer_signups SET status='cancelled',version=version+1,cancelled_at=now(),
    cancellation_reason='Synthetic cancellation' WHERE tenant_id=$1 AND shift_id=$2 AND signup_id=$3 AND status='confirmed'`,
    [tenantId,shiftId,confirmed.signupId]);
   assert.equal(changed.rowCount,1);
   const recorded=await db.query(`INSERT INTO volunteer_activities
    (tenant_id,opportunity_id,activity_id,shift_id,signup_id,actor_identity_id,action,at)
    VALUES ($1,$2,$3,$4,$5,$6,'cancelled',now())`,[tenantId,opportunityId,randomUUID(),shiftId,confirmed.signupId,a.staff.identityId]);
   assert.equal(recorded.rowCount,1);
   reachedDeferredCheck=true;
   // The pool keeps SQLSTATE but strips the constraint field. Check its exact name before the error crosses the driver.
   await db.query(`DO $check$
    DECLARE failed_constraint text;
    BEGIN
     SET CONSTRAINTS ALL IMMEDIATE;
    EXCEPTION WHEN SQLSTATE '23514' THEN
     GET STACKED DIAGNOSTICS failed_constraint=CONSTRAINT_NAME;
     IF failed_constraint IS DISTINCT FROM 'volunteer_scheduling_conflict' THEN
      RAISE EXCEPTION 'Unexpected constraint: %',failed_constraint;
     END IF;
     RAISE;
    END $check$`);
   assert.fail('The cancellation left a qualified waiter behind');
  }),error=>reachedDeferredCheck&&error.detail?.pgCode==='23514'&&/Promote eligible waiting volunteers/.test(error.message));
  assert.deepEqual(await signups(),saved);
  assert.deepEqual(await logs(),prior);
  assert.deepEqual(await fullDetail(viewer,path),detail);
 });

 const leave=cancellation(),release=cancelUrl(url,confirmed.signupId);
 await t.test('an audit failure rolls back cancellation, promotion, activities and receipt',async()=>{
  await owner(release,cancellation(2),409);
  await viewer(release,leave,403);
  await owner(release,{...leave,reason:' '},400);
  const current=await fullDetail(viewer,path),prior=await logs();
  const local=localDatabaseUrl();local.pathname='/'+database;
  const db=createPostgresPool({connectionString:local.toString(),max:1,acquireAttempts:1});
  try{
   await db.withAdminSession(async session=>{
    await session.query(`CREATE FUNCTION fail_volunteer_audit() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN IF NEW.action='volunteer.cancelled' THEN RAISE EXCEPTION 'Synthetic audit outage'; END IF; RETURN NEW; END $$`);
    await session.query('CREATE TRIGGER fail_volunteer_audit BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION fail_volunteer_audit()');
   });
   const result=await staff(release,leave,null);
   assert.ok([500,503].includes(result.status),JSON.stringify(result));
   assert.deepEqual(await fullDetail(viewer,path),current);
   assert.deepEqual(await logs(),prior);
  }finally{
   try{await db.withAdminSession(async session=>{
    await session.query('DROP TRIGGER IF EXISTS fail_volunteer_audit ON wimblo_platform.sensitive_audit');
    await session.query('DROP FUNCTION IF EXISTS fail_volunteer_audit()');
   });}finally{await db.end();}
  }
 });

 const promoted=await staff(release,leave);
 await t.test('atomic promotion retains the cancelled assignment and rebooking creates a distinct queue entry',async()=>{
  assert.deepEqual(promoted,{requestId:leave.requestId,opportunityId,shiftId,signupId:confirmed.signupId,promotedSignupId:waiting.signupId,replayed:false});
  assert.deepEqual(await staff(release,leave),{...promoted,replayed:true});
  await staff(release,{...leave,reason:'Another private change'},409);
  await owner(release,cancellation(2),409);
  await owner(cancelUrl(url,waiting.signupId),cancellation(),409);
  const current=await fullDetail(viewer,path),old=find(current,confirmed.signupId),next=find(current,waiting.signupId);
  assert.deepEqual(totals(current),[1,1,0]);
  assert.deepEqual([old.version,old.status,next.version,next.status],[2,'cancelled',2,'confirmed']);
  assert.equal(new Date(old.createdAt).toISOString(),old.createdAt);
  assert.equal(JSON.stringify(current).includes(leave.reason),false);
  const [retained]=await rows('SELECT cancellation_reason,cancelled_at FROM volunteer_signups WHERE tenant_id=$1 AND signup_id=$2',confirmed.signupId);
  assert.equal(retained.cancellation_reason,leave.reason);
  assert.ok(retained.cancelled_at);
  const rebook=await owner(url,signup(old.partyId),201);
  assert.notEqual(rebook.signupId,confirmed.signupId);
  assert.equal(rebook.status,'waitlisted');
  const detail=await fullDetail(staff,path);
  assert.equal(find(detail,confirmed.signupId).status,'cancelled');
  assert.equal(find(detail,rebook.signupId).status,'waitlisted');
  assert.deepEqual(totals(detail),[1,1,1]);
 });

 await t.test('reactivated waiters keep priority ahead of a fresh arrival after a vacancy',async()=>{
  const later=await staff(south+'/shifts',shift('Outreach',13,14),201);
  const seats=signupUrl(south,later.shiftId);
  const reserve=partyId=>staff(seats,signup(partyId),201);
  const first=await reserve(dia),queued=await reserve(eli);
  assert.equal(queued.status,'waitlisted');
  const crm='/api/crm/parties/'+eli;
  await owner(crm,{status:'inactive',expectedVersion:1},200,'PATCH');
  const vacancy=await owner(cancelUrl(seats,first.signupId),cancellation());
  assert.equal(vacancy.promotedSignupId,null);
  const empty=(await fullDetail(viewer,south)).shifts.find(s=>s.shiftId===later.shiftId);
  assert.deepEqual([empty.confirmedCount,empty.waitlistedCount],[0,1]);
  await owner(crm,{status:'active',expectedVersion:2},200,'PATCH');
  const request=signup(fay),arrival=await staff(seats,request,201);
  assert.equal(arrival.status,'waitlisted');
  const detail=await fullDetail(viewer,south);
  assert.equal(find(detail,queued.signupId).status,'confirmed');
  assert.equal(find(detail,queued.signupId).version,2);
  assert.deepEqual(await staff(seats,request),{...arrival,replayed:true});
  assert.deepEqual(await fullDetail(viewer,south),detail);
  const queue=await rows('SELECT signup_id,status FROM volunteer_signups WHERE tenant_id=$1 AND shift_id=$2 ORDER BY queue_number',later.shiftId);
  assert.deepEqual(queue.map(row=>row.signup_id),[first.signupId,queued.signupId,arrival.signupId]);
  assert.deepEqual(queue.map(row=>row.status),['cancelled','confirmed','waitlisted']);
  assert.equal(detail.history.filter(item=>item.action==='promoted'&&item.signupId===queued.signupId).length,1);
  const audit=(await logs()).audit.find(e=>e.transaction_key===request.requestId);
  assert.equal(audit.details.promotedSignupId,queued.signupId);
  assert.equal(audit.details.promotedCount,1);
 });

 await t.test('one cancellation fills every vacancy in original queue order after multiple reactivations',async()=>{
  const slot=await owner(south+'/shifts',shift('Delivery',15,17,3),201);
  const seats=signupUrl(south,slot.shiftId);
  const book=id=>owner(seats,signup(id),201);
  const confirmed=[await book(ada),await book(bea),await book(cal)];
  const waiting=[];
  for(const name of ['Gina','Hugo','Inez','Jean']){
   const partyId=await person(name),entry=await book(partyId);
   assert.equal(entry.status,'waitlisted');
   waiting.push({partyId,signupId:entry.signupId});
  }
  const eligible=async expected=>{
   const detail=await fullDetail(viewer,south);
   assert.deepEqual(waiting.map(w=>find(detail,w.signupId).eligible),waiting.map(()=>expected));
  };
  const update=(id,status,expectedVersion)=>owner('/api/crm/parties/'+id,{status,expectedVersion},200,'PATCH');
  await eligible(true);
  for(const {partyId} of waiting)await update(partyId,'inactive',1);
  await eligible(false);
  for(const {signupId} of confirmed.slice(0,2)){
   const result=await staff(cancelUrl(seats,signupId),cancellation());
   assert.equal(result.promotedSignupId,null);
  }
  const vacancies=(await fullDetail(owner,south)).shifts.find(r=>r.shiftId===slot.shiftId);
  assert.deepEqual([vacancies.confirmedCount,vacancies.waitlistedCount],[1,4]);
  for(const {partyId} of [...waiting].reverse())await update(partyId,'active',2);
  await eligible(true);
  const command=cancellation(),last=confirmed[2].signupId,release=cancelUrl(seats,last);
  const prior=await logs(),result=await staff(release,command);
  assert.deepEqual(result,{requestId:command.requestId,opportunityId:second.opportunityId,shiftId:slot.shiftId,
   signupId:last,promotedSignupId:waiting[0].signupId,replayed:false});
  const detail=await fullDetail(viewer,south),filled=detail.shifts.find(r=>r.shiftId===slot.shiftId);
  assert.deepEqual([filled.confirmedCount,filled.waitlistedCount],[3,1]);
  assert.deepEqual(waiting.map(r=>find(detail,r.signupId).status),['confirmed','confirmed','confirmed','waitlisted']);
  assert.deepEqual(waiting.map(r=>find(detail,r.signupId).version),[2,2,2,1]);
  const saved=await logs();
  assert.equal(saved.keys.length,prior.keys.length+1);
  assert.deepEqual(saved.keys.find(k=>k.request_id===command.requestId).result,result);
  assert.equal(saved.audit.length,prior.audit.length+1);
  const audit=saved.audit.find(r=>r.transaction_key===command.requestId);
  assert.deepEqual([audit.action,audit.actor_identity_id,audit.target_id],['volunteer.cancelled',a.staff.identityId,last]);
  assert.deepEqual([audit.details.promotedSignupId,audit.details.promotedCount],[waiting[0].signupId,3]);
  const changes=saved.activity.filter(r=>!prior.activity.some(p=>p.activity_id===r.activity_id));
  assert.equal(changes.length,4);
  assert.ok(changes.every(r=>r.shift_id===slot.shiftId&&r.actor_identity_id===a.staff.identityId));
  assert.deepEqual(changes.filter(r=>r.action==='cancelled').map(r=>r.signup_id),[last]);
  assert.deepEqual(changes.filter(r=>r.action==='promoted').map(r=>r.signup_id).sort(),waiting.slice(0,3).map(w=>w.signupId).sort());
  assert.deepEqual(await staff(release,command),{...result,replayed:true});
  assert.deepEqual(await logs(),saved);
  assert.deepEqual(await fullDetail(viewer,south),detail);
 });

 // The other tenant owner switches to a separate administrator membership for close-out.
 const {membershipId}=await grantMembership({tenantId,identityId:b.owner.identityId,role:'admin'});
 await other('/api/auth/tenant',{membershipId});
 const admin=other;
 await t.test('only management closes, retaining existing shifts and permitting cancellation without promotion',async()=>{
  const closePath=path+'/close',body=close();
  await viewer(closePath,body,403);
  await staff(closePath,body,403);
  await owner(closePath,close(2),409);
  const done=await admin(closePath,body);
  assert.deepEqual(done,{requestId:body.requestId,opportunityId,replayed:false});
  assert.deepEqual(await admin(closePath,body),{...done,replayed:true});
  const detail=await fullDetail(viewer,path);
  assert.equal(detail.opportunity.status,'closed');
  assert.equal(detail.opportunity.version,2);
  assert.deepEqual(totals(detail),[1,1,1]);
  await owner(closePath,close(2),409);
  await owner(path+'/shifts',shift('More',15,16),409);
  await staff(url,signup(fay),409);
  assert.deepEqual(await staff(base,input),{...created,replayed:true});
  assert.deepEqual(await staff(path+'/shifts',morning),{...slot,replayed:true});
  assert.deepEqual(await staff(release,leave),{...promoted,replayed:true});
  assert.deepEqual(await staff(url,commands[0]),{...pair[0],replayed:true});
  assert.deepEqual(await fullDetail(owner,path),detail);
  const last=await staff(cancelUrl(url,waiting.signupId),cancellation(2));
  assert.equal(last.promotedSignupId,null);
  const retained=await fullDetail(viewer,path);
  assert.deepEqual(totals(retained),[1,0,1]);
  assert.equal(find(retained,waiting.signupId).status,'cancelled');
  assert.equal(retained.history.filter(r=>r.action==='promoted').length,1);
  assert.deepEqual((await viewer(base)).items.find(r=>r.opportunityId===opportunityId),retained.opportunity);
 });

 await t.test('each successful command is audited once with no private reason, contacts or automatic jobs',async()=>{
  const {keys,activity,audit}=await logs();
  assert.equal(keys.length,audit.length);
  assert.deepEqual([...new Set(activity.map(e=>e.action))].sort(),['cancelled','closed','confirmed','created','promoted','shift_added','waitlisted']);
  const types={'volunteer.created':'volunteer_opportunity','volunteer.closed':'volunteer_opportunity',
   'volunteer.shift_added':'volunteer_shift','volunteer.signed_up':'volunteer_signup','volunteer.cancelled':'volunteer_signup'};
  for(const item of audit){
   const request=keys.find(r=>r.request_id===item.transaction_key);
   assert.equal(request.actor_identity_id,item.actor_identity_id);
   assert.equal(item.target_type,types[item.action]);
   assert.ok([request.result.opportunityId,request.result.shiftId,request.result.signupId].includes(item.target_id));
   assert.equal(JSON.stringify(item).includes(leave.reason),false);
   assert.equal(JSON.stringify(item).includes(email),false);
  }
  assert.equal(audit.find(item=>item.transaction_key===leave.requestId).details.promotedSignupId,waiting.signupId);
  assert.deepEqual(await sideEffects(),before);
 });

 await t.test('suspension retains reads and denies fresh writes and replays',async()=>{
  const modules=createModuleService({tenantPool});
  const current=(await modules.list(tenantId)).find(m=>m.code==='volunteer');
  const prior=await logs(),detail=await fullDetail(viewer,path),listing=await viewer(base);
  await modules.suspend({tenantId,code:'volunteer',expectedVersion:current.version,reason:'Synthetic suspension'});
  const suspended={status:403,body:{error:'Capability is unavailable for this action.',code:'MODULE_UNAVAILABLE',module:'volunteer',state:'suspended'}};
  await owner(base,opportunity('New'),suspended);
  await staff(base,input,suspended);
  await admin(south+'/close',close(),suspended);
  assert.deepEqual(await fullDetail(staff,path),detail);
  assert.deepEqual(await owner(base),listing);
  assert.deepEqual(await logs(),prior);
 });
});
