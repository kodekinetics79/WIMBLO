import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createCrmReportingService,defineReportDatasets,DATASET_MODULE,REPORT_DATASETS,requireDataset,RECENT_AUTH_MS,csvFromRows} from '../server/production/crmReportingService.js';
import {createSessionService} from '../server/production/sessionService.js';
import {createCrmReportScheduleService} from '../server/production/crmReportScheduleService.js';

const tenantId=randomUUID(),identityId=randomUUID(),reportId=randomUUID();
const NOW=Date.parse('2027-01-01T12:00:00Z'),clock=()=>new Date(NOW);
const NINE=['parties','leads','opportunities','tasks','activities','gifts','pledges','grants','grant_milestones'];
const ROLES=['owner','admin','staff','viewer','member'];
const open=['owner','admin','staff','viewer'];
const EXPECTED={read:open,write:['owner','admin','staff'],export:['owner','admin'],schedule:open,job:open,result:open};
const staffAndUp=['owner','admin','staff'];
// Design section 0: events, registrations and signups are open to all four roles; volunteer hours are not for viewers.
// None can be saved until the database's dataset list is widened (slice R6).
const ENGAGEMENT={events:open,event_registrations:open,volunteer_signups:open,volunteer_hours:staffAndUp};
// Payment datasets are for owners and administrators; campaigns are open to staff as well. All need a recent sign-in.
const PAYMENT_MARKETING={payment_records:['owner','admin'],settlements:['owner','admin'],offline_payments:['owner','admin'],marketing_campaigns:staffAndUp};
// Membership, dues and service need a recent sign-in, as their screens do, so they can never be saved yet or scheduled.
const RECENT={memberships:staffAndUp,membership_dues:['owner','admin'],service_cases:staffAndUp};
const ALL=[...NINE,...Object.keys(ENGAGEMENT),...Object.keys(PAYMENT_MARKETING),...Object.keys(RECENT)];
const allows=async()=>true;
const session=(role,signedInAgo=0,extra={})=>({tenantId,identityId,membership:{role},recentAuthenticatedAt:new Date(NOW-signedInAgo).toISOString(),...extra});
const caller=(role,signedInAgo=0)=>({tenantId,actorIdentityId:identityId,actorRole:role,auditSession:session(role,signedInAgo)});

test('every dataset x role x action gives the declared answer',async()=>{
 assert.deepEqual(Object.keys(REPORT_DATASETS).sort(),[...ALL].sort());
 for(const dataset of NINE)for(const [action,roles] of Object.entries(EXPECTED))for(const role of ROLES){
  const call=()=>requireDataset(caller(role,3_600_000),dataset,action,{allows,clock});
  if(roles.includes(role))assert.equal((await call()).table,REPORT_DATASETS[dataset].table,`${dataset} ${role} ${action}`);
  else await assert.rejects(call,{status:403},`${dataset} ${role} ${action}`);
 }
 for(const [dataset,readers] of Object.entries(ENGAGEMENT))for(const action of Object.keys(EXPECTED))for(const role of ROLES){
  const call=()=>requireDataset(caller(role,3_600_000),dataset,action,{allows,clock});
  const permitted=(action==='export'?EXPECTED.export:action==='write'?EXPECTED.write:readers).includes(role)&&readers.includes(role);
  const unsupported=action==='write'||(dataset==='volunteer_hours'&&['schedule','job','result'].includes(action));
  if(!permitted)await assert.rejects(call,{status:403},`${dataset} ${role} ${action}`);
  else if(unsupported)await assert.rejects(call,{status:400},`${dataset} ${role} ${action}`);
  else await call();
 }
 for(const [dataset,readers] of Object.entries(PAYMENT_MARKETING))for(const action of Object.keys(EXPECTED))for(const role of ROLES){
  const call=()=>requireDataset(caller(role),dataset,action,{allows,clock});
  const permitted=(action==='export'?EXPECTED.export:action==='write'?EXPECTED.write:readers).includes(role)&&readers.includes(role);
  if(!permitted)await assert.rejects(call,{status:403},`${dataset} ${role} ${action}`);
  else if(['write','schedule','job','result'].includes(action))await assert.rejects(call,{status:400},`${dataset} ${role} ${action}`);
  else await call();
  if(permitted&&['read','export'].includes(action))
   await assert.rejects(()=>requireDataset(caller(role,3_600_000),dataset,action,{allows,clock}),{status:403,message:/[Rr]ecent authentication/},`stale ${dataset} ${role} ${action}`);
 }
 for(const [dataset,readers] of Object.entries(RECENT))for(const action of Object.keys(EXPECTED))for(const role of ROLES){
  const call=signedInAgo=>requireDataset(caller(role,signedInAgo),dataset,action,{allows,clock});
  const permitted=(action==='export'?EXPECTED.export:action==='write'?EXPECTED.write:readers).includes(role)&&readers.includes(role);
  if(!permitted){await assert.rejects(()=>call(0),{status:403},`${dataset} ${role} ${action}`);continue;}
  if(['write','schedule','job','result'].includes(action)){await assert.rejects(()=>call(0),{status:400},`${dataset} ${role} ${action}`);continue;}
  await call(0);
  await assert.rejects(()=>call(3_600_000),{status:403},`${dataset} ${role} ${action} with an old sign-in`);
 }
 await assert.rejects(()=>requireDataset(caller('owner'),'payments','read',{allows,clock}),{status:400});
 await assert.rejects(()=>requireDataset(caller('owner'),'parties','delete',{allows,clock}),{status:400});
});

