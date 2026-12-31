import {createCrmReportScheduleService} from './crmReportScheduleService.js';
import {createHmac,randomUUID} from 'node:crypto';
import {createFunctionControls} from './functionControls.js';
import {createWebhooks} from './publicApi/webhooks.js';
import {createWebhookSender} from './publicApi/outbound.js';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {resolveSaasRuntimeConfig} from './runtimeConfig.js';
import {poolFromEnv,controlPoolFromEnv} from '../persistence/index.js';
import {createJobRepository} from './jobRepository.js';
import {createCrmRepository} from './crmRepository.js';
import {createWorkerTaskRepository} from './workerTaskRepository.js';
import {createModuleService} from './moduleService.js';
import {createSensitiveAuditService} from './sensitiveAuditService.js';
import {certifyProductionPools} from './startupChecks.js';
import {createFundraisingJobHandlers} from './fundraisingJobs.js';
import {createGrantsJobHandlers} from './grantsJobs.js';
import {createBackupStorageFromEnv} from '../backupStorage.js';
import {TENANT_BACKUP_JOB_KIND,createTenantBackupService} from './tenantBackupJobs.js';

import {cause,fatal} from './errorCause.js';
const sleep=(ms,signal)=>signal?.aborted?Promise.resolve():new Promise(resolveSleep=>{const timer=setTimeout(done,ms);signal?.addEventListener('abort',done,{once:true});function done(){clearTimeout(timer);signal?.removeEventListener('abort',done);resolveSleep();}});
const tenants=async source=>{const value=typeof source==='function'?await source():source;if(!value||typeof value[Symbol.iterator]!=='function')throw new TypeError('Worker tenantIds must be an iterable or a function returning one.');return [...new Set(value)];};
const DEFAULT_IDLE_POLL_MS=1_000,DEFAULT_BUSY_POLL_MS=50,DEFAULT_TENANT_CACHE_TTL_MS=5_000,TENANT_BACKOFF_MS=30_000;
const stderrLog=entry=>process.stderr.write(`${JSON.stringify(entry)}\n`);
export function createTenantIdCache(source,{ttlMs=DEFAULT_TENANT_CACHE_TTL_MS,now=()=>Date.now(),log=stderrLog}={}){
 let cached=null,expiresAt=0,loading=null;
 return async()=>{
  if(cached&&ttlMs>0&&now()<expiresAt)return cached;
  // A failed refresh serves the last good list: one control-plane blip must not stop every tenant's jobs.
  if(!loading)loading=tenants(source).then(list=>{cached=list;expiresAt=now()+ttlMs;return list;},error=>{if(!cached)throw error;log({level:'error',event:'worker_tenant_list_stale',...cause(error)});expiresAt=now()+ttlMs;return cached;}).finally(()=>{loading=null;});
  return loading;
 };
}
const handlerFor=(handlers,kind)=>handlers instanceof Map?handlers.get(kind):handlers?.[kind];
const failure=error=>({errorCode:cause(error).code??'HANDLER_FAILED',errorDetail:['Job handler failed.',...Object.entries(cause(error)).map(([key,value])=>`${key}=${value}`)].join(' ')});

// Only a suspended or retiring module defers. A disabled one fails the attempt, so its job still ends in the dead letters.
// Handlers report both the same way, so each run notes which state refused it.
const disabledOutcomes=new WeakSet();
const noteDisabled=(build,moduleService)=>Object.freeze(Object.fromEntries(Object.keys(build(moduleService)).map(kind=>[kind,async job=>{
 let disabled=false;
 const result=await build({authorize:async(input,session)=>{const access=await moduleService.authorize(input,session);disabled||=!access.allowed&&access.state==='disabled';return access;}})[kind](job);
 if(disabled)disabledOutcomes.add(result);
 return result;
}])));

