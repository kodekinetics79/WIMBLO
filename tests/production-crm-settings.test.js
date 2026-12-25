import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import express from 'express';
import {installCrmRoutes} from '../server/production/crmRoutes.js';
import {createCrmSettingsService} from '../server/production/crmSettingsService.js';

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
  assert.deepEqual(await response.json(),{settings:{version:2,brandingName:'North office',locale:'en-US',defaultCurrency:'CAD',displayTimezone:'America/Toronto',organizationType:'charity',wording:{}}});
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

// A minimal stateful store behind the real service: enough to see what a save writes and audits.
function service(config={}){
 const state={version:3,config:{...config},audit:[],events:[],writes:[]};
 const tenantPool={async withTransaction(tenant,fn){return fn({query:async(sql,values)=>{
  if(sql.includes('settings:lifecycle'))return {rows:[]};
  if(sql.includes('wimblo_crm_schedule_role'))return {rows:[{role:'owner'}]};
  if(sql.includes('settings:current')){const c=state.config;return {rows:[{version:state.version,name:'North office',
   branding_name:c.brandingName,locale:c.locale,default_currency:c.defaultCurrency,display_timezone:c.displayTimezone,
   organization_type:c.organizationType,wording:c.wording}]};}
  if(sql.includes('settings:update')){const patch=JSON.parse(values[2]);state.writes.push(patch);Object.assign(state.config,patch);return {rows:[{version:++state.version}]};}
  state.events.push(JSON.parse(values[3]));return {rows:[]};
 }});}};
 const api=createCrmSettingsService({tenantPool,auditService:{async recordInTransaction(db,entry){state.audit.push(entry.details);}}});
 const session={tenantId,identityId,tenant:{tenantId,status:'active'},membership:{tenantId,identityId,role:'owner',status:'active'}};
 return {state,read:()=>api.read(session),update:input=>api.update(session,input)};
}
const base={brandingName:'North office',locale:'en-CA',defaultCurrency:'CAD',displayTimezone:'America/Toronto'};
const gift={singular:'Pledged item',plural:'Pledged items'};

test('a workspace with neither value reads as a charity with preset wording',async()=>{
 const s=service();
 const settings=await s.read();
 assert.equal(settings.organizationType,'charity');assert.deepEqual(settings.wording,{});
});

test('type and wording save trimmed, with changed keys and version audited but never the words',async()=>{
 const s=service(base);
 const saved=await s.update({...base,expectedVersion:3,organizationType:'association',wording:{gift:{singular:'  Levy ',plural:'Levies'}}});
 assert.equal(saved.organizationType,'association');
 assert.deepEqual(saved.wording,{gift:{singular:'Levy',plural:'Levies'}});
 assert.equal(saved.version,4);
 assert.deepEqual(s.state.audit,[{changedKeys:['organizationType','wording'],version:4}]);
 assert.deepEqual(s.state.events,s.state.audit);
 assert.doesNotMatch(JSON.stringify([s.state.audit,s.state.events]),/Lev/);
});

test('an older client that omits type and wording keeps the saved values',async()=>{
 const s=service({...base,organizationType:'small_business',wording:{gift}});
 const saved=await s.update({...base,brandingName:'South office',expectedVersion:3});
 assert.equal(saved.organizationType,'small_business');assert.deepEqual(saved.wording,{gift});
 assert.deepEqual(s.state.writes,[{...base,brandingName:'South office'}]);
 assert.deepEqual(s.state.audit,[{changedKeys:['brandingName'],version:4}]);
});

test('saving the same wording in a different key order changes nothing; empty wording resets it',async()=>{
 const s=service({...base,wording:{gift}});
 assert.equal((await s.update({...base,expectedVersion:3,organizationType:'charity',wording:{gift:{plural:gift.plural,singular:gift.singular}}})).version,3);
 assert.deepEqual(s.state.writes,[]);
 assert.deepEqual((await s.update({...base,expectedVersion:3,wording:{}})).wording,{});
});

test('unknown types, unknown term keys, half terms and bad words are refused before any query',async()=>{
 const f=service(base);
 for(const change of [{organizationType:'hospital'},{organizationType:null},{wording:null},{wording:{receipt:gift}},{wording:{gift:{singular:'Levy'}}},
  {wording:{gift:{...gift,dual:'Both'}}},{wording:{gift:{singular:'   ',plural:'Levies'}}},{wording:{gift:{singular:'a'.repeat(41),plural:'Levies'}}},
  {wording:{gift:{singular:'Le\nvy',plural:'Levies'}}},{wording:{gift:{singular:'Le\u200bvy',plural:'Levies'}}},{wording:{gift:{singular:'\u3164',plural:'Levies'}}},
  {wording:{gift:{singular:'Levy',plural:'Le\u202evies'}}},{wording:{gift:{singular:'Le\u2028vy',plural:'Levies'}}},{wording:{gift:{singular:'Le\ud800vy',plural:'Levies'}}},{wording:{gift:{singular:'Le\u0085vy',plural:'Levies'}}},{wording:[]}]){
  await assert.rejects(f.update({...base,expectedVersion:3,...change}),{status:400},JSON.stringify(change));
 }
 assert.deepEqual(f.state.writes,[]);
 await assert.doesNotReject(f.update({...base,expectedVersion:3,wording:{gift:{singular:'a'.repeat(40),plural:'b'}}}));
});

test('forty characters are counted by code point and joiners inside a word are kept',async()=>{
 const wording={gift:{singular:'\u{20000}'.repeat(40),plural:'\u0645\u06cc\u200c\u0634\u0648\u062f'}};
 assert.deepEqual((await service(base).update({...base,expectedVersion:3,wording})).wording,wording);
});

const stored={organizationType:'hospital',wording:{gift:{singular:'Levy',plural:'Levies'},case:{singular:'Matter'},member:{singular:'Mem\u200bber',plural:'Members'},
 volunteer:'Helper',household:{singular:'Household',plural:'Households'}}};
test('an unusable stored type or term is read as the preset, one by one, instead of failing the page',async()=>{
 const settings=await service({...base,...stored}).read();
 assert.equal(settings.organizationType,'charity');assert.deepEqual(settings.wording,{gift:stored.wording.gift});
 for(const wording of ['words',7,[],null])assert.deepEqual((await service({...base,organizationType:'association',wording}).read()).wording,{});
});

test('an unrelated save leaves unusable stored values alone, and changing the setting replaces them',async()=>{
 const s=service({...base,...stored});
 const saved=await s.update({...base,brandingName:'South office',organizationType:'charity',wording:{gift:stored.wording.gift},expectedVersion:3});
 assert.deepEqual(saved.wording,{gift:stored.wording.gift});assert.equal(saved.organizationType,'charity');
 assert.equal(s.state.config.brandingName,'South office');
 assert.equal(s.state.config.organizationType,stored.organizationType);
 assert.deepEqual(s.state.config.wording,stored.wording);
 const changed={singular:'Present',plural:'Presents'};
 await s.update({...base,brandingName:'South office',organizationType:'association',wording:{gift:changed},expectedVersion:4});
 assert.equal(s.state.config.organizationType,'association');
 assert.deepEqual(s.state.config.wording,{household:stored.wording.household,gift:changed});
});

test('the four older stored fields stay strict',async()=>{
 await assert.rejects(service({...base,displayTimezone:'No/Such_City'}).read(),error=>/review/.test(error.message));
});

test('a stale version still conflicts when only the wording changes',async()=>{
 await assert.rejects(service(base).update({...base,expectedVersion:2,wording:{gift}}),{status:409});
});
