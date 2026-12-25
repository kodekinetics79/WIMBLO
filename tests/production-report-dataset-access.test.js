import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createCrmReportingService,defineReportDatasets,DATASET_MODULE,REPORT_DATASETS,requireDataset} from '../server/production/crmReportingService.js';
import {createCrmReportScheduleService} from '../server/production/crmReportScheduleService.js';

const tenantId=randomUUID(),identityId=randomUUID(),reportId=randomUUID();
const NOW=Date.parse('2027-01-01T12:00:00Z'),clock=()=>new Date(NOW);
const NINE=['parties','leads','opportunities','tasks','activities','gifts','pledges','grants','grant_milestones'];
const ROLES=['owner','admin','staff','viewer','member'];
const open=['owner','admin','staff','viewer'];
const EXPECTED={read:open,write:['owner','admin','staff'],export:['owner','admin'],schedule:open,job:open,result:open};
const allows=async()=>true;
const session=(role,signedInAgo=0,extra={})=>({tenantId,identityId,membership:{role},recentAuthenticatedAt:new Date(NOW-signedInAgo).toISOString(),...extra});
const caller=(role,signedInAgo=0)=>({tenantId,actorIdentityId:identityId,actorRole:role,auditSession:session(role,signedInAgo)});

test('every dataset x role x action gives the declared answer',async()=>{
 assert.deepEqual(Object.keys(REPORT_DATASETS).sort(),[...NINE].sort(),'R1 adds no dataset');
 for(const dataset of NINE)for(const [action,roles] of Object.entries(EXPECTED))for(const role of ROLES){
  const call=()=>requireDataset(caller(role,3_600_000),dataset,action,{allows,clock});
  if(roles.includes(role))assert.equal((await call()).table,REPORT_DATASETS[dataset].table,`${dataset} ${role} ${action}`);
  else await assert.rejects(call,{status:403},`${dataset} ${role} ${action}`);
 }
 await assert.rejects(()=>requireDataset(caller('owner'),'payments','read',{allows,clock}),{status:400});
 await assert.rejects(()=>requireDataset(caller('owner'),'parties','delete',{allows,clock}),{status:400});
});

test('the staff export grant still covers people, tasks and activities only',async()=>{
 const membership={tenantId,identityId,role:'staff',status:'active',coreProfile:'manager',coreExport:true,version:3};
 const auditSession={tenantId,identityId,mfaVerifiedAt:new Date(NOW),membershipVersion:3,membership,identity:{identityId,status:'active'},tenant:{tenantId,status:'active'}};
 for(const dataset of NINE){
  const call=()=>requireDataset({...caller('staff'),auditSession},dataset,'export',{allows,clock});
  if(['parties','tasks','activities'].includes(dataset))await call();
  else await assert.rejects(call,{status:403},dataset);
 }
});

test('each action asks the matching module permission for core and the owning module',async()=>{
 const asked=async action=>{const seen=[];await requireDataset(caller('owner'),'leads',action,{clock,allows:async(code,act)=>{seen.push(`${code}:${act}`);return true;}});return seen;};
 for(const [action,moduleAction] of [['read','read'],['write','write'],['export','export'],['schedule','write'],['job','job'],['result','read']])
  assert.deepEqual(await asked(action),[`core:${moduleAction}`,`sales:${moduleAction}`],action);
 for(const closed of ['core','sales'])await assert.rejects(()=>requireDataset(caller('owner'),'leads','read',{clock,allows:async code=>code!==closed}),{status:403});
});

test('the module map comes from the datasets',()=>{
 assert.deepEqual({...DATASET_MODULE},{leads:'sales',opportunities:'sales',gifts:'fundraising',pledges:'fundraising',grants:'grants',grant_milestones:'grants'});
});

const complete=Object.freeze({table:'vault',id:'vault_id',date:'created_at',source:'vault',module:'service',readRoles:['owner','admin'],exportRoles:['owner'],recentAuth:false,savable:true,schedulable:true,fields:{status:{column:'status',type:'text'}}});

test('a dataset that leaves out a declaration stops start-up',()=>{
 assert.ok(defineReportDatasets({vault:complete}).vault);
 for(const key of ['readRoles','exportRoles','recentAuth','savable','schedulable','module','source']){
  const {[key]:omitted,...spec}=complete;
  assert.throws(()=>defineReportDatasets({vault:spec}),new RegExp(`vault.*${key}`),key);
 }
 for(const [key,value] of [['readRoles',[]],['readRoles',['root']],['readRoles','owner'],['exportRoles',['staff']],['recentAuth','no'],['savable',1],['schedulable',null],['module',''],['source','']])
  assert.throws(()=>defineReportDatasets({vault:{...complete,[key]:value}}),new RegExp(`vault.*${key}`),`${key}=${value}`);
 assert.throws(()=>defineReportDatasets({vault:{...complete,recentAuth:true,schedulable:true}}),/vault.*schedulable/);
});

