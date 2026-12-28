import test from 'node:test';
import assert from 'node:assert/strict';
import {request as httpsRequest} from 'node:https';
import {fileURLToPath} from 'node:url';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';
import {SIGN_IN_AGAIN_MESSAGE} from '../../shared/signInAgain.js';

// The answer to an old sign-in: it is not the answer to a missing role.
const signInAgain={error:SIGN_IN_AGAIN_MESSAGE,code:'SIGN_IN_AGAIN'};
const root=fileURLToPath(new URL('../../',import.meta.url));
const path='/api/crm/connection';
const summaries='/api/v1/relationships';

function client(origin){
 // Restrict the harness-generated self-signed certificate to its loopback listener.
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const call=(method,route,headers={},body)=>new Promise((resolve,reject)=>{
  const request=httpsRequest(origin+route,{method,rejectUnauthorized:false,
   headers:{Origin:origin,'Content-Type':'application/json',...headers}},res=>{
   let raw='';
   res.setEncoding('utf8');
   res.on('data',data=>{raw+=data;});
   res.on('end',()=>{
    try{
     resolve({status:res.statusCode,data:JSON.parse(raw),cache:res.headers['cache-control'],cookie:res.headers['set-cookie']?.[0]?.split(';')[0]});
    }
    catch{reject(new Error('Expected JSON from '+route+' with HTTP '+res.statusCode));}
   });
  });
  request.on('error',reject);
  request.end(body?JSON.stringify(body):undefined);
 });
 const login=async({email,password,secret})=>{
  const challenge=await call('POST','/api/auth/login',{},{email,password});
  assert.equal(challenge.data.mfaRequired,true);
  const result=await call('POST','/api/auth/mfa/verify',{},{challengeToken:challenge.data.challengeToken,code:totp(secret)});
  assert.equal(result.status,200);
  return {Cookie:result.cookie,'X-CSRF-Token':result.data.csrfToken};
 };
 return {call,login};
}


const result=async(request,status=200,data)=>{
 const reply=await request;
 assert.equal(reply.status,status);
 if(data)assert.deepEqual(reply.data,data);
 return reply.data;
};
async function fixture(t,noticeReceiver=null){
 const {origin,accounts,database,securityEvents}=await createProductionHarness(root,cleanup=>t.after(cleanup),{noticeReceiver});
 const {desktop,mobile}=accounts;
 const {tenantId}=desktop;
 const {call,login}=client(origin);
 const owner=await login(desktop.owner);
 const get=(headers=owner)=>call('GET',path,headers);
 const change=(body,headers=owner)=>call('POST',path,headers,body);
 const manage=(action,expectedVersion,headers)=>change({action,expectedVersion},headers);
 const notices=(headers=owner)=>call('GET',path+'/notices',headers);
 const dispatch=(headers=owner)=>call('POST',path+'/notices/dispatch',headers,{});
 const retry=(eventId,expectedVersion,headers=owner)=>call('POST',path+'/notices/'+eventId+'/retry',headers,{expectedVersion});
 const createPerson=async(firstName,headers=owner)=>(await result(call('POST','/api/crm/people',headers,
  {firstName,lastName:'Private',displayName:firstName+' Fixture'}),201)).party;
 const read=(credential,query='',headers={})=>call('GET',summaries+query,{Authorization:'Bearer '+credential,...headers});
 const url=localDatabaseUrl();url.pathname='/'+database;
 const db=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1});
 t.after(()=>db.end());
 const rows=async(sql,args=[])=>(await db.withAdminSession(s=>s.query(sql,args))).rows;
 const audit=()=>rows(`SELECT actor_identity_id,target_type,target_id,action,details FROM wimblo_platform.sensitive_audit
  WHERE tenant_id=$1 AND action LIKE 'crm.connection.%' ORDER BY audit_id`,[tenantId]);
 const state=async()=>(await rows('SELECT * FROM crm_connections WHERE tenant_id=$1',[tenantId]))[0];
 return {desktop,mobile,owner,tenantId,get,change,manage,read,rows,securityEvents,call,login,notices,dispatch,retry,createPerson,audit,state};
}

