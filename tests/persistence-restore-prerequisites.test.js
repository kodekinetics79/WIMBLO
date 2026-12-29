import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createTenantBackup,restoreTenantBackup,PersistenceError,PERSISTENCE_CODES} from '../server/persistence/index.js';

const KEY='e'.repeat(64);

async function referencedArchive(table='crm_tasks',column='owner_identity_id'){
 const tenantId=randomUUID(),identityId=randomUUID();
 const repository={
  tenantId,kind:'fixture',
  async exportTenant(){return {format:'wimblo-persistence-tenant-dump',version:1,tenantId,tenantData:{[table]:[{tenant_id:tenantId,[column]:identityId}]}};},
  async snapshotDigest(){return {tenantId,schemaVersion:22,collections:{},financial:{},totals:{},users:{},audit:{},settings:{},tenantData:{}};},
  async schemaVersion(){return 22;}
 };
 const backup=await createTenantBackup({repository,encryptionKey:KEY});
 return {...backup,tenantId,identityId};
}

test('control-plane repository outages remain unavailable errors and never open the restore target',async()=>{
 const fixture=await referencedArchive(),outage=new PersistenceError(PERSISTENCE_CODES.UNAVAILABLE,'Control repository is unavailable.');let factoryCalls=0;
 await assert.rejects(()=>restoreTenantBackup({
  archive:fixture.archive,encryptionKey:KEY,
  validateControlPlanePrerequisites:async()=>{throw outage;},
  createTargetRepository:()=>{factoryCalls++;throw new Error('target must remain closed');}
 }),error=>{
  assert.equal(error,outage);
  assert.equal(error.code,PERSISTENCE_CODES.UNAVAILABLE);
  return true;
 });
 assert.equal(factoryCalls,0);
});

test('authoritative missing identity or membership confirmation is an isolation refusal',async()=>{
 const fixture=await referencedArchive();let factoryCalls=0;
 await assert.rejects(()=>restoreTenantBackup({
  archive:fixture.archive,encryptionKey:KEY,
  validateControlPlanePrerequisites:async()=>({identityIds:[],membershipIdentityIds:[]}),
  createTargetRepository:()=>{factoryCalls++;throw new Error('target must remain closed');}
 }),error=>{
  assert.equal(error.code,PERSISTENCE_CODES.ISOLATION);
  assert.match(error.message,/identity|membership/i);
  return true;
 });
 assert.equal(factoryCalls,0);
});

test('document and import reversal actors require tenant memberships before opening a restore target',async()=>{
 for(const table of ['crm_document_scans','crm_document_revisions','crm_import_reversals']){
  const fixture=await referencedArchive(table,'actor_identity_id');let validated=false,opened=false;
  await assert.rejects(()=>restoreTenantBackup({archive:fixture.archive,encryptionKey:KEY,
   validateControlPlanePrerequisites:async required=>{validated=true;assert.deepEqual(required.identityIds,[fixture.identityId]);assert.deepEqual(required.membershipIdentityIds,[fixture.identityId]);return {identityIds:[fixture.identityId],membershipIdentityIds:[]};},
   createTargetRepository:()=>{opened=true;throw new Error('target must stay closed');}
  }),e=>e.code===PERSISTENCE_CODES.ISOLATION);
  assert.equal(validated,true,table);assert.equal(opened,false,table);
 }
});

test('catalog-only creator requires a restored membership before the target can open',async()=>{
 const {archive,identityId}=await referencedArchive('sales_products','created_by');
 await assert.rejects(()=>restoreTenantBackup({archive,encryptionKey:KEY,
  validateControlPlanePrerequisites:async required=>{
   assert.deepEqual(required.identityIds,[identityId]);
   assert.deepEqual(required.membershipIdentityIds,[identityId]);
   return {identityIds:[identityId],membershipIdentityIds:[]};
  },createTargetRepository:()=>assert.fail('Missing catalog creator membership')
 }),error=>error.code===PERSISTENCE_CODES.ISOLATION);
});

test('merge-only actor membership is validated before any restore target is opened',async()=>{
 const fixture=await referencedArchive('crm_party_merges','actor_identity_id');let opened=false,validated=false;
 await assert.rejects(()=>restoreTenantBackup({archive:fixture.archive,encryptionKey:KEY,
  validateControlPlanePrerequisites:async required=>{
   validated=true;assert.deepEqual(required.identityIds,[fixture.identityId]);assert.deepEqual(required.membershipIdentityIds,[fixture.identityId]);
   return {identityIds:[fixture.identityId],membershipIdentityIds:[]};
  },createTargetRepository:()=>{opened=true;throw new Error('Merge history must not restore without its actor membership');}
 }),error=>error.code===PERSISTENCE_CODES.ISOLATION);
 assert.equal(validated,true);assert.equal(opened,false);
});