// Injected datasets: nothing shipped needs a recent sign-in or narrows the reading roles yet.
const injected=defineReportDatasets({
 ...REPORT_DATASETS,
 vault:{...complete,recentAuth:true,schedulable:false},
 owners_only:{...complete,table:'owner_notes',source:'(SELECT * FROM owner_notes WHERE tenant_id=$1) AS owner_notes',readRoles:['owner'],module:null},
 unsaved:{...complete,table:'run_only',source:'run_only',savable:false,schedulable:false}
});
const definition=dataset=>({dataset,columns:['status']});
const range={from:'2026-01-01',to:'2026-01-31'};

function reporting({saved='vault'}={}){
 const calls=[];
 const answer={query:async(sql,values)=>{calls.push({sql,values});
  if(sql.includes('report:current'))return {rows:[{report_id:reportId,dataset:saved,version:1,state:'active'}]};
  if(/report:(insert|update)/.test(sql))return {rows:[{report_id:reportId,name:'n',dataset:saved,definition:definition(saved),version:1}]};
  if(sql.includes('COUNT(*)'))return {rows:[{total:2}]};
  return {rows:[]};
 }};
 const run=async(_,fn)=>fn(answer);
 const service=createCrmReportingService({datasets:injected,clock,tenantPool:{withTenantSession:run},moduleService:{authorize:async()=>({allowed:true})},auditService:{run:async({write})=>({result:await write(answer)})}});
 return {service,calls};
}
const paths=(service,input,dataset)=>({
 execute:()=>service.executeReport({...input,definition:definition(dataset)}),
 dashboard:()=>service.dashboard({...input,dataset,...range}),
 export:()=>service.exportReport({...input,definition:definition(dataset)}),
 save:()=>service.saveReport({...input,name:'n',definition:definition(dataset)}),
 update:()=>service.updateReport({...input,reportId,expectedVersion:1,name:'n',definition:definition(dataset)})
});

test('a recent sign-in dataset is refused by the service on every path without one',async()=>{
 const stale=[caller('owner',16*60_000),{...caller('owner'),auditSession:undefined},{...caller('owner'),auditSession:session('owner',0,{identityId:randomUUID()})},{...caller('owner'),auditSession:session('owner',0,{tenantId:randomUUID()})}];
 for(const input of stale){
  const {service,calls}=reporting();
  for(const [path,call] of Object.entries(paths(service,input,'vault')))await assert.rejects(call,{status:403,message:/[Rr]ecent authentication/},path);
  assert.deepEqual(calls.filter(call=>!call.sql.includes('report:current')),[],'nothing was read or written');
  await service.listReports(input);
  assert.ok(calls.at(-1).values[2].includes('vault'),'saved names are left out');
 }
 const {service,calls}=reporting();
 for(const call of Object.values(paths(service,caller('owner',14*60_000),'vault')))await call();
 await service.listReports(caller('owner'));
 assert.ok(!calls.at(-1).values[2].includes('vault'));
});

test('saved reports are left out by role, and a role outside the dataset is refused on every path',async()=>{
 for(const [role,hidden] of [['owner',[]],['admin',['owners_only']],['viewer',['vault','owners_only','unsaved']]]){
  const {service,calls}=reporting();
  await service.listReports(caller(role));
  assert.deepEqual(calls[0].values[2],hidden,role);
 }
 const {service,calls}=reporting({saved:'owners_only'});
 for(const [path,call] of Object.entries(paths(service,caller('admin'),'owners_only')))await assert.rejects(call,{status:403},path);
 assert.deepEqual(calls.filter(call=>!call.sql.includes('report:current')),[]);
 // Moving a closed report onto an open dataset is refused too.
 await assert.rejects(()=>service.updateReport({...caller('admin'),reportId,expectedVersion:1,name:'n',definition:definition('parties')}),{status:403});
});

test('a dataset that cannot be saved is refused before any write',async()=>{
 const {service,calls}=reporting({saved:'parties'});
 await assert.rejects(paths(service,caller('owner'),'unsaved').save,{status:400});
 assert.equal(calls.length,0);
 await assert.rejects(paths(service,caller('owner'),'unsaved').update,{status:400});
 assert.ok(!calls.some(call=>call.sql.includes('report:update')));
});

