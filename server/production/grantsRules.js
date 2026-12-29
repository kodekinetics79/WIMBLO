import {PERSISTENCE_CODES,persistenceFail,canonicalJson} from '../persistence/contract.js';
import {assertUuid,optionalUuid,text,optionalText,currencyCode,twoDecimalCurrency,assertCents,assertIsoDate,requireReason,MAX_MONEY_CENTS} from './fundraisingRules.js';

// Pure grants rules: no I/O, no clock. Every function that needs "today" or "now" takes it as an argument.
// Parity sources: server/grantOperations.js (milestones, evidence, reopen, admin-only), server/app.js (award and linked-gift rules),
// src/phaseThree.js grantReconciliation. The transition graph below is mirrored by the grant_applications_guard trigger (migration 23).

export {MAX_MONEY_CENTS};
export const GRANT_STAGES=Object.freeze(['prospect','preparing','submitted','awarded','declined','closed']);
export const MILESTONE_KINDS=Object.freeze(['application','report','agreement']);
export const DOCUMENT_CATEGORIES=Object.freeze(['proposal','report','agreement','other']);
export const DOCUMENT_STATUSES=Object.freeze(['draft','final','submitted']);
export const DOCUMENT_VISIBILITIES=Object.freeze(['staff','admin']);
export const DOCUMENT_SOURCES=Object.freeze(['object','external']);
export const KIND_CATEGORY=Object.freeze({application:'proposal',report:'report',agreement:'agreement'});
export const STAGE_TRANSITIONS=Object.freeze({
  prospect:Object.freeze(['preparing','submitted','closed']),preparing:Object.freeze(['prospect','submitted','closed']),
  submitted:Object.freeze(['preparing','awarded','declined','closed']),awarded:Object.freeze(['closed']),declined:Object.freeze([]),closed:Object.freeze([])
});
export const REOPEN_TRANSITIONS=Object.freeze({declined:Object.freeze(['submitted']),closed:Object.freeze(['preparing','awarded']),awarded:Object.freeze(['submitted'])});
export const MAX_ACTIVE_LINKS=120;
export const WRITE_ROLES=Object.freeze(['owner','admin','staff']);
export const ADMIN_ROLES=Object.freeze(['owner','admin']);

const fail=message=>persistenceFail(PERSISTENCE_CODES.INVALID,message);
const conflict=message=>persistenceFail(PERSISTENCE_CODES.CONFLICT,message);
const notFound=message=>persistenceFail(PERSISTENCE_CODES.NOT_FOUND,message);
const denied=message=>persistenceFail(PERSISTENCE_CODES.ISOLATION,message);
const oneOf=(value,allowed,label)=>{if(!allowed.includes(value))fail(`${label} is invalid.`);return value;};
const absent=value=>value===undefined||value===null;
const same=(a,b)=>canonicalJson(a??null)===canonicalJson(b??null);
const SHA256=/^[0-9a-f]{64}$/;

export const canSeeAdmin=role=>ADMIN_ROLES.includes(role);
export const canWrite=role=>WRITE_ROLES.includes(role);
const requireWriter=role=>{if(!canWrite(role))denied('Your role cannot change grants.');};

// ---- cursors (base64url of {d,id}; keyset on a date and a uuid) ---------------

export function encodeCursor(value){
  if(!value||typeof value!=='object'||Array.isArray(value))fail('A cursor needs a date and an id.');
  const d=assertIsoDate(value.d,'Cursor date'),id=assertUuid(value.id,'Cursor id');
  return Buffer.from(JSON.stringify({d,id})).toString('base64url');
}
export function decodeCursor(value){
  if(value===undefined||value===null)return null;
  try{
    if(typeof value!=='string'||!value||value.length>300)throw new Error('cursor');
    const bytes=Buffer.from(value,'base64url');
    if(bytes.toString('base64url')!==value)throw new Error('cursor');
    const parsed=JSON.parse(bytes.toString('utf8'));
    if(!parsed||typeof parsed!=='object'||Array.isArray(parsed)||Object.keys(parsed).sort().join()!=='d,id')throw new Error('cursor');
    return {d:assertIsoDate(parsed.d,'Cursor date'),id:assertUuid(parsed.id,'Cursor id')};
  }catch{fail('The cursor is invalid.');}
}

