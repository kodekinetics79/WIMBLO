// Logical backup, restore, and — the part that matters — restore VERIFICATION.
//
// A backup that has never been restored is a file, not a recovery capability.
// So this module has three steps and the third is not optional:
//
//   1. createTenantBackup()  — a portable, encrypted, checksummed dump of every
//      row the persistence boundary owns for one tenant, with a manifest that
//      records the row counts, per-collection checksum digests and exact
//      integer-cent financial totals at capture time.
//   2. restoreTenantBackup() — decrypt, authenticate and load into a FRESH,
//      empty target. The target refuses a non-empty tenant, so a restore can
//      never half-overwrite live data.
//   3. verifyRestore()       — recompute the digest from the restored store and
//      compare it to the manifest captured at backup time AND, when available,
//      to the live source. Row counts, per-collection checksums, audit and user
//      digests and integer-cent totals must all be equal or the restore is
//      reported as failed.
//
// The archive is encrypted with the same 32-byte key discipline as the existing
// SQLite archives (server/backup.js), and the key is never written into the
// archive or the manifest.

import {createCipheriv,createDecipheriv,randomBytes} from 'node:crypto';
import {PERSISTENCE_CODES,persistenceFail,assertTenantId,canonicalJson,sha256} from './contract.js';
import {parseBackupKey} from '../backup.js';

const MAGIC=Buffer.from('WIMBLO-PERSISTENCE-BACKUP\n');
const FORMAT='Wimblo persistence logical backup';
const VERSION=1;
export const MAX_ARCHIVE_BYTES=128*1024*1024;

const MEMBERSHIP_REFERENCES=Object.freeze({
 party_contact_holds:['actor_identity_id'],
 crm_api_keys:['created_by_identity_id','revoked_by_identity_id'],crm_webhooks:['created_by_identity_id','updated_by_identity_id'],
 crm_households:['created_by_identity_id','updated_by_identity_id'],
 crm_household_members:['joined_by_identity_id','left_by_identity_id'],
 marketing_requests:['actor_identity_id'],marketing_contact_events:['actor_identity_id'],
 marketing_audiences:['actor_identity_id'],marketing_templates:['actor_identity_id'],marketing_campaigns:['actor_identity_id'],
 marketing_test_runs:['actor_identity_id'],marketing_sends:['actor_identity_id'],
 sms_settings:['actor_identity_id'],sms_consent_events:['actor_identity_id'],sms_campaigns:['actor_identity_id'],sms_messages:['actor_identity_id'],
 membership_requests:['actor_identity_id'],membership_plans:['actor_identity_id'],membership_terms:['actor_identity_id'],
 membership_access_events:['identity_id','actor_identity_id'],membership_renewal_requests:['identity_id'],
 membership_dues:['actor_identity_id'],
 service_requests:['actor_identity_id'],service_queues:['actor_identity_id'],service_cases:['actor_identity_id','owner_identity_id'],
 service_case_tasks:['actor_identity_id'],
 payment_requests:['actor_identity_id'],payment_intents:['actor_identity_id'],
 payment_settlements:['actor_identity_id'],payment_postings:['actor_identity_id'],
 payment_source_events:['actor_identity_id'],
  payment_offline_events:['actor_identity_id'],giving_accounts:['actor_identity_id'],giving_paypal_apps:['actor_identity_id'],giving_pages:['actor_identity_id'],
 intelligence_requests:['actor_identity_id'],intelligence_policy_events:['actor_identity_id'],
 volunteer_opportunities:['created_by_identity_id'],volunteer_shifts:['created_by_identity_id'],volunteer_signups:['created_by_identity_id'],
 volunteer_activities:['actor_identity_id'],volunteer_requests:['actor_identity_id'],volunteer_hour_events:['actor_identity_id'],
 volunteer_self_access:['identity_id','actor_identity_id'],
 volunteer_reminder_rules:['actor_identity_id'],volunteer_reminder_preferences:['identity_id'],
 ai_settings:['actor_identity_id'],ai_usage:['actor_identity_id'],
 volunteer_application_pages:['actor_identity_id'],volunteer_applications:['decided_by_identity_id'],
 event_sessions:['created_by_identity_id'],event_activities:['actor_identity_id'],event_requests:['actor_identity_id'],
 event_helper_access:['identity_id','actor_identity_id'],event_follow_ups:['actor_identity_id'],
 event_sponsorships:['actor_identity_id'],event_sponsorship_actions:['actor_identity_id'],
 event_registration_credits:['actor_identity_id'],event_gift_links:['actor_identity_id'],opportunity_gift_links:['actor_identity_id'],event_public_pages:['actor_identity_id'],
 grant_applications:['created_by_identity_id'],grant_documents:['added_by_identity_id','archived_by_identity_id'],
 grant_evidence_files:['actor_identity_id'],grant_events:['actor_identity_id'],grant_expenditures:['actor_identity_id'],grant_outcomes:['actor_identity_id'],grant_outcome_results:['actor_identity_id'],
 fundraising_recognition_events:['actor_identity_id'],
 fundraising_gift_imports:['actor_identity_id'],fundraising_receipt_policies:['approved_by_identity_id'],
 fundraising_giving_statements:['issued_by_identity_id','voided_by_identity_id'],fundraising_document_files:['created_by_identity_id'],
 accounting_export_batches:['created_by_identity_id'],
 quickbooks_connections:['state_identity_id','connected_by_identity_id'],
 sales_team_targets:['actor_identity_id'],sales_products:['created_by'],sales_quote_drafts:['created_by'],
 leads:['owner_identity_id'],opportunities:['owner_identity_id'],opportunity_stage_events:['actor_identity_id'],
 crm_automation_rules:['assignee_identity_id','actor_identity_id'],
 crm_subjects:['owner_identity_id'],crm_activities:['actor_identity_id'],crm_tasks:['owner_identity_id'],crm_task_events:['actor_identity_id'],
 crm_document_scans:['actor_identity_id'],crm_document_revisions:['actor_identity_id'],crm_party_merges:['actor_identity_id'],
 crm_note_revisions:['actor_identity_id'],crm_attachment_links:['actor_identity_id'],
 crm_ownership_events:['from_owner_identity_id','to_owner_identity_id','actor_identity_id'],
 crm_field_definitions:['owner_identity_id'],crm_party_profiles:['updated_by_identity_id'],crm_directory_views:['owner_identity_id'],
 crm_saved_reports:['owner_identity_id'],crm_report_schedules:['owner_identity_id'],crm_import_batches:['actor_identity_id'],crm_import_reversals:['actor_identity_id']
});
const IDENTITY_REFERENCES=Object.freeze({
 party_events:['actor_identity_id'],
 'wimblo_platform.module_events':['actor_identity_id'],
 'wimblo_platform.dead_letter_jobs':['reviewed_by']
});

