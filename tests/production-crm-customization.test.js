import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import test from 'node:test';
import express from 'express';
import {createCrmCustomizationService,normalizeLabels} from '../server/production/crmCustomizationService.js';
import {installCrmCustomizationRoutes} from '../server/production/crmCustomizationRoutes.js';

function fixture(){
 const tenantId=randomUUID(),partyId=randomUUID(),actorIdentityId=randomUUID();
 const input={tenantId,actorIdentityId,actorRole:'admin',auditSession:{identityId:actorIdentityId,tenantId}};
 const f={input,partyId,role:'admin',active:true,status:'active',definitions:[],audit:[],writes:0};
 const db={query:async(sql,args)=>{
  if(sql.includes('customization:role'))return {rows:[{role:f.role}]};
  assert.equal(args[0],tenantId);
  if(sql.includes('customization:fields'))return {rows:f.definitions};
  if(sql.includes('customization:field-create')){
   const [,field_id,label,field_type,owner_identity_id]=args;
   const row={field_id,label,field_type,owner_identity_id,version:1};
   f.definitions.push(row);return {rows:[row]};
  }
  if(sql.includes('customization:party'))return {rows:args[1]===partyId?[{party_id:partyId,status:f.status}]:[]};
  if(sql.includes('customization:profile-read'))return {rows:f.row?[f.row]:[]};
  if(sql.includes('customization:profile-save')){
   const [,party_id,json,tags,lists,updated_by_identity_id]=args;
   f.writes++;
   f.row={party_id,field_values:JSON.parse(json),tags,lists,updated_by_identity_id,version:f.writes};
   return {rows:[f.row]};
  }
  assert.fail(sql);
 }};
 const tenantPool={withTransaction:async(id,fn)=>{assert.equal(id,tenantId);return fn(db);}};
 const auditService={assertActor:async(_,id,actor,session)=>{assert.equal(actor,actorIdentityId);assert.equal(session,input.auditSession);},
  recordInTransaction:async(connection,event)=>{assert.equal(connection,db);f.audit.push(event);}};
 const moduleService={authorize:async({code},session)=>{assert.equal(code,'core');assert.equal(session,db);return {allowed:f.active};}};
 f.service=createCrmCustomizationService({tenantPool,moduleService,auditService});
 f.field=async(label,fieldType)=>(await f.service.createField({...input,label,fieldType})).field;
 f.save=(patch={})=>f.service.saveProfile({...input,partyId,expectedVersion:0,fieldValues:{},tags:[],lists:[],...patch});
 return f;
}

test('custom profile retains typed values, order and version while auditing only counts and identifiers',async()=>{
 const f=fixture(),{input,partyId,service}=f;
 const ids={};
 for(const fieldType of ['text','number','date','boolean']){
  const field=await f.field(' '+fieldType+' ',fieldType);
  assert.deepEqual(field,{fieldId:field.fieldId,fieldType,label:fieldType,version:1});
  ids[fieldType]=field.fieldId;
 }
 assert.equal((await service.listFields(input)).fields.length,4);
 assert.deepEqual((await service.getProfile({...input,partyId})).profile,{partyId,version:0,fieldValues:{},tags:[],lists:[]});
 const fieldValues={[ids.text]:'Private value',[ids.number]:0,[ids.date]:'2024-02-29',[ids.boolean]:false};
 input.actorRole=f.role='staff';
 const saved=await f.save({fieldValues,tags:[' North ','East'],lists:[' Mailing ']});
 assert.deepEqual(saved.profile,{partyId,version:1,fieldValues,tags:['North','East'],lists:['Mailing']});
 assert.deepEqual(await service.getProfile({...input,partyId}),saved);
 await assert.rejects(()=>f.save(),{status:409});
 const cleared=await f.save({expectedVersion:1});
 assert.deepEqual(cleared.profile,{partyId,version:2,fieldValues:{},tags:[],lists:[]});
 assert.equal(f.audit.length,6);assert.equal(f.audit[0].action,'crm.field.created');
 assert.equal(f.audit[4].action,'crm.profile.updated');
 assert.doesNotMatch(JSON.stringify(f.audit),/Private value|North|Mailing/);
});

test('customization rejects unauthorized, stale, foreign and merged writes without side effects',async()=>{
 const f=fixture(),{service,input}=f;
 await assert.rejects(()=>f.save({expectedVersion:3}),{status:409});
 await assert.rejects(()=>f.save({partyId:randomUUID()}),{status:404});
 for(const status of ['merged','inactive','archived']){
  f.status=status;await assert.rejects(()=>f.save({tags:['North']}),{status:409});
 }
 f.status='active';f.role='viewer';
 await assert.rejects(()=>f.save(),{status:403});
 input.actorRole='viewer';
 assert.deepEqual(await service.listFields(input),{fields:[]});
 await assert.rejects(()=>f.save(),{status:403});
 input.actorRole=f.role='staff';await assert.rejects(()=>f.field('A','text'),{status:403});
 f.active=false;await assert.rejects(()=>service.listFields(input),{status:403});
 assert.equal(f.audit.length,0);assert.equal(f.writes,0);
});

