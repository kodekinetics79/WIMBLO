import assert from 'node:assert/strict';
import {createJobRepository} from '../../server/production/jobRepository.js';
import {createCrmRepository} from '../../server/production/crmRepository.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createWorkerTaskRepository} from '../../server/production/workerTaskRepository.js';
import {createSensitiveAuditService} from '../../server/production/sensitiveAuditService.js';
import {createProductionJobHandlers,loadGrantsRepository,runWorker} from '../../server/production/worker.js';
import {MILESTONE_REMINDER_KIND} from '../../server/production/grantsJobs.js';

// A single claim cycle, restricted to the current disposable browser tenant.
export function reminderCycle(tenantPool,tenantId){
 return async()=>{
  const jobs=createJobRepository({tenantPool}),auditService=createSensitiveAuditService({tenantPool});
  const crmRepository=createWorkerTaskRepository({tenantPool,crmRepository:createCrmRepository({tenantPool,jobRepository:jobs,auditService})});
  const grantsRepository=await loadGrantsRepository({tenantPool,jobRepository:jobs,auditService});
  const handlers=createProductionJobHandlers({grantsRepository,crmRepository,moduleService:createModuleService({tenantPool})});
  const stop=new AbortController(),errors=[];
  let count=0;
  const repository={...jobs,
   async claim(input){
    assert.equal(input.tenantId,tenantId);
    const batch=await jobs.claim(input);
    if(batch.length===0)stop.abort();
    return batch;
   },
   async complete(job){
    await jobs.complete(job);
    count++;
    stop.abort();
   },
   async retry(job){
    errors.push(job.errorCode);
    await jobs.retry(job);
    stop.abort();
   }
  };
  await runWorker({repository,handlers:{[MILESTONE_REMINDER_KIND]:handlers[MILESTONE_REMINDER_KIND]},
   concurrency:1,pollIntervalMs:30,tenantIds:[tenantId],signal:AbortSignal.any([stop.signal,AbortSignal.timeout(10000)]),
   log:entry=>{errors.push(entry.event);stop.abort();}});
  assert.deepEqual(errors,[]);
  assert.equal(stop.signal.aborted,true,'Reminder worker exceeded its deadline');
  return count;
 };
}