const prefix=length=>{const bytes=Buffer.alloc(4);bytes.writeUInt32BE(length);return bytes;};
const differences=(expected,actual,path='')=>{
 const out=[];
 const keys=new Set([...Object.keys(expected||{}),...Object.keys(actual||{})]);
 for(const key of keys){
  const a=expected?.[key],b=actual?.[key],here=path?`${path}.${key}`:key;
  if(a&&b&&typeof a==='object'&&typeof b==='object'&&!Array.isArray(a))out.push(...differences(a,b,here));
  else if(canonicalJson(a)!==canonicalJson(b))out.push({field:here,expected:a===undefined?null:a,actual:b===undefined?null:b});
 }
 return out;
};

const addReferences=(target,rows,columns)=>{
 for(const row of rows||[])for(const column of columns||[])if(row?.[column])target.add(String(row[column]));
};

function controlPlanePrerequisites(dump){
 const identityIds=new Set(),membershipIdentityIds=new Set(),tenantData=dump?.tenantData||{};
 for(const [table,columns] of Object.entries(MEMBERSHIP_REFERENCES))addReferences(membershipIdentityIds,tenantData[table],columns);
 const teamIds=new Set();
 for(const target of tenantData.sales_team_targets||[]){
  teamIds.add(String(target.team_id));
  for(const id of target.member_ids)membershipIdentityIds.add(String(id));
 }
 for(const identityId of membershipIdentityIds)identityIds.add(identityId);
 for(const [table,columns] of Object.entries(IDENTITY_REFERENCES))addReferences(identityIds,tenantData[table],columns);
 return Object.freeze({
  tenantId:assertTenantId(dump.tenantId),
  identityIds:Object.freeze([...identityIds].sort()),
  ...(teamIds.size?{teamIds:Object.freeze([...teamIds].sort())}:{}),
  membershipIdentityIds:Object.freeze([...membershipIdentityIds].sort())
 });
}

