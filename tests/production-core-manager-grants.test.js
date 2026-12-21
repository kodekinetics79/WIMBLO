import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import express from 'express';
import {createCrmReportingService} from '../server/production/crmReportingService.js';
import {createCrmDirectoryService} from '../server/production/crmDirectoryService.js';
import {installCrmRoutes} from '../server/production/crmRoutes.js';
import {installCrmDirectoryRoutes} from '../server/production/crmDirectoryRoutes.js';

const tenantId=randomUUID(),identityId=randomUUID(),partyId=randomUUID();
const session=(overrides={})=>({
 tenantId,identityId,tenant:{tenantId,status:'active'},membershipVersion:7,
 identity:{identityId,status:'active'},mfaVerifiedAt:new Date().toISOString(),
 membership:{identityId,tenantId,role:'staff',status:'active',version:7,coreProfile:'manager',coreExport:false,coreBulk:false,...overrides}
});
const definition={dataset:'parties',columns:['displayName']};
const selection={operation:'add',field:'tags',value:'Review',selection:[{partyId,version:1,profileVersion:0}]};
const exportArgs=(auditSession,extra={})=>({actorRole:'staff',tenantId,actorIdentityId:identityId,auditSession,definition,...extra});
const forbidden={status:403};

function fixture(){
 const state={granted:true,enabled:true,queries:[],events:[]};
 const db={query:async(sql,args)=>{
  state.queries.push(sql);
  if(sql.includes('wimblo_crm_customization_role'))return {rows:[{role:'staff'}]};
  if(sql.includes('wimblo_crm_manager_granted')){
   assert.deepEqual(args,[identityId,7,state.expected]);
   return {rows:[{granted:state.granted}]};
  }
  if(sql.includes('directory:selection'))return {rows:[{party_id:partyId,status:'active',version:1,profile_version:0}]};
  if(sql.includes('directory:insert'))return {rows:[{party_id:partyId}]};
  if(sql.includes('FROM parties WHERE'))return {rows:[{display_name:'Alice'}]};
  if(sql.includes('FROM crm_tasks WHERE')||sql.includes('FROM crm_activities WHERE'))return {rows:[]};
  assert.fail('Unexpected SQL '+sql);
 }};
 const tenantPool={withTransaction:async(tenant,fn)=>{assert.equal(tenant,tenantId);return fn(db);},
  withTenantSession:()=>assert.fail('Delegated actions require the audited transaction')};
 const moduleService={authorize:async({code,action},tx)=>{
  assert.equal(code,'core');assert.equal(action,state.expected==='bulk'?'write':'export');
  if(tx)assert.equal(tx,db);
  return {allowed:state.enabled};
 }};
 const auditService={
  assertActor:async(tx,tenant,actor)=>{assert.equal(tx,db);assert.equal(tenant,tenantId);assert.equal(actor,identityId);state.queries.push('bound');},
  recordInTransaction:async(tx,event)=>{assert.equal(tx,db);state.events.push(event.action);},
  run:async({write,action})=>{const result=await write(db);state.events.push(action);return {result};}
 };
 return {state,reports:createCrmReportingService({tenantPool,moduleService,auditService}),
  directory:createCrmDirectoryService({tenantPool,moduleService,auditService,reviewSecret:'x'.repeat(40)})};
}

test('Manager CSV is audited, exclusively Core and checked in the transaction before query',async()=>{
 const {state,reports}=fixture();state.expected='export';
 const input=exportArgs(session({coreExport:true}));
 const result=await reports.exportReport(input);
 assert.equal(result.csv,'displayName\r\nAlice\r\n');
 const index=state.queries.findIndex(sql=>sql.includes('wimblo_crm_manager_granted'));
 assert.ok(index>state.queries.indexOf('bound')&&state.queries.includes('bound'));
 assert.ok(index<state.queries.findIndex(sql=>sql.includes('FROM parties WHERE')));
 assert.deepEqual(state.events,['export.report.generated']);
 for(const [dataset,column] of [['tasks','title'],['activities','summary']]){
  const result=await reports.exportReport({...input,definition:{dataset,columns:[column]}});
  assert.equal(result.rowCount,0);
 }
 state.queries=[];state.granted=false;
 await assert.rejects(reports.exportReport(input),forbidden);
 assert.ok(!state.queries.some(sql=>sql.includes('FROM parties WHERE')));
 assert.equal(state.events.length,3);
 state.granted=true;state.enabled=false;
 await assert.rejects(reports.exportReport(input),forbidden);
});

