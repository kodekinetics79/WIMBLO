import test from './part.mjs';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {validateCoreEvidence} from './core-evidence.mjs';

const run=promisify(execFile);
const options={cwd:new URL('../../',import.meta.url),timeout:240_000,maxBuffer:2*1024*1024};
const marker='PRODUCT_E2E_RESULT ';

test('Core first sign-in, enrollment and single-use recovery at desktop and mobile',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--core-access'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const line=stdout.split('\n').find(line=>line.startsWith('CORE_ACCESS_RESULT '));
 assert.ok(line,'Requires executed first sign-in and recovery journeys');
 const evidence=JSON.parse(line.slice('CORE_ACCESS_RESULT '.length));
 assert.equal(evidence.cleanup,true);
 assert.deepEqual(evidence.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of evidence.journeys){
  assert.equal(row.codes,8);
  assert.equal(row.replay,401);
  for(const key of ['enrolled','acknowledged','recoveryLogin','logout','noOverflow'])assert.equal(row[key],true);
 }
});


test('Account security: password change, other sessions, recovery codes and help at desktop and mobile',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--account-security'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='ACCOUNT_SECURITY_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.deepEqual(proof.viewports,[1440,320]);
 for(const key of ['passwordChange','otherSessions','recoveryCodes','helper','keyboard','axe'])assert.equal(proof[key],true,key);
});

test('Core workspace administration applies settings and protects access changes on desktop and mobile',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--core-administration'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const line=stdout.split('\n').find(line=>line.startsWith('CORE_ADMINISTRATION_RESULT '));
 assert.ok(line,'Requires executed settings and membership changes');
 const result=JSON.parse(line.slice('CORE_ADMINISTRATION_RESULT '.length));
 assert.equal(result.cleanup,true);
 assert.deepEqual(result.journeys.map(item=>item.viewport),['desktop','mobile']);
 for(const row of result.journeys){
  for(const key of ['settingsReload','staleRecovery','reportPreferences','sessionRevoked','suspendRestore','roleRestored','viewerDenied','noOverflow'])assert.equal(row[key],true,key);
  assert.ok(row.axeChecks>=2);
 }
});


test('Core modules: switching a module on and off controls work and access at desktop and mobile',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--core-modules'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='CORE_MODULES_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['enabled','eventCreated','paused','viewerRefused','keyboard'])assert.equal(row[key],true,key);
 }
 assert.deepEqual(proof.journeys.map(row=>row.width),[1440,320]);
});

test('Core record customization, personal views and reviewed bulk actions across desktop and mobile',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--core-customization'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const line=stdout.split('\n').find(line=>line.startsWith('CORE_CUSTOMIZATION_RESULT '));
 assert.ok(line,'Requires executed profile and directory workflows');
 const result=JSON.parse(line.slice('CORE_CUSTOMIZATION_RESULT '.length));
 assert.equal(result.cleanup,true);
 assert.ok(result.schemaVersion>=33);
 assert.deepEqual(result.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of result.journeys){
  for(const key of ['typedField','profileReload','tagFilter','listFilter','viewReload','bulkPreview','bulkCommit','viewerReadOnly','noOverflow'])assert.equal(row[key],true,key);
  assert.equal(row.changedParties,2);
  assert.ok(row.axeChecks>=2);
 }
});


