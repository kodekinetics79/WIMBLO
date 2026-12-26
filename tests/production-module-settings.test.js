import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import express from 'express';
import {createModuleService} from '../server/production/moduleService.js';
import {installModuleRoutes} from '../server/production/moduleRoutes.js';

function pool(){
 const rows=new Map();
 const session={async query(sql,values=[]){
  if(sql.includes('/*module:list*/'))return {rows:[...rows.values()].map(value=>({...value}))};
  if(sql.includes('/*module:get*/'))return {rows:rows.has(values[1])?[{...rows.get(values[1])}]:[]};
  if(sql.includes('/*module:upsert*/')){const row={tenant_id:values[0],module_key:values[1],state:values[2],config:{},version:(rows.get(values[1])?.version??0)+1};rows.set(values[1],row);return {rows:[row]};}
  return {rows:[]};
 }};
 return {withTenantSession:async(tenant,fn)=>fn(session),withTransaction:async(tenant,fn)=>fn(session)};
}

test('the module list states which lifecycle actions the server will accept',async()=>{
 const service=createModuleService({tenantPool:pool()}),tenantId=randomUUID(),input={tenantId,code:'events',reason:'Lifecycle check'};
 const actions=async code=>(await service.list(tenantId)).find(item=>item.code===code).actions;
 assert.deepEqual(await actions('events'),[],'Core is not on yet');
 const core=await service.enable({...input,code:'core',expectedVersion:0});
 assert.deepEqual(await actions('events'),['enable']);
 assert.deepEqual(await actions('core'),['suspend']);
 let row=await service.enable({...input,expectedVersion:0});
 assert.deepEqual(await actions('events'),['suspend','retire']);
 assert.deepEqual(await actions('core'),[],'Events relies on Core');
 row=await service.suspend({...input,expectedVersion:row.version});
 assert.deepEqual(await actions('events'),['enable','retire']);
 row=await service.beginRetirement({...input,expectedVersion:row.version,dependencyReview:true,exportReview:true});
 assert.deepEqual(await actions('events'),['enable','disable']);
 await service.suspend({...input,code:'core',expectedVersion:core.version});
 assert.deepEqual(await actions('events'),['disable'],'it cannot be turned back on while Core is paused');
 assert.deepEqual(await actions('core'),['enable']);
 const gated=createModuleService({tenantPool:pool(),catalog:[{code:'later',name:'Later',version:1,dependencies:[],implementation:{status:'unavailable'}}]});
 assert.deepEqual((await gated.list(tenantId))[0].actions,[]);
});

test('a dependency refusal names the blocking module in plain words',async()=>{
 const service=createModuleService({tenantPool:pool()}),tenantId=randomUUID(),reason='Dependency check';
 await assert.rejects(service.enable({tenantId,code:'events',expectedVersion:0,reason}),error=>error.detail.refusal==='Turn on CRM Core first.');
 const core=await service.enable({tenantId,code:'core',expectedVersion:0,reason});
 await service.enable({tenantId,code:'events',expectedVersion:0,reason});
 await assert.rejects(service.suspend({tenantId,code:'core',expectedVersion:core.version,reason}),error=>error.detail.refusal==='Pause or turn off Events first.');
});

test('Core is never retired or turned off, whatever its state',async()=>{
 const service=createModuleService({tenantPool:pool()}),input={tenantId:randomUUID(),code:'core',reason:'Core stays'};
 const core=await service.enable({...input,expectedVersion:0});
 for(const expectedVersion of [core.version,(await service.suspend({...input,expectedVersion:core.version})).version]){
  await assert.rejects(service.beginRetirement({...input,expectedVersion,dependencyReview:true,exportReview:true}),error=>error.detail.refusal==='CRM Core cannot be retired or turned off. You can pause it instead.');
  await assert.rejects(service.disable({...input,expectedVersion}),error=>error.detail.refusal==='CRM Core cannot be retired or turned off. You can pause it instead.');
 }
 assert.equal((await service.list(input.tenantId)).find(item=>item.code==='core').state,'suspended');
});

test('staff, viewers, helpers and unknown roles cannot call any lifecycle route',async t=>{
 let role,calls=0;
 const change=async()=>{calls++;return {};},pass=(req,res,next)=>next(),app=express();
 app.use(express.json());
 app.use((req,res,next)=>{req.productionSession={tenantId:randomUUID(),identityId:randomUUID(),membership:{role}};next();});
 installModuleRoutes(app,{moduleService:{list:async()=>[],enable:change,suspend:change,beginRetirement:change,disable:change},requireTenantSession:pass,requireCsrf:pass,requireRecentAuthentication:pass});
 app.use((error,req,res,next)=>res.status(error.status||500).json({}));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
 const post=path=>fetch(`http://127.0.0.1:${server.address().port}/api/modules/events/${path}`,{method:'POST',headers:{'Content-Type':'application/json'},body:'{"version":0,"reason":"Role check"}'});
 for(role of ['staff','viewer','helper','member',undefined])for(const path of ['enable','suspend','retire','disable'])assert.equal((await post(path)).status,403,`${role} ${path}`);
 assert.equal(calls,0);
 for(role of ['owner','admin'])assert.equal((await post('enable')).status,200);
});
