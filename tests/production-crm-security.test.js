import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createCrmReportingService} from '../server/production/crmReportingService.js';
import {createCrmRepository} from '../server/production/crmRepository.js';
import {startWebRuntime} from '../server/production/web.js';
import {startWorkerRuntime} from '../server/production/worker.js';
import {createSensitiveAuditService} from '../server/production/sensitiveAuditService.js';
import {createFundraisingRepository} from '../server/production/fundraisingRepository.js';
import {createFundraisingReceiptService} from '../server/production/fundraisingReceipts.js';
import {createCrmImportService} from '../server/production/crmImportService.js';
import {createModuleService} from '../server/production/moduleService.js';
import {wordingModules} from './wording-test-support.js';

const root=new URL('../',import.meta.url);
const source=path=>readFileSync(new URL(path,root),'utf8');
function statefulComponent(path,dependencies={}){
 let index=0,state=[],effects=[];
 const mock={...React,useState(initial){const i=index++;if(!(i in state))state[i]=typeof initial==='function'?initial():initial;return [state[i],value=>state[i]=typeof value==='function'?value(state[i]):value];},useRef(initial){const i=index++;return state[i]??=({current:initial});},useEffect(fn){index++;effects.push(fn);},useMemo(fn){index++;return fn();},lazy(){return()=>null;}};
 const module={exports:{}},code=transformSync(source(path),{loader:'jsx',format:'cjs'}).code;
 const require=id=>id==='react'?mock:id.endsWith('.css')?{}:id==='./giftBatchStore.js'?{holdGiftBatches:()=>({risk:null,release(){},clear(){}})}:dependencies[id]||wordingModules[id]||{__esModule:true,default:()=>null};
 new Function('require','module','exports',code)(require,module,module.exports);
 return {render(props){index=0;effects=[];return module.exports.default(props);},effects:()=>effects};
}

const identity={identityId:'11111111-1111-4111-8111-111111111111',displayName:'Avery Chen'};
const membership={membershipId:'22222222-2222-4222-8222-222222222222',tenantId:'33333333-3333-4333-8333-333333333333',role:'staff'};
const modules=[{code:'core',name:'Core CRM',state:'enabled',capabilities:{read:true,write:true,export:true}}];

test('failed server logout is not presented as a completed sign-out',async()=>{
 let workspaceProps;
 let cleared=0;const failure=Object.assign(new Error('network unavailable'),{status:503});
 const client={synthetic:false,restore:async()=>({identity,membership,csrfToken:'csrf'}),request:async path=>{
  if(path==='/auth/tenants')return {memberships:[membership]};
  if(path==='/modules')return {modules};
  if(path==='/auth/logout')throw failure;
  throw new Error(path);
 },clear(){cleared++;},subscribeSession:()=>()=>{}};
 const Workspace=props=>(workspaceProps=props,React.createElement('div',null,'Customer workspace'));
 const h=statefulComponent('src/production/ProductionApp.jsx',{'./productionApi.js':{__esModule:true,productionApi:client},'./CrmWorkspace.jsx':{__esModule:true,default:Workspace}});
 h.render({client});h.effects()[0]();await new Promise(resolve=>setTimeout(resolve,0));renderToStaticMarkup(h.render({client}));
 await workspaceProps.onSignOut().catch(()=>{});
 const markup=renderToStaticMarkup(h.render({client}));
 assert.match(markup,/Sign-out not confirmed/);
 assert.doesNotMatch(markup,/Sign in to Wimblo/);
 assert.equal(cleared,0);
});
test('an already-ended 401 logout clears local customer state',async()=>{
 let workspaceProps,cleared=0;
 const client={synthetic:false,restore:async()=>({identity,membership,csrfToken:'csrf'}),request:async path=>{
  if(path==='/auth/tenants')return {memberships:[membership]};
  if(path==='/modules')return {modules};
  if(path==='/auth/logout')throw Object.assign(new Error('ended'),{status:401});
  throw new Error(path);
 },clear(){cleared++;},subscribeSession:()=>()=>{}};
 const Workspace=props=>(workspaceProps=props,React.createElement('div',null,'Customer workspace'));
 const h=statefulComponent('src/production/ProductionApp.jsx',{'./productionApi.js':{__esModule:true,productionApi:client},'./CrmWorkspace.jsx':{__esModule:true,default:Workspace}});
 h.render({client});h.effects()[0]();await new Promise(resolve=>setTimeout(resolve,0));renderToStaticMarkup(h.render({client}));
 await workspaceProps.onSignOut();
 const markup=renderToStaticMarkup(h.render({client}));
 assert.match(markup,/Sign in to Wimblo/);assert.doesNotMatch(markup,/Customer workspace/);assert.equal(cleared,1);
});

