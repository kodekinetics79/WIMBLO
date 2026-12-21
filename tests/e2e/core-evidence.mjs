import assert from 'node:assert/strict';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const excludedWork=['attachments','other Core workflows','restart durability','deployment','customer acceptance'];
const dataFlags=['dashboard','reportExecution','savedReportReload','savedSortReloadExecution','savedDateRangeReload','preparedReportReload','preparationCancellation','auditLogRead','privateToolsDenied','exportAudit','invalidImportRetainsSource','importPreview','importCommit','fixedTemplateSourceMappings','importMappingUpdate','importReplay','importReload','importAudit','ownerSessionPreserved','noOverflow'];
const securityFlags=['csrfDenied','tenantSwitch','sessionRotated','formerSessionRevoked','crossTenantReadDenied','viewerWriteDenied','tenantRestore','revokedSessionClearsWorkspace','databaseUnchanged'];
const workFlags=['editReload','contact.persisted','contact.auditActor','activity.persisted','activity.actorVerified','task.reloaded','note.reloaded','ownership.reloaded','staleConflict.draftRetained','staleConflict.noWrite','staleConflict.explicitReloadRetry','timelineRecovery.unavailableNotEmpty','timelineRecovery.errorCleared','noOverflow','ownerSessionPreserved'];
const label=path=>path.replace(/\.(\d+)(?=\.|$)/g,'[$1]');

// Validates the emitted evidence envelope, not the truth of an unexecuted fixture.
// The caller must still require the executed CORE_ACCEPTANCE_RESULT marker and exit 0.
// No browser/database imports: this gate is reusable in the runner and fast contract tests.
export function validateCoreEvidence(result){
 const object=(value,path)=>assert.ok(value!==null&&typeof value==='object'&&!Array.isArray(value),`${label(path)} must be an object`);
 object(result,'result');
 function value(path){
  let current=result;
  for(const key of path.split('.')){
   assert.ok(current!==null&&typeof current==='object'&&Object.hasOwn(current,key),`${label(path)} is required`);
   current=current[key];
  }
  return current;
 }
 const exact=(path,expected)=>assert.deepEqual(value(path),expected,`${label(path)} must equal ${JSON.stringify(expected)}`);
 const integer=(path,min=1)=>{const number=value(path);assert.ok(Number.isSafeInteger(number)&&number>=min,`${label(path)} must be a safe integer >= ${min}`);return number;};
 const uuid=path=>{const id=value(path);assert.ok(typeof id==='string'&&UUID.test(id),`${label(path)} must be a UUID`);return id.toLowerCase();};
 const text=path=>{const content=value(path);assert.ok(typeof content==='string'&&content.trim().length>0,`${label(path)} must be nonempty text`);return content;};
 exact('scope','core-expanded-workflows');exact('mode','journey');exact('cleanup',true);integer('schemaVersion');
 const journeys=value('journeys');assert.ok(Array.isArray(journeys),'journeys must be an array');
 assert.equal(journeys.length,2,'journeys must contain exactly desktop and mobile');
 for(const [index,viewport] of ['desktop','mobile'].entries()){
  const base=`journeys.${index}`,work=`${base}.workflows`,data=`${base}.data`,security=`${base}.security`;
  object(value(base),base);exact(`${base}.viewport`,viewport);
  for(const path of [work,data,security])object(value(path),path);
  const partyId=uuid(`${base}.partyId`);
  exact(`${work}.scope`,'relationship-workflows');
  assert.equal(uuid(`${work}.partyId`),partyId,`${label(work)}.partyId must match journey.partyId`);
  object(value(`${work}.party`),`${work}.party`);
  assert.equal(uuid(`${work}.party.partyId`),partyId,`${label(work)}.party.partyId must match journey.partyId`);
  uuid(`${work}.party.tenantId`);integer(`${work}.party.version`);
  assert.ok(['person','organization'].includes(value(`${work}.party.partyType`)),`${label(work)}.party.partyType must be person or organization`);
  assert.ok(['active','inactive','merged'].includes(value(`${work}.party.status`)),`${label(work)}.party.status must be a saved relationship status`);
  assert.equal(text(`${work}.displayName`),text(`${work}.party.displayName`),`${label(work)}.displayName must match the saved party`);
  for(const section of ['contact','activity','task','note','ownership','staleConflict','timeline','timelineRecovery'])object(value(`${work}.${section}`),`${work}.${section}`);
  for(const flag of workFlags)exact(`${work}.${flag}`,true);
  for(const key of ['contact.contactId','activity.activityId','task.taskId','task.ownerIdentityId','note.noteId','ownership.ownerIdentityId'])uuid(`${work}.${key}`);
  exact(`${work}.task.status`,'completed');integer(`${work}.task.version`);exact(`${work}.task.auditEvents`,3);
  exact(`${work}.note.retainedRevisions`,2);exact(`${work}.note.currentRevision`,2);
  integer(`${work}.ownership.version`);exact(`${work}.ownership.auditEvents`,1);
  exact(`${work}.staleConflict.status`,409);exact(`${work}.partyUpdateAuditEvents`,3);
  const verified=integer(`${work}.timeline.verifiedEvents`,7),rendered=integer(`${work}.timeline.renderedItems`);
  assert.ok(rendered>=verified,`${label(work)}.timeline.renderedItems must cover every verified event`);
  exact(`${work}.timelineRecovery.kind`,'controlled-request-abort');exact(`${work}.timelineRecovery.abortedRequests`,1);exact(`${work}.timelineRecovery.realRetryStatus`,200);
  const restored=integer(`${work}.timelineRecovery.restoredItems`);
  assert.ok(restored<=rendered,`${label(work)}.timelineRecovery.restoredItems cannot exceed the saved timeline`);
  exact(`${work}.excluded`,excludedWork);

  for(const flag of dataFlags)exact(`${data}.${flag}`,true);
  uuid(`${data}.savedReportId`);exact(`${data}.expectedPartyCount`,3);
  const csvRows=integer(`${data}.csvExactRows`);
  assert.ok(csvRows<=value(`${data}.expectedPartyCount`),`${label(data)}.csvExactRows cannot exceed the persisted party count`);
  exact(`${data}.viewerDenied`,{role:'viewer',csrfPresent:true,export:403,preview:403,commit:403});
  const imports=value(`${data}.importedPartyIds`);
  assert.ok(Array.isArray(imports)&&imports.length===2,`${label(data)}.importedPartyIds must contain exactly two IDs`);
  const ids=Array.from({length:2},(_,position)=>uuid(`${data}.importedPartyIds.${position}`));
  assert.equal(new Set(ids).size,2,`${label(data)}.importedPartyIds must be distinct`);
  assert.ok(!ids.includes(partyId),`${label(data)}.importedPartyIds must exclude journey.partyId`);
  for(const flag of securityFlags)exact(`${security}.${flag}`,true);
 }
 return result;
}