export function createProductionJobHandlers({crmRepository,moduleService,fundraisingRepository,grantsRepository,tenantBackups}={}){
 if(!crmRepository||typeof crmRepository.processTaskReminder!=='function')throw new TypeError('CRM reminder processing repository is required.');
 if(!moduleService||typeof moduleService.authorize!=='function')throw new TypeError('A module service is required so suspended modules can deny background jobs.');
 const build=modules=>{
  // Fundraising handlers are registered only when a fundraising repository exists, so a worker never claims a kind it cannot run.
  const fundraising=fundraisingRepository?createFundraisingJobHandlers({fundraisingRepository,crmRepository,moduleService:modules}):{};
  // The same rule holds for grants: its reminder kind is claimed only when its repository loaded.
  const grants=grantsRepository?createGrantsJobHandlers({grantsRepository,crmRepository,moduleService:modules}):{};
  return {
   'platform.noop':async()=>{},
   'crm.task_reminder':async job=>{
    const access=await modules.authorize({tenantId:job.tenantId,code:'core',action:'job'});
    if(!access.allowed)return {outcome:'suppressed',reason:'module_suspended',taskId:job.payload?.taskId};
    return crmRepository.processTaskReminder({tenantId:job.tenantId,taskId:job.payload?.taskId,expectedTaskVersion:job.payload?.expectedTaskVersion,jobId:job.jobId});
   },
   ...fundraising,
   ...grants,
   // Registered only when backups are switched on. A backup reads every module, so module state does not apply to it.
   ...(tenantBackups?{[TENANT_BACKUP_JOB_KIND]:job=>tenantBackups.run(job)}:{})
  };
 };
 return noteDisabled(build,moduleService);
}

// The fundraising repository module is loaded on demand. Only its own absence is tolerated (logged, handler not registered);
// a syntax error, a missing dependency inside it, or a missing export must stop worker startup.
export async function loadFundraisingRepository({tenantPool,jobRepository,auditService=null,importModule=()=>import('./fundraisingRepository.js'),log=stderrLog}={}){
 let loaded;
 try{loaded=await importModule();}
 catch(error){
  if(error?.code==='ERR_MODULE_NOT_FOUND'&&/Cannot find module '[^']*fundraisingRepository\.js'/.test(String(error.message))){log({level:'error',event:'worker_fundraising_unavailable',message:'fundraisingRepository.js is not present; fundraising jobs are not registered.'});return null;}
  throw error;
 }
 if(typeof loaded?.createFundraisingRepository!=='function')throw new TypeError('fundraisingRepository.js must export createFundraisingRepository.');
 return loaded.createFundraisingRepository({tenantPool,jobRepository,auditService});
}

// The grants repository module is loaded on demand with the same rule: only its own absence is tolerated (logged, handler not registered).
export async function loadGrantsRepository({tenantPool,jobRepository,importModule=()=>import('./grantsRepository.js'),log=stderrLog}={}){
 let loaded;
 try{loaded=await importModule();}
 catch(error){
  if(error?.code==='ERR_MODULE_NOT_FOUND'&&/Cannot find module '[^']*grantsRepository\.js'/.test(String(error.message))){log({level:'error',event:'worker_grants_unavailable',message:'grantsRepository.js is not present; grants jobs are not registered.'});return null;}
  throw error;
 }
 if(typeof loaded?.createGrantsRepository!=='function')throw new TypeError('grantsRepository.js must export createGrantsRepository.');
 return loaded.createGrantsRepository({tenantPool,jobRepository});
}

