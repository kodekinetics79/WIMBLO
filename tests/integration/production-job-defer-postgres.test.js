import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {createProductionHarness} from '../e2e/production-harness.mjs';
import {createJobRepository} from '../../server/production/jobRepository.js';

const root=resolve(import.meta.dirname,'../..');

test('a deferral from a stale worker changes nothing',{timeout:120000},async t=>{
 const {tenantPool,accounts}=await createProductionHarness(root,cleanup=>t.after(cleanup));
 const {tenantId}=accounts.desktop;
 let now=Date.now();
 const repository=createJobRepository({tenantPool,clock:()=>new Date(now),leaseMs:60_000});
 await repository.enqueue({tenantId,kind:'platform.noop',idempotencyKey:'stale-defer',payload:{}});
 const [job]=await repository.claim({tenantId,workerId:'one',kinds:['platform.noop']});
 const rows=()=>tenantPool.withTransaction(tenantId,async session=>({
  jobs:(await session.query('SELECT * FROM wimblo_platform.durable_jobs WHERE tenant_id=$1 ORDER BY job_id',[tenantId])).rows,
  attempts:(await session.query('SELECT * FROM wimblo_platform.durable_job_attempts WHERE tenant_id=$1 ORDER BY job_id,attempt',[tenantId])).rows
 }));
 const refused=async(label,input)=>{
  const before=await rows();
  await assert.rejects(()=>repository.defer(input),{status:409},label);
  assert.deepEqual(await rows(),before,label);
 };
 await refused('wrong owner',{...job,workerId:'two'});
 await refused('wrong version',{...job,workerId:'one',version:job.version+1});
 now+=60_000;
 await refused('expired lease',{...job,workerId:'one'});
 now-=60_000;
 const done=await repository.complete({...job,workerId:'one'});
 await refused('wrong state',{...done,workerId:'one'});
});