test('connection management requires a recent owner and refuses notices without a receiver',async t=>{
 const {desktop,owner,get,change,manage,rows,login,dispatch,notices,state,audit}=await fixture(t);
 const viewer=await login(desktop.viewer);
 const initial=await get();
 assert.equal(initial.status,200);
 await result(get(viewer),403);
 await result(get({}),401);
 assert.deepEqual(initial.data,{connection:null,receiverAvailable:false});
 await result(manage('issue',0,viewer),403);
 await result(manage('issue',0,{Cookie:owner.Cookie}),403);
 await result(change({action:'issue',expectedVersion:0,tenantId:desktop.tenantId}),400);
 assert.equal(await state(),undefined);
 assert.deepEqual(await audit(),[]);
 const issued=await result(manage('issue',0));
 assert.ok(issued.credential);
 await result(manage('enableNotices',1),503);
 await result(dispatch(),503);
 await result(notices(viewer),403);
 assert.equal((await state()).notices_enabled,false);
 assert.equal((await state()).version,1);
 const aged=await rows(`UPDATE wimblo_platform.opaque_sessions SET recent_authenticated_at=now()-interval '1 hour'
  WHERE tenant_id=$1 AND identity_id=$2 AND revoked_at IS NULL RETURNING tenant_id`,[desktop.tenantId,desktop.owner.identityId]);
 assert.equal(aged.length,1);
 await result(get(),403,signInAgain);
 await result(manage('rotate',1),403,signInAgain);
 assert.equal((await state()).version,1);
});

test('one-time connection credentials expose only authorized relationship summaries',async t=>{
 const {owner,desktop,mobile,login,get,manage,read,rows,call,createPerson,tenantId,securityEvents,state,audit}=await fixture(t);
 const other=await login(mobile.owner);
 const first=await createPerson('Alpha');
 const second=await createPerson('Beta');
 const outside=await createPerson('Foreign',other);
 await result(call('POST','/api/crm/people',owner,{displayName:'Inactive',firstName:'Former',lastName:'Fixture',status:'inactive'}),201);
 const parties=[first,second];
 const summary=({partyId,partyType,displayName,status})=>({partyId,partyType,displayName,status});
 const attempts=await Promise.all([manage('issue',0),manage('issue',0)]);
 assert.deepEqual(attempts.map(r=>r.status).sort(),[200,409]);
 const issued=attempts.find(r=>r.status===200);
 const {credential,connection}=issued.data;
 assert.match(issued.cache,/no-store/);
 assert.ok(typeof credential==='string'&&credential.length>20);
 assert.equal(connection.version,1);
 assert.equal(connection.enabled,true);
 assert.equal(connection.noticesEnabled,false);
 assert.ok(Math.abs(Date.parse(connection.expiresAt)-Date.parse(connection.updatedAt)-90*86400000)<60000);
 assert.deepEqual(Object.keys(connection).sort(),['credentialId','donationsEnabled','enabled','expiresAt','noticesEnabled','updatedAt','version']);
 const otherIssue=await result(manage('issue',0,other));
 const foreignKey=otherIssue.credential;
 const {key_hash:digest}=await state();
 assert.ok(/^[a-f0-9]{64}$/.test(digest));
 assert.ok(!JSON.stringify(await state()).includes(credential));
 assert.deepEqual((await result(get())).connection,connection);
 const page=await result(read(credential,'?limit=1'));
 assert.ok(page.nextCursor);
 const cursor='?limit=1&cursor='+encodeURIComponent(page.nextCursor);

 await t.test('both pages are bounded, disjoint and tenant-specific, including the scope of the cursor',async()=>{
  const follow=await result(read(credential,cursor));
  assert.equal(follow.nextCursor,null);
  const order=(a,b)=>a.partyId.localeCompare(b.partyId);
  assert.deepEqual([...page.relationships,...follow.relationships].sort(order),parties.map(summary).sort(order));
  assert.deepEqual(await result(read(foreignKey)),{relationships:[summary(outside)],nextCursor:null});
  await result(read(foreignKey,cursor),400);
  for(const query of ['?limit=0','?limit=101','?cursor=bad','?tenantId='+mobile.tenantId])await result(read(credential,query),400);
 });

 await t.test('a browser session is separate from machine authorization and the machine cannot write',async()=>{
  await result(call('GET',summaries,owner),401);
  await result(read(credential,'',owner),401);
  const machine={Authorization:'Bearer '+credential};
  await result(call('GET',path,machine),401);
  const denied=await call('POST',summaries,machine,{displayName:'Invalid write'});
  assert.ok([404,405].includes(denied.status));
  await result(call('POST','/api/crm/people',machine,{displayName:'Invalid write',firstName:'Invalid',lastName:'Write'}),401);
  assert.equal((await result(read(credential))).relationships.length,2);
 });
 await t.test('concurrent rotation retires the old key, invalidates old cursors and revocation removes access',async()=>{
  const attempts=await Promise.all([manage('rotate',1),manage('rotate',1)]);
  assert.deepEqual(attempts.map(r=>r.status).sort(),[200,409]);
  const rotated=attempts.find(r=>r.status===200).data;
  assert.equal(rotated.connection.version,2);
  assert.notEqual(rotated.connection.credentialId,connection.credentialId);
  assert.ok(rotated.credential&&rotated.credential!==credential);
  await result(read(credential),401);
  await result(read(rotated.credential,cursor),400);
  const current=await read(rotated.credential);
  assert.equal(current.status,200);
  assert.match(current.cache,/no-store/);
  await result(manage('revoke',1),409);
  const revoked=await result(manage('revoke',2));
  assert.equal(revoked.connection.enabled,false);
  assert.equal(revoked.connection.version,3);
  assert.ok(!Object.hasOwn(revoked,'credential'));
  assert.equal((await state()).key_hash,null);
  await result(read(rotated.credential),401);
  assert.equal((await result(read(foreignKey))).relationships.length,1);
  const entries=await audit();
  assert.deepEqual(entries.map(row=>row.action),['crm.connection.issue','crm.connection.rotate','crm.connection.revoke']);
  assert.ok(entries.every(row=>row.actor_identity_id===desktop.owner.identityId&&row.target_type==='crm_connection'));
  const retained=JSON.stringify([entries,securityEvents,await result(get()),page,current.data]);
  for(const value of [credential,digest,rotated.credential,foreignKey])assert.ok(!retained.includes(value),'credential exposed outside issue or rotation response');
 });
 await t.test('expiration refuses machine access while allowing the owner to rotate',async()=>{
  await result(read(foreignKey));
  const changed=await rows("UPDATE crm_connections SET expires_at=now()-interval '1 second' WHERE tenant_id=$1 RETURNING version",[mobile.tenantId]);
  assert.equal(changed.length,1);
  await result(read(foreignKey),401);
  const restored=await result(manage('rotate',changed[0].version,other));
  await result(read(restored.credential));
  await result(read(foreignKey),401);
  await result(call('POST','/api/modules/core/suspend',other,{version:1,reason:'Verify revoked application access'}));
  await result(read(restored.credential),401);
 });
});