export async function runWorker({repository,handlers,reportScheduleService,noticeService,backupScheduler,webhookService,signal,concurrency=4,webhookConcurrency=4,tenantIds,pollIntervalMs=DEFAULT_IDLE_POLL_MS,busyPollIntervalMs=DEFAULT_BUSY_POLL_MS,tenantCacheTtlMs=DEFAULT_TENANT_CACHE_TTL_MS,heartbeatIntervalMs=10_000,workerId=`worker-${randomUUID()}`,sleepFn=sleep,now=()=>Date.now(),log=stderrLog,tenantBackoffMs=TENANT_BACKOFF_MS}={}){
 if(!repository||typeof repository.claim!=='function'||typeof repository.complete!=='function'||typeof repository.retry!=='function')throw new TypeError('A durable job repository is required.');
 if(!signal||typeof signal.addEventListener!=='function')throw new TypeError('An AbortSignal is required.');
 if(!Number.isSafeInteger(concurrency)||concurrency<1||concurrency>100)throw new TypeError('Worker concurrency must be between 1 and 100.');
 if(!Number.isSafeInteger(pollIntervalMs)||pollIntervalMs<1||pollIntervalMs>60_000)throw new TypeError('Worker poll interval must be between 1 and 60000 milliseconds.');
 if(!Number.isSafeInteger(busyPollIntervalMs)||busyPollIntervalMs<1||busyPollIntervalMs>60_000)throw new TypeError('Worker poll interval must be between 1 and 60000 milliseconds.');
 if(!Number.isSafeInteger(heartbeatIntervalMs)||heartbeatIntervalMs<1||heartbeatIntervalMs>60_000)throw new TypeError('Worker heartbeat interval must be between 1 and 60000 milliseconds.');
 const registeredKinds=(handlers instanceof Map?[...handlers.entries()]:Object.entries(handlers||{})).filter(([,handler])=>typeof handler==='function').map(([kind])=>kind).sort();
 if(!registeredKinds.length)throw new TypeError('At least one registered job handler is required before worker startup.');
 const nextSchedulePoll=new Map();
 const active=new Set(),activeTenants=new Set(),listTenants=createTenantIdCache(tenantIds,{ttlMs:tenantCacheTtlMs,now,log}),backoffUntil=new Map();let tenantCursor=0,claimedLastPass=false;

 // A deferral that cannot be written must not reach retry(), which could dead-letter the job's last attempt. Releasing
 // gives the attempt back. If the database refuses that too, the lease expires on its own.
 const defer=async(job,input)=>{
  try{await repository.defer(input);}
  catch(error){
   log({level:'error',event:'worker_job_defer_failed',tenantId:job.tenantId,jobId:job.jobId,...cause(error)});
   backoffUntil.set(job.tenantId,now()+tenantBackoffMs);
   await repository.release?.(input);
   return;
  }
  log({level:'info',event:'worker_job_deferred',tenantId:job.tenantId,jobId:job.jobId,code:'MODULE_SUSPENDED'});
 };
 const processJob=async job=>{
  let owned=job,stopped=false,leaseLost=false,heartbeatChain=Promise.resolve();const leaseSignal=new AbortController();
  const beat=()=>{heartbeatChain=heartbeatChain.then(async()=>{if(stopped||typeof repository.heartbeat!=='function')return;owned=await repository.heartbeat({...owned,workerId:owned.leaseOwner||workerId});}).catch(()=>{leaseLost=true;leaseSignal.abort();});};
  const timer=typeof repository.heartbeat==='function'?setInterval(beat,heartbeatIntervalMs):null;timer?.unref?.();
  const stopHeartbeat=async()=>{if(stopped)return;stopped=true;if(timer)clearInterval(timer);await heartbeatChain;};
  try{
   const handler=handlerFor(handlers,job.kind);if(typeof handler!=='function'){const error=new Error(`No handler is registered for job kind ${job.kind}.`);error.code='HANDLER_NOT_REGISTERED';throw error;}
   const result=await handler({...job,signal:leaseSignal.signal});
   // A suspended module means the work was NOT done. Completing the job would lose it for good, and failing it would burn every attempt during a routine suspension, so it is deferred.
   const disabled=disabledOutcomes.has(result),suspended=!disabled&&result?.outcome==='suppressed'&&result.reason==='module_suspended';
   if(disabled){const error=new Error('Capability is disabled; the job was not performed.');error.code='MODULE_DISABLED';throw error;}
   // A repository that cannot defer keeps the job through the ordinary retry path.
   if(suspended&&typeof repository.defer!=='function'){const error=new Error('Capability is suspended; the job was not performed.');error.code='MODULE_SUSPENDED';throw error;}
   await stopHeartbeat();if(leaseLost)return;
   const input={...owned,workerId:owned.leaseOwner||workerId};
   // Returned without await on purpose: a failure here goes to launch()'s log, never to the retry below.
   if(suspended)return defer(job,input);
   await repository.complete(input);
  }catch(error){
   await stopHeartbeat();if(leaseLost)return;
   // A backup that says no further try can help gets none: this attempt becomes its last.
   const last=job.kind===TENANT_BACKUP_JOB_KIND&&error?.final?{maxAttempts:owned.attempts}:{};
   await repository.retry({...owned,workerId:owned.leaseOwner||workerId,...failure(error),...last});
  }
 };
 const track=(tenantId,execution)=>{
  activeTenants.add(tenantId);
  const work=execution.finally(()=>{active.delete(work);activeTenants.delete(tenantId);});
  active.add(work);
 };
 // A backup holds a whole workspace in memory, so one runs at a time while other kinds use the remaining slots.
 let backupRunning=false;
 const launch=job=>{
  const backup=job.kind===TENANT_BACKUP_JOB_KIND;if(backup)backupRunning=true;
  track(job.tenantId,processJob(job).catch(error=>log({level:'error',event:'worker_job_settle_failed',tenantId:job.tenantId,jobId:job.jobId,...cause(error)})).finally(()=>{if(backup)backupRunning=false;}));
 };
 // A webhook receiver can take its whole time limit to answer, so sending has a few slots of its own: it never
 // holds up jobs, reports or notices, and one workspace holds at most one of those slots.
 const sending=new Map(),nextSend=new Map();let sendCursor=0;
 const sendWebhooks=tenants=>{
  if(!webhookService)return;
  let visited=0;
  for(;visited<tenants.length&&sending.size<webhookConcurrency&&!signal.aborted;visited++){
   const tenantId=tenants[(sendCursor+visited)%tenants.length];
   if(sending.has(tenantId)||(nextSend.get(tenantId)??0)>now())continue;
   sending.set(tenantId,Promise.resolve().then(()=>webhookService.dispatchDue(tenantId))
    .catch(error=>log({level:'error',event:'worker_webhook_failed',tenantId,...cause(error)}))
    .finally(()=>{sending.delete(tenantId);nextSend.set(tenantId,now()+5000);}));
  }
  if(tenants.length)sendCursor=(sendCursor+visited)%tenants.length;
 };
 const pollSchedule=async tenantId=>{
  try{await reportScheduleService?.runDue({tenantId,limit:1});}
  catch(error){log({level:'error',event:'worker_schedule_failed',tenantId,...cause(error)});}
  // An injected receiver uses this same bounded slot. Never infer a provider from the environment.
  if(noticeService&&!signal.aborted){
   try{await noticeService.dispatchDue(tenantId);}
   catch(error){log({level:'error',event:'worker_notice_failed',tenantId,...cause(error)});}
  }
  if(backupScheduler&&!signal.aborted){
   try{await backupScheduler.enqueueDue({tenantId});}
   catch(error){log({level:'error',event:'worker_backup_schedule_failed',tenantId,...cause(error)});}
  }
  nextSchedulePoll.set(tenantId,{after:now()+5000,claimFirst:true});
 };

 let loopFailure;
 try{
  while(!signal.aborted){
   let claimed=false;
   const availableTenants=await listTenants();let visited=0;
   sendWebhooks(availableTenants);
   while(visited<availableTenants.length){
    if(signal.aborted||active.size>=concurrency)break;
    const tenantId=availableTenants[(tenantCursor+visited)%availableTenants.length];visited++;
    if(activeTenants.has(tenantId)||(backoffUntil.get(tenantId)??0)>now())continue;
    // Share the concurrency budget. A slow report cannot occupy another tenant's free slot.
    const previousPoll=nextSchedulePoll.get(tenantId);
    if((reportScheduleService||noticeService||backupScheduler)&&!previousPoll?.claimFirst&&(previousPoll?.after??0)<=now()){
     track(tenantId,pollSchedule(tenantId));
     continue;
    }
    // Guarantee one durable claim before another schedule poll, even on long tenant sweeps.
    if(previousPoll)previousPoll.claimFirst=false;
    const kinds=backupRunning?registeredKinds.filter(kind=>kind!==TENANT_BACKUP_JOB_KIND):registeredKinds;
    if(!kinds.length)continue;
    let job;
    try{[job]=await repository.claim({tenantId,workerId,limit:1,kinds});}
    catch(error){log({level:'error',event:'worker_claim_failed',tenantId,...cause(error)});backoffUntil.set(tenantId,now()+tenantBackoffMs);continue;}
    if(job){
     claimed=true;
     if(signal.aborted){
      if(typeof repository.release!=='function')throw new TypeError('The durable job repository must release claims that were never dispatched.');
      await repository.release({...job,workerId:job.leaseOwner||workerId});break;
     }
     launch(job);
    }
   }
   if(availableTenants.length&&visited)tenantCursor=(tenantCursor+visited)%availableTenants.length;
   if(signal.aborted)break;
   const pause=claimedLastPass?Math.min(busyPollIntervalMs,pollIntervalMs):pollIntervalMs;claimedLastPass=claimed;
   if(!claimed||active.size>=concurrency)await (active.size?Promise.race([...active,sleepFn(pause,signal)]):sleepFn(pause,signal));
  }
 }catch(error){loopFailure=error;}
 await Promise.allSettled([...active,...sending.values()]);
 if(loopFailure)throw loopFailure;
}