test('dashboard, execute and export read the same source',async()=>{
 for(const [dataset,from] of [['owners_only',/FROM \(SELECT \* FROM owner_notes WHERE tenant_id=\$1\) AS owner_notes WHERE tenant_id=\$1/],['leads',/FROM \(SELECT tenant_id,lead_id,[\s\S]*FROM leads WHERE tenant_id=\$1\) AS leads WHERE tenant_id=\$1/]]){
  const {service,calls}=reporting();
  const input=caller('owner'),columns=dataset==='leads'?['source']:['status'];
  await service.executeReport({...input,definition:{dataset,columns}});
  await service.dashboard({...input,dataset,...range});
  await service.exportReport({...input,definition:{dataset,columns}});
  for(const {sql} of calls)assert.match(sql,from,dataset);
  assert.equal(calls.length,3);
 }
});

function schedules(dataset){
 const f={role:'owner',now:'2027-01-01T12:00:00Z',reads:0,row:null};
 const report={dataset,definition:definition(dataset),version:1};
 const database={query:async(sql,args)=>{
  if(sql.includes('schedule:role'))return {rows:[{role:f.role}]};
  if(sql.includes('schedule:report'))return {rows:[report]};
  if(sql.includes('schedule:modules')||sql.includes('schedule:existing'))return {rows:[]};
  if(sql.includes('schedule:create')){const [,schedule_id,report_id,report_version,owner_identity_id,due_at,created_at]=args;f.row={schedule_id,report_id,report_version,owner_identity_id,due_at,created_at,updated_at:created_at,status:'pending',version:1};return {rows:[f.row]};}
  if(sql.includes('schedule:pending')||sql.includes('schedule:due'))return {rows:f.row?.status==='pending'?[f.row]:[]};
  if(sql.includes('schedule:get'))return {rows:[f.row]};
  if(sql.includes('schedule:finish')){Object.assign(f.row,{status:args[2],result:JSON.parse(args[3]),version:2});return {rows:[f.row]};}
  if(sql.includes('schedule:size'))return {rows:[{fits:true}]};
  f.reads++;return {rows:[{status:'open'}]};
 }};
 const run=async(_,fn)=>fn(database);
 f.service=createCrmReportScheduleService({datasets:injected,clock:()=>new Date(f.now),log:()=>{},tenantPool:{withTransaction:run,withTenantSession:run},moduleService:{authorize:async()=>({allowed:true})}});
 const context={tenantId,actorIdentityId:identityId,actorRole:'owner'};
 f.create=()=>f.service.createSchedule({...context,reportId,reportVersion:1,dueAt:'2027-01-02T14:00:00.000Z'});
 f.run=()=>{f.now='2027-01-02T14:00:00.000Z';return f.service.runDue({tenantId});};
 f.read=()=>f.service.readResult({...context,scheduleId:f.row.schedule_id});
 return f;
}

test('a schedule rechecks the owner against the dataset at create, run and read',async()=>{
 const atCreate=schedules('owners_only');atCreate.role='admin';
 await assert.rejects(atCreate.create,{status:403});assert.equal(atCreate.row,null);

 const atRun=schedules('owners_only');await atRun.create();atRun.role='admin';
 assert.deepEqual(await atRun.run(),{ready:0,failed:1});assert.equal(atRun.reads,0);assert.equal(atRun.row.result,null);

 const atRead=schedules('owners_only');await atRead.create();
 assert.deepEqual(await atRead.run(),{ready:1,failed:0});
 assert.equal((await atRead.read()).result.rows.length,1);
 atRead.role='admin';await assert.rejects(atRead.read,{status:403});
});

test('a recent sign-in or unschedulable dataset is refused at schedule create, run and read',async()=>{
 for(const [dataset,status] of [['vault',400],['unsaved',400]]){
  const f=schedules(dataset);
  await assert.rejects(f.create,{status},dataset);assert.equal(f.row,null);
  // A row that predates the rule.
  f.row={schedule_id:randomUUID(),report_id:reportId,report_version:1,owner_identity_id:identityId,due_at:'2027-01-02T14:00:00.000Z',status:'pending',version:1};
  assert.deepEqual(await f.run(),{ready:0,failed:1});assert.equal(f.reads,0);
  Object.assign(f.row,{status:'ready',result:{dataset,rows:[]}});
  await assert.rejects(f.read,{status},dataset);
 }
});
