#!/usr/bin/env node
// Operator commands for workspace backups. Settings come from the environment only.
//
//   NODE_ENV=production DATABASE_URL=... CONTROL_DATABASE_URL=... node scripts/backup-tenant.mjs check
//   ... node scripts/backup-tenant.mjs list [tenant-id]
//   ... BACKUP_CONFIRM=RUN_BACKUP BACKUP_ENCRYPTION_KEY=... BACKUP_STORAGE_...=... node scripts/backup-tenant.mjs run <tenant-id>
//
// `run` works for suspended and legal-hold workspaces, which the worker does not schedule.
// Output is identifiers, object keys and versions, digests, sizes and codes. Never contents or credentials.
// `check` exits 0 when every active workspace has a verified backup within 24 hours, and 2 otherwise.
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createBackupStorageFromEnv} from '../server/backupStorage.js';
import {createPostgresPool,assertTenantId} from '../server/persistence/index.js';
import {TENANT_BACKUP_CEILING_BYTES} from '../server/production/runtimeConfig.js';
import {parsePostgresConnectionUrl} from '../server/persistence/databaseUrl.js';
import {createJobRepository} from '../server/production/jobRepository.js';
import {createTenantBackupService,readBackupAges,evaluateBackupAges,TENANT_BACKUP_DEFAULT_MAX_BYTES} from '../server/production/tenantBackupJobs.js';
import {fatal} from '../server/production/errorCause.js';

const refuse=message=>{throw Object.assign(new Error(message),{configuration:true});};
const USAGE='Usage: node scripts/backup-tenant.mjs check | list [tenant-id] | run <tenant-id>';

// Each names one setting and never its value. Anything else the storage adapter refuses carries its own fixed text.
const STORAGE_SETTINGS=[
 ['BACKUP_STORAGE_PROVIDER',env=>['s3','neon','b2'].includes(env.BACKUP_STORAGE_PROVIDER||env.DOCUMENT_STORAGE_PROVIDER||'s3'),'must be s3, neon or b2'],
 ['BACKUP_STORAGE_BUCKET',env=>!env.BACKUP_STORAGE_BUCKET||/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(env.BACKUP_STORAGE_BUCKET),'is not a valid bucket name'],
 ['BACKUP_STORAGE_NAMESPACE',env=>/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(env.BACKUP_STORAGE_NAMESPACE||env.DOCUMENT_STORAGE_NAMESPACE||''),'must be letters, digits, hyphens or underscores'],
 ['BACKUP_STORAGE_PRIVATE_CONFIRMED',env=>env.BACKUP_STORAGE_PRIVATE_CONFIRMED==='true','must be true']
];
function backupStorage(env,storageFactory){
 if(env.BACKUP_STORAGE_BUCKET)for(const [name,valid,rule] of STORAGE_SETTINGS)if(!valid(env))refuse(`${name} ${rule}.`);
 try{return storageFactory(env);}
 catch(error){
  if(error?.status!==503)throw error;
  refuse(/region/i.test(error.message)?`BACKUP_AWS_REGION or AWS_REGION was refused: ${error.message}`:`Backup storage settings were refused: ${error.message}`);
 }
}

export async function runBackupTenantCli({argv=process.argv.slice(2),env=process.env,write=text=>process.stdout.write(text),poolFactory=createPostgresPool,storageFactory=createBackupStorageFromEnv}={}){
 const [command,target,...extra]=argv;
 if(!['check','list','run'].includes(command)||extra.length||command==='run'&&!target||command==='check'&&target)refuse(USAGE);
 if(env.NODE_ENV!=='production')refuse('Backup commands require NODE_ENV=production.');
 if(command==='run'&&env.BACKUP_CONFIRM!=='RUN_BACKUP')refuse('Running a backup requires BACKUP_CONFIRM=RUN_BACKUP.');
 const tenantId=target?assertTenantId(target):null;
 const maxBytes=Number(env.TENANT_BACKUP_MAX_BYTES||TENANT_BACKUP_DEFAULT_MAX_BYTES);
 if(command==='run'&&(!Number.isSafeInteger(maxBytes)||maxBytes<1024||maxBytes>TENANT_BACKUP_CEILING_BYTES))refuse(`TENANT_BACKUP_MAX_BYTES must be an integer between 1024 and ${TENANT_BACKUP_CEILING_BYTES}.`);
 const connect=name=>{
  const url=parsePostgresConnectionUrl(env[name],{label:name,production:true,requireCredentials:true,invalid:refuse});
  return poolFactory({connectionString:url.toString(),applicationName:'wimblo-backup-operator',max:1,min:0});
 };
 const pools=[],open=name=>{const pool=connect(name);pools.push(pool);return pool;},print=value=>write(`${JSON.stringify(value)}\n`);
 try{
  const controlPool=open('CONTROL_DATABASE_URL');
  if(command==='check'){
   const report=evaluateBackupAges(await controlPool.withAdminSession(readBackupAges));
   print(report);return report.valid?0:2;
  }
  if(command==='list'){
   const {rows}=await controlPool.withAdminSession(session=>session.query(
    `SELECT tenant_id::text AS tenant_id,at,action,details FROM wimblo_platform.control_audit
     WHERE action IN ('backup.verified','backup.failed') AND ($1::uuid IS NULL OR tenant_id=$1)
      -- The newest 200 rows, and every good archive the storage rule still keeps, however many failures came after it.
      AND (action='backup.verified' AND at>now()-interval '35 days' OR audit_id IN (
       SELECT audit_id FROM wimblo_platform.control_audit
       WHERE action IN ('backup.verified','backup.failed') AND ($1::uuid IS NULL OR tenant_id=$1) ORDER BY audit_id DESC LIMIT 200))
     ORDER BY audit_id DESC`,[tenantId]));
   print({backups:rows.map(row=>({tenantId:row.tenant_id,at:new Date(row.at).toISOString(),action:row.action,...row.details}))});
   return 0;
  }
  const store=backupStorage(env,storageFactory);
  if(!store)refuse('Running a backup requires BACKUP_STORAGE_BUCKET and the other backup storage settings.');
  const tenantPool=open('DATABASE_URL');
  const service=createTenantBackupService({tenantPool,controlPool,jobRepository:createJobRepository({tenantPool}),store,encryptionKey:env.BACKUP_ENCRYPTION_KEY,maxBytes});
  print(await service.run({tenantId}));
  return 0;
 }finally{await Promise.allSettled(pools.map(pool=>pool.end()));}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 runBackupTenantCli().then(code=>{process.exitCode=code;}).catch(error=>{process.stderr.write(fatal('Wimblo backup command failed',error));process.exitCode=1;});
}
