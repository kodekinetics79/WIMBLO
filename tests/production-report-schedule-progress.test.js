import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {PERSISTENCE_CODES as C,PersistenceError} from '../server/persistence/contract.js';
import {createCrmReportScheduleService} from '../server/production/crmReportScheduleService.js';

const timeout=()=>new PersistenceError(C.TIMEOUT,'statement timeout',{pgCode:'57014'});
const dataError=()=>new PersistenceError(C.UNAVAILABLE,'division by zero',{pgCode:'22012'});
const lost=()=>new PersistenceError(C.UNAVAILABLE,'connection lost',{pgCode:'57P01'});

// Two due schedules of one tenant: the oldest reads leads (which fails), the newer reads parties (which works).
function fixture(fault){
 const tenantId=randomUUID(),actor=randomUUID();
 const row=(dataset,due)=>({schedule_id:randomUUID(),report_id:dataset,report_version:1,owner_identity_id:actor,due_at:due,status:'pending',version:1,created_at:due,updated_at:due});
 const bad=row('leads','2027-01-01T00:00:00Z'),good=row('parties','2027-01-02T00:00:00Z');
 const f={tenantId,bad,good,fault,badReads:0,at:Date.parse('2027-02-01T00:00:00Z'),logged:[]};
 const rows=[bad,good];
 const session={query:async(sql,args)=>{
  if(sql.includes('schedule:role'))return {rows:[{role:'admin'}]};
  if(sql.includes('schedule:modules'))return {rows:[]};
  if(sql.includes('schedule:report'))return {rows:[{dataset:args[1],version:1,definition:{dataset:args[1],columns:[args[1]==='leads'?'source':'displayName']}}]};
  if(sql.includes('schedule:due')){
   const [,,attempted=[],behind=[]]=args;
   const rank=item=>behind.indexOf(item.schedule_id)+1;
   return {rows:rows.filter(item=>item.status==='pending'&&!attempted.includes(item.schedule_id)&&(!args[4]||item.schedule_id===args[4]))
    .sort((a,b)=>rank(a)-rank(b)||a.due_at.localeCompare(b.due_at)).slice(0,1)};
  }
  if(sql.includes('schedule:retire'))return {rows:rows.filter(item=>item.schedule_id===args[1]&&item.status==='pending')};
  if(sql.includes('schedule:finish')){
   const item=rows.find(candidate=>candidate.schedule_id===args[1]);
   Object.assign(item,{status:args[2]});return {rows:[item]};
  }
  if(sql.includes('schedule:size'))return {rows:[{fits:true}]};
  if(sql.includes('FROM leads')){f.badReads++;if(f.fault)throw f.fault();return {rows:[]};}
  if(sql.includes('FROM parties'))return {rows:[]};
  throw Error('Unexpected query '+sql);
 }};
 const tenantPool={withTransaction:async(_,fn)=>fn(session),
  withTenantSession:async()=>({rows:rows.some(item=>item.status==='pending')?[1]:[]})};
 f.worker=()=>createCrmReportScheduleService({tenantPool,moduleService:{authorize:async()=>({allowed:true})},clock:()=>new Date(f.at),log:entry=>f.logged.push(entry)});
 // One worker poll. A failing report surfaces its error so the worker can log the cause.
 f.poll=async(service,limit=1)=>{try{return await service.runDue({tenantId,limit});}catch(error){return {error};}};
 return f;
}

for(const [label,fault] of [['data error',dataError]]){
 test(`a report that always raises a ${label} does not block later schedules and is failed after five attempts`,async()=>{
  const f=fixture(fault),service=f.worker();
  assert.equal((await f.poll(service)).error.message,fault().message);
  assert.deepEqual(await f.poll(service),{ready:1,failed:0});
  assert.equal(f.good.status,'ready');
  for(let attempt=2;attempt<5;attempt++){assert.ok((await f.poll(service)).error);assert.equal(f.bad.status,'pending');}
  assert.deepEqual(await f.poll(service),{ready:0,failed:1});
  assert.equal(f.bad.status,'failed');
  assert.equal(f.badReads,5);
  assert.deepEqual(f.logged,[{level:'error',event:'report_schedule_retired',tenantId:f.tenantId,scheduleId:f.bad.schedule_id,code:fault().code,pgCode:'22012'}]);
 });
}

test('a statement timeout never fails a schedule: it rests for fifteen minutes and others progress',async()=>{
 const f=fixture(timeout),service=f.worker();
 for(let round=0;round<8;round++){
  assert.equal((await f.poll(service)).error.message,'statement timeout');
  assert.equal(f.badReads,round+1);
  // Resting: not even selected, so it cannot repeat on every poll.
  f.at+=14*60_000;
  await f.poll(service);await f.poll(service);
  assert.equal(f.badReads,round+1);
  f.at+=60_000;
 }
 assert.equal(f.bad.status,'pending');
 assert.equal(f.good.status,'ready');
 f.fault=null;
 assert.deepEqual(await f.poll(service),{ready:1,failed:0});
 assert.deepEqual(f.logged,[]);
});

test('one batch prepares later schedules past a failing one and tries each row once',async()=>{
 const f=fixture(timeout);
 assert.ok((await f.poll(f.worker(),10)).error);
 assert.equal(f.good.status,'ready');
 assert.equal(f.bad.status,'pending');
 assert.equal(f.badReads,1);
});

test('an outage never fails a schedule, and later schedules still get their turn',async()=>{
 for(const fault of [lost,()=>new Error('Connection failed'),()=>new PersistenceError(C.TIMEOUT,'Query read timeout')]){
  const f=fixture(fault),service=f.worker();
  for(let attempt=0;attempt<12;attempt++)await f.poll(service);
  assert.equal(f.bad.status,'pending');
  assert.equal(f.good.status,'ready');
  f.fault=null;
  assert.deepEqual(await f.poll(service),{ready:1,failed:0});
 }
});

test('failure counts are in-process: a restarted worker starts again from zero and still progresses',async()=>{
 const f=fixture(dataError);let service=f.worker();
 for(let attempt=0;attempt<4;attempt++){service=f.worker();await f.poll(service);}
 assert.equal(f.bad.status,'pending');
 await f.poll(service);
 assert.equal(f.good.status,'ready');
});
