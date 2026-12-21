import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import express from 'express';
import {createCrmNoticeService} from '../server/production/crmNoticeService.js';
import {installCrmNoticeRoutes} from '../server/production/crmNoticeRoutes.js';

const tenantId=randomUUID(),identityId=randomUUID(),credentialId=randomUUID(),eventId=randomUUID(),partyId=randomUUID();
const secret='local notice signature test key π'.repeat(2),start=Date.parse('2026-10-07T11:12:13.456Z');
const owner=()=>({tenantId,identityId,identity:{identityId,status:'active'},tenant:{tenantId,status:'active'},
 membershipVersion:3,membership:{tenantId,identityId,role:'owner',status:'active',version:3},
 mfaVerifiedAt:new Date(start).toISOString(),recentAuthenticatedAt:new Date(start).toISOString()});
const row=()=>({event_id:eventId,party_id:partyId,credential_id:credentialId,occurred_at:new Date(start),
 status:'pending',attempts:0,next_at:new Date(start),version:1});
function fixture(receiver=async({body})=>({eventId:JSON.parse(body).eventId})){
 const state={time:start,role:'owner',core:true,connection:{credential_id:credentialId,enabled:true,
  notices_enabled:true,expires_at:new Date(start+86400000)},rows:[row()],audit:[],sent:[],queries:[]};
 const db={query:async(sql,args=[])=>{
  state.queries.push(sql);
  if(sql.includes('wimblo_crm_customization_role')){
   assert.deepEqual(args,[identityId]);return {rows:[{role:state.core?state.role:null}]};
  }
  if(sql.includes('wimblo_crm_connection_enabled'))return {rows:[{enabled:state.core}]};
  assert.equal(args[0],tenantId);
  if(sql.includes('FROM public.crm_connections')){
   state.time+=state.lockDelay??0;assert.match(sql,/FOR (UPDATE|SHARE)/);return {rows:state.connection?[state.connection]:[]};
  }
  assert.equal(args[1],state.connection.credential_id);
  const current=state.rows.filter(n=>n.credential_id===args[1]);
  if(sql.includes('notice:history')){
   assert.match(sql,/ORDER BY occurred_at DESC,event_id DESC LIMIT 51/);return {rows:current.slice(0,51)};
  }
  if(sql.includes('notice:due')){
   assert.match(sql,/ORDER BY next_at,occurred_at,event_id LIMIT 10 FOR UPDATE/);
   return {rows:current.filter(n=>n.status==='pending'&&n.next_at<=new Date(args[2])).slice(0,10)};
  }
  const item=current.find(n=>n.event_id===args[2]&&n.version===args[3]);
  if(sql.includes('notice:retry')){
   if(item?.status!=='failed')return {rows:[]};
   Object.assign(item,{status:'pending',attempts:0,next_at:new Date(args[4]),version:item.version+1});
  }else if(sql.includes('notice:result')){
   assert.equal(item.status,'pending');
   Object.assign(item,{status:args[4],attempts:item.attempts+1,next_at:args[5]&&new Date(args[5]),version:item.version+1});
  }else assert.fail(sql);
  return {rows:[item]};
 }};
 const service=createCrmNoticeService({tenantPool:{withTransaction:async(id,run)=>{assert.equal(id,tenantId);return run(db);}},
  clock:()=>new Date(state.time),secret,receiver:receiver&&((message)=>{state.sent.push(message);return receiver(message);}),
  auditService:{assertActor:async(tx,tenant,actor)=>{assert.equal(tx,db);assert.equal(tenant,tenantId);assert.equal(actor,identityId);},
   recordInTransaction:async(tx,event)=>{assert.equal(tx,db);assert.equal(event.actorIdentityId,identityId);state.audit.push(event);}}});
 return {state,service};
}