// ---- stage transitions -------------------------------------------------------------

const STAGE_FIELDS=Object.freeze(['submittedOn','decisionDate','awardedCents','awardPeriodStart','awardPeriodEnd']);
const REASON_REQUIRED=new Set(['preparing>prospect','submitted>preparing']);
const nullable=value=>value===undefined?null:value;
function period(start,end){
  if(absent(start)&&absent(end))return {start:null,end:null};
  if(absent(start)||absent(end))fail('An award period needs both a start and an end date.');
  assertIsoDate(start,'Award period start');assertIsoDate(end,'Award period end');
  if(end<start)fail('The award period cannot end before it starts.');
  return {start,end};
}
function decision(value,submittedOn,today){
  if(absent(value))fail('A decision date is required.');
  assertIsoDate(value,'Decision date');
  if(!submittedOn)conflict('A grant must have a submission date before a decision.');
  if(value<submittedOn)fail('The decision date cannot be before the submission date.');
  if(value>today)fail('The decision date cannot be in the future.');
  return value;
}

/**
 * Validates one stage move and computes the full column set the grant must end up with. The database trigger enforces the same
 * graph; this layer adds roles, reasons and the field requirements. `route` is optional: 'stage' refuses reopen-type moves (they
 * belong on /reopen) and 'reopen' refuses forward moves. Returns {from,to,reason,reopen,patch,fields,requires}.
 */
export function assertStageTransition({from,to,actorRole,reason,submittedOn,decisionDate,awardedCents,awardPeriodStart,awardPeriodEnd,today,grant:current,route}={}){
  oneOf(from,GRANT_STAGES,'Current stage');oneOf(to,GRANT_STAGES,'Target stage');assertIsoDate(today,'Today');
  requireWriter(actorRole);
  const forward=STAGE_TRANSITIONS[from].includes(to),reopen=(REOPEN_TRANSITIONS[from]??[]).includes(to);
  if(!forward&&!reopen)conflict(`A ${from} grant cannot become ${to}.`);
  if(reopen&&!canSeeAdmin(actorRole))denied('Only an owner or admin can reopen a grant.');
  if(reopen&&route==='stage')denied('Reopening a grant uses the reopen action.');
  if(forward&&route==='reopen')fail('This is a forward stage change, not a reopen.');
  const g={submittedOn:nullable(current?.submittedOn),decisionDate:nullable(current?.decisionDate),awardedCents:nullable(current?.awardedCents),
    awardPeriodStart:nullable(current?.awardPeriodStart),awardPeriodEnd:nullable(current?.awardPeriodEnd)};
  const supplied={submittedOn,decisionDate,awardedCents,awardPeriodStart,awardPeriodEnd};
  const allowedInput=to==='submitted'&&forward?['submittedOn']:to==='awarded'&&forward?['decisionDate','awardedCents','awardPeriodStart','awardPeriodEnd']:to==='declined'?['decisionDate']:[];
  for(const key of STAGE_FIELDS)if(!absent(supplied[key])&&!allowedInput.includes(key))fail(`${key} does not apply to this stage change.`);
  const needsReason=reopen||to==='closed'||REASON_REQUIRED.has(`${from}>${to}`);
  const cleanReason=needsReason?requireReason(reason):absent(reason)||(typeof reason==='string'&&!reason.trim())?null:requireReason(reason);
  const patch={stage:to,...g},requires={noOpenMilestones:false,noActiveLinks:false};
  if(forward&&to==='submitted'){
    if(absent(submittedOn))fail('A submission date is required.');
    assertIsoDate(submittedOn,'Submission date');
    if(submittedOn>today)fail('The submission date cannot be in the future.');
    patch.submittedOn=submittedOn;
  }else if(forward&&from==='submitted'&&to==='preparing')patch.submittedOn=null;
  else if(forward&&to==='awarded'){
    patch.decisionDate=decision(decisionDate,g.submittedOn,today);
    patch.awardedCents=assertCents(awardedCents,'Awarded amount');
    const range=period(awardPeriodStart,awardPeriodEnd);patch.awardPeriodStart=range.start;patch.awardPeriodEnd=range.end;
  }else if(forward&&to==='declined')patch.decisionDate=decision(decisionDate,g.submittedOn,today);
  else if(forward&&from==='awarded'&&to==='closed')requires.noOpenMilestones=true;
  else if(reopen&&from==='declined')patch.decisionDate=null;
  else if(reopen&&to==='preparing'){
    if(g.awardedCents!==null)conflict('A grant that was awarded cannot go back to preparing; reopen it as awarded.');
    patch.submittedOn=null;patch.decisionDate=null;
  }else if(reopen&&from==='closed'&&to==='awarded'){
    if(g.awardedCents===null)conflict('This grant was closed before an award, so there is no award to restore.');
  }else if(reopen&&from==='awarded'&&to==='submitted'){
    Object.assign(patch,{decisionDate:null,awardedCents:null,awardPeriodStart:null,awardPeriodEnd:null});requires.noActiveLinks=true;
  }
  const fields=['stage',...STAGE_FIELDS].filter(key=>key==='stage'||!same(patch[key],g[key]));
  return {from,to,reason:cleanReason,reopen,patch,fields,requires};
}

