import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import express from 'express';
import {createVolunteerQualificationService,installVolunteerQualificationRoutes} from '../server/production/volunteerQualifications.js';

const tenantId=randomUUID(),identityId=randomUUID(),partyId=randomUUID(),typeId=randomUUID(),opportunityId=randomUUID();
const session=role=>({tenantId,identityId,membership:{role,status:'active'},tenant:{status:'active'}});

function fixture(role='staff'){
 const state={role,rows:{},inserts:[],audits:[],prior:null};
 const db={async query(sql,args=[]){
  if(sql.includes('wimblo_crm_write_gate()')||sql.includes('pg_advisory_xact_lock'))return {rows:[]};
  assert.equal(args[0],tenantId);
  if(sql.includes('/*party:unmerged*/'))return {rows:state.merged?[{survivor_id:randomUUID()}]:[]};
  if(sql.includes('/*volunteer:actor*/'))return {rows:[{role:state.role}]};
  const op=sql.match(/\/\*vq:([a-z-]+)\*\//)?.[1];
  assert.ok(op,sql);
  if(op==='request')return {rows:state.prior?[state.prior]:[]};
  if(op.startsWith('add-')){state.inserts.push({op,args});return {rowCount:1,rows:[]};}
  return {rows:state.rows[op]??[]};
 }};
 const service=createVolunteerQualificationService({
  tenantPool:{async withTransaction(id,fn){assert.equal(id,tenantId);return fn(db);}},
  moduleService:{async authorize(){return {allowed:true};}},
  auditService:{async assertActor(){},async recordInTransaction(_,audit){state.audits.push(audit);}},
  clock:()=>new Date('2027-01-10T12:00:00Z')
 });
 return {state,service,auth:session(role)};
}
const verify={requestId:randomUUID(),typeId,validFrom:'2027-01-01',expiresOn:'2027-12-31'};

test('viewers and helpers see no qualification records and only administrators set types and requirements',async()=>{
 for(const role of ['viewer','helper']){
  const {service,auth}=fixture(role);
  for(const read of [()=>service.applications({auth,query:{}}),()=>service.types({auth}),
    ()=>service.qualifications({auth,partyId}),()=>service.requirements({auth,opportunityId})])
   await assert.rejects(async()=>read(),{code:'PERSISTENCE_TENANT_ISOLATION'});
  await assert.rejects(async()=>service.submit({auth,body:{requestId:randomUUID(),partyId}}),{code:'PERSISTENCE_TENANT_ISOLATION'});
 }
 const {service,auth,state}=fixture('staff');
 await assert.rejects(async()=>service.createType({auth,body:{requestId:randomUUID(),name:'First aid'}}),{code:'PERSISTENCE_TENANT_ISOLATION'});
 await assert.rejects(async()=>service.updateType({auth,typeId,body:{requestId:randomUUID(),expectedVersion:1,name:'First aid',active:false}}),{code:'PERSISTENCE_TENANT_ISOLATION'});
 await assert.rejects(async()=>service.setRequirement({auth,opportunityId,typeId,body:{requestId:randomUUID(),expectedVersion:0,required:true}}),{code:'PERSISTENCE_TENANT_ISOLATION'});
 assert.deepEqual(state.inserts,[]);
});

test('dates, reasons and IDs are checked before anything is read',async()=>{
 const {service,auth,state}=fixture('owner');
 for(const call of [
  ()=>service.verify({auth,partyId,body:{...verify,expiresOn:'2026-12-31'}}),
  ()=>service.verify({auth,partyId,body:{...verify,validFrom:'2027-02-30'}}),
  ()=>service.verify({auth,partyId:'nope',body:verify}),
  ()=>service.verify({auth,partyId,body:{...verify,birthDate:'2000-01-01'}}),
  ()=>service.decline({auth,applicationId:randomUUID(),body:{requestId:randomUUID(),expectedVersion:1}}),
  ()=>service.revoke({auth,qualificationId:randomUUID(),body:{requestId:randomUUID(),expectedVersion:1,reason:' '}})
 ])await assert.rejects(async()=>call(),{code:'PERSISTENCE_INVALID'});
 assert.deepEqual(state.inserts,[]);
});

test('a verified qualification stores only the type, dates and actor, and is audited without them',async()=>{
 const {service,auth,state}=fixture();
 state.rows={person:[{eligible:true}],'type':[{version:2,active:true,name:'First aid'}],held:[]};
 const result=await service.verify({auth,partyId,body:verify});
 assert.deepEqual([result.partyId,result.version,result.replayed],[partyId,1,false]);
 const [{op,args}]=state.inserts;
 assert.equal(op,'add-qualification');
 for(const value of [typeId,2,partyId,'verify','2027-01-01','2027-12-31',identityId])assert.ok(args.includes(value),String(value));
 assert.equal(state.audits[0].action,'volunteer.qualification.verify');
 assert.doesNotMatch(JSON.stringify(state.audits[0].details),/2027/);
});

test('a repeated request replays, and a request ID cannot be reused for something else',async()=>{
 const {service,auth,state}=fixture();
 state.rows={person:[{eligible:true}],'type':[{version:1,active:true}],held:[]};
 await service.verify({auth,partyId,body:verify});
 const [{args}]=state.inserts,hash=args.find(value=>/^[0-9a-f]{64}$/.test(value)),id=args[1];
 state.prior={actor_identity_id:identityId,request_sha256:hash,id,version:1};
 const again=await service.verify({auth,partyId,body:verify});
 assert.deepEqual([again.qualificationId,again.replayed,state.inserts.length],[id,true,1]);
 await assert.rejects(service.verify({auth,partyId,body:{...verify,expiresOn:null}}),{code:'PERSISTENCE_CONFLICT'});
});

test('inactive or merged people, repeats, stale versions and unavailable types are refused',async()=>{
 const refused=async(rows,call,code='PERSISTENCE_CONFLICT',more={})=>{
  const {service,auth,state}=fixture('admin');
  Object.assign(state,{rows,...more});
  await assert.rejects(async()=>call(service,auth),{code});
  assert.deepEqual(state.inserts,[]);
 };
 const add=(service,auth)=>service.verify({auth,partyId,body:verify});
 const type=[{version:1,active:true}],person=[{eligible:true}];
 await refused({person:[{eligible:false}],type},add);
 await refused({person,type},add,'PERSISTENCE_CONFLICT',{merged:true});
 await refused({person,type,held:[{}]},add);
 await refused({person,type:[{version:1,active:false}]},add);
 await refused({person},add,'PERSISTENCE_NOT_FOUND');
 await refused({person,pending:[{}]},(s,auth)=>s.submit({auth,body:{requestId:randomUUID(),partyId}}));
 await refused({application:[{version:2,action:'approve',party_id:partyId}]},
  (s,auth)=>s.approve({auth,applicationId:randomUUID(),body:{requestId:randomUUID(),expectedVersion:1}}));
 await refused({latest:[{version:3,action:'revoke',party_id:partyId,type_id:typeId}],type},
  (s,auth)=>s.renew({auth,qualificationId:randomUUID(),body:{requestId:randomUUID(),expectedVersion:2,validFrom:'2027-01-01',expiresOn:null}}));
 await refused({'type-required':[{}],type},
  (s,auth)=>s.updateType({auth,typeId,body:{requestId:randomUUID(),expectedVersion:1,name:'First aid',active:false}}));
 await refused({requirement:[{version:2}],type,opportunity:[{}]},
  (s,auth)=>s.setRequirement({auth,opportunityId,typeId,body:{requestId:randomUUID(),expectedVersion:1,required:false}}));
});

test('each qualification reports whether it is current, upcoming, expiring, expired or revoked in workspace dates',async()=>{
 const {service,auth,state}=fixture();
 const row=(valid_from,expires_on,action='verify')=>({qualification_id:randomUUID(),type_id:typeId,name:'First aid',version:1,action,valid_from,expires_on});
 state.rows={'person-name':[{display_name:'Lee King'}],today:[{today:'2027-01-10'}],qualifications:[
  row('2027-01-01',null),row('2027-01-01','2027-01-10'),row('2027-01-01','2027-02-09'),row('2027-01-01','2027-02-10'),
  row('2027-01-11',null),row('2026-01-01','2027-01-09'),row('2027-01-01',null,'revoke')]};
 const {items,displayName}=await service.qualifications({auth,partyId});
 assert.equal(displayName,'Lee King');
 assert.deepEqual(items.map(item=>[item.state,item.daysLeft]),
  [['valid',null],['valid',0],['valid',30],['valid',31],['upcoming',null],['expired',null],['revoked',null]]);
 state.rows={};
 await assert.rejects(service.qualifications({auth,partyId}),{code:'PERSISTENCE_NOT_FOUND'});
});

test('routes require session, module access and, for writes, CSRF and a recent sign-in',async t=>{
 const app=express(),calls=[],guards=[];
 const service=Object.fromEntries(['applications','submit','approve','decline','types','createType','updateType',
  'qualifications','verify','renew','revoke','requirements','setRequirement'].map(name=>[name,async input=>{calls.push({name,input});return {replayed:false};}]));
 const guard=name=>(req,res,next)=>{guards.push(name);req.productionSession={};next();};
 app.use(express.json());
 installVolunteerQualificationRoutes(app,{service,requireTenantSession:guard('session'),requireCsrf:guard('csrf'),
  requireRecentAuthentication:guard('recent'),requireModule:(key,action)=>guard(key+'-'+action)});
 app.use((error,req,res,next)=>res.sendStatus(error.status||500));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 const request=async(method,path)=>{
  guards.length=0;
  const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/volunteer'+path,
   {method,headers:{'content-type':'application/json'},body:method==='GET'?undefined:'{}'});
  await response.text();return [response.status,calls.at(-1)?.name,[...guards]];
 };
 const read=['session','volunteer-read'],write=['session','csrf','recent','volunteer-write'],id=randomUUID();
 for(const [method,path,name,status,expected] of [
  ['GET','/applications?state=pending','applications',200,read],['POST','/applications','submit',201,write],
  ['POST',`/applications/${id}/approve`,'approve',200,write],['POST',`/applications/${id}/decline`,'decline',200,write],
  ['GET','/qualification-types','types',200,read],['POST','/qualification-types','createType',201,write],
  ['PUT',`/qualification-types/${id}`,'updateType',200,write],
  ['GET',`/people/${id}/qualifications`,'qualifications',200,read],['POST',`/people/${id}/qualifications`,'verify',201,write],
  ['POST',`/qualifications/${id}/renew`,'renew',200,write],['POST',`/qualifications/${id}/revoke`,'revoke',200,write],
  ['GET',`/opportunities/${id}/requirements`,'requirements',200,read],
  ['PUT',`/opportunities/${id}/requirements/${id}`,'setRequirement',200,write]
 ])assert.deepEqual(await request(method,path),[status,name,expected],method+' '+path);
});
