import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createCrmReportScheduleService} from '../server/production/crmReportScheduleService.js';
import {runWorker} from '../server/production/worker.js';

function fixture(){
 const tenantId=randomUUID(),actorIdentityId=randomUUID(),reportId=randomUUID();
 const ctx={tenantId,actorIdentityId,actorRole:'admin'},dueAt='2027-01-02T14:00:00.000Z';
 const report={dataset:'leads',definition:{dataset:'leads',columns:['source']},version:1};
 const f={ctx,report,now:'2027-01-01T12:00:00Z',dueAt,role:'admin',disabled:null,inputs:{...ctx,reportId,reportVersion:1,dueAt},reads:0};
 const session={query:async(sql,args)=>{
  const row=f.row;
  if(sql.includes('schedule:role'))return {rows:[{role:f.role}]};
  if(sql.includes('schedule:modules'))return {rows:[]};
  if(sql.includes('schedule:report'))return {rows:[report]};
  if(sql.includes('schedule:existing'))return {rows:row&&Date.parse(row.due_at)===Date.parse(args[4])?[row]:[]};
  if(sql.includes('schedule:create')){
   const [tenant_id,schedule_id,report_id,report_version,owner_identity_id,due_at,created_at]=args;
   f.row={tenant_id,schedule_id,report_id,report_version,owner_identity_id,due_at,created_at,updated_at:created_at,completed_at:null,status:'pending',version:1};
   return {rows:[f.row]};
  }
  if(sql.includes('schedule:due'))return {rows:row?.status==='pending'&&Date.parse(row.due_at)<=Date.parse(args[1])?[row]:[]};
  if(sql.includes('schedule:list'))return {rows:row?[row]:[]};
  if(sql.includes('schedule:get'))return {rows:row&&row.owner_identity_id===args[2]?[row]:[]};
  if(sql.includes('schedule:finish')){
   if(row.status!=='pending')return {rows:[]};
   Object.assign(row,{status:args[2],result:JSON.parse(args[3]),updated_at:args[4],completed_at:args[4],version:2});
   return {rows:[row]};
  }
  if(sql.includes('schedule:size'))return {rows:[{fits:!f.oversize}]};
  if(sql.includes('FROM leads')){
   f.reads++;assert.equal(args[0],tenantId);
   if(f.outage)throw Error('Connection failed');
   return {rows:[{source:'Referral'}]};
  }
  throw Error('Unexpected schedule query '+sql);
 }};
 f.transactions=0;
 const tenantPool={
  withTransaction:async(id,fn)=>{assert.equal(id,tenantId);f.transactions++;return fn(session);},
  withTenantSession:async(id,fn)=>{assert.equal(id,tenantId);return fn({query:async(sql,args)=>{
   assert.match(sql,/schedule:pending/);assert.doesNotMatch(sql,/FOR UPDATE/);
   return {rows:f.row?.status==='pending'&&Date.parse(f.row.due_at)<=Date.parse(args[1])?[{due:1}]:[]};
  }});}
 };
 const moduleService={authorize:async({code},active)=>{assert.equal(active,session);return {allowed:f.disabled!==code};}};
 f.service=createCrmReportScheduleService({tenantPool,moduleService,clock:()=>new Date(f.now)});
 f.run=()=>f.service.runDue({tenantId});
 return f;
}

test('one-time preparation binds the saved version and creates a private, bounded result only when due',async()=>{
 const f=fixture(),{schedule}=await f.service.createSchedule(f.inputs);
 assert.equal(schedule.status,'pending');assert.equal(schedule.dueAt,f.dueAt);
 const input={...f.ctx,scheduleId:schedule.scheduleId};
 await assert.rejects(()=>f.service.readResult(input),{status:409});
 assert.deepEqual(await f.run(),{ready:0,failed:0});
 f.now=f.dueAt;assert.deepEqual(await f.run(),{ready:1,failed:0});
 assert.deepEqual(await f.run(),{ready:0,failed:0});
 const {result}=await f.service.readResult(input);
 assert.deepEqual(result,{dataset:'leads',columns:['source'],rows:[{source:'Referral'}],truncated:false});
 assert.equal(f.reads,1);
 const list=await f.service.listSchedules(f.ctx);
 assert.equal(list.schedules[0].status,'ready');assert.equal('result' in list.schedules[0],false);
 await assert.rejects(()=>f.service.readResult({...input,actorIdentityId:randomUUID()}),{status:404});
 await assert.rejects(()=>f.service.cancelSchedule(input),{status:409});
 f.disabled='sales';await assert.rejects(()=>f.service.readResult(input),{status:403});
 f.disabled=null;f.report.version++;await assert.rejects(()=>f.service.readResult(input),{status:409});
});

test('a cancelled schedule cannot be prepared or cancelled again',async()=>{
 const f=fixture(),{schedule}=await f.service.createSchedule(f.inputs);
 const input={...f.ctx,scheduleId:schedule.scheduleId};
 await assert.rejects(()=>f.service.cancelSchedule({...input,actorIdentityId:randomUUID()}),{status:404});
 assert.equal((await f.service.cancelSchedule(input)).schedule.status,'cancelled');
 await assert.rejects(()=>f.service.cancelSchedule(input),{status:409});
 f.now=f.dueAt;assert.deepEqual(await f.run(),{ready:0,failed:0});assert.equal(f.reads,0);
});