test('registered types, label uniqueness and all profile limits are enforced before saving',async()=>{
 const f=fixture();
 for(const [type,values] of [['text',['','x'.repeat(501),null,123]],['number',['0',Infinity,2**53]],['date',['2026-02-29','0000-01-01','today']],['boolean',['false',0]]]){
  const {fieldId}=await f.field(type,type);
  for(const value of values)await assert.rejects(()=>f.save({fieldValues:{[fieldId]:value}}),{status:400});
 }
 await assert.rejects(()=>f.save({fieldValues:{[randomUUID()]:false}}),{status:400});
 await assert.rejects(()=>f.field(' TEXT ','text'),{status:409});
 for(const label of [' ','x'.repeat(81),'a\nb'])await assert.rejects(()=>f.field(label,'text'),{status:400});
 await assert.rejects(()=>f.field('New','email'),{status:400});
 for(const values of [['A',' a '],['a,b'],['\n'],['x'.repeat(81)],Array.from({length:51},(_,i)=>String(i))]){
  assert.throws(()=>normalizeLabels(values),{status:400});
  await assert.rejects(()=>f.save({tags:values}),{status:400});
 }
 assert.equal(f.writes,0);
});

test('profile HTTP routes bind tenant and actor, enforce strict edits, recent auth and CSRF',async t=>{
 const f=fixture(),app=express();
 app.use(express.json());
 const tenant=(req,res,next)=>{req.productionSession=f.input.auditSession;req.productionSession.membership={role:f.input.actorRole};next();};
 const guard=header=>(req,res,next)=>req.get(header)==='yes'?next():res.sendStatus(403);
 installCrmCustomizationRoutes(app,{customizationService:f.service,requireTenantSession:tenant,requireCsrf:guard('csrf'),requireRecentAuthentication:guard('recent')});
 app.use((error,req,res,next)=>res.sendStatus(error.status||500));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());
 const request=(path,method='GET',body,headers={})=>fetch('http://127.0.0.1:'+server.address().port+'/api/crm/'+path,{method,
  headers:{'Content-Type':'application/json',csrf:'yes',recent:'yes',...headers},body:JSON.stringify(body)});
 const path='parties/'+f.partyId+'/profile',body={expectedVersion:0,fieldValues:{},tags:[],lists:[]};
 assert.equal((await request('fields','POST',{label:'Start',fieldType:'date'})).status,201);
 assert.equal((await request('fields')).status,200);
 assert.equal((await request(path)).status,200);
 for(const patch of [{tenantId:randomUUID()},{actorIdentityId:randomUUID()},{expectedVersion:'0'},{lists:null}]){
  assert.equal((await request(path,'PUT',{...body,...patch})).status,400);
 }
 for(const headers of [{csrf:'no'},{recent:'no'}])assert.equal((await request(path,'PUT',body,headers)).status,403);
 assert.equal((await request(path,'PUT',{...body,tags:['North']})).status,200);
 assert.equal(f.writes,1);
});

test('the production profile route accepts all 50 multibyte fields while keeping other payload limits',async t=>{
 const {createProductionApp}=await import('../server/production/app.js');
 const f=fixture(),fieldValues={};
 for(let i=0;i<50;i++)fieldValues[(await f.field('Field '+i,'text')).fieldId]='界'.repeat(500);
 const origin='https://customization.example',pool={healthy:async()=>true};
 const services={crmCustomizationService:f.service,identityService:{},mfaService:{},moduleService:{},
  sessionService:{cookieName:'session',authenticate:async()=>Object.assign(f.input.auditSession,{membership:{role:'admin'}}),verifyCsrf:()=>true,isRecent:()=>true}};
 const app=createProductionApp({controlPool:pool,tenantPool:pool,services,config:{processRole:'web',appOrigin:origin,network:{trustedProxyCidrs:['127.0.0.1/32']}}});
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());
 const request=path=>fetch('http://127.0.0.1:'+server.address().port+path,{method:'PUT',
  headers:{'Content-Type':'application/json','X-Forwarded-Proto':'https',Origin:origin,Cookie:'session=verified'},
  body:JSON.stringify({fieldValues,lists:[],tags:[],expectedVersion:0})});
 assert.equal((await request('/api/crm/parties/'+f.partyId+'/profile')).status,200);
 assert.equal((await request('/api/crm/settings')).status,413);
});

test('an empty first save does not create a profile that blocks merging',async()=>{
 const f=fixture();
 await assert.rejects(()=>f.save(),{status:400});
 assert.equal(f.writes,0);assert.equal(f.audit.length,0);
});