test('owner delivers signed IDs only in bounded batches, worker continues without replaying sent notices',async()=>{
 const {service,state}=fixture();
 state.rows.push(...Array.from({length:11},()=>({...row(),event_id:randomUUID()})),{...row(),credential_id:randomUUID()});
 assert.deepEqual(await service.dispatch(owner()),{processed:10});
 const body=JSON.stringify({tenantId,credentialId,eventId,partyId}),timestamp=String(Math.floor(start/1000));
 assert.deepEqual(state.sent[0],{body,timestamp,signature:createHmac('sha256',secret).update(timestamp+'.'+body).digest('hex')});
 assert.match(state.queries.find(s=>s.includes('FROM public.crm_connections')),/FOR UPDATE/);
 assert.equal(state.audit.length,1);
 assert.deepEqual(await service.dispatchDue(tenantId),{processed:2});
 assert.deepEqual(await service.dispatchDue(tenantId),{processed:0});
 assert.equal(state.sent.length,12);
 assert.equal(state.rows[0].status,'sent');assert.equal(state.rows[0].next_at,null);
 assert.equal(state.rows.at(-1).status,'pending');
});

test('wrong acknowledgement and receiver exception back off twice, terminal retry reuses the ID and checks version',async()=>{
 let attempt=0;
 const {service,state}=fixture(async()=>{
  if(++attempt===1)return {eventId:randomUUID()};
  if(attempt<=3)throw Error('sensitive receiver detail');
  return {eventId};
 });
 for(const delay of [60_000,300_000]){
  assert.deepEqual(await service.dispatchDue(tenantId),{processed:1});
  assert.equal(+state.rows[0].next_at,state.time+delay);
  assert.deepEqual(await service.dispatchDue(tenantId),{processed:0});
  state.time+=delay;
 }
 await service.dispatchDue(tenantId);
 const failed=state.rows[0];
 assert.equal(failed.status,'failed');assert.equal(failed.next_at,null);assert.equal(failed.attempts,3);
 await assert.rejects(service.retry(owner(),eventId,{expectedVersion:3}),{status:409});
 const {notice}=await service.retry(owner(),eventId,{expectedVersion:4});
 assert.equal(notice.version,5);assert.equal(notice.attempts,0);assert.equal(notice.status,'pending');assert.equal(notice.eventId,eventId);
 await assert.rejects(service.retry(owner(),eventId,{expectedVersion:5}),{status:409});
 await service.dispatchDue(tenantId);assert.equal(failed.status,'sent');
 assert.equal(state.audit.length,1);assert.doesNotMatch(JSON.stringify(state.audit),/sensitive receiver detail/);
});

test('history is credential scoped and bounded, including when delivery is disabled',async()=>{
 const {service,state}=fixture(null);
 state.rows.push(...Array.from({length:55},row));
 const {notices,nextCursor}=await service.list(owner());
 assert.equal(nextCursor,eventId);
 assert.equal(notices.length,50);
 assert.deepEqual(notices[0],{eventId,partyId,occurredAt:new Date(start).toISOString(),status:'pending',
  attempts:0,version:1,nextAt:new Date(start).toISOString()});
 await assert.rejects(service.dispatch(owner()),{status:503});
 assert.deepEqual(await service.dispatchDue(tenantId),{processed:0});
 state.connection.credential_id=randomUUID();
 assert.deepEqual(await service.list(owner()),{notices:[],nextCursor:null});
 state.connection=null;assert.deepEqual(await service.list(owner()),{notices:[],nextCursor:null});
});

test('worker skips disabled, expired and rotated credentials and stops if credential expires during batch',async()=>{
 for(const changes of [{enabled:false},{notices_enabled:false},{expires_at:new Date(start)},{credential_id:randomUUID()}]){
  const {service,state}=fixture();Object.assign(state.connection,changes);
  assert.deepEqual(await service.dispatchDue(tenantId),{processed:0});assert.equal(state.sent.length,0);
 }
 const {service,state}=fixture(async()=>{state.time+=86400000;return {eventId};});
 state.rows.push({...row(),event_id:randomUUID()});
 assert.deepEqual(await service.dispatchDue(tenantId),{processed:1});
 assert.equal(state.sent.length,1);
});