test('invalid, expired and unauthorized requests cannot schedule work',async()=>{
 const f=fixture();
 for(const dueAt of [f.now,'2027-02-29T12:00:00Z','2027-05-02','2027-05-01T12:00:00+02:00']){
  await assert.rejects(()=>f.service.createSchedule({...f.inputs,dueAt}),{status:400});
 }
 await assert.rejects(()=>f.service.createSchedule({...f.inputs,actorRole:'staff'}),{status:403});
 await assert.rejects(()=>f.service.createSchedule({...f.inputs,reportVersion:2}),{status:409});
 f.role=null;await assert.rejects(()=>f.service.createSchedule(f.inputs),{status:403});
 assert.equal(f.row,undefined);
});

test('due schedules fail closed on changed access, stale definitions and oversized results',async()=>{
 for(const change of [f=>f.role='staff',f=>f.disabled='sales',f=>f.disabled='core',f=>f.report.version++,f=>f.report.dataset='tasks',f=>f.oversize=true]){
  const f=fixture();await f.service.createSchedule(f.inputs);f.now=f.dueAt;change(f);
  assert.deepEqual(await f.run(),{ready:0,failed:1});assert.equal(f.row.result,null);assert.equal(f.reads,f.oversize?1:0);
 }
 const f=fixture();await f.service.createSchedule(f.inputs);f.now=f.dueAt;f.outage=true;
 await assert.rejects(f.run,/Connection failed/);assert.equal(f.row.status,'pending');
});

test('worker polls tenant schedules even with an idle queue and isolates preparation failures',async()=>{
 const controller=new AbortController(),seen=[],logs=[];
 await runWorker({repository:{claim:async()=>[],complete:async()=>{},retry:async()=>{}},handlers:{noop:async()=>{}},
  tenantIds:['one','two'],signal:controller.signal,log:event=>logs.push(event),sleepFn:async()=>controller.abort(),
  reportScheduleService:{runDue:async({tenantId})=>{seen.push(tenantId);if(tenantId==='one')throw Error('private detail');return {ready:0,failed:0};}}});
 assert.deepEqual(seen,['one','two']);assert.equal(logs.length,1);assert.doesNotMatch(JSON.stringify(logs),/private detail/);
});

test('one slow schedule leaves a free worker slot for another tenant and shutdown drains both',async()=>{
 const controller=new AbortController(),order=[];
 const service={runDue:async({tenantId})=>{
  if(tenantId==='slow')await new Promise(resolve=>setImmediate(resolve));
  order.push(tenantId);
 }};
 const repository={claim:async({tenantId})=>{if(tenantId==='other')controller.abort();return [];},complete:async()=>{},retry:async()=>{}};
 await runWorker({repository,handlers:{noop:async()=>{}},concurrency:2,tenantIds:['slow','other'],
  signal:controller.signal,reportScheduleService:service,sleepFn:async()=>controller.abort()});
 assert.deepEqual(order,['other','slow']);
});

test('long tenant sweeps still give durable jobs a turn between schedule polls',async()=>{
 const controller=new AbortController(),seen=[];
 let instant=0;
 const repository={claim:async({tenantId})=>{seen.push('claim '+tenantId);controller.abort();return [];},complete:async()=>{},retry:async()=>{}};
 const reportScheduleService={runDue:async({tenantId})=>{instant+=6000;seen.push('schedule '+tenantId);if(seen.length>=3)controller.abort();}};
 await runWorker({repository,reportScheduleService,handlers:{noop:async()=>{}},concurrency:1,tenantIds:['one','two'],
  signal:controller.signal,now:()=>instant,sleepFn:async()=>{}});
 assert.deepEqual(seen,['schedule one','schedule two','claim one']);
});

test('idle report polling does not wait for the tenant write gate',async()=>{
 const f=fixture();await f.service.createSchedule(f.inputs);const before=f.transactions;
 assert.deepEqual(await f.run(),{ready:0,failed:0});
 assert.equal(f.transactions,before);
});

test('the same owner, report version and instant reuse one occurrence even after cancellation',async()=>{
 const f=fixture(),first=await f.service.createSchedule(f.inputs);
 assert.deepEqual(await f.service.createSchedule({...f.inputs,dueAt:'2027-01-02T14:00:00Z'}),first);
 const cancelled=await f.service.cancelSchedule({...f.ctx,scheduleId:first.schedule.scheduleId});
 f.now=f.dueAt;
 assert.deepEqual(await f.service.createSchedule(f.inputs),cancelled);
 f.disabled='sales';await assert.rejects(()=>f.service.createSchedule(f.inputs),{status:403});
});

test('old prepared Sales rows with non-cent currencies do not expose ambiguous cents',async()=>{
 const f=fixture();
 f.report.definition.columns=['expectedValueCents','currency'];
 const {schedule}=await f.service.createSchedule(f.inputs);
 f.now=f.dueAt;
 await f.run();
 f.row.result.rows=['JPY','KWD','USD'].map(currency=>({currency,expectedValueCents:234}));
 const input={...f.ctx,scheduleId:schedule.scheduleId};
 const {result}=await f.service.readResult(input);
 assert.deepEqual(result.rows.map(row=>row.expectedValueCents),[null,null,234]);
 assert.equal(f.row.result.rows[0].expectedValueCents,234);
 f.report.definition.columns=['expectedValueCents'];
 f.row.result.rows=[{expectedValueCents:234}];
 assert.deepEqual((await f.service.readResult(input)).result.rows,[{expectedValueCents:234}]);
});
