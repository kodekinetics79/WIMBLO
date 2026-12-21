import test from 'node:test';
import assert from 'node:assert/strict';
import {runWorker,startWorkerRuntime} from '../server/production/worker.js';

test('worker polls an injected local receiver despite a failed report and permits a durable job claim',async()=>{
 const calls=[],log=[],controller=new AbortController();
 const noticeService={async dispatchDue(tenantId){calls.push(['notice',tenantId]);}};
 const runtime=await startWorkerRuntime({config:{processRole:'worker'},signal:controller.signal,
  handlers:{review:async()=>{}},noticeService,tenantIds:['one'],
  reportScheduleService:{runDue:async()=>{throw new Error('private message');}},
  repository:{claim:async({tenantId})=>{calls.push(['claim',tenantId]);controller.abort();return [];},complete:async()=>{},retry:async()=>{}},
  run:options=>runWorker({...options,log:item=>log.push(item),pollIntervalMs:1})
 });
 await runtime.running;
 await runtime.close();
 assert.deepEqual(calls,[['notice','one'],['claim','one']]);
 assert.deepEqual(log,[{level:'error',event:'worker_schedule_failed',tenantId:'one'}]);
});