test('owner, fresh MFA, membership binding and live Core are required before any notice access',async()=>{
 const {service,state}=fixture();
 for(const change of [{identityId:randomUUID()},{membershipVersion:1},{mfaVerifiedAt:null},
   {mfaVerifiedAt:new Date(start-900001).toISOString()},{mfaVerifiedAt:new Date(start+1).toISOString()},
   {membership:{...owner().membership,role:'admin'}}]){
  await assert.rejects(service.list({...owner(),...change}),{status:403});
 }
 assert.equal(state.queries.length,0);
 state.role='admin';await assert.rejects(service.dispatch(owner()),{status:403});
 state.core=false;
 await assert.rejects(service.retry(owner(),eventId,{expectedVersion:1}),{status:403});
 assert.deepEqual(await service.dispatchDue(tenantId),{processed:0});
 assert.equal(state.sent.length,0);
});

test('notice routes bind session, enforce recent authentication, CSRF on writes, strict bodies and query rejection',async t=>{
 const app=express(),calls=[],session=owner(),base='/api/crm/connection/notices';
 app.use(express.json());
 const method=name=>async(...args)=>{assert.equal(args[0],session);calls.push([name,...args.slice(1)]);return {};};
 installCrmNoticeRoutes(app,{noticeService:{list:method('list'),dispatch:method('dispatch'),retry:method('retry')},
  requireTenantSession:(req,res,next)=>{req.productionSession=session;next();},
  requireCsrf:(req,res,next)=>req.headers.csrf?next():res.sendStatus(403),
  requireRecentAuthentication:(req,res,next)=>req.headers.fresh?next():res.sendStatus(403)});
 app.use((err,req,res,next)=>res.sendStatus(err.status||500));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());
 const request=async(suffix,body,headers={fresh:'1',csrf:'1'})=>fetch('http://127.0.0.1:'+server.address().port+base+suffix,{
  method:body===undefined?'GET':'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify(body)});
 assert.equal((await request('',undefined,{})).status,403);
 assert.equal((await request('',undefined,{fresh:'1'})).status,200);
 assert.equal((await request('?limit=5')).status,400);
 assert.equal((await request('?cursor='+eventId)).status,200);
 for(const query of ['?cursor=bad','?cursor='+eventId+'&cursor='+eventId,'?cursor='+eventId+'&tenantId='+tenantId]){
  assert.equal((await request(query)).status,400);
 }
 assert.equal((await request('/dispatch?cursor='+eventId,{})).status,400);
 assert.equal((await request('/'+eventId+'/retry?cursor='+eventId,{expectedVersion:2})).status,400);
 assert.equal((await request('/dispatch',{},{fresh:'1'})).status,403);
 assert.equal((await request('/dispatch',{url:'irrelevant'})).status,400);
 assert.equal((await request('/dispatch',{})).status,200);
 assert.equal((await request('/bad/retry',{expectedVersion:2})).status,400);
 assert.equal((await request('/'+eventId+'/retry',{expectedVersion:2,eventId})).status,400);
 assert.equal((await request('/'+eventId+'/retry',{expectedVersion:2})).status,200);
 session.membership.role='admin';assert.equal((await request('')).status,403);
 assert.deepEqual(calls,[['list',{}],['list',{cursor:eventId}],['dispatch'],['retry',eventId,{expectedVersion:2}]]);
});

test('delivery requires a configured signer and rejects expired MFA after waiting for a lock',async()=>{
 const tenantPool={withTransaction:()=>assert.fail('Invalid receiver must not run')};
 for(const receiver of [()=>{},'external recipient']){
  assert.throws(()=>createCrmNoticeService({tenantPool,secret:'short',receiver}),TypeError);
 }
 const {service,state}=fixture();
 state.lockDelay=900_001;
 await assert.rejects(service.dispatch(owner()),{status:403});
 assert.equal(state.sent.length,0);
});

test('timed out acknowledgement is counted once and cannot mark a pending notice sent',async()=>{
 let resolve;
 const {service,state}=fixture(()=>new Promise(done=>{resolve=done;}));
 assert.deepEqual(await service.dispatchDue(tenantId),{processed:1});
 resolve({eventId});
 await Promise.resolve();
 assert.equal(state.rows[0].attempts,1);
 assert.equal(state.rows[0].status,'pending');
});