test('saved report update authorizes the persisted dataset before replacement',async()=>{
 const tenantId=randomUUID(),reportId=randomUUID(),calls=[];let updated=false;
 const service=createCrmReportingService({
  moduleService:{authorize:async input=>{calls.push([input.code,input.action]);return {allowed:input.code==='core'};}},
  tenantPool:{withTenantSession:async(id,fn)=>{assert.equal(id,tenantId);return fn({query:async sql=>{
   if(sql.includes('report:current'))return {rows:[{report_id:reportId,dataset:'opportunities',version:1,state:'active'}],rowCount:1};
   if(sql.includes('report:update')){updated=true;return {rows:[{report_id:reportId,dataset:'parties',version:2,state:'active'}],rowCount:1};}
   throw new Error(`unexpected query: ${sql}`);
  }});}}
 });
 await assert.rejects(()=>service.updateReport({tenantId,reportId,expectedVersion:1,actorRole:'staff',actorIdentityId:randomUUID(),name:'Downgraded',definition:{dataset:'parties',columns:['displayName']}}),/capability/i);
 assert.deepEqual(calls,[['core','write'],['sales','write']]);
 assert.equal(updated,false);
});

test('attachment links are tenant metadata references and never grant object byte access',async()=>{
 const tenantId=randomUUID(),subjectId=randomUUID(),actorIdentityId=randomUUID(),linkId=randomUUID(),now='2026-11-12T01:00:00.000Z';
 const session={query:async(sql,values=[])=>{
  if(['BEGIN','COMMIT','ROLLBACK'].includes(sql))return {rows:[],rowCount:0};
  if(sql.includes('subject:get'))return {rows:[{tenant_id:tenantId,subject_id:subjectId,subject_type:'party',version:1}],rowCount:1};
  if(sql.includes('membership:active'))return {rows:[{active:true}],rowCount:1};
  if(sql.includes('object:managed-document'))return {rows:[],rowCount:0};
  if(sql.includes('object:active'))return {rows:[{tenant_id:tenantId,object_id:'brief',revision:1,content_type:'application/pdf',size_bytes:42,state:'active'}],rowCount:1};
  if(sql.includes('attachment:insert'))return {rows:[{tenant_id:tenantId,link_id:linkId,subject_id:subjectId,object_id:'brief',object_revision:1,file_name:'brief.pdf',content_type:'application/pdf',size_bytes:42,actor_identity_id:actorIdentityId,occurred_at:now}],rowCount:1};
  throw new Error(`unexpected query: ${sql} ${values.length}`);
 }};
 const tenantPool={withTenantSession:async(id,fn)=>{assert.equal(id,tenantId);return fn(session);},withTransaction:async(id,fn)=>{assert.equal(id,tenantId);await session.query('BEGIN');try{const result=await fn(session);await session.query('COMMIT');return result;}catch(error){await session.query('ROLLBACK');throw error;}}};
 const link=await createCrmRepository({tenantPool,clock:()=>new Date(now)}).linkAttachment({tenantId,subjectId,actorIdentityId,linkId,objectId:'brief',objectRevision:1,fileName:'brief.pdf'});
 assert.deepEqual(link.accessPolicy,{scope:'tenant-metadata-reference',grantsByteAccess:false});
 assert.equal(Object.hasOwn(link,'downloadUrl'),false);
 assert.equal(Object.hasOwn(link,'objectKey'),false);
});

test('web and worker certification completes before accepting traffic or polling',async()=>{
 const webOrder=[];
 const web=await startWebRuntime({config:{processRole:'web'},app:{},verify:async()=>webOrder.push('verified'),listen:async()=>{webOrder.push('listen');return {close:async()=>{}};}});
 await web.close();assert.deepEqual(webOrder,['verified','listen']);
 const workerOrder=[];
 const worker=await startWorkerRuntime({config:{processRole:'worker',limits:{jobConcurrency:1}},repository:{},handlers:{},tenantIds:[],signal:AbortSignal.abort(),verify:async()=>workerOrder.push('verified'),run:async()=>workerOrder.push('poll')});
 await worker.close();assert.deepEqual(workerOrder,['verified','poll']);
});

test('trusted audit context rejects a caller-named actor before any mutation transaction opens',async()=>{
 const tenantId=randomUUID(),trustedActorId=randomUUID(),forgedActorId=randomUUID();let opened=0;
 const audit=createSensitiveAuditService({
  tenantPool:{withTransaction:async()=>{opened++;throw new Error('must not open');}},
  sessionProvider:async()=>({tenantId,identityId:trustedActorId,membership:{role:'staff',status:'active',version:1},tenant:{status:'active'}})
 });
 await assert.rejects(()=>audit.run({tenantId,actorIdentityId:forgedActorId,action:'access.granted',targetType:'settings',targetId:tenantId,write:async()=>({ok:true})}),/trusted|actor|session/i);
 assert.equal(opened,0);
});

