#!/usr/bin/env node
// Restore drill: rebuild one workspace archive into an EMPTY, DISPOSABLE database, verify it and report counts, money and time.
// It never connects to the source database. It reads one exact object version from backup storage and writes only to
// DRILL_DATABASE_URL, which must be a new database on a server you may destroy. It then holds real workspace data:
// drop it when you have recorded the result, and never point a web or worker service at it.
//
//   NODE_ENV=production DRILL_CONFIRM=RESTORE_INTO_DISPOSABLE_DATABASE DRILL_DATABASE_URL=<owner of an empty database> \
//   DRILL_TENANT_ID=... DRILL_OBJECT_KEY=... DRILL_OBJECT_VERSION=... [DRILL_ARCHIVE_SHA256=...] \
//   BACKUP_ENCRYPTION_KEY=... BACKUP_STORAGE_...=... node scripts/restore-drill.mjs
//
// People are replaced by placeholders: the archive holds no accounts, so this proves the data, not the sign-ins.
import {randomUUID} from 'node:crypto';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createBackupStorageFromEnv} from '../server/backupStorage.js';
import {createPostgresPool,applyMigrations,createPostgresRepository,readBackupManifest,restoreTenantBackup,assertTenantId,SCHEMA_VERSION} from '../server/persistence/index.js';
import {parsePostgresConnectionUrl} from '../server/persistence/databaseUrl.js';
import {sha256} from '../server/persistence/contract.js';
import {fatal} from '../server/production/errorCause.js';

const MONEY=Object.freeze({
 leads:['expected_value_cents'],opportunities:['amount_cents'],fundraising_campaigns:['goal_cents'],fundraising_pledges:['amount_cents'],
 fundraising_gifts:['amount_cents'],fundraising_gift_allocations:['amount_cents'],fundraising_gift_adjustments:['amount_cents'],
 fundraising_receipts:['monetary_cents'],fundraising_annual_receipts:['monetary_cents'],fundraising_annual_receipt_gifts:['amount_cents'],
 fundraising_giving_statements:['cash_cents'],fundraising_giving_statement_gifts:['amount_cents'],
 grant_applications:['requested_cents','awarded_cents'],grant_gift_links:['amount_cents_at_link'],grant_expenditures:['amount_cents'],
 sales_products:['unit_price_cents'],sales_quote_drafts:['total_cents'],sales_team_targets:['target_cents'],event_sponsorships:['amount_cents'],
 membership_dues:['amount_minor'],payment_intents:['amount_minor'],payment_events:['amount_minor'],
 payment_settlements:['gross_minor','fee_minor','refund_minor','loss_minor','net_minor'],payment_postings:['net_minor']
});
const refuse=message=>{throw Object.assign(new Error(message),{configuration:true});};
const fail=(code,message)=>{throw Object.assign(new Error(message),{code,configuration:true});};

// Placeholder people for the identifiers the archive refers to. Access history restores only when the membership's version has
// reached the one each grant records (volunteer and member access check this). The role is never helper: a helper placeholder
// would make the drill re-run live exclusivity rules against history.
export function placeholderPlan(dump,required){
 const terms=new Map();
 for(const table of ['event_helper_access','membership_access_events','volunteer_self_access'])for(const row of dump.tenantData?.[table]??[]){
  if(row.identity_id)terms.set(row.identity_id,Math.max(terms.get(row.identity_id)??1,Number(row.membership_version)||1));
 }
 return {
  identities:required.identityIds.map(identityId=>({identityId,email:`drill-${randomUUID()}@invalid.example`})),
  memberships:required.membershipIdentityIds.map(identityId=>({identityId,role:'owner',version:terms.get(identityId)??1})),
  teamIds:[...(required.teamIds??[])]
 };
}

const address=value=>{
 const url=new URL(value),[first,...rest]=url.hostname.toLowerCase().split('.');
 return `${[first.replace(/-pooler$/,''),...rest].join('.')}:${url.port||'5432'}${url.pathname}`;
};