test('the staff export grant still covers people, tasks and activities only',async()=>{
 const membership={tenantId,identityId,role:'staff',status:'active',coreProfile:'manager',coreExport:true,version:3};
 const auditSession={tenantId,identityId,mfaVerifiedAt:new Date(NOW),membershipVersion:3,membership,identity:{identityId,status:'active'},tenant:{tenantId,status:'active'}};
 for(const dataset of ALL){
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

test('the case report offers the due time and whether the case is escalated, as chosen columns',()=>{
 const {fields,source}=REPORT_DATASETS.service_cases;
 assert.deepEqual(Object.keys(fields),['queueName','status','openedAt','lastChangedAt','closedAt','reopenedCount','dueAt','escalated']);
 assert.deepEqual([fields.dueAt.column,fields.dueAt.type,fields.dueAt.plainDate],['due_at','date',false]);
 assert.deepEqual([fields.escalated.column,fields.escalated.type],['escalated','text']);
 assert.match(source,/c\.due_at,CASE WHEN c\.escalated THEN 'yes' ELSE 'no' END AS escalated/);
});

test('the module map comes from the datasets',()=>{
 assert.deepEqual({...DATASET_MODULE},{leads:'sales',opportunities:'sales',gifts:'fundraising',pledges:'fundraising',grants:'grants',grant_milestones:'grants',events:'events',event_registrations:'events',volunteer_signups:'volunteer',volunteer_hours:'volunteer',payment_records:'payments',settlements:'payments',offline_payments:'payments',marketing_campaigns:'marketing',memberships:'membership',membership_dues:'membership',service_cases:'service'});
});

test('payments recorded by hand show what is still held, keep dates as dates and never say test only',()=>{
 const spec=REPORT_DATASETS.offline_payments;
 assert.deepEqual(Object.keys(spec.fields),['recordType','status','paidFor','partyId','eventName','termVersion','method','reference','amountText','amountMinor',
  'returnedText','returnedMinor','netText','netMinor','currency','currencyScale','receivedOn','returnedOn','recordedAt']);
 assert.deepEqual(spec.fixedColumns,['recordType']);
 assert.deepEqual([spec.module,spec.readRoles,spec.exportRoles,spec.recentAuth,spec.savable,spec.schedulable],['payments',['owner','admin'],['owner','admin'],true,false,false]);
 assert.deepEqual(['receivedOn','returnedOn','recordedAt'].map(name=>[spec.fields[name].type,spec.fields[name].plainDate]),[['date',true],['date',true],['date',false]]);
 assert.equal(spec.fields.partyId.person,true);
 assert.match(spec.source,/'Recorded by hand' AS record_type/);
 assert.doesNotMatch(spec.source,/test only/i);
 assert.match(spec.source,/CASE WHEN x\.status='void' THEN 0 ELSE x\.amount_minor-x\.returned_minor END\) AS net_minor/);
 // Nothing typed about why, and no internal identifiers of the request or the staff member.
 assert.doesNotMatch(spec.source,/reason|request_id|actor_identity_id/);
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

// Injected datasets, so the recent sign-in and narrowed role rules are proved apart from the shipped ones.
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
 for(const [role,hidden] of [['owner',[]],['admin',['owners_only']],['viewer',['volunteer_hours','payment_records','settlements','offline_payments','marketing_campaigns','memberships','membership_dues','service_cases','vault','owners_only','unsaved']]]){
  const {service,calls}=reporting();
  await service.listReports(caller(role));
  assert.deepEqual(calls[0].values[2],hidden,role);
 }
 const {service,calls}=reporting({saved:'owners_only'});
 // Update answers "not found" so it cannot be used to learn that a closed report exists.
 for(const [path,call] of Object.entries(paths(service,caller('admin'),'owners_only')))await assert.rejects(call,{status:path==='update'?404:403},path);
 assert.deepEqual(calls.filter(call=>!call.sql.includes('report:current')),[]);
 // Moving a closed report onto an open dataset is refused too, and an open one onto a closed dataset keeps 403.
 await assert.rejects(()=>reporting({saved:'parties'}).service.updateReport({...caller('admin'),reportId,expectedVersion:1,name:'n',definition:definition('owners_only')}),{status:403});
 await assert.rejects(()=>service.updateReport({...caller('admin'),reportId,expectedVersion:1,name:'n',definition:definition('parties')}),{status:404});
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
 await assert.rejects(atCreate.create,{status:404});assert.equal(atCreate.row,null);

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

test('a role that may not export never gets more rows than the preview',async()=>{
 const rows=Array.from({length:150},()=>({status:'open'}));
 const run=async(_,fn)=>fn({query:async()=>({rows})});
 const service=createCrmReportingService({datasets:defineReportDatasets({vault:complete}),tenantPool:{withTenantSession:run},moduleService:{authorize:async()=>({allowed:true})}});
 for(const [role,count] of [['owner',150],['admin',100]]){
  const result=await service.executeReport({...caller(role),definition:definition('vault')});
  assert.equal(result.rows.length,count,role);
  assert.equal(result.truncated,count<150,role);
 }
});

test('a dataset without a table, id, date, fields or known module stops start-up',()=>{
 for(const key of ['table','id','date','fields']){
  const {[key]:omitted,...spec}=complete;
  assert.throws(()=>defineReportDatasets({vault:spec}),new RegExp(`vault.*${key}`),key);
 }
 for(const [key,value] of [['table',''],['id',''],['date',7],['fields',{}],['fields',{status:{type:'text'}}],['fields',{status:{column:'status',type:'money'}}],['module','vaults']])
  assert.throws(()=>defineReportDatasets({vault:{...complete,[key]:value}}),new RegExp(`vault.*${key}`),`${key}=${JSON.stringify(value)}`);
 assert.throws(()=>defineReportDatasets({vault:{...complete,source:()=>''}}),/vault.*source/);
});

test('a defined dataset keeps its own frozen roles and fields',()=>{
 const readRoles=['owner','admin'],exportRoles=['owner'],fields={status:{column:'status',type:'text'}};
 const {vault}=defineReportDatasets({vault:{...complete,readRoles,exportRoles,fields}});
 readRoles.push('viewer');exportRoles.push('admin');fields.secret={column:'secret',type:'text'};fields.status.column='secret';
 assert.deepEqual([vault.readRoles,vault.exportRoles],[['owner','admin'],['owner']]);
 assert.deepEqual(vault.fields,{status:{column:'status',type:'text',plainDate:false}});
 for(const part of [vault.readRoles,vault.exportRoles,vault.fields,vault.fields.status])assert.ok(Object.isFrozen(part));
});

test('a wrong fixed column stops start-up, and a defined one cannot be removed later',()=>{
 for(const fixedColumns of ['status',['missing'],['toString'],['status','status']])
  assert.throws(()=>defineReportDatasets({vault:{...complete,fixedColumns}}),/vault.*fixedColumns/,JSON.stringify(fixedColumns));
 assert.throws(()=>defineReportDatasets({vault:{...complete,fixedColumn:['status']}}),/vault.*fixedColumn/);
 for(const spec of [{adminOnlyColumn:''},{adminOnlyColum:'internal'}])assert.throws(()=>defineReportDatasets({vault:{...complete,...spec}}),/vault.*adminOnlyColum/);
 const fixedColumns=['status'],{vault}=defineReportDatasets({vault:{...complete,fixedColumns}});
 fixedColumns.pop();
 assert.deepEqual(vault.fixedColumns,['status']);
 assert.ok(Object.isFrozen(vault.fixedColumns));
});

test('two datasets with one key stop start-up',()=>{
 assert.deepEqual(Object.keys(defineReportDatasets({vault:complete},{other:complete})),['vault','other']);
 assert.throws(()=>defineReportDatasets({vault:complete},{vault:complete}),/vault.*twice/);
});

test('a role refusal on update and schedule create reads the same as a missing report',async()=>{
 const update=(service,role)=>service.updateReport({...caller(role),reportId,expectedVersion:1,name:'n',definition:definition('owners_only')});
 for(const role of ['admin','viewer'])
  await assert.rejects(()=>update(reporting({saved:'owners_only'}).service,role),{status:404,message:'Saved report was not found.'},role);
 // Someone who can read the report but not change it is told so plainly.
 await assert.rejects(()=>reporting({saved:'parties'}).service.updateReport({...caller('viewer'),reportId,expectedVersion:1,name:'n',definition:definition('parties')}),{status:403});
 // A wrong version must not tell the two apart either.
 for(const reportVersion of [1,9]){
  const f=schedules('owners_only');f.role='admin';
  await assert.rejects(()=>f.service.createSchedule({tenantId,actorIdentityId:identityId,actorRole:'owner',reportId,reportVersion,dueAt:'2027-01-02T14:00:00.000Z'}),{status:404,message:'Saved report not found.'},`version ${reportVersion}`);
  assert.equal(f.row,null);
 }
});

test('delegated staff export still needs a role that reads the dataset',async()=>{
 const membership={tenantId,identityId,role:'staff',status:'active',coreProfile:'manager',coreExport:true,version:3};
 const auditSession={tenantId,identityId,mfaVerifiedAt:new Date(NOW),membershipVersion:3,membership,identity:{identityId,status:'active'},tenant:{tenantId,status:'active'}};
 const datasets=defineReportDatasets({tasks:{...complete,table:'crm_tasks'}});
 await assert.rejects(()=>requireDataset({...caller('staff'),auditSession},'tasks','export',{datasets,allows,clock}),{status:403});
});

test('the report gate and the session service use one recent sign-in window',async()=>{
 assert.equal(RECENT_AUTH_MS,15*60_000);
 const sessions=createSessionService({clock:()=>NOW,repository:Object.fromEntries(['createSession','getSession','revokeSessions','getIdentity','getMembership','listMemberships','getTenantState'].map(method=>[method,async()=>null]))});
 for(const age of [RECENT_AUTH_MS,RECENT_AUTH_MS+1]){
  const call=()=>requireDataset(caller('owner',age),'vault','read',{datasets:injected,allows,clock});
  if(sessions.isRecent(session('owner',age)))await call();
  else await assert.rejects(call,{status:403},String(age));
 }
});

test('volunteer hours need the module switched on, as the hours screen does',async()=>{
 for(const action of ['read','export']){
  const seen=[];
  await requireDataset(caller('owner'),'volunteer_hours',action,{clock,allows:async(code,act)=>{seen.push(`${code}:${act}`);return true;}});
  assert.deepEqual(seen,['core:write','volunteer:write'],action);
 }
});

test('a timestamp is written to CSV as UTC, whatever the server time zone',()=>{
 assert.equal(csvFromRows([{startsAt:new Date('2026-07-01T23:15:00Z')}],['startsAt']).csv,'startsAt\r\n2026-07-01T23:15:00.000Z\r\n');
});

test('a saved report list asks each module once per permission, whichever dataset comes first',async()=>{
 const guarded={...REPORT_DATASETS.volunteer_hours,savable:true},readable=REPORT_DATASETS.volunteer_signups;
 for(const order of [{guarded,readable},{readable,guarded}]){
  const calls=[];
  // A suspended module still reads but refuses writes.
  const service=createCrmReportingService({datasets:defineReportDatasets(order),clock,
   tenantPool:{withTenantSession:async(_,run)=>run({query:async(sql,values)=>{calls.push(values);return {rows:[]};}})},
   moduleService:{authorize:async({code,action})=>({allowed:code!=='volunteer'||action!=='write'})}});
  await service.listReports(caller('owner'));
  assert.deepEqual(calls[0][2],['guarded'],Object.keys(order).join(' then '));
 }
});
