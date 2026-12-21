import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {validateCoreEvidence} from './e2e/core-evidence.mjs';

// Constructed validator input only: these fixtures are never browser journey evidence.
function fixture(){
 const journey=viewport=>{
  const partyId=randomUUID(),displayName=`Contract ${viewport}`;
  return {viewport,partyId,workflows:{scope:'relationship-workflows',partyId,party:{tenantId:randomUUID(),partyId,partyType:'person',displayName,status:'active',version:4},displayName,editReload:true,
   contact:{contactId:randomUUID(),persisted:true,auditActor:true},activity:{activityId:randomUUID(),persisted:true,actorVerified:true},
   task:{taskId:randomUUID(),ownerIdentityId:randomUUID(),status:'completed',version:3,auditEvents:3,reloaded:true},
   note:{noteId:randomUUID(),retainedRevisions:2,currentRevision:2,reloaded:true},ownership:{ownerIdentityId:randomUUID(),version:2,auditEvents:1,reloaded:true},
   staleConflict:{status:409,draftRetained:true,noWrite:true,explicitReloadRetry:true},timeline:{renderedItems:7,verifiedEvents:7},
   timelineRecovery:{kind:'controlled-request-abort',abortedRequests:1,unavailableNotEmpty:true,realRetryStatus:200,restoredItems:7,errorCleared:true},
   partyUpdateAuditEvents:3,noOverflow:true,ownerSessionPreserved:true,excluded:['attachments','other Core workflows','restart durability','deployment','customer acceptance']},
   data:{dashboard:true,reportExecution:true,savedReportReload:true,savedSortReloadExecution:true,savedDateRangeReload:true,preparedReportReload:true,preparationCancellation:true,auditLogRead:true,privateToolsDenied:true,savedReportId:randomUUID(),csvExactRows:3,exportAudit:true,invalidImportRetainsSource:true,importPreview:true,importCommit:true,fixedTemplateSourceMappings:true,importMappingUpdate:true,importReplay:true,importReload:true,importAudit:true,importedPartyIds:[randomUUID(),randomUUID()],expectedPartyCount:3,viewerDenied:{role:'viewer',csrfPresent:true,export:403,preview:403,commit:403},ownerSessionPreserved:true,noOverflow:true},
   security:{csrfDenied:true,tenantSwitch:true,sessionRotated:true,formerSessionRevoked:true,crossTenantReadDenied:true,viewerWriteDenied:true,tenantRestore:true,revokedSessionClearsWorkspace:true,databaseUnchanged:true}};
 };
 return {mode:'journey',scope:'core-expanded-workflows',cleanup:true,schemaVersion:1,journeys:['desktop','mobile'].map(journey)};
}
const at=(object,path)=>path.split('.').reduce((value,key)=>value[key],object);
function change(object,path,value,remove=false){const keys=path.split('.'),last=keys.pop(),parent=keys.reduce((current,key)=>current[key],object);if(remove)delete parent[last];else parent[last]=value;}
function leaves(object,prefix=''){return Object.entries(object).flatMap(([key,value])=>{const path=prefix?`${prefix}.${key}`:key;return value&&typeof value==='object'&&!Array.isArray(value)?leaves(value,path):[path];});}
function refused(result,label){assert.throws(()=>validateCoreEvidence(result),{code:'ERR_ASSERTION'},label);}

test('accepts the complete expanded contract, returns it unchanged, and permits additional metadata',()=>{
 const result=fixture();result.candidate='optional future metadata';const before=structuredClone(result);
 assert.strictEqual(validateCoreEvidence(result),result);assert.deepEqual(result,before);
});

test('refuses security-only, preflight, wrong-scope, missing cleanup and malformed root evidence',()=>{
 for(const result of [null,undefined,[],{},'journey'])refused(result,'Malformed root');
 for(const [path,value] of [['scope','core-security'],['scope','admitted-core'],['mode','preflight'],['cleanup',false],['cleanup','true'],['schemaVersion',0]]){const result=fixture();change(result,path,value);refused(result,path);}
 for(const path of ['mode','scope','cleanup','schemaVersion','journeys']){const result=fixture();change(result,path,null,true);refused(result,`Missing ${path}`);}
 const securityOnly=fixture();securityOnly.scope='core-security';for(const journey of securityOnly.journeys){journey.workflows=null;journey.data=null;}refused(securityOnly,'Security-only execution is not expanded work');
});

test('requires exactly the desktop and mobile journeys in execution order',()=>{
 for(const kind of ['missing','duplicate','reversed','extra','null']){
  const result=fixture();
  if(kind==='missing')result.journeys.pop();
  if(kind==='duplicate')result.journeys[1].viewport='desktop';
  if(kind==='reversed')result.journeys.reverse();
  if(kind==='extra')result.journeys.push(structuredClone(result.journeys[0]));
  if(kind==='null')result.journeys[1]=null;
  refused(result,kind);
 }
});

test('refuses each missing worker at either viewport',()=>{
 for(const index of [0,1])for(const worker of ['workflows','data','security'])for(const value of [undefined,null,{},[]]){
  const result=fixture();result.journeys[index][worker]=value;refused(result,`${index}: ${worker}`);
 }
});

test('every declared work, data and security leaf is required at both viewports',()=>{
 const required=leaves(fixture().journeys[0]);
 for(const index of [0,1])for(const path of required){const result=fixture();change(result.journeys[index],path,null,true);refused(result,`${index}: missing ${path}`);}
});

