import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {runWorker,startWorkerRuntime} from '../server/production/worker.js';

const leasedJob=(tenantId,index)=>({tenantId,jobId:randomUUID(),kind:'work.run',idempotencyKey:`work-${index}`,payload:{index},version:2,attempts:1,maxAttempts:5,state:'leased',leaseOwner:'fairness-worker'});

test('worker polling retains its round-robin position so a busy tenant cannot starve the next tenant',async()=>{
 const tenantA=randomUUID(),tenantB=randomUUID(),controller=new AbortController(),handled=[];let sequence=0,tenantBAvailable=true;
 const repository={
  async claim({tenantId}){
   if(tenantId===tenantA)return [leasedJob(tenantA,++sequence)];
   if(tenantId===tenantB&&tenantBAvailable){tenantBAvailable=false;return [leasedJob(tenantB,++sequence)];}
   return [];
  },
  async complete(job){return {...job,state:'completed'};},
  async retry(){throw new Error('unexpected retry');}
 };
 await runWorker({repository,handlers:{'work.run':async job=>{handled.push(job.tenantId);if(job.tenantId===tenantB||handled.length===3)controller.abort();}},signal:controller.signal,concurrency:1,tenantIds:[tenantA,tenantB],pollIntervalMs:1,workerId:'fairness-worker'});
 assert.deepEqual(handled,[tenantA,tenantB]);
});

test('worker runtime derives a heartbeat safely below the configured lease',async()=>{
 let received;
 const runtime=await startWorkerRuntime({config:{processRole:'worker',limits:{jobConcurrency:2,jobLeaseMs:5_000}},repository:{},handlers:{},tenantIds:[],signal:AbortSignal.abort(),run:async options=>{received=options;}});
 await runtime.close();
 assert.equal(received.concurrency,2);
 assert.equal(received.heartbeatIntervalMs,1_666);
 assert.ok(received.heartbeatIntervalMs<5_000);
});

test('worker runtime hands the configured idle poll interval to the polling loop and leaves the loop default when unset',async()=>{
 const seen=[];
 for(const limits of [{jobConcurrency:1,jobIdlePollMs:30_000},{jobConcurrency:1}]){
  const runtime=await startWorkerRuntime({config:{processRole:'worker',limits},repository:{},handlers:{},tenantIds:[],signal:AbortSignal.abort(),run:async options=>{seen.push(options.pollIntervalMs);}});
  await runtime.close();
 }
 assert.deepEqual(seen,[30_000,undefined]);
});

test('worker runtime refuses lease edges that cannot satisfy the production heartbeat contract',async()=>{
 for(const jobLeaseMs of [4_999,300_001,1.5,Number.NaN]){
  let polled=0;
  await assert.rejects(()=>startWorkerRuntime({config:{processRole:'worker',limits:{jobConcurrency:1,jobLeaseMs}},repository:{},handlers:{},tenantIds:[],signal:AbortSignal.abort(),run:async()=>{polled++;}}),/lease/i);
  assert.equal(polled,0);
 }
});

test('bounded worker verification aborts at its deadline and rejects false completion counts',async()=>{
 const module=await import('../scripts/worker-verification.mjs').catch(()=>({}));
 assert.equal(typeof module.runBoundedWorkerVerification,'function');
 const deadlineController=new AbortController();
 await assert.rejects(()=>module.runBoundedWorkerVerification({controller:deadlineController,deadlineMs:10,expectedHandled:2,handled:()=>0,run:signal=>new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))}),/deadline/i);
 assert.equal(deadlineController.signal.aborted,true);
 await assert.rejects(()=>module.runBoundedWorkerVerification({controller:new AbortController(),deadlineMs:100,expectedHandled:2,handled:()=>1,run:async()=>{}}),/exactly 2/i);
 assert.equal(await module.runBoundedWorkerVerification({controller:new AbortController(),deadlineMs:100,expectedHandled:2,handled:()=>2,run:async()=>{}}),2);
});

test('bounded worker verification deadline keeps a child alive until a pending worker is aborted',()=>{
 const helperUrl=new URL('../scripts/worker-verification.mjs',import.meta.url).href;
 const script=`
  import {runBoundedWorkerVerification} from ${JSON.stringify(helperUrl)};
  const controller=new AbortController();
  const started=Date.now();
  try {
   await runBoundedWorkerVerification({
    controller,
    deadlineMs:40,
    expectedHandled:2,
    handled:()=>0,
    run:signal=>new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))
   });
   process.exitCode=10;
  } catch(error) {
   console.log(JSON.stringify({message:error.message,aborted:controller.signal.aborted,elapsed:Date.now()-started}));
  }
 `;
 const result=spawnSync(process.execPath,['--input-type=module','--eval',script],{encoding:'utf8',timeout:2_000});
 assert.equal(result.status,0,result.stderr||`child exited ${result.status}`);
 const outcome=JSON.parse(result.stdout.trim());
 assert.match(outcome.message,/deadline/i);
 assert.equal(outcome.aborted,true);
 assert.ok(outcome.elapsed>=25,`deadline fired too early after ${outcome.elapsed}ms`);
});

test('bounded worker verification clears its deadline after exact success',()=>{
 const helperUrl=new URL('../scripts/worker-verification.mjs',import.meta.url).href;
 const script=`
  import {runBoundedWorkerVerification} from ${JSON.stringify(helperUrl)};
  await runBoundedWorkerVerification({controller:new AbortController(),deadlineMs:2_000,expectedHandled:2,handled:()=>2,run:async()=>{}});
  console.log('done');
 `;
 const started=Date.now();
 const result=spawnSync(process.execPath,['--input-type=module','--eval',script],{encoding:'utf8',timeout:1_000});
 const elapsed=Date.now()-started;
 assert.equal(result.status,0,result.stderr||`child exited ${result.status}`);
 assert.equal(result.stdout.trim(),'done');
 assert.ok(elapsed<1_000,`cleared deadline kept child alive for ${elapsed}ms`);
});

test('slow webhook receivers take their own few slots and never the ones jobs and notices use',async()=>{
 const controller=new AbortController(),notices=new Set(),hooked=[],tenants=['slow1','slow2','slow3','fast'];
 let release;const hang=new Promise(resolve=>{release=resolve;});
 controller.signal.addEventListener('abort',()=>release());
 const stop=setTimeout(()=>controller.abort(),2000);
 await runWorker({handlers:{review:async()=>{}},tenantIds:tenants,concurrency:1,webhookConcurrency:3,pollIntervalMs:1,busyPollIntervalMs:1,signal:controller.signal,log:()=>{},
  repository:{claim:async()=>[],complete:async()=>{},retry:async()=>{}},
  noticeService:{dispatchDue:async tenantId=>{notices.add(tenantId);if(notices.size===tenants.length&&hooked.length===3)controller.abort();}},
  webhookService:{dispatchDue:tenantId=>{hooked.push(tenantId);return tenantId.startsWith('slow')?hang:Promise.resolve();}}});
 clearTimeout(stop);
 assert.deepEqual([...notices].sort(),[...tenants].sort(),'other work carried on while three receivers hung');
 assert.deepEqual(hooked.slice(0,3),['slow1','slow2','slow3']);
 assert.equal(hooked.filter(id=>id.startsWith('slow')).length,3,'a tenant still sending is not asked again');
});
