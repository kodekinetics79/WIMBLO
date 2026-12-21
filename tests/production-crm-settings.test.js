import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import express from 'express';
import {installCrmRoutes} from '../server/production/crmRoutes.js';

const tenantId=randomUUID(),identityId=randomUUID();
const settings={expectedVersion:1,brandingName:'North office',locale:'en-CA',defaultCurrency:'CAD',displayTimezone:'America/Toronto'};
async function fixture(t){
 const state={role:'owner',loggedIn:true,recent:true,csrf:true,calls:0};
 const app=express();app.use(express.json());
 const tenantPool={async withTransaction(tenant,fn,options){
  state.calls++;assert.equal(tenant,tenantId);
  return fn({query:async()=>{
   assert.equal(options?.readOnlySnapshot,true);
   return {rows:[{version:2,name:'North office',branding_name:null,locale:null,default_currency:'CAD',display_timezone:'America/Toronto',privateKey:'never return'}]};
  }});
 }};
 installCrmRoutes(app,{crmService:{},tenantPool,
  requireTenantSession(req,res,next){
   if(!state.loggedIn)return res.sendStatus(401);
   req.productionSession={tenantId,identityId,tenant:{tenantId,status:'active'},membership:{tenantId,identityId,role:state.role,status:'active'}};
   next();
  },
  requireRecentAuthentication(req,res,next){if(!state.recent)return res.sendStatus(403);next();},
  requireCsrf(req,res,next){if(!state.csrf)return res.sendStatus(403);next();}
 });
 app.use((err,req,res,next)=>res.status(err.status||500).json({error:'Refused'}));
 const server=app.listen(0,'127.0.0.1');t.after(()=>new Promise(resolve=>server.close(resolve)));
 await once(server,'listening');
 state.request=(body,query='')=>fetch(`http://127.0.0.1:${server.address().port}/api/crm/settings${query}`,
  body===undefined?{}:{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
 return state;
}

test('Core readers get only the effective settings, without requiring fresh authentication or CSRF',async t=>{
 const f=await fixture(t);f.recent=false;f.csrf=false;
 for(const role of ['viewer','staff','owner','admin']){
  f.role=role;
  const response=await f.request();
  assert.equal(response.status,200);
  assert.match(response.headers.get('cache-control'),/no-store/);
  assert.deepEqual(await response.json(),{settings:{version:2,brandingName:'North office',locale:'en-US',defaultCurrency:'CAD',displayTimezone:'America/Toronto'}});
 }
 assert.equal(f.calls,4);
});

test('settings writes require tenant session, owner/admin, recent sign-in and CSRF before any query',async t=>{
 const f=await fixture(t);f.loggedIn=false;
 assert.equal((await f.request()).status,401);
 assert.equal((await f.request(settings)).status,401);f.loggedIn=true;
 for(const role of ['staff','viewer','unknown']){
  f.role=role;assert.equal((await f.request(settings)).status,403);
 }
 assert.equal((await f.request()).status,403);
 for(const role of ['owner','admin']){
  f.role=role;f.csrf=false;assert.equal((await f.request(settings)).status,403);
  f.csrf=true;f.recent=false;assert.equal((await f.request(settings)).status,403);f.recent=true;
 }
 assert.equal(f.calls,0);
});

test('workspace settings validation refuses unknown fields, bad locale/timezone and arbitrary config before acquisition',async t=>{
 const f=await fixture(t);
 for(const change of [{config:{}},{tenantId},{actorIdentityId:identityId},{expectedVersion:0},{expectedVersion:'1'},{expectedVersion:1.5},
   {brandingName:'  '},{brandingName:'a'.repeat(201)},{brandingName:'a\nb'},{displayTimezone:'+01:00'},{displayTimezone:'No/Such_City'},
   {locale:'not a language'},{locale:'xx-YY'},{defaultCurrency:'A99'},{defaultCurrency:'USD$'},{locale:undefined}]){
  const response=await f.request({...settings,...change});
  assert.equal(response.status,400,JSON.stringify(change));
 }
 for(const input of [undefined,settings])assert.equal((await f.request(input,'?tenantId='+tenantId)).status,400);
 assert.equal(f.calls,0);
});