export async function runRestoreDrill({env=process.env,write=text=>process.stdout.write(text),poolFactory=createPostgresPool,storageFactory=createBackupStorageFromEnv}={}){
 const started=Date.now();
 if(env.NODE_ENV!=='production'||env.DRILL_CONFIRM!=='RESTORE_INTO_DISPOSABLE_DATABASE')refuse('The restore drill requires NODE_ENV=production and DRILL_CONFIRM=RESTORE_INTO_DISPOSABLE_DATABASE.');
 for(const name of ['DRILL_DATABASE_URL','DRILL_TENANT_ID','DRILL_OBJECT_KEY','BACKUP_ENCRYPTION_KEY'])if(!env[name])refuse(`The restore drill requires ${name}.`);
 const local=/^postgres(?:ql)?:\/\/[^/]*@(?:127\.0\.0\.1|localhost|\[::1\])[:/]/.test(env.DRILL_DATABASE_URL);
 const target=parsePostgresConnectionUrl(env.DRILL_DATABASE_URL,{label:'DRILL_DATABASE_URL',production:!local,requireCredentials:true,invalid:refuse});
 for(const name of ['DATABASE_URL','CONTROL_DATABASE_URL','MIGRATION_DATABASE_URL']){
  if(env[name]&&address(env[name])===address(target))fail('DRILL_TARGET_IS_SOURCE',`DRILL_DATABASE_URL points at the same database as ${name}.`);
 }
 const tenantId=assertTenantId(env.DRILL_TENANT_ID),store=storageFactory(env);
 if(!store)refuse('The restore drill requires BACKUP_STORAGE_BUCKET and the other backup storage settings.');

 // The archive is read and authenticated before the target is opened.
 const archive=await store.readVersion({tenantId,key:env.DRILL_OBJECT_KEY,versionId:env.DRILL_OBJECT_VERSION||null});
 const archiveSha256=sha256(archive);
 if(env.DRILL_ARCHIVE_SHA256&&env.DRILL_ARCHIVE_SHA256!==archiveSha256)fail('DRILL_ARCHIVE_MISMATCH','The stored archive does not have the expected SHA-256.');
 const {manifest,dump}=readBackupManifest({archive,encryptionKey:env.BACKUP_ENCRYPTION_KEY,expectedTenantId:tenantId});
 if(manifest.schemaVersion!==SCHEMA_VERSION)fail('DRILL_SCHEMA_MISMATCH',`The archive has schema version ${Number(manifest.schemaVersion)} and this checkout has ${SCHEMA_VERSION}. Run the drill from the release that wrote it.`);

 const pool=poolFactory({connectionString:target.toString(),applicationName:'wimblo-restore-drill',max:2,min:0});
 try{
  await pool.withAdminSession(async session=>{
   const {rows:[found]}=await session.query(`SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE c.relkind IN ('r','p','v','m','S','f') AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg\\_toast%'`);
   if(found.n)fail('DRILL_TARGET_NOT_EMPTY','DRILL_DATABASE_URL is not an empty database. Create a new one for each drill.');
   await applyMigrations(session);
  });
  const repository=()=>createPostgresRepository({pool,tenantId,tenant:{name:'Restore drill'},requireRowLevelSecurity:false,allowOwnerRestore:true});
  const restored=await restoreTenantBackup({
   archive,encryptionKey:env.BACKUP_ENCRYPTION_KEY,expectedTenantId:tenantId,closeTarget:false,createTargetRepository:repository,
   validateControlPlanePrerequisites:async required=>{
    await repository();
    const plan=placeholderPlan(dump,required);
    await pool.withAdminSession(async session=>{
     for(const person of plan.identities)await session.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Drill placeholder','x')",[person.identityId,person.email]);
     for(const member of plan.memberships)await session.query('INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status,version) VALUES($1,$2,$3,$4,$5,$6)',[randomUUID(),tenantId,member.identityId,member.role,'active',member.version]);
     for(const [index,teamId] of plan.teamIds.entries())await session.query('INSERT INTO wimblo_platform.core_teams(tenant_id,team_id,name,archived) VALUES($1,$2,$3,false)',[tenantId,teamId,`Drill team ${index+1}`]);
    });
    return required;
   }
  });
  const money={};
  await pool.withAdminSession(async session=>{
   for(const [table,columns] of Object.entries(MONEY))for(const column of columns){
    const {rows}=await session.query(`SELECT currency::text AS currency,count(*)::int AS rows,sum(${column})::text AS total FROM ${table}
     WHERE tenant_id=$1 AND ${column} IS NOT NULL GROUP BY 1 ORDER BY 1`,[tenantId]);
    if(rows.length)money[columns.length>1?`${table}.${column}`:table]=rows.map(row=>({currency:row.currency,rows:row.rows,total:row.total}));
   }
  });
  const {verification}=restored;
  const counts=Object.fromEntries([...Object.entries(verification.tenantData).map(([table,value])=>[table,value.count]),...Object.entries(verification.rowCounts)].filter(([,count])=>count>0));
  const result={tenantId,verified:verification.verified,schemaVersion:manifest.schemaVersion,archiveCreatedAt:manifest.createdAt,archiveSha256,archiveBytes:archive.length,
   counts,money,legacyLedgerCents:verification.financial,elapsedMs:Date.now()-started};
  write(`${JSON.stringify(result)}\n`);
  return result;
 }finally{await pool.end();}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 runRestoreDrill().then(result=>{process.exitCode=result.verified?0:2;}).catch(error=>{process.stderr.write(fatal('Wimblo restore drill failed',error));process.exitCode=1;});
}