test('boolean evidence must be true rather than false or a truthy substitute',()=>{
 const template=fixture().journeys[0],flags=leaves(template).filter(path=>at(template,path)===true);
 for(const index of [0,1])for(const path of flags)for(const value of [false,1,'true']){
  const result=fixture();change(result.journeys[index],path,value);refused(result,`${index}: ${path}=${value}`);
 }
});

test('journey, work and returned party UUIDs must bind the same record',()=>{
 for(const index of [0,1])for(const path of ['workflows.partyId','workflows.party.partyId']){
  const result=fixture();change(result.journeys[index],path,randomUUID());refused(result,`${index}: mismatched ${path}`);
 }
});

test('rejects malformed and nil identifiers throughout the work and data evidence',()=>{
 const paths=['partyId','workflows.partyId','workflows.party.partyId','workflows.party.tenantId','workflows.contact.contactId','workflows.activity.activityId','workflows.task.taskId','workflows.task.ownerIdentityId','workflows.note.noteId','workflows.ownership.ownerIdentityId','data.savedReportId','data.importedPartyIds.0','data.importedPartyIds.1'];
 for(const index of [0,1])for(const path of paths)for(const value of ['x'.repeat(36),'00000000-0000-0000-0000-000000000000',randomUUID().replaceAll('-','')]){
  const result=fixture();change(result.journeys[index],path,value);refused(result,`${index}: malformed ${path}`);
 }
});

test('requires two distinct imported UUIDs excluding the main party, including case variants',()=>{
 for(const index of [0,1])for(const kind of ['one','three','duplicate','duplicate-case','main','main-case']){
  const result=fixture(),journey=result.journeys[index],ids=journey.data.importedPartyIds;
  if(kind==='one')ids.pop();if(kind==='three')ids.push(randomUUID());
  if(kind==='duplicate')ids[1]=ids[0];if(kind==='duplicate-case')ids[1]=ids[0].toUpperCase();
  if(kind==='main')ids[0]=journey.partyId;if(kind==='main-case')ids[1]=journey.partyId.toUpperCase();
  refused(result,`${index}: ${kind}`);
 }
});

test('enforces exact known statuses, audit counts, revisions and three total parties',()=>{
 const mutations=[['workflows.scope','other'],['workflows.task.status','open'],['workflows.task.auditEvents',2],['workflows.note.retainedRevisions',1],['workflows.note.currentRevision',1],['workflows.ownership.auditEvents',0],['workflows.staleConflict.status',200],['workflows.partyUpdateAuditEvents',2],['data.expectedPartyCount',2],['data.expectedPartyCount',4],['data.viewerDenied.role','owner'],['data.viewerDenied.export',200],['data.viewerDenied.preview',200],['data.viewerDenied.commit',200],['workflows.excluded',[]]];
 for(const index of [0,1])for(const [path,value] of mutations){const result=fixture();change(result.journeys[index],path,value);refused(result,`${index}: ${path}`);}
});

test('timeline, version and row counts must be positive safe integers with consistent coverage',()=>{
 const paths=['workflows.party.version','workflows.task.version','workflows.ownership.version','workflows.timeline.verifiedEvents','workflows.timeline.renderedItems','workflows.timelineRecovery.restoredItems','data.csvExactRows'];
 for(const index of [0,1])for(const path of paths)for(const value of [0,-1,1.5,'7',NaN,Infinity,Number.MAX_SAFE_INTEGER+1]){const result=fixture();change(result.journeys[index],path,value);refused(result,`${index}: ${path}`);}
 for(const index of [0,1])for(const [path,value] of [['workflows.timeline.verifiedEvents',6],['workflows.timeline.renderedItems',6],['workflows.timelineRecovery.restoredItems',8],['data.csvExactRows',4]]){const result=fixture();change(result.journeys[index],path,value);refused(result,`${index}: inconsistent ${path}`);}
});

test('controlled timeline failure requires one abort and a real HTTP 200 retry',()=>{
 for(const index of [0,1])for(const [path,value] of [['kind','mocked-success'],['abortedRequests',0],['abortedRequests',2],['abortedRequests','1'],['realRetryStatus',201],['realRetryStatus','200']]){
  const result=fixture();change(result.journeys[index].workflows.timelineRecovery,path,value);refused(result,`${index}: timelineRecovery.${path}`);
 }
});

test('reports the missing evidence path to the parent gate',()=>{
 for(const key of ["preparedReportReload","preparationCancellation","auditLogRead","privateToolsDenied"])for(const index of [0,1]){
  const partial=fixture();delete partial.journeys[index].data[key];refused(partial, `Missing ${key} at ${index}`);
 }
 const incomplete=fixture();delete incomplete.journeys[1].data.savedDateRangeReload;
 assert.throws(()=>validateCoreEvidence(incomplete),/savedDateRangeReload/);
 const result=fixture();delete result.journeys[1].data.savedSortReloadExecution;
 assert.throws(()=>validateCoreEvidence(result),/journeys\[1\]\.data\.savedSortReloadExecution/);
});

test('import identifiers must be a dense two-element array rather than missing slots',()=>{
 for(const index of [0,1])for(const ids of [null,{},'two',new Array(2),Object.assign(new Array(2),{1:randomUUID()})]){
  const result=fixture();result.journeys[index].data.importedPartyIds=ids;refused(result,`${index}: sparse or invalid import IDs`);
 }
});

test('allows filtered CSV counts and additional rendered timeline rows without guessed totals',()=>{
 const result=fixture();
 for(const journey of result.journeys){journey.data.csvExactRows=1;journey.workflows.timeline.renderedItems=25;journey.workflows.timelineRecovery.restoredItems=20;}
 assert.strictEqual(validateCoreEvidence(result),result);
});