export async function startWorkerRuntime({config,repository,handlers={},reportScheduleService,noticeService,backupScheduler,webhookService,tenantIds,signal,pools=[],run=runWorker,verify=async()=>{}}={}){
 if(config?.processRole!=='worker')throw new Error('SaaS worker entrypoint requires the worker process role.');
 if(typeof run!=='function')throw new TypeError('SaaS worker entrypoint requires a polling function.');
 const jobLeaseMs=config.limits?.jobLeaseMs??30_000;
 if(!Number.isSafeInteger(jobLeaseMs)||jobLeaseMs<5_000||jobLeaseMs>300_000)throw new TypeError('Worker job lease must be between 5000 and 300000 milliseconds.');
 const heartbeatIntervalMs=Math.min(10_000,Math.floor(jobLeaseMs/3));
 let poolClose;const closePools=()=>poolClose??=Promise.allSettled(pools.map(pool=>pool.end()));
 try{await verify();}catch(error){await closePools();throw error;}
 const controller=new AbortController(),abort=()=>controller.abort();if(signal?.aborted)abort();else signal?.addEventListener?.('abort',abort,{once:true});
 const execution=Promise.resolve().then(()=>run({repository,handlers,reportScheduleService,noticeService,backupScheduler,webhookService,tenantIds,signal:controller.signal,concurrency:config.limits?.jobConcurrency??1,heartbeatIntervalMs,pollIntervalMs:config.limits?.jobIdlePollMs}));
 const running=execution.catch(async error=>{controller.abort();signal?.removeEventListener?.('abort',abort);await closePools();throw error;});let closed=false;
 return {running,async close(){if(closed)return;closed=true;controller.abort();await running.catch(()=>{});signal?.removeEventListener?.('abort',abort);await closePools();}};
}

