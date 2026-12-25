import test from 'node:test';
import assert from 'node:assert/strict';
import {runWorker,createTenantIdCache} from '../server/production/worker.js';
import {classifyError} from '../server/persistence/pool.js';

// A real PostgreSQL 22P02 quotes the rejected value in its message.
const rejected=()=>classifyError(Object.assign(new Error('invalid input syntax for type uuid: "alice@example.com"'),{code:'22P02'}));
const run=async options=>{
 const log=[],controller=new AbortController();
 await runWorker({handlers:{review:async()=>{}},tenantIds:['one'],pollIntervalMs:1,signal:controller.signal,log:item=>log.push(item),...options(controller)});
 return log;
};

test('a failed job keeps its error code and SQLSTATE but never the message text',async()=>{
 const retried=[];let handed=false;
 await run(controller=>({handlers:{review:async()=>{throw rejected();}},repository:{
  claim:async()=>{if(handed)return [];handed=true;return [{tenantId:'one',jobId:'j',kind:'review',version:1,attempts:1,maxAttempts:5}];},
  complete:async()=>{},retry:async value=>{retried.push(value);controller.abort();}}}));
 assert.equal(retried[0].errorCode,'PERSISTENCE_INVALID');
 assert.match(retried[0].errorDetail,/22P02/);
 assert.doesNotMatch(JSON.stringify(retried),/alice/);
});

test('schedule and notice failures log a bounded cause without the message',async()=>{
 const log=await run(controller=>({
  reportScheduleService:{runDue:async()=>{throw rejected();}},
  noticeService:{dispatchDue:async()=>{throw Object.assign(new TypeError('alice@example.com'),{code:'X'.repeat(500),constraint:'parties_pkey'});}},
  repository:{claim:async()=>{controller.abort();return [];},complete:async()=>{},retry:async()=>{}}}));
 assert.deepEqual(log,[
  {level:'error',event:'worker_schedule_failed',tenantId:'one',code:'PERSISTENCE_INVALID',errorClass:'PersistenceError',pgCode:'22P02'},
  {level:'error',event:'worker_notice_failed',tenantId:'one',errorClass:'TypeError',constraint:'parties_pkey'}]);
});

test('claim, settle and tenant list failures do not log message text',async()=>{
 let handed=false;
 const claim=await run(controller=>({repository:{claim:async()=>{controller.abort();throw rejected();},complete:async()=>{},retry:async()=>{}}}));
 const settle=await run(controller=>({repository:{claim:async()=>{if(handed)return [];handed=true;return [{tenantId:'one',jobId:'j',kind:'review',version:1}];},
  complete:async()=>{throw rejected();},retry:async()=>{controller.abort();throw rejected();}}}));
 const stale=[];let calls=0;
 const list=createTenantIdCache(async()=>{if(calls++)throw rejected();return ['one'];},{ttlMs:0,log:item=>stale.push(item)});
 await list();await list();
 assert.deepEqual([claim,settle,stale].map(entries=>entries.map(item=>[item.event,item.pgCode])),
  [[['worker_claim_failed','22P02']],[['worker_job_settle_failed','22P02']],[['worker_tenant_list_stale','22P02']]]);
 assert.doesNotMatch(JSON.stringify([claim,settle,stale]),/alice/);
});
