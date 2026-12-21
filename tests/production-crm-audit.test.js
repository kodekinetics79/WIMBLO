import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomBytes,randomUUID} from 'node:crypto';
import express from 'express';
import {installCrmRoutes} from '../server/production/crmRoutes.js';

const tenantId=randomUUID(),identityId=randomUUID();
const login=(role='owner')=>({
 tenantId,identityId,tenant:{tenantId,status:'active'},
 membership:{tenantId,identityId,role,status:'active'}
});
const event=id=>({
 audit_id:id,at:new Date('2026-12-18T12:34:56.000Z'),action:'access.party.created',target_type:'party',
 actor_identity_id:identityId,tenant_id:tenantId,target_id:randomUUID(),transaction_key:randomUUID(),details:{email:'private@example.test'}
});

async function fixture(t){
 const state={session:login(),recent:true,authorized:true,rows:[],reads:[],queries:[]};
 const tenantPool={async withTransaction(tenant,fn,options){
  state.reads.push({tenant,options});
  return fn({query:async(sql,values)=>{
   state.queries.push({sql,values});
   if(sql.includes('membership_role'))return {rows:state.authorized?[{allowed:true}]:[]};
   return {rows:state.rows};
  }});
 }};
 const app=express();
 installCrmRoutes(app,{crmService:{},tenantPool,auditCursorSecret:randomBytes(32).toString('hex'),
  requireTenantSession(req,res,next){if(!state.session)return res.sendStatus(401);req.productionSession=state.session;next();},
  requireRecentAuthentication(req,res,next){if(!state.recent)return res.sendStatus(403);next();},
  requireCsrf(){throw new Error('Read-only endpoint');}
 });
 app.use((error,req,res,next)=>res.status(error.status||500).json({error:'Refused'}));
 const server=app.listen(0,'127.0.0.1');t.after(()=>new Promise(resolve=>server.close(resolve)));
 await once(server,'listening');
 state.request=(query='',method='GET')=>fetch(`http://127.0.0.1:${server.address().port}/api/crm/audit${query}`,{method});
 return state;
}

test('audit requires a recent active owner or admin session, matching tenant and current database authority',async t=>{
 const f=await fixture(t);
 f.session=null;assert.equal((await f.request()).status,401);
 f.session=login();f.recent=false;assert.equal((await f.request()).status,403);f.recent=true;
 for(const role of ['staff','viewer','unknown']){f.session=login(role);assert.equal((await f.request()).status,403);}
 for(const mismatch of [{status:'suspended'},{tenantId:randomUUID()},{identityId:randomUUID()}]){
  f.session=login();Object.assign(f.session.membership,mismatch);assert.equal((await f.request()).status,403);
 }
 f.session=login();f.session.tenant.status='suspended';assert.equal((await f.request()).status,403);
 assert.equal(f.reads.length,0);
 f.session=login();f.authorized=false;assert.equal((await f.request()).status,403);
 assert.equal(f.queries.length,1);
 f.authorized=true;
 for(const role of ['owner','admin']){
  f.session=login(role);const response=await f.request();
  assert.equal(response.status,200);assert.match(response.headers.get('cache-control'),/no-store/);
  assert.deepEqual(await response.json(),{events:[],hasMore:false,nextCursor:null});
  assert.deepEqual(f.reads.at(-1),{tenant:tenantId,options:{readOnlySnapshot:true}});
  assert.equal(f.queries.at(-1).values.at(-1),26);
 }
});

test('audit accepts only bounded page controls, never tenant, identity or arbitrary selection input',async t=>{
 const f=await fixture(t);
 for(const query of ['?limit=','?limit=0','?limit=101','?limit=-1','?limit=1e1','?limit=1&limit=2','?cursor=','?cursor=bad','?cursor='+'a'.repeat(120),'?tenantId='+tenantId,'?actorRole=owner','?details=true','?offset=1']){
  assert.equal((await f.request(query)).status,400,query);
 }
 for(const method of ['POST','PATCH','DELETE'])assert.equal((await f.request('',method)).status,404);
 assert.equal(f.reads.length,0);
 assert.equal((await f.request('?limit=100')).status,200);
 assert.equal(f.queries.at(-1).values.at(-1),101);
});

test('audit selects minimal metadata, preserves bigint precision, and binds cursors to tenant and actor',async t=>{
 const f=await fixture(t);
 f.rows=[event('9007199254740993'),event('9007199254740992')];
 const response=await f.request('?limit=1');assert.equal(response.status,200);
 const {events,hasMore,nextCursor}=await response.json();
 assert.deepEqual(events,[{auditId:'9007199254740993',occurredAt:'2026-12-18T12:34:56.000Z',action:'access.party.created',targetType:'party'}]);
 assert.equal(hasMore,true);assert.ok(nextCursor);
 const {sql,values}=f.queries.at(-1);
 assert.doesNotMatch(sql,/details|actor_identity_id|target_id|transaction_key|SELECT\s+\*/i);
 assert.deepEqual(values,[tenantId,null,2]);
 f.rows=[{...f.rows[1],action:'untrusted@example.test',target_type:'private name'}];
 const page=await (await f.request('?limit=1&cursor='+nextCursor)).json();
 assert.deepEqual(f.queries.at(-1).values,[tenantId,'9007199254740993',2]);
 assert.equal(page.hasMore,false);assert.equal(page.nextCursor,null);
 assert.doesNotMatch(JSON.stringify(page),/untrusted|private name/);
 const reads=f.reads.length;
 assert.equal((await f.request('?cursor='+nextCursor.replace('9007199254740993','9007199254740992'))).status,400);
 for(const update of [{identityId:randomUUID()},{tenantId:randomUUID()}]){
  f.session=login();Object.assign(f.session,update);Object.assign(f.session.membership,update);
  f.session.tenant.tenantId=f.session.tenantId;
  assert.equal((await f.request('?cursor='+nextCursor)).status,400);
 }
 assert.equal(f.reads.length,reads);
});

test('notice setting changes remain distinct while unknown mixed-case audit values stay private',async t=>{
 const f=await fixture(t);
 f.rows=['enableNotices','disableNotices','unknownPrivateValue'].map((name,i)=>({
  ...event(String(3-i)),action:'crm.connection.'+name,target_type:'crm_connection'
 }));
 const response=await f.request();
 assert.equal(response.status,200);
 const {events}=await response.json();
 assert.deepEqual(events.map(row=>row.action),['crm.connection.enable_notices','crm.connection.disable_notices','other']);
});