test('ID-only notices have bounded retries, durable history and no external delivery',async t=>{
 const sent=[];
 let failure='throw';
 const receiver=async({body,timestamp,signature})=>{
  const info=JSON.parse(body);
  sent.push({info,timestamp,signature});
  if(failure==='throw')throw new Error('Synthetic receiver response must stay private');
  return {eventId:failure==='wrong'?'incorrect':info.eventId};
 };
 const {owner,desktop,mobile,login,tenantId,manage,get,notices,dispatch,retry,rows,createPerson,call,securityEvents,audit}=await fixture(t,receiver);
 const other=await login(mobile.owner);
 const viewer=await login(desktop.viewer);
 const stored=async eventId=>(await rows('SELECT * FROM crm_notices WHERE tenant_id=$1 AND event_id=$2',[tenantId,eventId]))[0];
 const due=async eventId=>{
  // Advance only this event's retry deadline inside the isolated harness database.
  const res=await rows(`UPDATE crm_notices SET next_at=now()-interval '1 second'
   WHERE tenant_id=$1 AND event_id=$2 AND status='pending' RETURNING event_id`,[tenantId,eventId]);
  assert.equal(res.length,1);
 };
 const created=await result(manage('issue',0));
 assert.equal((await result(get())).receiverAvailable,true);
 await createPerson('Before');
 assert.deepEqual((await result(notices())).notices,[]);
 await result(dispatch(),409);
 const active=await result(manage('enableNotices',1));
 assert.equal(active.connection.noticesEnabled,true);
 assert.equal(active.connection.version,2);
 const party=await createPerson('Confidential');
 await createPerson('Elsewhere',other);
 const pending=(await result(notices())).notices;
 assert.equal(pending.length,1);
 const [{eventId}]=pending;
 assert.deepEqual(Object.keys(pending[0]).sort(),['attempts','eventId','nextAt','occurredAt','partyId','status','version']);
 assert.equal(pending[0].partyId,party.partyId);
 assert.equal(pending[0].status,'pending');
 assert.equal(pending[0].attempts,0);
 assert.equal(sent.length,0);

 await t.test('management and dispatch stay private to the owning tenant and require CSRF',async()=>{
  await result(notices(viewer),403);
  await result(dispatch(viewer),403);
  await result(dispatch({Cookie:owner.Cookie}),403);
  assert.deepEqual((await result(notices(other))).notices,[]);
  await result(retry(eventId,1,other),409);
  await result(retry(eventId,1),409);
  assert.equal(sent.length,0);
 });
 await t.test('an unavailable receiver or wrong acknowledgement cannot mark an event sent',async()=>{
  assert.deepEqual(await result(dispatch()),{processed:1});
  const first=await stored(eventId);
  assert.equal(first.status,'pending');
  assert.equal(first.attempts,1);
  assert.ok(Date.parse(first.next_at)>Date.now());
  assert.deepEqual(await result(dispatch()),{processed:0});
  assert.equal(sent.length,1);
  failure='wrong';
  await due(eventId);
  assert.deepEqual(await result(dispatch()),{processed:1});
  const second=await stored(eventId);
  assert.equal(second.status,'pending');
  assert.equal(second.attempts,2);
  assert.ok(Date.parse(second.next_at)>Date.parse(first.next_at));
  await due(eventId);
  assert.deepEqual(await result(dispatch()),{processed:1});
  const failed=await stored(eventId);
  assert.equal(failed.status,'failed');
  assert.equal(failed.attempts,3);
  assert.equal(failed.next_at,null);
  assert.deepEqual(await result(dispatch()),{processed:0});
  assert.equal(sent.length,3);
 });
 await t.test('manual retry preserves the event identity and only one concurrent dispatch settles it',async()=>{
  const failed=await stored(eventId);
  await result(retry(eventId,failed.version-1),409);
  const attempts=await Promise.all([retry(eventId,failed.version),retry(eventId,failed.version)]);
  assert.deepEqual(attempts.map(r=>r.status).sort(),[200,409]);
  const {notice}=attempts.find(r=>r.status===200).data;
  assert.equal(notice.eventId,eventId);
  assert.equal(notice.version,failed.version+1);
  assert.equal(notice.status,'pending');
  assert.equal(notice.attempts,0);
  failure=null;
  const results=await Promise.all([dispatch(),dispatch()]);
  assert.deepEqual(results.map(r=>r.status),[200,200]);
  assert.deepEqual(results.map(r=>r.data.processed).sort(),[0,1]);
  const settled=await stored(eventId);
  assert.equal(settled.status,'sent');
  assert.equal(settled.attempts,1);
  assert.equal(settled.next_at,null);
  await result(retry(eventId,settled.version),409);
  assert.equal(sent.length,4);
  for(const {info,signature,timestamp} of sent){
   assert.deepEqual(info,{tenantId,credentialId:created.connection.credentialId,eventId,partyId:party.partyId});
   assert.ok(signature&&timestamp);
  }
  const events=await audit();
  assert.equal(events.filter(row=>row.action==='crm.connection.notice_retried').length,1);
  const records=JSON.stringify([events,securityEvents,await result(notices()),settled]);
  assert.ok(!records.includes(created.credential));
  assert.ok(sent.every(row=>!records.includes(row.signature)));
  assert.ok(!records.includes('Synthetic receiver response'));
  assert.ok(!records.includes('Confidential'));
 });
 await t.test('disablement, rotation and revocation stop previous work while retaining delivery history',async()=>{
  const edit=await result(call('PATCH','/api/crm/parties/'+party.partyId,owner,
   {expectedVersion:party.version,displayName:'Changed fixture'}));
  assert.equal(edit.party.version,party.version+1);
  const queued=(await result(notices())).notices.find(event=>event.status==='pending');
  assert.ok(queued);
  const disabled=await result(manage('disableNotices',2));
  assert.equal(disabled.connection.noticesEnabled,false);
  await result(dispatch(),409);
  await createPerson('Disabled');
  const prior=await rows('SELECT event_id FROM crm_notices WHERE tenant_id=$1',[tenantId]);
  assert.equal(prior.length,2);
  const rotated=await result(manage('rotate',3));
  assert.equal(rotated.connection.noticesEnabled,false);
  assert.equal((await stored(eventId)).status,'sent');
  assert.equal((await stored(queued.eventId)).status,'cancelled');
  await result(manage('enableNotices',4));
  assert.deepEqual(await result(dispatch()),{processed:0});
  const latest=await createPerson('Pending');
  const outstanding=(await result(notices())).notices.find(e=>e.partyId===latest.partyId);
  assert.ok(outstanding);
  const revoked=await result(manage('revoke',5));
  assert.equal(revoked.connection.noticesEnabled,false);
  await result(dispatch(),409);
  assert.equal((await stored(outstanding.eventId)).status,'cancelled');
  assert.equal((await stored(eventId)).status,'sent');
  assert.equal(sent.length,4);
 });

 await t.test('dispatch is bounded to ten events and an expired credential cannot send a queued event',async()=>{
  const fresh=await result(manage('issue',6));
  await result(manage('enableNotices',7));
  for(let n=0;n<11;n++)await createPerson('Batch '+n);
  const count=sent.length;
  assert.deepEqual(await result(dispatch()),{processed:10});
  const batch=sent.slice(count);
  assert.equal(batch.length,10);
  assert.equal(new Set(batch.map(row=>row.info.eventId)).size,10);
  assert.ok(batch.every(row=>row.info.credentialId===fresh.connection.credentialId));
  const queue=await result(notices());
  assert.equal(queue.notices.filter(event=>event.status==='pending').length,1);
  const pendingId=queue.notices.find(event=>event.status==='pending').eventId;
  await rows("UPDATE crm_connections SET expires_at=now()-interval '1 second' WHERE tenant_id=$1",[tenantId]);
  await result(dispatch(),409);
  await createPerson('Expired');
  assert.equal((await result(notices())).notices.length,11);
  await result(manage('rotate',8));
  assert.equal((await stored(pendingId)).status,'cancelled');
  assert.equal(sent.length,count+10);
 });
});