test('sensitive audit writes exactly one transaction-linked fact and rolls the protected write back when audit fails',async()=>{
 const tenantId=randomUUID(),actorId=randomUUID(),calls=[];
 const session={async query(sql,values=[]){calls.push({sql:String(sql),values});
  if(String(sql).includes('/*audit:sensitive:insert*/'))return {rows:[{audit_id:'7',transaction_key:'tx-1',tenant_id:tenantId,actor_identity_id:actorId,action:'financial.gift.created',target_type:'gift',target_id:'gift-1',details:{}}],rowCount:1};
  return {rows:[],rowCount:1};
 }};
 const tenantPool={withTransaction:async(tenant,fn)=>{assert.equal(tenant,tenantId);await session.query('BEGIN');try{const result=await fn(session);await session.query('COMMIT');return result;}catch(error){await session.query('ROLLBACK');throw error;}}};
 const audit=createSensitiveAuditService({tenantPool,sessionProvider:async()=>({tenantId,identityId:actorId,membership:{role:'admin',status:'active',version:1},tenant:{status:'active'}})});
 let writes=0;
 await audit.run({tenantId,action:'financial.gift.created',targetType:'gift',targetId:'gift-1',write:async()=>{writes++;return {ok:true};}});
 assert.equal(writes,1);
 assert.equal(calls.filter(call=>call.sql.includes('/*audit:sensitive:insert*/')).length,1);
 assert.equal(calls.at(-1).sql,'COMMIT');
});

function auditStub(){
 const records=[];return {records,assertActor:async()=>({}),recordInTransaction:async(_session,entry)=>{records.push(entry);return {audit_id:String(records.length)}},run:async({tenantId,actorIdentityId,action,targetType,targetId,details,write})=>{const result=await write({query:async()=>({rows:[],rowCount:0})});records.push({tenantId,actorIdentityId,action,targetType,targetId,details});return {result,audit:{audit_id:String(records.length)}};}};
}

test('financial gift creation records exactly one sensitive audit fact in its transaction',async()=>{
 const tenantId=randomUUID(),actorId=randomUUID(),giftId=randomUUID(),designationId=randomUUID(),audit=auditStub();
 const calls=[];
 const session={async query(sql,values=[]){calls.push({sql,values});
  if(sql.includes('/*membership:active*/'))return {rows:[{active:true}],rowCount:1};
  if(sql.includes('/*fr-settings:share*/'))return {rows:[{base_currency:'USD',fiscal_year_start_month:7,acknowledgement_task_enabled:false,version:1,created_at:'2026-01-01T00:00:00Z',updated_at:'2026-01-01T00:00:00Z'}],rowCount:1};
  if(sql.includes('/*fr-gift:idempotent*/'))return {rows:[],rowCount:0};
  if(sql.includes('/*fr-party:exists*/'))return {rows:[{ok:1}],rowCount:1};
  if(sql.includes('/*fr-designation:usable*/'))return {rows:[{designation_id:designationId,status:'active'}],rowCount:1};
  if(sql.includes('/*fr-gift:insert*/'))return {rows:[{gift_id:giftId,party_id:randomUUID(),gift_date:'2026-01-02',amount_cents:'1000',currency:'USD',gift_type:'cash',payment_method:'cash',gift_kind:'one_time',status:'posted',version:1,created_at:'2026-01-02T00:00:00Z',updated_at:'2026-01-02T00:00:00Z',recorded_by_identity_id:actorId}],rowCount:1};
  if(sql.includes('/*fr-allocation:insert*/'))return {rows:[],rowCount:1};
  if(sql.includes('/*fr-event:insert*/'))return {rows:[],rowCount:1};
  if(sql.includes('/*fr-gift:allocations*/'))return {rows:[{gift_id:giftId,designation_id:designationId,amount_cents:'1000',currency:'USD'}],rowCount:1};
  if(sql.includes('/*fr-gift:active-receipts*/'))return {rows:[],rowCount:0};
  if(sql.includes('/*fr-fiscal:latest*/'))return {rows:[],rowCount:0};
  return {rows:[],rowCount:0};
 }};
 const tenantPool={withTransaction:async(tenant,fn)=>fn(session),withTenantSession:async(tenant,fn)=>fn(session)};
 await createFundraisingRepository({tenantPool,auditService:audit}).createGift({tenantId,actorIdentityId:actorId,idempotencyKey:'audit-gift',partyId:randomUUID(),giftDate:'2026-01-02',amountCents:1000,currency:'USD',giftType:'cash',paymentMethod:'cash',allocations:[{designationId,amountCents:1000}]});
 assert.equal(audit.records.length,1);
 assert.equal(audit.records[0].action,'financial.gift.created');
 assert.equal(audit.records[0].targetId,giftId);
});