export async function main(env=process.env,{createBackupStorage=createBackupStorageFromEnv,certifyPools=certifyProductionPools}={}){
 const config=resolveSaasRuntimeConfig(env,process.cwd()),overrides={max:config.limits.dbPoolMax};
 const tenantPool=poolFromEnv(env,overrides),controlPool=controlPoolFromEnv(env,overrides),repository=createJobRepository({tenantPool,leaseMs:config.limits.jobLeaseMs});
 const auditService=createSensitiveAuditService({tenantPool});
 const crmRepository=createWorkerTaskRepository({tenantPool,crmRepository:createCrmRepository({tenantPool,jobRepository:repository,auditService})});
 const tenantIds=async()=>controlPool.withAdminSession(async session=>(await session.query('SELECT tenant_id::text AS tenant_id FROM wimblo_platform.runnable_tenant_ids() ORDER BY tenant_id')).rows.map(row=>row.tenant_id));
 const fundraisingRepository=await loadFundraisingRepository({tenantPool,jobRepository:repository,auditService});
 const grantsRepository=await loadGrantsRepository({tenantPool,jobRepository:repository,auditService});
 const moduleService=createModuleService({tenantPool,auditService});
 const reportScheduleService=createCrmReportScheduleService({tenantPool,moduleService});
 let tenantBackups=null;
 if(config.tenantBackup.enabled){
  const store=createBackupStorage(env);
  tenantBackups=createTenantBackupService({tenantPool,controlPool,jobRepository:repository,store,encryptionKey:config.backupEncryptionKey,maxBytes:config.tenantBackup.maxBytes});
 }
 const functionControls=createFunctionControls({controlPool});
 const webhookService=createWebhooks({tenantPool,auditService,secret:createHmac('sha256',config.sessionSecret).update('wimblo/webhook-signing/v1').digest('base64url'),
  sender:createWebhookSender(),open:tenantId=>functionControls.on(tenantId,'core.connections')});
 const runtime=await startWorkerRuntime({config,repository,reportScheduleService,webhookService,backupScheduler:tenantBackups,handlers:createProductionJobHandlers({crmRepository,fundraisingRepository,grantsRepository,moduleService,tenantBackups}),tenantIds,pools:[controlPool,tenantPool],verify:()=>certifyPools({tenantPool,controlPool})});
 const shutdown=()=>runtime.close().catch(error=>{process.stderr.write(fatal('Wimblo worker shutdown failed',error));process.exitCode=1;});process.once('SIGTERM',shutdown);process.once('SIGINT',shutdown);
 return runtime;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)main().then(runtime=>runtime.running).catch(error=>{process.stderr.write(fatal('Wimblo worker startup failed',error));process.exitCode=1;});