test('notice history reaches older failures across tied timestamps, new arrivals and credential changes',async t=>{
 const sent=[];
 const {owner,desktop,mobile,login,tenantId,manage,notices,retry,rows,createPerson,call}=await fixture(t,async({body})=>{
  sent.push(body);return {eventId:JSON.parse(body).eventId};
 });
 const other=await login(mobile.owner),viewer=await login(desktop.viewer);
 const {connection:{credentialId}}=await result(manage('issue',0));
 await result(manage('enableNotices',1));
 await result(manage('issue',0,other));
 const {partyId}=await createPerson('Older');
 const [{eventId}]=(await result(notices())).notices;
 await rows(`UPDATE crm_notices SET status='failed',attempts=3,next_at=NULL,version=4
  WHERE tenant_id=$1 AND event_id=$2`,[tenantId,eventId]);
 // Exercise a page boundary inside one PostgreSQL timestamp with sub-millisecond precision.
 await rows(`INSERT INTO crm_notices(tenant_id,credential_id,party_id,occurred_at,status,attempts,next_at)
  SELECT $1,$2,$3,date_trunc('second',now())+interval '1.000123 seconds','sent',1,NULL FROM generate_series(1,100)`,
  [tenantId,credentialId,partyId]);
 const expected=await rows(`SELECT event_id FROM crm_notices WHERE tenant_id=$1 AND credential_id=$2
  ORDER BY occurred_at DESC,event_id DESC`,[tenantId,credentialId]);
 const page=(cursor,headers=owner)=>call('GET',path+'/notices?cursor='+encodeURIComponent(cursor),headers);
 const first=await result(notices());
 assert.equal(first.notices.length,50);
 assert.equal(first.nextCursor,first.notices.at(-1).eventId);
 await result(page(first.nextCursor,viewer),403);
 await result(page(first.nextCursor,other),400);
 await rows(`INSERT INTO crm_notices(tenant_id,credential_id,party_id,occurred_at)
  VALUES ($1,$2,$3,now()+interval '2 seconds')`,[tenantId,credentialId,partyId]);
 const second=await result(page(first.nextCursor));
 assert.equal(second.notices.length,50);
 assert.equal(second.nextCursor,second.notices.at(-1).eventId);
 const last=await result(page(second.nextCursor));
 assert.equal(last.nextCursor,null);
 assert.deepEqual([...first.notices,...second.notices,...last.notices].map(item=>item.eventId),expected.map(row=>row.event_id));
 const [failed]=last.notices;
 assert.equal(failed.eventId,eventId);assert.equal(failed.status,'failed');
 await result(retry(eventId,failed.version,other),409);
 assert.equal((await result(retry(eventId,failed.version))).notice.status,'pending');
 await result(retry(eventId,failed.version),409);
 await result(manage('rotate',2));
 await result(page(first.nextCursor),400);
 assert.deepEqual((await result(notices())).notices,[]);
 assert.deepEqual(sent,[]);
});
