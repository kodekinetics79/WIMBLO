// One encrypted logical archive per workspace per UTC day, taken by the worker with the runtime roles.
// A backup counts only once `backup.verified` is in the control audit: stored, read back by exact version and matched.
// Nothing here logs or records keys, connection strings, error messages or workspace contents.
import {assertTenantId,createPostgresRepository,createTenantBackup,publishTenantBackup} from '../persistence/index.js';
import {cause} from './errorCause.js';

export const TENANT_BACKUP_JOB_KIND='platform.tenant_backup';
export const TENANT_BACKUP_DEFAULT_MAX_BYTES=5*1024*1024;
export const TENANT_BACKUP_MAX_AGE_SECONDS=24*60*60;
// Retried with the job queue's backoff (1 s doubling to 5 minutes), 25 attempts span about 84 minutes of waiting.
const TENANT_BACKUP_ATTEMPTS=25;
// A dead worker's job is claimed again as soon as its lease expires, with no backoff. A backup that kills the worker
// would do that 25 times a day, so after this many such losses the job is refused for good.
const LOST_ATTEMPTS_ALLOWED=3;
// Failures that another try the same day cannot fix.
const FINAL_CODES=['BACKUP_TOO_LARGE','BACKUP_WORKER_LOST'];
// The runbook's storage rule expires an archive at 35 days.
const EXPIRY_WARNING_SECONDS=25*24*60*60;

const fail=code=>{throw Object.assign(new Error(`Workspace backup failed: ${code}.`),{code,final:FINAL_CODES.includes(code)});};
const stderrLog=entry=>process.stderr.write(`${JSON.stringify(entry)}\n`);
const STAGE_CODES={export:'BACKUP_EXPORT_FAILED',storage:'BACKUP_STORAGE_FAILED',record:'BACKUP_RECORD_FAILED'};

export function createTenantBackupService({tenantPool,controlPool,jobRepository,store,encryptionKey,maxBytes=TENANT_BACKUP_DEFAULT_MAX_BYTES,now=()=>new Date(),log=stderrLog,createRepository=createPostgresRepository}={}){
 if(!tenantPool||!controlPool)throw new TypeError('Workspace backups require the tenant and control database pools.');
 if(!store)throw new TypeError('Workspace backups require private off-host backup storage.');
 if(!Number.isSafeInteger(maxBytes)||maxBytes<1)throw new TypeError('Workspace backup size limit must be a positive integer.');
 const control=(sql,params)=>controlPool.withAdminSession(session=>session.query(sql,params));
 const record=(tenantId,action,details)=>control(
  `INSERT INTO wimblo_platform.control_audit(tenant_id,action,target_type,target_id,details) VALUES($1,$2,$3,$4,$5::jsonb)`,
  [tenantId,action,'tenant_backup',tenantId,JSON.stringify(details)]);
 const scheduled=new Map();

 async function enqueueDue({tenantId}){
  const day=now().toISOString().slice(0,10);
  // Remembered only to avoid an insert on every poll; the unique job key is what prevents a second backup.
  if(scheduled.get(tenantId)===day)return;
  await jobRepository.enqueue({tenantId,kind:TENANT_BACKUP_JOB_KIND,idempotencyKey:`tenant-backup:${day}`,payload:{day},priority:-10,maxAttempts:TENANT_BACKUP_ATTEMPTS});
  scheduled.set(tenantId,day);
 }

 async function run({tenantId:requested,jobId,signal}={}){
  const tenantId=assertTenantId(requested),held=()=>{if(signal?.aborted)fail('BACKUP_LEASE_LOST');};
  // The snapshot transaction rewrites errors thrown inside it, so the size refusal is remembered here.
  let stage='export',tooLarge=false;
  try{
   // An identity that is not a workspace would produce a valid, empty archive.
   if(!(await control('SELECT status FROM wimblo_platform.tenant_state($1)',[tenantId])).rows.length)fail('BACKUP_TENANT_UNKNOWN');
   if(jobId){
    const {rows}=await tenantPool.withTransaction(tenantId,session=>session.query(
     `SELECT count(*)::int AS lost FROM wimblo_platform.durable_job_attempts WHERE tenant_id=$1 AND job_id=$2 AND error_code='LEASE_EXPIRED'`,[tenantId,jobId]));
    if(rows[0].lost>=LOST_ATTEMPTS_ALLOWED)fail('BACKUP_WORKER_LOST');
   }
   const repository=await createRepository({pool:tenantPool,tenantId,ensureTenant:false});
   const {archive,manifest}=await createTenantBackup({repository,encryptionKey,beforeExport:async()=>{
    if(await repository.estimateTenantBytes()>maxBytes){tooLarge=true;fail('BACKUP_TOO_LARGE');}
   }});
   held();stage='storage';
   const published=await publishTenantBackup({archive,tenantId,encryptionKey,store});
   held();stage='record';
   const details={key:published.key,versionId:published.versionId,sha256:published.archiveSha256,bytes:published.archiveBytes,schemaVersion:manifest.schemaVersion};
   await record(tenantId,'backup.verified',details);
   return {outcome:'verified',tenantId,...details};
  }catch(error){
   // A worker that lost its lease leaves the outcome to the worker that holds it now.
   if(error?.code==='BACKUP_LEASE_LOST')throw error;
   const code=tooLarge?'BACKUP_TOO_LARGE':['BACKUP_TENANT_UNKNOWN','BACKUP_WORKER_LOST'].includes(error?.code)?error.code:STAGE_CODES[stage];
   log({level:'error',event:'worker_backup_failed',tenantId,code,cause:cause(error)});
   if(code!=='BACKUP_TENANT_UNKNOWN'){
    try{await record(tenantId,'backup.failed',{code});}
    catch(recordError){log({level:'error',event:'worker_backup_record_failed',tenantId,...cause(recordError)});}
   }
   fail(code);
  }
 }
 return Object.freeze({enqueueDue,run});
}