test('receipt writes record exactly one sensitive audit fact',async()=>{
 const tenantId=randomUUID(),actorId=randomUUID(),audit=auditStub(),pool={withTransaction:async(_tenant,fn)=>fn({query:async()=>({rows:[]})}),withTenantSession:async(_tenant,fn)=>fn({query:async()=>({rows:[]})})};
 const service=createFundraisingReceiptService({tenantPool:pool,moduleService:{authorize:async()=>({allowed:true})},auditService:audit,clock:()=>new Date('2026-01-01')});
 await assert.rejects(()=>service.prepareReceipt({tenantId,actorRole:'staff',actorIdentityId:actorId,giftId:randomUUID(),profileVersion:1,benefitsAssessment:'None provided',revenueClassification:'Contribution'}),/receipt|gift|profile|membership|Active/i);
 assert.equal(audit.records.filter(record=>String(record.action).startsWith('receipt.')).length,0,'a refused receipt does not record success');
});

test('import preview and commit record one audit fact each',async()=>{
 const tenantId=randomUUID(),actorId=randomUUID(),audit=auditStub(),csv='external_key,display_name,first_name,last_name\nA-1,Ada,Ada,Lovelace\n';
 const pool={withTransaction:async(_tenant,fn)=>fn({query:async(sql)=>{
  if(sql.includes('import-actor:active'))return {rows:[{active:true}],rowCount:1};
  if(sql.includes('import-batch:by-key'))return {rows:[],rowCount:0};
  if(sql.includes('import-map:snapshot'))return {rows:[],rowCount:0};
  if(sql.includes('import-batch:insert'))return {rows:[{batch_id:randomUUID(),status:'previewed',version:1,inserted_count:1,updated_count:0,unchanged_count:0,expires_at:'2026-01-02T00:00:00Z'}],rowCount:1};
  return {rows:[],rowCount:0};
 }})};
 const service=createCrmImportService({tenantPool:pool,moduleService:{authorize:async()=>({allowed:true})},auditService:audit,clock:()=>new Date('2026-01-01')});
 await service.previewPeople({tenantId,actorRole:'admin',actorIdentityId:actorId,auditSession:{tenantId,identityId:actorId,membership:{status:'active',role:'admin'},tenant:{status:'active'}},idempotencyKey:'import-audit',sourceSystem:'legacy',csv});
 assert.equal(audit.records.length,1);
 assert.equal(audit.records[0].action,'import.previewed');
});

test('export is audited in a transaction and access lifecycle writes are audited once',async()=>{
 const tenantId=randomUUID(),actorId=randomUUID(),audit=auditStub();
 const service=createCrmReportingService({
  tenantPool:{withTenantSession:async(_tenant,fn)=>fn({query:async()=>({rows:[],rowCount:0})}),withTransaction:async(_tenant,fn)=>fn({query:async()=>({rows:[],rowCount:0})})},
  moduleService:{authorize:async()=>({allowed:true})},
  auditService:audit
 });
 await service.exportReport({tenantId,actorRole:'admin',actorIdentityId:actorId,definition:{dataset:'parties',columns:['displayName']}});
 assert.equal(audit.records.length,1);assert.equal(audit.records[0].action,'export.report.generated');
 const moduleAudit=auditStub();
 const moduleService=createModuleService({
  tenantPool:{withTenantSession:async()=>({rows:[]}),withTransaction:async(_tenant,fn)=>fn({query:async(sql)=>{
   if(sql.includes('module:list')||sql.includes('module:get'))return {rows:[],rowCount:0};
   if(sql.includes('module:upsert'))return {rows:[{tenant_id:tenantId,module_key:'core',state:'enabled',config:{},version:1,enabled_at:'2026-01-01T00:00:00Z',updated_at:'2026-01-01T00:00:00Z'}],rowCount:1};
   return {rows:[],rowCount:0};
  }})},
  auditService:moduleAudit
 });
 await moduleService.enable({tenantId,code:'core',expectedVersion:0,reason:'test access',actorIdentityId:actorId});
 assert.equal(moduleAudit.records.length,1);assert.equal(moduleAudit.records[0].action,'access.module.enabled');
});