/** An award amendment keeps the award at or above what is already linked. `period` is undefined when the caller left it alone. */
export function assertAwardAmendment({awardedCents,linkedCents,reason,awardPeriodStart,awardPeriodEnd}={}){
  const amount=assertCents(awardedCents,'Awarded amount');
  if(!Number.isSafeInteger(linkedCents)||linkedCents<0)fail('The linked total must be a non-negative integer number of cents.');
  const clean=requireReason(reason);
  const periodGiven=awardPeriodStart!==undefined||awardPeriodEnd!==undefined,range=periodGiven?period(awardPeriodStart,awardPeriodEnd):undefined;
  if(amount<linkedCents)conflict('The award cannot be lower than the gifts already linked to it.');
  return {awardedCents:amount,reason:clean,period:range&&{start:range.start,end:range.end}};
}

// ---- milestones ----------------------------------------------------------------------

export function assertMilestoneWorkAllowed(stage){
  if(['declined','closed'].includes(stage))conflict('Milestones cannot change on a declined or closed grant.');
}
export function assertMilestoneReopenAllowed(stage){
  if(stage==='closed')conflict('Reopen the grant before reopening its milestones.');
}
export function assertOwnerRole(role){
  if(!WRITE_ROLES.includes(role))fail('The milestone owner must be an active owner, admin or staff member.');
  return role;
}
export function assertReminderDays(value){
  if(absent(value))return null;
  if(!Number.isSafeInteger(value)||value<1||value>90)fail('Reminder days must be a whole number from 1 to 90.');
  return value;
}
// The reminder runs at 00:00 UTC on (due date - days), or right away when that moment has already passed.
export function reminderAvailableAt(dueDate,days,now){
  assertIsoDate(dueDate,'Due date');
  const lead=assertReminderDays(days);
  if(lead===null)return null;
  const current=now instanceof Date?now.getTime():Date.parse(now);
  if(!Number.isFinite(current))fail('The current time is invalid.');
  return new Date(Math.max(current,Date.parse(`${dueDate}T00:00:00.000Z`)-lead*86_400_000)).toISOString();
}

/**
 * Evidence-backed completion (legacy completeGrantMilestone). `document` is the register row, `object` the object_metadata row for
 * object-sourced evidence. Returns {adminOnly,completionSha256,reference}.
 */