test('Manager export requires bound current session, explicit grant, and Core dataset despite supplied claims',async()=>{
 const {reports,state}=fixture();state.expected='export';
 const trusted=session({coreExport:true});
 for(const invalid of [undefined,session({coreBulk:true}),session({coreExport:'true'}),session({coreProfile:'member',coreExport:true}),
   session({coreExport:true,role:'viewer'}),session({coreExport:true,version:6}),session({coreExport:true,tenantId:randomUUID()}),
   session({coreExport:true,identityId:randomUUID()}),{...trusted,mfaVerifiedAt:null}]){
  await assert.rejects(reports.exportReport(exportArgs(invalid,{coreExport:true,coreProfile:'manager'})),forbidden);
 }
 for(const extra of [{actorIdentityId:randomUUID()},{actorRole:'admin'},{tenantId:randomUUID()},
   ...['leads','opportunities','gifts','pledges','grants','grant_milestones'].map(dataset=>({definition:{dataset,columns:['status']}}))]){
  await assert.rejects(reports.exportReport(exportArgs(trusted,extra)),forbidden);
 }
 assert.deepEqual(state.queries,[]);
});

test('bulk preview and confirmation require independent Manager grant and bind each review to its membership version',async()=>{
 const {directory,state}=fixture();state.expected='bulk';
 for(const rejected of [session({coreExport:true}),session({coreBulk:true,coreProfile:'member'}),session({coreBulk:true,version:8})]){
  await assert.rejects(directory.preview({...selection,auditSession:rejected}),forbidden);
 }
 const input={...selection,auditSession:session({coreBulk:true})};
 const {preview}=await directory.preview(input);assert.equal(preview.changedCount,1);
 state.granted=false;
 await assert.rejects(directory.confirm({...input,token:preview.token}),forbidden);
 await assert.rejects(directory.preview(input),forbidden);
 assert.deepEqual(state.events,[]);
 assert.ok(!state.queries.some(sql=>sql.includes('directory:insert')));
 state.granted=true;
 const result=await directory.confirm({...input,token:preview.token});
 assert.equal(result.changedCount,1);
 assert.deepEqual(state.events,['crm.directory.bulk_applied']);
 assert.equal(state.queries.filter(sql=>sql.includes('wimblo_crm_manager_granted')).length,4);
});

test('delegated HTTP permissions stay separate and untrusted claims cannot opt in',async t=>{
 let actor=session({coreExport:true});
 const app=express();app.use(express.json());
 const pass=(req,res,next)=>next();
 const guards={requireTenantSession(req,res,next){req.productionSession=actor;next();},requireCsrf:pass,requireRecentAuthentication:pass};
 const calls=[];
 installCrmRoutes(app,{...guards,crmService:{},crmReportingService:{exportReport:async input=>{
  calls.push(input);return {csv:'name',filename:'export.csv'};
 }}});
 const route=async input=>{calls.push(input);return {};};
 installCrmDirectoryRoutes(app,{...guards,directoryService:{list:route,listViews:route,saveView:route,removeView:route,preview:route,confirm:route}});
 app.use((error,req,res,next)=>res.sendStatus(error.status||500));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 const post=async(path,body)=>{
  const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/crm/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  await response.text();return response.status;
 };
 assert.equal(await post('exports',{definition}),200);
 assert.equal(calls[0].auditSession,actor);assert.equal(calls[0].actorRole,'staff');
 assert.equal(await post('exports',{definition:{dataset:'gifts',columns:['giftDate']}}),403);
 assert.equal(await post('directory/bulk/preview',{...selection,coreBulk:true}),403);
 actor=session({coreBulk:true});
 assert.equal(await post('exports',{definition,coreExport:true}),403);
 assert.equal(await post('directory/bulk/preview',selection),200);
 assert.equal(await post('directory/bulk/confirm',{...selection,token:'bounded'}),200);
 assert.equal(calls.at(-1).auditSession,actor);
 actor=session();
 assert.equal(await post('directory/bulk/confirm',{...selection,auditSession:session({coreBulk:true})}),403);
 assert.equal(calls.length,3);
});