test('Core connection lifecycle, read-only API and signed change notices across desktop and mobile',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--core-connection'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const line=stdout.split('\n').find(line=>line.startsWith('CORE_CONNECTION_RESULT '));
 assert.ok(line,'Requires real local connection proof');
 const result=JSON.parse(line.slice('CORE_CONNECTION_RESULT '.length));
 assert.equal(result.cleanup,true);
 assert.deepEqual(result.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of result.journeys){
  assert.equal(row.events,1);
  for(const key of ['scopedRead','signed','rotation','revocation','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Core teams, individual Manager grants and revocation across desktop and mobile',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--core-teams'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const line=stdout.split('\n').find(line=>line.startsWith('CORE_TEAMS_RESULT '));
 assert.ok(line,'Requires real two-session team and Manager proof');
 const result=JSON.parse(line.slice('CORE_TEAMS_RESULT '.length));
 assert.equal(result.cleanup,true);
 assert.deepEqual(result.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of result.journeys){
  assert.equal(row.grant,row.viewport==='desktop'?'export':'bulk');
  for(const key of ['roster','namedRole','revocation','separateGrants','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Core invitation from owner to new member, revocation, enrollment and sign-in across desktop and mobile',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--core-invitations'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const line=stdout.split('\n').find(line=>line.startsWith('CORE_INVITE_RESULT '));
 assert.ok(line,'Requires a real invitation link and browser proof');
 const result=JSON.parse(line.slice('CORE_INVITE_RESULT '.length));
 assert.equal(result.cleanup,true);
 assert.deepEqual(result.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of result.journeys){
  assert.equal(row.links,3);
  for(const key of ['existingMembership','linkShownOnce','revocation','accepted','mfaRequired','memberLogin','singleUse','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Reports across modules run, export and refuse a closed source on desktop and mobile',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--cross-reports'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='CROSS_REPORTS_RESULT ',line=stdout.split('\n').find(line=>line.startsWith(prefix));
 assert.ok(line,'Expected authenticated cross-module report evidence');
 const proof=JSON.parse(line.slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys)for(const key of ['ownerRunAndExport','formError','keyboard','viewerRefused','accessibility'])assert.equal(row[key],true,key);
});

function evidence(stdout){
 const line=stdout.split('\n').find(line=>line.startsWith(marker));
 assert.ok(line,'Browser launch/preflight alone is not product journey evidence');
 const result=JSON.parse(line.slice(marker.length));
 assert.equal(result.mode,'journey');
 assert.equal(result.scope,'admitted-core');
 assert.equal(result.cleanup,true);
 assert.deepEqual(result.excluded,['sales','fundraising','grants','marketing','volunteer','other capability packs in core-only journeys']);
 for(const name of ['desktop','mobile']){
  const journey=result.journeys.find(item=>item.viewport===name);
  assert.ok(journey,`Missing ${name} browser journey`);
  for(const key of ['passwordLogin','mfaLogin','createParty','reloadPersistence','databasePersistence','auditActor','viewerRead','viewerWriteDenied','logout','noOverflow'])assert.equal(journey[key],true,`${name}: missing ${key}`);
  assert.match(journey.partyId,/^[a-f0-9-]{36}$/);
 }
 return result;
}

test('preflight is explicitly not journey evidence, including the legacy evidence-check alias',async()=>{
 for(const flag of ['--check','--evidence-check']){
  const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs',flag],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'1'}});
  assert.match(stdout,/preflight only/i);
  assert.throws(()=>evidence(stdout),/not product journey evidence/);
 }
});

test('a launch-only result or refused database cannot be reported as a completed journey',async()=>{
 assert.throws(()=>evidence(marker+JSON.stringify({mode:'journey',scope:'admitted-core',cleanup:true,excluded:['sales','fundraising','grants','marketing','volunteer','other capability packs in core-only journeys'],journeys:[]})),/Missing desktop browser journey/);
 await assert.rejects(()=>run(process.execPath,['scripts/product-e2e.mjs'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0',WIMBLO_FOUNDATION_VERIFY_PG_URL:'postgres://local:local@127.0.0.2:57733/local'}}),error=>{
  assert.equal(error.code,1);
  assert.match(error.stderr,/refuses a nonlocal PostgreSQL host/);
  assert.throws(()=>evidence(error.stdout),/not product journey evidence/);
  return true;
 });
});

test('admitted core: real PostgreSQL, production browser login, writes, reload and viewer denial at desktop/mobile',async()=>{
 // An inherited check-only setting must never turn npm test:e2e into a launch-only pass.
 const {stdout,stderr}=await run(process.execPath,['scripts/product-e2e.mjs'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const result=evidence(stdout);
 console.log(JSON.stringify(result));
 assert.doesNotMatch(stderr,/Product E2E failed/);
});

test('expanded core workflows: persisted work, reports, imports and tenant security at desktop/mobile',async()=>{
 const {stdout,stderr}=await run(process.execPath,['scripts/product-e2e.mjs','--core-acceptance'],{...options,timeout:360_000,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const line=stdout.split('\n').find(line=>line.startsWith('CORE_ACCEPTANCE_RESULT '));
 assert.ok(line,'Expanded workflows require their own executed evidence');
 const result=validateCoreEvidence(JSON.parse(line.slice('CORE_ACCEPTANCE_RESULT '.length)));
 console.log(JSON.stringify(result));assert.doesNotMatch(stderr,/Product E2E failed/);
});

test('typed relationship links: actual create, date lifecycle, conflict recovery and role isolation at desktop/mobile',async()=>{
 const {stdout,stderr}=await run(process.execPath,['scripts/product-e2e.mjs','--core-links'],{...options,timeout:360_000,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const line=stdout.split('\n').find(line=>line.startsWith('CORE_LINKS_RESULT '));assert.ok(line,'Typed links require executed browser evidence');
 const result=JSON.parse(line.slice('CORE_LINKS_RESULT '.length));assert.equal(result.mode,'journey');assert.equal(result.scope,'core-relationship-links');assert.equal(result.cleanup,true);
 for(const viewport of ['desktop','mobile']){
  const row=result.journeys.find(item=>item.viewport===viewport);assert.ok(row,viewport);
  for(const key of ['create','reload','incomingOutgoing','endReactivate','staleReviewRetry','duplicateActiveConflict','scheduledEnd','databaseAudit','viewerRead','viewerWriteDenied','noOverflow'])assert.equal(row[key],true,`${viewport}: ${key}`);
 }
 assert.equal(result.journeys.find(item=>item.viewport==='mobile').crossTenant,true);console.log(JSON.stringify(result));assert.doesNotMatch(stderr,/Product E2E failed/);
});

test('Record links open the same record after reload, back, forward and sign-in at desktop and mobile',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--record-links'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='RECORD_LINKS_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.deepEqual(proof.journeys,[{viewport:'desktop',screens:2},{viewport:'mobile',screens:3}]);
});

test('Person page shows each module for that person within the reader\'s access at desktop and mobile',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--person-page'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='PERSON_PAGE_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
});

test('Staff correct a person\'s details and contacts at desktop and mobile',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--edit-details'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='EDIT_DETAILS_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
});

test('Staff and owners record contact permissions at desktop and mobile',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--contact-permissions'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='CONTACT_PERMISSIONS_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
});

test('private documents: actual encrypted MinIO revisions, policy, downloads and quarantine at desktop/mobile',async()=>{
 const {stdout,stderr}=await run(process.execPath,['scripts/product-e2e.mjs','--core-documents'],{...options,timeout:360_000,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const line=stdout.split('\n').find(line=>line.startsWith('CORE_DOCUMENTS_RESULT '));assert.ok(line,'Private documents require executed browser evidence');
 const result=JSON.parse(line.slice('CORE_DOCUMENTS_RESULT '.length));assert.equal(result.mode,'journey');assert.equal(result.scope,'core-private-documents');assert.equal(result.storage,'real-local-MinIO');assert.equal(result.cleanup,true);assert.equal(result.malwareDetectionCertified,false);
 for(const viewport of ['desktop','mobile']){
  const row=result.journeys.find(item=>item.viewport===viewport);assert.ok(row,viewport);
  for(const key of ['upload','revisionHistory','exactDownloads','invalidDraftRetained','staleDraftRetry','accessPolicy','retentionAndHold','historicalRestriction','viewerDenied','encryptedProviderBytes','eicarQuarantined','noOverflow'])assert.equal(row[key],true,`${viewport}: ${key}`);
  assert.equal(row.malwareDetectionCertified,false);
 }
 assert.equal(result.journeys.find(item=>item.viewport==='mobile').crossTenant,true);console.log(JSON.stringify(result));assert.doesNotMatch(stderr,/Product E2E failed/);
});


test('task details: actual edits, reassignment, durable scheduling and conflicts at desktop/mobile',async()=>{
 const {stdout,stderr}=await run(process.execPath,['scripts/product-e2e.mjs','--core-tasks'],{...options,timeout:360_000,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const line=stdout.split('\n').find(line=>line.startsWith('CORE_TASKS_RESULT '));assert.ok(line,'Task details require executed browser evidence');
 const result=JSON.parse(line.slice('CORE_TASKS_RESULT '.length));assert.equal(result.mode,'journey');assert.equal(result.scope,'core-task-workflows');assert.equal(result.cleanup,true);
 for(const viewport of ['desktop','mobile']){
  const row=result.journeys.find(item=>item.viewport===viewport);assert.ok(row,viewport);
  for(const key of ['advancedEdit','reassignment','exactIso','nullClearing','staleReviewRetry','persistedReload','viewerReadOnly','noOverflow'])assert.equal(row[key],true,`${viewport}: ${key}`);
  assert.equal(row.viewerWriteStatus,403);assert.equal(row.taskAuditEvents,8);assert.equal(row.reminderDeliveryExecuted,false);
  assert.deepEqual(row.statuses,['open','in_progress','completed','cancelled']);assert.equal(row.durableReminder.state,'ready');
  assert.ok(row.axe.length>=2);for(const audit of row.axe)assert.equal(audit.violations,0);
 }
 assert.equal(result.journeys.find(item=>item.viewport==='mobile').crossTenant,true);console.log(JSON.stringify(result));assert.doesNotMatch(stderr,/Product E2E failed/);
});


test('people CSV mapping: actual file columns, exact hashes, reviewed conflicts and isolation at desktop/mobile',async()=>{
 const {stdout,stderr}=await run(process.execPath,['scripts/product-e2e.mjs','--core-import-mapping'],{...options,timeout:360_000,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const line=stdout.split('\n').find(line=>line.startsWith('CORE_IMPORT_MAPPING_RESULT '));assert.ok(line,'CSV mapping requires executed browser evidence');
 const result=JSON.parse(line.slice('CORE_IMPORT_MAPPING_RESULT '.length));assert.equal(result.mode,'journey');assert.equal(result.scope,'core-import-mapping');assert.equal(result.cleanup,true);
 assert.equal(result.productionRateLimitsUnchanged,true);assert.equal(result.phases.mappedImportFixtures,2);
 const compatibility=result.phases.malformedMappingAndFixedTemplate;assert.equal(compatibility.separateFixture,true);
 for(const viewport of ['desktop','mobile']){
  const phase=compatibility.journeys.find(item=>item.viewport===viewport);assert.ok(phase,`${viewport}: compatibility phase`);
  assert.deepEqual(phase.malformedMappingStatuses,[400,400,400]);
  for(const key of ['validCsrf','negativeNonmutation','fixedTemplate','exactDatabaseNamesKeysAndHashes','audit','reload'])assert.equal(phase[key],true,`${viewport}: compatibility ${key}`);
  const row=result.journeys.find(item=>item.viewport===viewport);assert.ok(row,viewport);
  for(const key of ['exactUtf8Bytes','mappingValidation','mappingInvalidatesApproval','exactDatabaseNamesKeysAndHashes','audit','replay','reload','selectedKeyReconciliation','fixedTemplate'])assert.equal(row[key],true,`${viewport}: ${key}`);
  for(const key of ['changedMappingCommit','staleCommit','staleSignedReview'])assert.equal(row[key],409);
  assert.deepEqual(row.crossTenant,[404,200,409]);assert.equal(row.viewerDenied.length,4);
  for(const denied of row.viewerDenied){assert.equal(denied.status,403);assert.equal(denied.validCsrf,true);}
  assert.deepEqual(row.noOverflowWidths,viewport==='mobile'?[320,390]:[1440]);assert.deepEqual(row.axe.violations,[]);assert.deepEqual(row.axe.incomplete,[]);
 }
 console.log(JSON.stringify(result));assert.doesNotMatch(stderr,/Product E2E failed/);
});

test('task creation: persisted options, real ambiguous-request recovery and independent draft ownership at desktop/mobile',async()=>{
 const {stdout,stderr}=await run(process.execPath,['scripts/product-e2e.mjs','--core-task-create'],{...options,timeout:360_000,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const line=stdout.split('\n').find(line=>line.startsWith('CORE_TASK_CREATE_RESULT '));assert.ok(line,'Task creation requires executed browser evidence');
 const result=JSON.parse(line.slice('CORE_TASK_CREATE_RESULT '.length));assert.equal(result.mode,'journey');assert.equal(result.scope,'core-task-create-workflows');assert.equal(result.cleanup,true);
 assert.ok(result.schemaVersion>=30);
 for(const viewport of ['desktop','mobile']){
  const row=result.journeys.find(item=>item.viewport===viewport);assert.ok(row,viewport);
  for(const key of ['details','ownerAssignment','exactIso','persistedReload','committedAbortRecovery','preDispatchAbortRetry','sameIdRetry','noAutomaticRetry','viewerReadOnly','noOverflow'])assert.equal(row[key],true,`${viewport}: ${key}`);
  assert.equal(row.version,1);assert.equal(row.taskRows,3);assert.equal(row.viewerWriteStatus,403);assert.equal(row.reminderDeliveryExecuted,false);assert.equal(row.keyboard,'title-to-owner');
  assert.equal(row.durableReminder.state,'ready');assert.equal(row.durableReminder.expectedTaskVersion,1);assert.equal(row.durableReminder.attempts,0);
  assert.equal(row.recovery.length,2);
  for(const mode of ['committed-abort','pre-dispatch-abort']){
   const recovery=row.recovery.find(item=>item.mode===mode);assert.ok(recovery,mode);
   assert.equal(recovery.backendStatus,mode==='committed-abort'?201:null);assert.equal(recovery.checkStatus,mode==='committed-abort'?200:404);
   assert.equal(recovery.postAttempts,mode==='committed-abort'?1:2);assert.equal(recovery.taskRows,1);assert.equal(recovery.version,1);
   assert.equal(recovery.draftPreserved,true);assert.equal(recovery.selectedTaskOwnerIndependent,true);assert.equal(recovery.durableReminder.state,'ready');
  }
  assert.ok(row.axe.length>=4);for(const audit of row.axe){assert.equal(audit.violations,0);assert.equal(audit.incomplete,0);}
 }
 console.log(JSON.stringify(result));assert.doesNotMatch(stderr,/Product E2E failed/);
});


test('reviewed merge: persisted identities, explicit direction, stale review and exact retry at desktop/mobile',async()=>{
 const {stdout,stderr}=await run(process.execPath,['scripts/product-e2e.mjs','--core-merge'],{...options,timeout:360_000,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const line=stdout.split('\n').find(line=>line.startsWith('CORE_MERGE_RESULT '));assert.ok(line,'Merge requires executed browser evidence');
 const result=JSON.parse(line.slice('CORE_MERGE_RESULT '.length));assert.equal(result.mode,'journey');assert.equal(result.scope,'core-merge-workflows');assert.equal(result.cleanup,true);assert.ok(result.schemaVersion>=31);
 for(const viewport of ['desktop','mobile']){
  const row=result.journeys.find(item=>item.viewport===viewport);assert.ok(row,viewport);
  for(const key of ['weakUnicodeSuggestions','manualTarget','explicitDirection','persistedReload','originalSubtypesPreserved','subjectIdentityPreserved','priorEventsPreserved','survivorNavigation','staleReview','freshConfirmation','committedAbortRecovery','exactKeyReplay','replayed','noDuplicateLedgerOrAudit','blockedReferencesPreserved','blockerFixedByKeyboard','earlierWorkUnderSurvivor','earlierRecordsReachable','viewerReadOnly','noOverflow'])assert.equal(row[key],true,`${viewport}: ${key}`);
  assert.equal(row.viewerPreviewStatus,403);assert.equal(row.viewerCommitStatus,403);
  assert.equal(row.partyType,viewport==='desktop'?'person':'organization');
  assert.deepEqual(row.axe.map(audit=>audit.state).sort(),['eligible-human-review','retained-original','stale-review','uncertain-commit','blocked-relationship','viewer-retained-original','history-review','survivor-with-history','earlier-records'].sort());for(const audit of row.axe){assert.equal(audit.violations,0);assert.equal(audit.incomplete,0);}
 }
 console.log(JSON.stringify(result));assert.doesNotMatch(stderr,/Product E2E failed/);
});

test('Operating brief stays role-aware and supports keyboard use and reduced motion',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--workspace-guide'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='WORKSPACE_GUIDE_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['managementNavigation','selectionRetained','roleBound','gettingStarted','lateResponse','create','importEntry','reducedMotion','keyboard'])assert.equal(row[key],true,key);
 }
});

test('Intelligence priorities require explicit permission and fresh source records',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--intelligence-priorities'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='INTELLIGENCE_PRIORITIES_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['optIn','exactRetry','ownTasks','sourceVerified','staleDenied','optOut','staffCleared','coreReturn','viewerDenied','providerDisabled','reducedMotion','keyboard','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Dues paid by hand are recorded, corrected, returned and voided',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--offline-payments'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='OFFLINE_PAYMENTS_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['recorded','warned','paid','corrected','returned','exactRetry','voided','history','reloaded','duesWarning','accessibility','keyboard','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Paid event tickets are priced, paid, credited, checked in and cancelled',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--event-tickets'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='EVENT_TICKETS_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['priced','booked','paid','credited','staffReadOnly','unpaidWarning','refundDue','freeEvent','accessibility','keyboard','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Payment sources compare posted simulations to local records',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--payment-sources'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='PAYMENT_SOURCES_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['linked','reloaded','stale','unlinked','exactRetry','noPayment','keyboard','noOverflow','giftCompared','giftStatus'])assert.equal(row[key],true,key);
 }
});

test('Payment settlements reconcile net amounts without moving money',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--payment-settlements'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='PAYMENT_SETTLEMENTS_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['unmatched','netVerified','matched','unmatchedAgain','rematched','posted','exactRetry','postingIdRetained','adjustmentsLocked','reloaded','noCharge','keyboard','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Payment adjustments manage simulated refunds and disputes',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--payment-adjustments'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='PAYMENT_ADJUSTMENTS_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['refunded','exactRetry','disputed','overRefundDenied','released','lost','conserved','history','reloaded','noCharge','keyboard','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('PayPal giving: owner connection, signed event and disconnection at desktop and mobile',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--paypal-giving'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='PAYPAL_GIVING_RESULT ';
 const line=stdout.split('\n').find(line=>line.startsWith(prefix));
 assert.ok(line,'PayPal requires an executed connection and giving journey');
 const proof=JSON.parse(line.slice(prefix.length));
 assert.equal(proof.axe,true);assert.equal(proof.noOverflow,true);
 assert.deepEqual(proof.journeys.map(row=>[row.viewport,row.width]),[['desktop',1440],['mobile',320]]);
});

test('Payment intents protect disabled checkout and signed simulation',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--payment-intents'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='PAYMENT_INTENTS_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['disabled','prepared','cancelled','reviewed','simulated','exactRetry','singleEvent','reloaded','staleParty','noCharge','staffDenied','viewerDenied','keyboard','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Service tasks link to Core without copying case history',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--service-tasks'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='SERVICE_TASKS_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['linked','exactRetry','noDuplicate','coreTask','completed','refreshed','closed','retained','staffCreated','viewerDenied','privacy','keyboard','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Service deadlines and escalation reconcile to current queue totals',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--service-deadlines'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='SERVICE_DEADLINES_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['deadline','overdue','waiting','escalated','exactRetry','overview','filtered','resolved','changed','closed','reopened','history','reloaded','keyboard','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Service cases keep assignment, stale recovery and case history across reload',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--service-cases'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='SERVICE_CASES_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['queues','intake','moved','assigned','exactRetry','staleDenied','recovered','waiting','resumed','closed','reopened','reloaded','delayedQueues','history','staffBoundary','viewerDenied','keyboard','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Membership dues preserve exact currencies and term history without collecting funds',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--membership-dues'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='MEMBERSHIP_DUES_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['enrolled','assessed','exactRetry','voided','corrected','renewed','separateCurrencies','history','reloaded','accessUnchanged','staffDenied','duesAccessibility','keyboard','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Membership self-service protects private requests and revocation',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--membership-self'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='MEMBERSHIP_SELF_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['granted','scoped','requested','exactRetry','staffTag','renewed','requestCleared','withdrawn','revoked','replayDenied','keyboard','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Membership terms renew once and cancellation ends access after plan retirement',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--membership-terms'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='MEMBERSHIP_TERMS_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['planCreated','enrolled','accessGranted','renewed','exactRetry','history','reloaded','retired','cancelled','accessBlocked','staffBoundary','viewerDenied','keyboard','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Marketing simulations recheck permission and record a single signed event without sending',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--marketing-runs'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='MARKETING_RUNS_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['approved','simulated','exactRetry','singleEvent','zeroSent','reloaded','staffReadOnly','withdrawn','staleDenied','keyboard','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Marketing campaigns freeze reviewed recipients and never treat history as live permission',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--marketing-campaigns'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='MARKETING_CAMPAIGNS_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['audienceSelected','templateSelected','draft','previewed','staleDenied','freshGrant','exactRetry','approved','withdrawn','reloaded','frozenSnapshot','notSent','disabled','history','staffReadOnly','keyboard','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Marketing results show simulated figures and say what is unavailable at desktop and mobile',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--marketing-results'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='MARKETING_RESULTS_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['noTestRun','figures','unavailable','dayChoice','errorAndRetry','staffRead','viewerDenied','keyboard','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Marketing definitions recheck audience consent and reset approval after a template edit',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--marketing-definitions'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='MARKETING_DEFINITIONS_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['granted','audienceCreated','previewed','withdrawn','digestChanged','criteriaRevised','draft','edited','approved','approvalReset','exactRetry','reloaded','staffReadOnly','keyboard','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Marketing consent history requires explicit permission after suppression is released',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--marketing-consent'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='MARKETING_CONSENT_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['searched','defaultUnknown','granted','suppressed','exactRetry','released','freshGrant','withdrawn','reloaded','history','staffReadOnly','viewerDenied','noSending','keyboard','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('A public volunteer application is approved, matched and declined at desktop and mobile',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--volunteer-applications'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='VOLUNTEER_APPLICATIONS_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['turnedOn','applied','sameReply','approved','matched','declined','viewerDenied','keyboard','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Volunteer pages keep loaded rows and focus through paging and a failed load at desktop and mobile',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--volunteer-pages'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='VOLUNTEER_PAGES_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['firstPageRetried','paged','failedLoadKeptRows','retried','announced','focusKept','keyboard','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Volunteer reminders require personal opt-in for an upcoming confirmed shift',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--volunteer-reminders'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='VOLUNTEER_REMINDERS_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['configured','confirmed','defaultOff','optedIn','exactRetry','due','reloaded','withdrawn','staffDenied','viewerDenied','keyboard','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Volunteer self-service is restricted to the assigned person, opportunity and current grant',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--volunteer-self'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='VOLUNTEER_SELF_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['deskSwitch','unassigned','granted','scoped','signedUp','waitlisted','cancelled','exactRetry','promoted','revoked','replayDenied','viewerDenied','keyboard','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Volunteer hours require independent review and reconcile approved service after reload',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--volunteer-hours'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='VOLUNTEER_HOURS_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['historicalShift','closed','submitted','rejected','resubmitted','approved','exactRetry','independentReview','retryGuarded','resumed','cancellationBlocked','reversed','cancellationReleased','historyRetained','reloaded','viewerDenied','keyboard','noOverflow'])assert.equal(row[key],true,key);
  assert.equal(row.approvedMinutes,75);
  assert.equal(row.finalApprovedMinutes,0);
  assert.equal(row.finalPendingMinutes,0);
  assert.equal(row.pendingMinutes,0);
 }
});

test('Volunteer scheduling handles simultaneous signups, retained cancellations and promotion',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--volunteer-scheduling'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='VOLUNTEER_SCHEDULING_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['empty','opportunity','shift','raced','confirmed','waitlisted','cancelled','exactRetry','promoted','viewerDenied','closed','reloaded','keyboard','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Events sponsorships distinguish commitments and benefits from actual posted gifts',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--event-sponsorships'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='EVENT_SPONSORSHIPS_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['organization','giftCreated','eventCreated','agreement','benefit','zeroReceived','linked','exactRetry','reloaded','unlinked','giftUnchanged','viewerDenied','keyboard','noOverflow'])assert.equal(row[key],true,key);
  assert.deepEqual([row.commitmentCents,row.receivedCents,row.balanceCents,row.finalBalanceCents],[200075,50025,150050,200075]);
 }
});

test('Events follow-ups create one assigned task and track its completion in Core',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--event-follow-ups'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='EVENT_FOLLOW_UPS_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['checkedIn','closed','assigned','exactRetry','coreTask','completed','reloaded','viewerDenied','keyboard','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Events helpers check in only assigned attendees and lose access on revocation',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--event-helpers'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='EVENT_HELPERS_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['eventCreated','unassigned','assigned','rosterScoped','checkedIn','exactRetry','duplicateScan','revoked','automaticRevocation','replayDenied','crmDenied','signedOut','keyboard','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Events registration recovers a lost reply, promotes the queue and admits each attendee once',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--events-registration'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='EVENTS_REGISTRATION_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['empty','eventCreated','confirmed','waitlisted','exactRetry','cancelled','promoted','checkedIn','duplicateScan','reloaded','viewerDenied','closed','keyboard','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Grants reminders reach their owner once on desktop and mobile',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--grants-reminders'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='GRANTS_REMINDERS_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['grantCreated','milestoneCreated','reminderProcessed','correctOwner','correctFunder','reloaded','noDuplicate','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Grants awards reconcile to live receipts after amendment and unlinking',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--grants-awards'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='GRANTS_AWARDS_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['grantCreated','awarded','secondPage','reviewedVersion','giftLinked','rejectedAmendment','amended','spent','reconciled','unlinked','reloaded','giftUnchanged','viewerDenied','noOverflow'])assert.equal(row[key],true,key);
  assert.deepEqual([row.awardCents,row.receivedCents,row.balanceCents,row.finalBalanceCents],[250075,120025,130050,250075]);
 }
});

test('Grants evidence preserves private bytes and role boundaries on desktop and mobile',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--grants-evidence'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='GRANTS_EVIDENCE_RESULT ';
 const line=stdout.split('\n').find(line=>line.startsWith(prefix));
 assert.ok(line,'Expected authenticated grant evidence journeys');
 const proof=JSON.parse(line.slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['grantCreated','exactRetry','visibility','reloaded','byteFidelity','viewerDenied','staffRestricted','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Fundraising recognition keeps donor finances unchanged on desktop and mobile',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--fundraising-recognition'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='FUNDRAISING_RECOGNITION_RESULT ';
 const line=stdout.split('\n').find(line=>line.startsWith(prefix));
 assert.ok(line,'Expected authenticated recognition evidence');
 const proof=JSON.parse(line.slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>[row.viewport,row.kind]),[['desktop','soft_credit'],['mobile','in_memory']]);
 for(const row of proof.journeys){
  for(const key of ['grant','exactRetry','lookup','matchedRecipient','keyboardGiftReturn','withdrawn','financiallyUnchanged','viewerDenied','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Fundraising historical gift import reconciles and recovers on desktop and mobile',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--fundraising-import'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='FUNDRAISING_IMPORT_RESULT ';
 const line=stdout.split('\n').find(line=>line.startsWith(prefix));
 assert.ok(line,'Expected authenticated gift import evidence');
 const proof=JSON.parse(line.slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['receiptCheck','history','adminReview','mismatch','reconciled','exactRetry','reloaded','postedOnce','viewerDenied','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Fundraising receipts, statements, PDFs and reconciliation at desktop and mobile',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--fundraising-receipts'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='FUNDRAISING_RECEIPTS_RESULT ';
 const line=stdout.split('\n').find(line=>line.startsWith(prefix));
 assert.ok(line,'Expected authenticated receipt evidence');
 const proof=JSON.parse(line.slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['prepared','issued','voided','replaced','annualIssued','statement','pdf','outOfDate','reconciliation','keyboardDialog','axe','viewerDenied','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Sales catalog creation, search, pricing, archive and restore at desktop and mobile',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--sales-catalog'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='SALES_CATALOG_RESULT ';
 const line=stdout.split('\n').find(line=>line.startsWith(prefix));
 assert.ok(line,'Expected authenticated catalog journey evidence');
 const proof=JSON.parse(line.slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['created','edited','searched','restored','viewerReadOnly','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Sales currency precision through forecasts and internal quotes on desktop and mobile',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--sales-scales'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='SALES_SCALES_RESULT ';
 const line=stdout.split('\n').find(line=>line.startsWith(prefix));
 assert.ok(line,'Expected authenticated Sales currency evidence');
 const proof=JSON.parse(line.slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['rejectedFraction','yen','dinar','weighted','catalog','quote','reloaded','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Sales team targets, recovery and quota reports on desktop and mobile',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--sales-targets'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='SALES_TARGETS_RESULT ';
 const line=stdout.split('\n').find(line=>line.startsWith(prefix));
 assert.ok(line,'Expected authenticated Sales target evidence');
 const proof=JSON.parse(line.slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['created','reloaded','revised','exactRetry','viewerReadOnly','staleSignIn','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Sales ownership persists across conversion and reload at desktop and mobile',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--sales-owners'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='SALES_OWNERS_RESULT ';
 const line=stdout.split('\n').find(line=>line.startsWith(prefix));
 assert.ok(line,'Expected authenticated Sales ownership evidence');
 const proof=JSON.parse(line.slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['assigned','inherited','cleared','reloaded','viewerReadOnly','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Sales multiple pipelines isolate leads, deals and forecasts after stage reordering',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--sales-multiple'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='SALES_MULTIPLE_RESULT ';
 const line=stdout.split('\n').find(line=>line.startsWith(prefix));
 assert.ok(line,'Expected authenticated multiple pipeline evidence');
 const proof=JSON.parse(line.slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['qualification','stageForecast','scopedLeads','scopedDeals','forecast','draftProtected','reordered','viewerReadOnly','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Sales pipeline creation, durable conversion and forecast by stage at desktop and mobile',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--sales-pipeline'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='SALES_PIPELINE_RESULT ';
 const line=stdout.split('\n').find(line=>line.startsWith(prefix));
 assert.ok(line,'Expected authenticated Sales journey evidence');
 const proof=JSON.parse(line.slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  for(const key of ['setup','edited','recoveredCreate','recoveredConversion','converted','weighted','wonAfterReload','viewerReadOnly','stageHistory','draftHistory','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Core mapped constituent columns at desktop and mobile',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--core-mapped-constituents'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='CORE_MAPPED_CONSTITUENTS_RESULT ';
 const line=stdout.split('\n').find(line=>line.startsWith(prefix));
 assert.ok(line,'Expected authenticated column mapping evidence');
 const proof=JSON.parse(line.slice(prefix.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  assert.deepEqual(row.kinds,['people','organizations','contacts','relationships']);
  for(const key of ['viewerDenied','approvalInvalidated','byteExact','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Core typed imports, dependent records and reviewed retirement at desktop and mobile',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--core-constituents'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const line=stdout.split('\n').find(line=>line.startsWith('CORE_CONSTITUENTS_RESULT '));
 assert.ok(line,'Expected evidence from a real authenticated import and reversal');
 const proof=JSON.parse(line.slice('CORE_CONSTITUENTS_RESULT '.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of proof.journeys){
  assert.deepEqual(row.kinds,['people','organizations','contacts','relationships']);
  for(const key of ['invalidDenied','viewerDenied','dependencyBlocked','retired','receiptReloaded','historyLookup','noOverflow'])assert.equal(row[key],true,key);
 }
});

test('Core provisioned first owner must enroll before accessing a new workspace',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--core-owner-setup'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const line=stdout.split('\n').find(line=>line.startsWith('CORE_OWNER_RESULT '));
 assert.ok(line,'First owner setup requires a real provisioning event and enrollment');
 const proof=JSON.parse(line.slice('CORE_OWNER_RESULT '.length));
 assert.equal(proof.cleanup,true);
 assert.deepEqual(proof.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const record of proof.journeys){
  assert.equal(record.owner,true);
  assert.equal(record.enrolled,true);
  assert.equal(record.recoveryLogin,true);
  assert.equal(record.replay,401);
 }
});

test('API keys and webhooks are set up and turned off from settings at desktop and mobile',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--developer-access'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const line=stdout.split('\n').find(line=>line.startsWith('DEVELOPER_ACCESS_RESULT '));
 assert.ok(line,'Requires an executed developer access journey');
 const result=JSON.parse(line.slice('DEVELOPER_ACCESS_RESULT '.length));
 assert.equal(result.cleanup,true);
 assert.deepEqual(result.journeys.map(row=>row.viewport),['desktop','mobile']);
 for(const row of result.journeys)for(const key of ['key','webhook','deliveryLog','revocation','viewerDenied','noOverflow'])assert.equal(row[key],true,key);
});

test('Operator password reset by one-time link at desktop and mobile',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--password-reset'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const line=stdout.split('\n').find(line=>line.startsWith('PASSWORD_RESET_RESULT '));
 assert.ok(line,'Requires an executed reset journey');
 const proof=JSON.parse(line.slice('PASSWORD_RESET_RESULT '.length));
 assert.deepEqual(proof.viewports,[1440,320]);
 for(const key of ['reset','sessionsEnded','secondFactor','reuseRefused','codesGuarded','otherSessionNamed','keyboard','axe'])assert.equal(proof[key],true,key);
});

test('AI help stays off until the owner turns it on, then drafts and suggests at desktop and mobile',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--ai-help'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='AI_HELP_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.deepEqual(proof.journeys.map(row=>row.width),[1440,320]);
 for(const key of ['offByDefault','reviewBeforeUse','filtersShownFirst','axe','noOverflow'])assert.equal(proof[key],true,key);
});

test('Phone app installs, fits 320px and 390px screens, and keeps nothing personal offline',async()=>{
 const {stdout}=await run(process.execPath,['scripts/product-e2e.mjs','--phone-app'],{...options,env:{...process.env,PRODUCT_E2E_CHECK_ONLY:'0'}});
 const prefix='PHONE_APP_RESULT ';
 const proof=JSON.parse(stdout.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length));
 assert.equal(proof.cleanup,true);assert.equal(proof.nothingPersonalKept,true);assert.equal(proof.offlinePage,true);
 assert.deepEqual(proof.journeys.map(row=>row.width),[320,390]);
 for(const row of proof.journeys)for(const key of ['installable','hintDismissed','tablesAsCards','layout','updateNotice'])assert.equal(row[key],true,`${row.width}: ${key}`);
});