export function assertMilestoneCompletion({milestone,document,object,completedOn,today,actorRole,reference,confirmed}={}){
  if(!milestone)notFound('Milestone was not found.');
  requireWriter(actorRole);
  if(milestone.adminOnly&&!canSeeAdmin(actorRole))notFound('Milestone was not found.');
  if(confirmed!==true)fail('Confirm that the evidence supports this milestone.');
  if(milestone.status!=='open')conflict('Only an open milestone can be completed.');
  if(!document)notFound('Evidence document was not found.');
  if(document.visibility==='admin'&&!canSeeAdmin(actorRole))notFound('Evidence document was not found.');
  if(document.archived)conflict('An archived document cannot be used as evidence.');
  if(document.category!==KIND_CATEGORY[milestone.kind])fail(`A ${milestone.kind} milestone needs ${KIND_CATEGORY[milestone.kind]} evidence.`);
  if(!['final','submitted'].includes(document.docStatus))fail('Evidence must be a final or submitted document.');
  if(document.source==='object'&&(!object||object.state!=='active'||object.sha256!==document.sha256))conflict('The stored object is no longer active or no longer matches the registered hash.');
  assertIsoDate(completedOn,'Completion date');
  if(completedOn<document.evidenceDate)fail('The completion date cannot be before the evidence date.');
  if(completedOn>today)fail('The completion date cannot be in the future.');
  const cleanReference=text(reference,'Completion reference',2000);
  return {adminOnly:milestone.adminOnly===true||document.visibility==='admin',completionSha256:document.sha256,reference:cleanReference};
}

// ---- gift links ---------------------------------------------------------------------

/** Every rule a gift must meet before it can be linked; the service runs it on the gift snapshot and the repository again under the grant lock. */
export function assertGiftLinkable({gift,grant:current,linkedCents,activeLinks,today}={}){
  if(!gift||typeof gift!=='object')fail('A gift is required.');
  const amount=assertCents(gift.amountCents,'Gift amount');
  if(!Number.isSafeInteger(linkedCents)||linkedCents<0)fail('The linked total must be a non-negative integer number of cents.');
  if(!Number.isSafeInteger(activeLinks)||activeLinks<0)fail('The active link count must be a non-negative integer.');
  if(!['awarded','closed'].includes(current?.stage))conflict('Gifts can be linked only to an awarded or closed grant.');
  if(!Number.isSafeInteger(current.awardedCents))conflict('This grant has no award to link gifts to.');
  if(gift.pledgeId)conflict('This gift already applies to a pledge.');
  if(gift.status!=='posted')conflict('Only posted gifts can be linked.');
  if(gift.giftType!=='grant')conflict('Only grant-type gifts can be linked.');
  if((gift.personPartyId??gift.partyId)!==(current.funderPersonId??current.funderPartyId))conflict('The gift must come from the grant funder.');
  if(gift.currency!==current.currency)conflict('The gift currency must match the grant currency.');
  assertIsoDate(gift.giftDate,'Gift date');
  if(gift.giftDate>today)conflict('A gift dated in the future cannot be linked.');
  if(linkedCents+amount>current.awardedCents)conflict('Linking this gift would exceed the awarded amount.');
  if(activeLinks>=MAX_ACTIVE_LINKS)conflict(`A grant can have at most ${MAX_ACTIVE_LINKS} active gift links.`);
}

// ---- input normalizers ---------------------------------------------------------------

const GRANT_EDITABLE=Object.freeze(['funderPartyId','name','currency','requestedCents','applicationDeadline','externalRef','notes']);
function grantFields(input){
  return {
    funderPartyId:assertUuid(input.funderPartyId,'Funder'),name:text(input.name,'Grant name',250),currency:currencyCode(input.currency),
    requestedCents:assertCents(input.requestedCents,'Requested amount',{min:0}),applicationDeadline:assertIsoDate(input.applicationDeadline,'Application deadline'),
    externalRef:optionalText(input.externalRef,'External reference',200),notes:optionalText(input.notes,'Notes',8000)
  };
}
// The workspace's own base currency is always allowed, even one saved before the two-decimal rule.
const grantCurrency=(value,baseCurrency)=>baseCurrency&&currencyCode(value)===baseCurrency?baseCurrency:twoDecimalCurrency(value);
export function normalizeGrantInput(input,{baseCurrency}={}){
  if(!input||typeof input!=='object')fail('A grant is required.');
  const stage=absent(input.stage)?'prospect':oneOf(input.stage,['prospect','preparing'],'Initial stage');
  const {funderPartyId,name,currency,requestedCents,applicationDeadline,externalRef,notes}=grantFields(input);
  return {funderPartyId,name,currency:grantCurrency(currency,baseCurrency),requestedCents,stage,applicationDeadline,externalRef,notes};
}
// `existing` carries the stored editable fields plus stage. Funder and currency can change only in prospect or preparing.
export function normalizeGrantPatch(existing,patch,{baseCurrency}={}){
  if(!patch||typeof patch!=='object'||Array.isArray(patch))fail('A change is required.');
  const given=Object.entries(patch).filter(([key,value])=>value!==undefined&&key!=='expectedVersion');
  for(const [key] of given)if(!GRANT_EDITABLE.includes(key))fail(`${key} cannot be changed.`);
  const next=grantFields({...existing,...Object.fromEntries(given)});
  const changedFields=GRANT_EDITABLE.filter(key=>!same(existing[key],next[key]));
  if(!changedFields.length)fail('The update does not change anything.');
  if((changedFields.includes('funderPartyId')||changedFields.includes('currency'))&&!['prospect','preparing'].includes(existing.stage))fail('The funder and currency can change only while a grant is a prospect or in preparation.');
  if(changedFields.includes('currency'))grantCurrency(next.currency,baseCurrency);
  return {next,changedFields};
}