test('a schedule owner requires membership verification even if they did not author the report',async()=>{
 const {archive,identityId}=await referencedArchive('crm_report_schedules','owner_identity_id');
 let validated=false,opened=false;
 await assert.rejects(()=>restoreTenantBackup({archive,encryptionKey:KEY,
  validateControlPlanePrerequisites:async required=>{
   validated=true;assert.deepEqual(required.identityIds,[identityId]);assert.deepEqual(required.membershipIdentityIds,[identityId]);
   return {identityIds:[identityId],membershipIdentityIds:[]};
  },createTargetRepository:()=>{opened=true;throw new Error('Missing schedule owner');}
 }),error=>error.code===PERSISTENCE_CODES.ISOLATION);
 assert.equal(validated,true);assert.equal(opened,false);
});

test('customization-only owners and editors are included in membership verification',async()=>{
 for(const [table,column] of [['crm_field_definitions','owner_identity_id'],['crm_party_profiles','updated_by_identity_id'],['crm_directory_views','owner_identity_id']]){
  const {archive,identityId}=await referencedArchive(table,column);
  await assert.rejects(()=>restoreTenantBackup({archive,encryptionKey:KEY,
   validateControlPlanePrerequisites:async required=>{
    assert.deepEqual(required.identityIds,[identityId]);assert.deepEqual(required.membershipIdentityIds,[identityId]);
    return {identityIds:[identityId],membershipIdentityIds:[]};
   },createTargetRepository:()=>assert.fail('Missing customization membership')
  }),error=>error.code===PERSISTENCE_CODES.ISOLATION);
 }
});

test('grant evidence and event registration require all actor memberships before restore',async()=>{
 for(const [table,column] of [
  ['event_helper_access','identity_id'],['event_helper_access','actor_identity_id'],['event_follow_ups','actor_identity_id'],
  ['event_sponsorships','actor_identity_id'],['event_sponsorship_actions','actor_identity_id'],
  ['event_registration_credits','actor_identity_id'],['event_gift_links','actor_identity_id'],
  ['marketing_requests','actor_identity_id'],['marketing_contact_events','actor_identity_id'],
  ['marketing_audiences','actor_identity_id'],['marketing_templates','actor_identity_id'],['marketing_campaigns','actor_identity_id'],
  ['marketing_test_runs','actor_identity_id'],
  ['membership_requests','actor_identity_id'],['membership_plans','actor_identity_id'],['membership_terms','actor_identity_id'],
  ['membership_access_events','identity_id'],['membership_access_events','actor_identity_id'],['membership_renewal_requests','identity_id'],
  ['membership_dues','actor_identity_id'],
  ['service_requests','actor_identity_id'],['service_queues','actor_identity_id'],
  ['service_cases','actor_identity_id'],['service_cases','owner_identity_id'],
  ['service_case_tasks','actor_identity_id'],
  ['payment_requests','actor_identity_id'],['payment_intents','actor_identity_id'],
  ['payment_settlements','actor_identity_id'],['payment_postings','actor_identity_id'],
  ['payment_source_events','actor_identity_id'],
  ['payment_offline_events','actor_identity_id'],['giving_accounts','actor_identity_id'],['giving_pages','actor_identity_id'],
  ['intelligence_requests','actor_identity_id'],['intelligence_policy_events','actor_identity_id'],
  ['volunteer_opportunities','created_by_identity_id'],['volunteer_shifts','created_by_identity_id'],['volunteer_signups','created_by_identity_id'],
  ['volunteer_activities','actor_identity_id'],['volunteer_requests','actor_identity_id'],['volunteer_hour_events','actor_identity_id'],
  ['volunteer_self_access','identity_id'],['volunteer_self_access','actor_identity_id'],
  ['volunteer_reminder_rules','actor_identity_id'],['volunteer_reminder_preferences','identity_id'],
  ['event_sessions','created_by_identity_id'],['event_activities','actor_identity_id'],['event_requests','actor_identity_id'],
  ['grant_applications','created_by_identity_id'],['grant_documents','added_by_identity_id'],
  ['grant_documents','archived_by_identity_id'],['grant_evidence_files','actor_identity_id'],['grant_events','actor_identity_id'],
  ['grant_expenditures','actor_identity_id'],['grant_outcomes','actor_identity_id'],['grant_outcome_results','actor_identity_id'],
  ['opportunity_gift_links','actor_identity_id']
 ]){
  const {archive,identityId}=await referencedArchive(table,column);
  let checked=false;
  await assert.rejects(()=>restoreTenantBackup({archive,encryptionKey:KEY,
   validateControlPlanePrerequisites:async required=>{
    checked=true;
    assert.deepEqual(required.membershipIdentityIds,[identityId]);
    return {identityIds:[identityId],membershipIdentityIds:[]};
   },
   createTargetRepository:()=>assert.fail('Missing grant or event membership')
  }),error=>error.code===PERSISTENCE_CODES.ISOLATION);
  assert.equal(checked,true,table+'.'+column);
 }
});