async function assertControlPlanePrerequisites(dump,validate){
 const required=controlPlanePrerequisites(dump);
 if(!required.identityIds.length&&!required.membershipIdentityIds.length)return required;
 if(typeof validate!=='function')persistenceFail(PERSISTENCE_CODES.INVALID,'Control-plane prerequisite validation is required before restoring tenant rows that reference identities or memberships.');
 const confirmed=await validate(required);
 const identities=new Set(Array.isArray(confirmed?.identityIds)?confirmed.identityIds.map(String):[]);
 const memberships=new Set(Array.isArray(confirmed?.membershipIdentityIds)?confirmed.membershipIdentityIds.map(String):[]);
 const teams=new Set(Array.isArray(confirmed?.teamIds)?confirmed.teamIds.map(String):[]);
 const missingTeams=(required.teamIds||[]).filter(id=>!teams.has(id));
 const missingIdentities=required.identityIds.filter(value=>!identities.has(value));
 const missingMemberships=required.membershipIdentityIds.filter(value=>!memberships.has(value));
 if(missingIdentities.length||missingMemberships.length||missingTeams.length)persistenceFail(
  PERSISTENCE_CODES.ISOLATION,
  `Control-plane prerequisites are incomplete: ${missingIdentities.length} referenced identities and ${missingMemberships.length} referenced tenant memberships are missing.${missingTeams.length?' Missing Core teams: '+missingTeams.length+'.':''}`
 );
 return required;
}