export function assertCanRegisterDocument(document,actorRole){
  requireWriter(actorRole);
  if(document.visibility==='admin'&&!canSeeAdmin(actorRole))denied('Only an owner or admin can register an admin-only document.');
}
export function normalizeDocumentInput(input){
  if(!input||typeof input!=='object')fail('A document is required.');
  const source=oneOf(input.source,DOCUMENT_SOURCES,'Document source'),clientSha=absent(input.sha256)?null:String(input.sha256).toLowerCase();
  if(clientSha!==null&&!SHA256.test(clientSha))fail('The SHA-256 must be 64 hexadecimal characters.');
  let objectId=null,objectRevision=null,externalLocation=null;
  if(source==='object'){
    if(!absent(input.externalLocation))fail('Object evidence has no external location.');
    objectId=text(input.objectId,'Object ID',128);objectRevision=input.objectRevision;
    if(!Number.isSafeInteger(objectRevision)||objectRevision<1)fail('Object revision must be a positive integer.');
  }else{
    if(!absent(input.objectId)||!absent(input.objectRevision))fail('External evidence has no stored object.');
    externalLocation=text(input.externalLocation,'External location',2000);
    if(clientSha===null)fail('External evidence needs a SHA-256.');
  }
  const sizeBytes=absent(input.sizeBytes)?null:input.sizeBytes;
  if(sizeBytes!==null&&(!Number.isSafeInteger(sizeBytes)||sizeBytes<0))fail('File size must be a non-negative integer.');
  return {
    title:text(input.title,'Document title',250),category:oneOf(input.category,DOCUMENT_CATEGORIES,'Document category'),docStatus:oneOf(input.docStatus,DOCUMENT_STATUSES,'Document status'),
    evidenceDate:assertIsoDate(input.evidenceDate,'Evidence date'),visibility:absent(input.visibility)?'staff':oneOf(input.visibility,DOCUMENT_VISIBILITIES,'Document visibility'),
    source,objectId,objectRevision,externalLocation,fileName:optionalText(input.fileName,'File name',255),contentType:optionalText(input.contentType,'Content type',200),
    sizeBytes,sha256:clientSha,supersedesDocumentId:optionalUuid(input.supersedesDocumentId,'Superseded document')
  };
}

const MILESTONE_EDITABLE=Object.freeze(['name','kind','dueDate','ownerIdentityId','reminderDaysBefore']);
function milestoneFields(input){
  return {
    name:text(input.name,'Milestone name',250),kind:oneOf(input.kind,MILESTONE_KINDS,'Milestone kind'),dueDate:assertIsoDate(input.dueDate,'Due date'),
    ownerIdentityId:assertUuid(input.ownerIdentityId,'Owner'),reminderDaysBefore:assertReminderDays(input.reminderDaysBefore)
  };
}
export function normalizeMilestoneInput(input){
  if(!input||typeof input!=='object')fail('A milestone is required.');
  return milestoneFields(input);
}
export function normalizeMilestonePatch(existing,patch){
  if(!patch||typeof patch!=='object'||Array.isArray(patch))fail('A change is required.');
  const given=Object.entries(patch).filter(([key,value])=>value!==undefined&&!['expectedVersion','expectedGrantVersion'].includes(key));
  for(const [key] of given)if(!MILESTONE_EDITABLE.includes(key))fail(`${key} cannot be changed.`);
  const next=milestoneFields({...existing,...Object.fromEntries(given)});
  const changedFields=MILESTONE_EDITABLE.filter(key=>!same(existing[key],next[key]));
  if(!changedFields.length)fail('The update does not change anything.');
  return {next,changedFields};
}