// Every workspace the control role can name: active ones, and any other with a member, an invitation or an archive.
export async function readBackupAges(session){
 const {rows}=await session.query(`WITH known AS (
   SELECT tenant_id FROM wimblo_platform.runnable_tenant_ids()
   UNION SELECT tenant_id FROM wimblo_platform.memberships
   UNION SELECT tenant_id FROM wimblo_platform.invitations
   UNION SELECT tenant_id FROM wimblo_platform.control_audit WHERE action='backup.verified')
  SELECT k.tenant_id::text AS tenant_id,s.status,
   (SELECT EXTRACT(EPOCH FROM now()-max(a.at))::float8 FROM wimblo_platform.control_audit a WHERE a.tenant_id=k.tenant_id AND a.action='backup.verified') AS age_seconds
  FROM known k CROSS JOIN LATERAL wimblo_platform.tenant_state(k.tenant_id) s ORDER BY 1`);
 return rows.map(row=>({tenantId:row.tenant_id,status:row.status,ageSeconds:row.age_seconds===null?null:Number(row.age_seconds)}));
}

export function evaluateBackupAges(workspaces,{maxAgeSeconds=TENANT_BACKUP_MAX_AGE_SECONDS}={}){
 const active=workspaces.filter(row=>row.status==='active');
 const missing=active.filter(row=>row.ageSeconds===null).map(row=>row.tenantId);
 const stale=active.filter(row=>row.ageSeconds!==null&&!(row.ageSeconds<=maxAgeSeconds)).map(row=>row.tenantId);
 const old=row=>row.ageSeconds!==null&&row.ageSeconds>EXPIRY_WARNING_SECONDS;
 // The worker does not schedule these, so they are listed for an operator to run by hand, not judged.
 const unscheduled=workspaces.filter(row=>row.status!=='active').map(row=>({tenantId:row.tenantId,status:row.status,
  newestArchiveAgeDays:row.ageSeconds===null?null:Math.floor(row.ageSeconds/86400),
  warning:row.ageSeconds===null?'no verified archive':old(row)?'newest archive is over 25 days old and expires at 35':null}));
 // Checking nothing is not a pass: it usually means the wrong database or role.
 return {valid:active.length>0&&!missing.length&&!stale.length,checked:active.length,missing,stale,expiring:workspaces.filter(old).map(row=>row.tenantId),unscheduled};
}