// beforeExport runs inside the same snapshot as the capture and may refuse it before any row is loaded.
/** @param {{repository:object, encryptionKey:string, now?:() => string, beforeExport?:() => Promise<void>}} options */
export async function createTenantBackup({repository,encryptionKey,now=()=>new Date().toISOString(),beforeExport=null}={}){
 if(!repository||typeof repository.exportTenant!=='function')persistenceFail(PERSISTENCE_CODES.INVALID,'A repository implementing the persistence boundary is required.');
 const key=parseBackupKey(encryptionKey);
 try{
  const tenantId=assertTenantId(repository.tenantId);
  const capture=async()=>{
   if(beforeExport)await beforeExport();
   return {dump:await repository.exportTenant(),digest:await repository.snapshotDigest({forRecovery:true})};
  };
  const {dump,digest}=await (repository.withBackupSnapshot?repository.withBackupSnapshot(capture):capture());
  const payload=Buffer.from(canonicalJson(dump),'utf8');
  const manifest={
   format:FORMAT,version:VERSION,tenantId,
   store:repository.kind,
   schemaVersion:await repository.schemaVersion(),
   createdAt:now(),
   payloadBytes:payload.length,
   payloadSha256:sha256(payload),
   digest,
   scope:'One tenant: records, users, settings, audit, object metadata, production CRM tables, module state and durable job history owned by the persistence boundary. Connection credentials are removed and pending notices cancelled. Private object bytes and control-plane identities, memberships and referenced teams are restored separately before dependent tenant rows.'
  };
  const metadata=Buffer.from(JSON.stringify(manifest),'utf8');
  const iv=randomBytes(12),aad={format:FORMAT,version:VERSION,tenantId};
  const cipher=createCipheriv('aes-256-gcm',key,iv);
  cipher.setAAD(Buffer.from(canonicalJson(aad)));
  const encrypted=Buffer.concat([cipher.update(prefix(metadata.length)),cipher.update(metadata),cipher.update(payload),cipher.final()]);
  const header=Buffer.from(JSON.stringify({...aad,nonce:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64')}),'utf8');
  const archive=Buffer.concat([MAGIC,prefix(header.length),header,encrypted]);
  if(archive.length>MAX_ARCHIVE_BYTES)persistenceFail(PERSISTENCE_CODES.INVALID,'Encrypted archive exceeds the 128 MiB bound.');
  return {archive,manifest,archiveSha256:sha256(archive),archiveBytes:archive.length};
 }finally{key.fill(0);}
}

export async function publishTenantBackup({archive,tenantId,encryptionKey,store,maxBytes=MAX_ARCHIVE_BYTES}={}){
 const bytes=Buffer.isBuffer(archive)?archive:Buffer.from(archive||[]),tenant=assertTenantId(tenantId);
 if(!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>MAX_ARCHIVE_BYTES||!bytes.length||bytes.length>maxBytes)persistenceFail(PERSISTENCE_CODES.INVALID,'Encrypted logical backup exceeds the publication limit.');
 if(!store||store.offHost!==true||store.private!==true||typeof store.putImmutable!=='function'||typeof store.readVersion!=='function')persistenceFail(PERSISTENCE_CODES.INVALID,'A private off-host immutable archive store with readback is required.');
 const {manifest}=readBackupManifest({archive:bytes,encryptionKey,expectedTenantId:tenant}),archiveSha256=sha256(bytes),reference=await store.putImmutable({tenantId:tenant,bytes,sha256:archiveSha256});
 const validVersion=store.versioned===false?reference?.versionId===null:typeof reference?.versionId==='string'&&reference.versionId.length>0;
 if(!reference||typeof reference.key!=='string'||!reference.key||!validVersion)persistenceFail(PERSISTENCE_CODES.VERIFICATION,'Off-host store did not return the required immutable object identity.');
 const readback=await store.readVersion({tenantId:tenant,key:reference.key,versionId:reference.versionId,maxBytes});
 if(!(readback instanceof Uint8Array)||readback.length!==bytes.length||sha256(readback)!==archiveSha256)persistenceFail(PERSISTENCE_CODES.VERIFICATION,'Off-host logical backup readback verification failed.');
 return {tenantId:tenant,schemaVersion:manifest.schemaVersion,archiveSha256,archiveBytes:bytes.length,key:reference.key,versionId:reference.versionId,createdAt:new Date().toISOString(),verified:true,offHost:true,encrypted:true};
}

export function readBackupManifest({archive,encryptionKey,expectedTenantId=null}={}){
 const key=parseBackupKey(encryptionKey);
 try{
  const bytes=Buffer.isBuffer(archive)?archive:Buffer.from(archive||[]);
  if(bytes.length<MAGIC.length+5||bytes.length>MAX_ARCHIVE_BYTES||!bytes.subarray(0,MAGIC.length).equals(MAGIC))persistenceFail(PERSISTENCE_CODES.INVALID,'This is not a Wimblo persistence archive.');
  const headerLength=bytes.readUInt32BE(MAGIC.length),start=MAGIC.length+4;
  if(headerLength<1||headerLength>4096||start+headerLength>=bytes.length)persistenceFail(PERSISTENCE_CODES.INVALID,'Archive header is invalid.');
  let header;try{header=JSON.parse(bytes.subarray(start,start+headerLength).toString('utf8'));}catch{persistenceFail(PERSISTENCE_CODES.INVALID,'Archive header is invalid.');}
  if(header.format!==FORMAT||header.version!==VERSION)persistenceFail(PERSISTENCE_CODES.INVALID,'Archive format or version does not match.');
  const tenantId=assertTenantId(header.tenantId);
  if(expectedTenantId&&assertTenantId(expectedTenantId)!==tenantId)persistenceFail(PERSISTENCE_CODES.INVALID,'Archive tenant does not match the expected tenant.');
  const iv=Buffer.from(String(header.nonce),'base64'),tag=Buffer.from(String(header.tag),'base64');
  if(iv.length!==12||tag.length!==16)persistenceFail(PERSISTENCE_CODES.INVALID,'Archive encryption header is invalid.');
  let plaintext;
  try{
   const decipher=createDecipheriv('aes-256-gcm',key,iv);
   decipher.setAAD(Buffer.from(canonicalJson({format:FORMAT,version:VERSION,tenantId})));
   decipher.setAuthTag(tag);
   plaintext=Buffer.concat([decipher.update(bytes.subarray(start+headerLength)),decipher.final()]);
  }catch{persistenceFail(PERSISTENCE_CODES.VERIFICATION,'Archive authentication failed; the key or the archive is wrong.');}
  const manifestLength=plaintext.readUInt32BE();
  if(manifestLength<1||manifestLength+4>=plaintext.length)persistenceFail(PERSISTENCE_CODES.INVALID,'Archive manifest is invalid.');
  let manifest;try{manifest=JSON.parse(plaintext.subarray(4,4+manifestLength).toString('utf8'));}catch{persistenceFail(PERSISTENCE_CODES.INVALID,'Archive manifest is invalid.');}
  const payload=plaintext.subarray(4+manifestLength);
  if(manifest.payloadBytes!==payload.length||manifest.payloadSha256!==sha256(payload))persistenceFail(PERSISTENCE_CODES.VERIFICATION,'Archive payload checksum verification failed.');
  let dump;try{dump=JSON.parse(payload.toString('utf8'));}catch{persistenceFail(PERSISTENCE_CODES.INVALID,'Archive payload is not a tenant dump.');}
  if(dump.tenantId!==tenantId)persistenceFail(PERSISTENCE_CODES.VERIFICATION,'Archive payload tenant does not match its header.');
  return {manifest,dump};
 }finally{key.fill(0);}
}

/**
 * Restore into a FRESH target and verify it. createTargetRepository must return
 * an empty repository — a fresh database, a fresh workspace file, or an
 * unregistered tenant. A non-empty target is refused by importTenant(). When
 * tenant rows reference global identities or memberships, the caller must
 * validate those separately restored control-plane prerequisites first.
 */
export async function restoreTenantBackup({archive,encryptionKey,createTargetRepository,validateControlPlanePrerequisites,expectedTenantId=null,closeTarget=true}={}){
 if(typeof createTargetRepository!=='function')persistenceFail(PERSISTENCE_CODES.INVALID,'A fresh-target repository factory is required; restores never write over a live store.');
 const {manifest,dump}=readBackupManifest({archive,encryptionKey,expectedTenantId});
 await assertControlPlanePrerequisites(dump,validateControlPlanePrerequisites);
 const target=await createTargetRepository(manifest);
 try{
  if(target.tenantId!==manifest.tenantId)persistenceFail(PERSISTENCE_CODES.INVALID,'The restore target is scoped to a different tenant than the archive.');
  const counts=await target.importTenant(dump);
  const verification=await verifyRestore({manifest,restored:target});
  return {tenantId:manifest.tenantId,store:target.kind,counts,manifest,verification,repository:closeTarget?null:target};
 }finally{if(closeTarget)await target.close();}
}

/**
 * Prove the restored store equals what was captured. Compares row counts,
 * per-collection checksum digests, user and audit digests, settings checksum
 * and exact integer-cent financial totals. Throws with the exact differing
 * fields when anything disagrees.
 */
export async function verifyRestore({manifest=null,source=null,restored}={}){
 if(!restored||typeof restored.snapshotDigest!=='function')persistenceFail(PERSISTENCE_CODES.INVALID,'A restored repository is required.');
 const actual=await restored.snapshotDigest();
 const comparisons=[];
 const baselines=[];
 if(manifest?.digest)baselines.push(['backup manifest',manifest.digest]);
 if(source)baselines.push(['live source',await source.snapshotDigest({forRecovery:true})]);
 if(!baselines.length)persistenceFail(PERSISTENCE_CODES.INVALID,'Restore verification needs a manifest or a live source to compare against.');
 for(const [label,expected] of baselines){
  // schemaVersion is intentionally compared: restoring into a differently
  // migrated database is a failure, not a convenience.
  const diff=differences(expected,actual);
  comparisons.push({against:label,equal:diff.length===0,differences:diff});
 }
 const failed=comparisons.filter(c=>!c.equal);
 const evidence={
  tenantId:actual.tenantId,
  store:restored.kind,
  schemaVersion:actual.schemaVersion,
  rowCounts:actual.totals,
  collections:Object.fromEntries(Object.entries(actual.collections).map(([k,v])=>[k,v.count])),
  checksums:Object.fromEntries(Object.entries(actual.collections).map(([k,v])=>[k,v.digest])),
  financial:actual.financial,
  tenantData:actual.tenantData??{},
  comparisons,
  verified:failed.length===0
 };
 if(failed.length)persistenceFail(PERSISTENCE_CODES.VERIFICATION,`Restore verification failed against ${failed.map(f=>f.against).join(' and ')}: ${canonicalJson(failed[0].differences.slice(0,5))}`,{evidence});
 return evidence;
}