// ---- spending and outcomes (migration 104) ------------------------------------
// The database guard repeats the spending rules; these give the caller a readable refusal first.
export const OUTCOME_UNITS=Object.freeze(['count','hours','percent','score']);
export const OUTCOME_DIRECTIONS=Object.freeze(['at_least','at_most']);
export const OUTCOME_VALUE=/^(-?)(\d{1,11})(?:\.(\d{1,4}))?$/;
// Outcome values travel as decimal text and are compared as whole ten-thousandths, so nothing is rounded. Returns the shortest form.
export function assertOutcomeValue(value,unitKind,label){
  const match=typeof value==='string'?OUTCOME_VALUE.exec(value):null;
  const most=(unitKind==='percent'?100n:10000000000n)*10000n,least=unitKind==='score'?-most:0n;
  const size=match?BigInt(match[2])*10000n+BigInt((match[3]??'').padEnd(4,'0')):0n,units=match?.[1]?-size:size;
  if(!match||units<least||units>most)fail(`${label} must be a number from ${least/10000n} to ${most/10000n} with at most four decimals.`);
  const part=String(size%10000n).padStart(4,'0').replace(/0+$/,'');
  return `${units<0n?'-':''}${size/10000n}${part?`.${part}`:''}`;
}
export function normalizeOutcomeInput(input){
  const unitKind=oneOf(input.unitKind,OUTCOME_UNITS,'Unit');
  return {name:text(input.name,'Outcome name',200),measure:text(input.measure,'Measure',1000),unitKind,direction:oneOf(input.direction,OUTCOME_DIRECTIONS,'Direction'),
    baseline:absent(input.baseline)?null:assertOutcomeValue(input.baseline,unitKind,'Baseline'),target:assertOutcomeValue(input.target,unitKind,'Target'),targetDate:assertIsoDate(input.targetDate,'Target date')};
}
export function normalizeResultInput(input,today){
  // 'score' has the widest bounds. The outcome's own unit is checked once the outcome is read.
  const fields={periodStart:assertIsoDate(input.periodStart,'Period start'),periodEnd:assertIsoDate(input.periodEnd,'Period end'),value:assertOutcomeValue(input.value,'score','Result'),
    method:text(input.method,'Method',1000),documentId:assertUuid(input.documentId,'Document ID')};
  if(fields.periodEnd<fields.periodStart)fail('The period cannot end before it starts.');
  if(fields.periodEnd>today)fail('The period cannot end in the future.');
  return fields;
}
export function normalizeExpenditureInput(input,today){
  const fields={amountCents:assertCents(input.amountCents,'Amount spent'),spentOn:assertIsoDate(input.spentOn,'Spend date'),category:text(input.category,'Category',120),
    description:text(input.description,'Description',2000),documentId:optionalUuid(input.documentId,'Document ID')};
  if(fields.spentOn>today)fail('The spend date cannot be in the future.');
  return fields;
}
export function assertOutcomeWorkAllowed(stage){
  if(!['preparing','submitted','awarded'].includes(stage))conflict('Outcomes can change only while a grant is in preparation, submitted or awarded.');
}
export function assertSpendingAllowed({grant,netCents,amountCents,spentOn}){
  if(grant.stage!=='awarded')conflict('Spending can only be recorded on an awarded grant.');
  if((grant.awardPeriodStart&&spentOn<grant.awardPeriodStart)||(grant.awardPeriodEnd&&spentOn>grant.awardPeriodEnd))fail('The spend date must be inside the award period.');
  if(netCents+amountCents>grant.awardedCents)conflict('This would take spending above the awarded amount.');
}
