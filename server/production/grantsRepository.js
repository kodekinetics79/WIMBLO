import {randomUUID} from 'node:crypto';
import {PERSISTENCE_CODES,persistenceFail,recordChecksum} from '../persistence/contract.js';
import {assertUuid,optionalUuid,expectedVersion,assertIsoDate,requireReason} from './fundraisingRules.js';
import * as rules from './grantsRules.js';
import {currentName,inGroup,personColumn} from './partyGroup.js';

// Grants persistence. Every statement names tenant_id explicitly and binds it as $1: row-level security is the second line of
// defence, never the only one. Dates are cast to text and bigint money to text in SQL so the driver never builds Date objects or
// lossy numbers. Statement markers (/*gr-...*/) identify statements in tests.
//
// Lock order, always: grant (FOR SHARE for milestone, document and link work; FOR UPDATE for stage, award and link creation)
// -> milestone FOR UPDATE -> document (FOR SHARE, FOR UPDATE only to archive) -> object_metadata FOR SHARE.
// Admin-only rows are filtered in SQL with the includeAdmin flag the caller derives from the session role; writes derive it
// from actorRole themselves. Nothing is ever deleted.

const fail=message=>persistenceFail(PERSISTENCE_CODES.INVALID,message);
const conflict=message=>persistenceFail(PERSISTENCE_CODES.CONFLICT,message);
const notFound=message=>persistenceFail(PERSISTENCE_CODES.NOT_FOUND,message);
const denied=message=>persistenceFail(PERSISTENCE_CODES.ISOLATION,message);

// A funder merged later keeps its grants; reads say which record is the funder now.
const FUNDER_PERSON=column=>personColumn(column,'funder_person_id');
const RAW_GRANT=`grant_id,funder_party_id,${FUNDER_PERSON('funder_party_id')},name,currency,requested_cents::text AS requested_cents,stage,application_deadline::text AS application_deadline,submitted_on::text AS submitted_on,
  decision_date::text AS decision_date,awarded_cents::text AS awarded_cents,award_period_start::text AS award_period_start,award_period_end::text AS award_period_end,external_ref,notes,
  created_by_identity_id,version,created_at,updated_at`;
const openMilestones=admin=>`FROM grant_milestones m WHERE m.tenant_id=$1 AND m.grant_id=g.grant_id AND m.status='open' AND ($${admin}::boolean OR NOT m.admin_only)`;
const grantView=admin=>`g.grant_id,g.funder_party_id,p.display_name AS funder_name,p.status AS funder_status,${FUNDER_PERSON('g.funder_party_id')},${currentName('g.funder_party_id','funder_person_name')},g.name,g.currency,g.requested_cents::text AS requested_cents,g.stage,g.application_deadline::text AS application_deadline,
  g.submitted_on::text AS submitted_on,g.decision_date::text AS decision_date,g.awarded_cents::text AS awarded_cents,g.award_period_start::text AS award_period_start,g.award_period_end::text AS award_period_end,
  g.external_ref,g.notes,g.created_by_identity_id,g.version,g.created_at,g.updated_at,
  (SELECT count(*)::int ${openMilestones(admin)}) AS open_milestone_count,(SELECT min(m.due_date)::text ${openMilestones(admin)}) AS next_milestone_due`;
const MILESTONE_FIELDS=['milestone_id','grant_id','name','kind','due_date::text AS due_date','owner_identity_id','status','reminder_days_before','completed_on::text AS completed_on','completion_document_id',
  'completion_reference','completion_sha256','completed_by_identity_id','completed_at','admin_only','created_by_identity_id','version','created_at','updated_at'];
const milestoneColumns=alias=>MILESTONE_FIELDS.map(field=>`${alias}${field}`).join(',');
const MILESTONE_COLUMNS=milestoneColumns('');
const DOCUMENT_COLUMNS=`document_id,grant_id,title,category,doc_status,evidence_date::text AS evidence_date,visibility,source,object_id,object_revision,external_location,file_name,content_type,
  size_bytes::text AS size_bytes,sha256,integrity_basis,supersedes_document_id,added_by_identity_id,archived_at,archived_by_identity_id,archive_reason,version,created_at`;
const LINK_COLUMNS=`link_id,grant_id,currency,gift_id,amount_cents_at_link::text AS amount_cents_at_link,gift_date_at_link::text AS gift_date_at_link,linked_by_identity_id,linked_at,
  unlinked_at,unlinked_by_identity_id,unlink_reason,version`;

const safe=(value,label)=>{const number=Number(value);if(!Number.isSafeInteger(number))fail(`${label} is not a safe integer.`);return number;};
const safeOrNull=(value,label)=>value===null||value===undefined?null:safe(value,label);
const count=(value,label,max)=>{if(!Number.isSafeInteger(value)||value<1||value>max)fail(`${label} must be between 1 and ${max}.`);return value;};
const enumOrNull=(value,allowed,label)=>value===undefined||value===null?null:allowed.includes(value)?value:fail(`${label} is invalid.`);
const dateOrNull=(value,label)=>value===undefined||value===null?null:assertIsoDate(value,label);
const pick=(input,keys)=>Object.fromEntries(keys.filter(key=>input[key]!==undefined).map(key=>[key,input[key]]));
const refuseKeys=(input,keys)=>{for(const key of keys)if(input[key]!==undefined)fail(`${key} cannot be changed here.`);};

const mapGrant=row=>({
 grantId:row.grant_id,funderPartyId:row.funder_party_id,funderName:row.funder_name??null,
 ...(row.funder_person_id&&row.funder_person_id!==row.funder_party_id?{funderPersonId:row.funder_person_id,...(row.funder_status==='merged'?{funderRecordedName:row.funder_name,funderPersonName:row.funder_person_name}:{})}:{}),name:row.name,currency:row.currency,requestedCents:safe(row.requested_cents,'Requested amount'),stage:row.stage,
 applicationDeadline:row.application_deadline,submittedOn:row.submitted_on??null,decisionDate:row.decision_date??null,awardedCents:safeOrNull(row.awarded_cents,'Awarded amount'),
 awardPeriodStart:row.award_period_start??null,awardPeriodEnd:row.award_period_end??null,externalRef:row.external_ref??null,notes:row.notes??null,
 openMilestoneCount:Number(row.open_milestone_count??0),nextMilestoneDue:row.next_milestone_due??null,createdByIdentityId:row.created_by_identity_id,version:Number(row.version),createdAt:row.created_at,updatedAt:row.updated_at
});
const mapMilestone=row=>({
 milestoneId:row.milestone_id,grantId:row.grant_id,name:row.name,kind:row.kind,dueDate:row.due_date,ownerIdentityId:row.owner_identity_id,status:row.status,
 reminderDaysBefore:row.reminder_days_before===null||row.reminder_days_before===undefined?null:Number(row.reminder_days_before),adminOnly:row.admin_only===true,
 completion:row.status==='completed'?{completedOn:row.completed_on,documentId:row.completion_document_id,reference:row.completion_reference,sha256:row.completion_sha256,completedByIdentityId:row.completed_by_identity_id,completedAt:row.completed_at}:null,
 version:Number(row.version),createdAt:row.created_at,updatedAt:row.updated_at
});
const mapMilestoneItem=row=>({...mapMilestone(row),grantName:row.grant_name,funderPartyId:row.funder_party_id,overdue:row.overdue===true});
const mapDocument=row=>({
 ...(row.uploaded===true?{uploaded:true}:{}),
 documentId:row.document_id,grantId:row.grant_id,title:row.title,category:row.category,docStatus:row.doc_status,evidenceDate:row.evidence_date,visibility:row.visibility,source:row.source,
 objectId:row.object_id??null,objectRevision:row.object_revision===null||row.object_revision===undefined?null:Number(row.object_revision),externalLocation:row.external_location??null,
 fileName:row.file_name??null,contentType:row.content_type??null,sizeBytes:safeOrNull(row.size_bytes,'File size'),sha256:row.sha256,integrityBasis:row.integrity_basis,
 supersedesDocumentId:row.supersedes_document_id??null,addedByIdentityId:row.added_by_identity_id,
 archived:row.archived_at?{at:row.archived_at,byIdentityId:row.archived_by_identity_id,reason:row.archive_reason}:null,version:Number(row.version),createdAt:row.created_at
});
const mapLink=row=>({
 linkId:row.link_id,grantId:row.grant_id,giftId:row.gift_id,amountCentsAtLink:safe(row.amount_cents_at_link,'Linked amount'),currency:row.currency,giftDateAtLink:row.gift_date_at_link,
 linkedByIdentityId:row.linked_by_identity_id,linkedAt:row.linked_at,unlinked:row.unlinked_at?{at:row.unlinked_at,byIdentityId:row.unlinked_by_identity_id,reason:row.unlink_reason}:null,version:Number(row.version)
});
const EXPENDITURE_COLUMNS=`expenditure_id,grant_id,currency,amount_cents::text AS amount_cents,spent_on::text AS spent_on,category,description,document_id,reverses_id,reason,actor_identity_id,at`;
const mapExpenditure=row=>({
 expenditureId:row.expenditure_id,grantId:row.grant_id,currency:row.currency,amountCents:safe(row.amount_cents,'Spent amount'),spentOn:row.spent_on,category:row.category,description:row.description,
 documentId:row.document_id??null,reversesId:row.reverses_id??null,reason:row.reason??null,actorIdentityId:row.actor_identity_id,at:row.at
});
// The latest version of a result says whether it still counts.
const LATEST_RESULT=alias=>`NOT EXISTS(SELECT 1 FROM grant_outcome_results later WHERE later.tenant_id=${alias}.tenant_id AND later.result_id=${alias}.result_id AND later.version>${alias}.version)`;
const RESULT_STATUS=Object.freeze({submit:'submitted',accept:'accepted',reject:'rejected',withdraw:'withdrawn'});
const mapResult=row=>({
 resultId:row.result_id,version:Number(row.version),status:RESULT_STATUS[row.action],outcomeVersion:Number(row.outcome_version),target:row.target,periodStart:row.period_start,periodEnd:row.period_end,value:row.value,method:row.method,
 evidence:row.document_id?{documentId:row.document_id,title:row.document_title}:{restricted:true},reason:row.reason??null,
 submittedByIdentityId:row.submitted_by_identity_id,submittedAt:row.submitted_at,actorIdentityId:row.actor_identity_id,at:row.at
});
const mapOutcome=row=>({
 outcomeId:row.outcome_id,grantId:row.grant_id,version:Number(row.version),name:row.name,measure:row.measure,unitKind:row.unit_kind,direction:row.direction,baseline:row.baseline??null,target:row.target,targetDate:row.target_date,
 retired:row.action==='retire',reason:row.reason??null,actorIdentityId:row.actor_identity_id,at:row.at,value:row.value??null,met:row.met??null,resultCount:Number(row.result_count)
});
const mapEvent=row=>({eventId:row.event_id,targetType:row.target_type,targetId:row.target_id,action:row.action,actorIdentityId:row.actor_identity_id??null,details:row.details??{},at:row.at});
const stageFields=grant=>({stage:grant.stage,submittedOn:grant.submittedOn,decisionDate:grant.decisionDate,awardedCents:grant.awardedCents,awardPeriodStart:grant.awardPeriodStart,awardPeriodEnd:grant.awardPeriodEnd});

export function createGrantsRepository({tenantPool,jobRepository=null,auditService=null,clock=()=>new Date()}={}){
 if(!tenantPool||typeof tenantPool.withTenantSession!=='function'||typeof tenantPool.withTransaction!=='function')fail('A tenant PostgreSQL pool is required.');
 if(typeof clock!=='function')fail('A clock function is required.');
 const now=()=>{const value=new Date(clock());if(Number.isNaN(value.getTime()))fail('Clock value is invalid.');return value.toISOString();};
 const today=()=>now().slice(0,10);

 // Writers need a staff-or-above role (the service checks too); archive needs admin. Returns the normalized actor context.
 function actorOf(input,{admin=false}={}){
  const tenant=assertUuid(input?.tenantId,'Tenant ID'),actor=assertUuid(input?.actorIdentityId,'Actor identity ID'),role=input.actorRole;
  if(!rules.canWrite(role))denied('Your role cannot change grants.');
  if(admin&&!rules.canSeeAdmin(role))denied('Only an owner or admin can do this.');
  return {tenant,actor,role,includeAdmin:rules.canSeeAdmin(role)};
 }
 async function requireActiveMembership(session,tenant,identity){
  if(auditService)await auditService.assertActor(session,tenant,identity);
  const {rows:[row]}=await session.query('/*membership:active*/ SELECT wimblo_platform.active_membership(requested.tenant_id,$2::uuid) AS active FROM (SELECT $1::uuid AS tenant_id) AS requested',[tenant,identity]);
  if(!row?.active)denied('Active tenant membership is required.');
 }
 async function appendEvent(session,{tenant,grantId,targetType,targetId,action,actor,details={}}){
  await session.query(
   `/*gr-event:insert*/ INSERT INTO grant_events(tenant_id,event_id,grant_id,target_type,target_id,action,actor_identity_id,details,at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::timestamptz)`,[tenant,randomUUID(),grantId,targetType,targetId,action,actor,JSON.stringify(details),now()]);
 }

 // ---- grants: shared reads and locks ------------------------------------

 async function readGrantView(session,tenant,grantId,includeAdmin){
  const {rows:[row]}=await session.query(
   `/*gr-grant:get*/ SELECT ${grantView(3)} FROM grant_applications g JOIN parties p ON p.tenant_id=$1 AND p.party_id=g.funder_party_id WHERE g.tenant_id=$1 AND g.grant_id=$2`,[tenant,grantId,includeAdmin]);
  return row?mapGrant(row):null;
 }
 // mode 'update' for stage, award and link creation; 'share' for milestone, document and link work. A grant is always locked first.
 async function lockGrant(session,tenant,grantId,mode='update',expected=null){
  const marker=mode==='update'?'lock':'share',lock=mode==='update'?'FOR UPDATE':'FOR SHARE';
  const {rows:[row]}=await session.query(`/*gr-grant:${marker}*/ SELECT ${RAW_GRANT} FROM grant_applications WHERE tenant_id=$1 AND grant_id=$2 ${lock}`,[tenant,grantId]);
  if(!row)notFound('Grant was not found.');
  if(expected!==null&&Number(row.version)!==expected)conflict('Grant version conflict. Reload before retrying.');
  return mapGrant(row);
 }
 async function requireOrganization(session,tenant,partyId){
  const {rows}=await session.query('/*gr-org:exists*/ SELECT 1 AS ok FROM organizations WHERE tenant_id=$1 AND party_id=$2',[tenant,partyId]);
  if(!rows.length)fail('The funder must be an existing organization.');
 }

 // ---- grants: list and detail -----------------------------------------------

 async function listGrants(tenantId,options={}){
  const tenant=assertUuid(tenantId,'Tenant ID'),take=count(options.limit??50,'Limit',100),stage=enumOrNull(options.stage,rules.GRANT_STAGES,'Stage'),funder=optionalUuid(options.funderPartyId,'Funder');
  const from=dateOrNull(options.deadlineFrom,'Deadline from'),to=dateOrNull(options.deadlineTo,'Deadline to'),cursor=rules.decodeCursor(options.cursor),includeAdmin=options.includeAdmin===true;
  return tenantPool.withTenantSession(tenant,async session=>{
   const {rows}=await session.query(
    `/*gr-grant:list*/ SELECT ${grantView(9)} FROM grant_applications g JOIN parties p ON p.tenant_id=$1 AND p.party_id=g.funder_party_id
     WHERE g.tenant_id=$1 AND ($2::text IS NULL OR g.stage=$2) AND ($3::uuid IS NULL OR ${inGroup('g.funder_party_id',3)})
       AND ($4::date IS NULL OR g.application_deadline>=$4::date) AND ($5::date IS NULL OR g.application_deadline<=$5::date)
       AND ($6::date IS NULL OR (g.application_deadline,g.grant_id)>($6::date,$7::uuid))
     ORDER BY g.application_deadline,g.grant_id LIMIT $8`,
    [tenant,stage,funder,from,to,cursor?.d??null,cursor?.id??null,take+1,includeAdmin]);
   const grants=rows.slice(0,take).map(mapGrant),last=grants.at(-1);
   return {grants,nextCursor:rows.length>take&&last?rules.encodeCursor({d:last.applicationDeadline,id:last.grantId}):null};
  });
 }

 async function getGrantDetail(tenantId,grantIdValue,{includeAdmin=false,includePending=false}={}){
  const tenant=assertUuid(tenantId,'Tenant ID'),id=assertUuid(grantIdValue,'Grant ID'),admin=includeAdmin===true,pending=includePending===true;
  return tenantPool.withTenantSession(tenant,async session=>{
   const grant=await readGrantView(session,tenant,id,admin);
   if(!grant)return null;
   const {rows:milestones}=await session.query(
    `/*gr-milestone:for-grant*/ SELECT ${MILESTONE_COLUMNS} FROM grant_milestones WHERE tenant_id=$1 AND grant_id=$2 AND ($3::boolean OR NOT admin_only) ORDER BY due_date,milestone_id`,[tenant,id,admin]);
   const {rows:documents}=await session.query(
    `/*gr-document:for-grant*/ SELECT ${DOCUMENT_COLUMNS},
     EXISTS(SELECT 1 FROM grant_evidence_files f WHERE f.tenant_id=$1 AND f.grant_id=$2
     AND f.document_id=grant_documents.document_id AND f.object_id=grant_documents.object_id
     AND f.object_revision=grant_documents.object_revision AND f.sha256=grant_documents.sha256) AS uploaded
     FROM grant_documents WHERE tenant_id=$1 AND grant_id=$2 AND ($3::boolean OR visibility='staff') ORDER BY created_at DESC,document_id`,[tenant,id,admin]);
   const {rows:links}=await session.query(
    `/*gr-link:for-grant*/ SELECT ${LINK_COLUMNS} FROM grant_gift_links WHERE tenant_id=$1 AND grant_id=$2 AND $3::boolean IS NOT NULL ORDER BY linked_at,link_id`,[tenant,id,admin]);
   const {rows:events}=await session.query(
    `/*gr-event:list*/ SELECT e.event_id,e.target_type,e.target_id,e.action,e.actor_identity_id,e.details,e.at FROM grant_events e
     WHERE e.tenant_id=$1 AND e.grant_id=$2 AND ($3::boolean OR (
       (e.target_type<>'milestone' OR NOT EXISTS (SELECT 1 FROM grant_milestones m WHERE m.tenant_id=$1 AND m.milestone_id=e.target_id AND m.admin_only))
       AND (e.target_type<>'document' OR NOT EXISTS (SELECT 1 FROM grant_documents d WHERE d.tenant_id=$1 AND d.document_id=e.target_id AND d.visibility='admin'))))
      AND ($4::boolean OR e.target_type<>'result' OR EXISTS(SELECT 1 FROM grant_outcome_results r WHERE r.tenant_id=$1 AND r.result_id=e.target_id AND r.action='accept' AND ${LATEST_RESULT('r')}))
     ORDER BY e.at DESC,e.event_id DESC LIMIT 101`,[tenant,id,admin,pending]);
   const {rows:expenditures}=await session.query(
    `/*gr-spend:for-grant*/ SELECT ${EXPENDITURE_COLUMNS} FROM grant_expenditures WHERE tenant_id=$1 AND grant_id=$2 ORDER BY spent_on DESC,at DESC,expenditure_id`,[tenant,id]);
   const outcomes=await readOutcomes(session,tenant,id,{admin,pending});
   return {grant,expenditures:expenditures.map(mapExpenditure),outcomes,
    milestones:milestones.map(mapMilestone),documents:documents.map(mapDocument),giftLinks:links.map(mapLink),events:events.slice(0,100).map(mapEvent),eventsTruncated:events.length>100};
  });
 }

 // ---- grants: create and update -----------------------------------------------

 async function createGrant(input){
  const {tenant,actor,includeAdmin}=actorOf(input),grantId=assertUuid(input.grantId??randomUUID(),'Grant ID'),grant=rules.normalizeGrantInput(input,{baseCurrency:input.baseCurrency});
  return tenantPool.withTransaction(tenant,async session=>{
   await requireActiveMembership(session,tenant,actor);
   await requireOrganization(session,tenant,grant.funderPartyId);
   const stamp=now();
   await session.query(
    `/*gr-grant:insert*/ INSERT INTO grant_applications(tenant_id,grant_id,funder_party_id,name,currency,requested_cents,stage,application_deadline,external_ref,notes,created_by_identity_id,created_at,updated_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8::date,$9,$10,$11,$12::timestamptz,$12::timestamptz)`,
    [tenant,grantId,grant.funderPartyId,grant.name,grant.currency,grant.requestedCents,grant.stage,grant.applicationDeadline,grant.externalRef,grant.notes,actor,stamp]);
   await appendEvent(session,{tenant,grantId,targetType:'application',targetId:grantId,action:'grant.created',actor,
    details:{funderPartyId:grant.funderPartyId,name:grant.name,currency:grant.currency,requestedCents:grant.requestedCents,stage:grant.stage,applicationDeadline:grant.applicationDeadline}});
   return readGrantView(session,tenant,grantId,includeAdmin);
  });
 }

 async function updateGrant(input){
  const {tenant,actor,includeAdmin}=actorOf(input),grantId=assertUuid(input.grantId,'Grant ID'),expected=expectedVersion(input.expectedVersion);
  refuseKeys(input,['stage','awardedCents','submittedOn','decisionDate','awardPeriodStart','awardPeriodEnd','version']);
  const patch=pick(input,['funderPartyId','name','currency','requestedCents','applicationDeadline','externalRef','notes']);
  return tenantPool.withTransaction(tenant,async session=>{
   await requireActiveMembership(session,tenant,actor);
   const existing=await lockGrant(session,tenant,grantId,'update',expected);
   const {next,changedFields}=rules.normalizeGrantPatch(existing,patch,{baseCurrency:input.baseCurrency});
   if(changedFields.includes('funderPartyId'))await requireOrganization(session,tenant,next.funderPartyId);
   // Unlinked gift links and reversed spending stay as rows and their composite FK pins the currency, so any such row blocks a currency change.
   if(changedFields.includes('currency')&&(await session.query('/*gr-grant:links-any*/ SELECT 1 AS one WHERE EXISTS(SELECT 1 FROM grant_gift_links WHERE tenant_id=$1 AND grant_id=$2) OR EXISTS(SELECT 1 FROM grant_expenditures WHERE tenant_id=$1 AND grant_id=$2)',[tenant,grantId])).rows.length)conflict('This grant has gift link or spending history, so its currency can no longer change.');
   const {rows:[row]}=await session.query(
    `/*gr-grant:update*/ UPDATE grant_applications SET funder_party_id=$3,name=$4,currency=$5,requested_cents=$6,application_deadline=$7::date,external_ref=$8,notes=$9,version=version+1,updated_at=$10::timestamptz
     WHERE tenant_id=$1 AND grant_id=$2 AND version=$11 RETURNING ${RAW_GRANT}`,
    [tenant,grantId,next.funderPartyId,next.name,next.currency,next.requestedCents,next.applicationDeadline,next.externalRef,next.notes,now(),expected]);
   if(!row)conflict('Grant version conflict. Reload before retrying.');
   const before=Object.fromEntries(changedFields.map(key=>[key,existing[key]])),after=Object.fromEntries(changedFields.map(key=>[key,next[key]]));
   await appendEvent(session,{tenant,grantId,targetType:'application',targetId:grantId,action:'grant.updated',actor,details:{changedFields,before,after,fromVersion:expected,toVersion:Number(row.version)}});
   return readGrantView(session,tenant,grantId,includeAdmin);
  });
 }

 // ---- grants: stage transitions and award amendments -----------------------------

 async function transitionStage(input){
  const {tenant,actor,role,includeAdmin}=actorOf(input),grantId=assertUuid(input.grantId,'Grant ID'),expected=expectedVersion(input.expectedVersion);
  return tenantPool.withTransaction(tenant,async session=>{
   await requireActiveMembership(session,tenant,actor);
   const existing=await lockGrant(session,tenant,grantId,'update',expected);
   const plan=rules.assertStageTransition({from:existing.stage,to:input.toStage,actorRole:role,reason:input.reason,submittedOn:input.submittedOn,decisionDate:input.decisionDate,awardedCents:input.awardedCents,
    awardPeriodStart:input.awardPeriodStart,awardPeriodEnd:input.awardPeriodEnd,today:today(),grant:existing,route:input.route});
   // Both checks count every row, admin-only ones included: hiding a blocker from the caller must not let the move through.
   if(plan.requires.noOpenMilestones){
    const {rows}=await session.query(`/*gr-milestone:open-exists*/ SELECT 1 AS ok FROM grant_milestones WHERE tenant_id=$1 AND grant_id=$2 AND status='open' LIMIT 1`,[tenant,grantId]);
    if(rows.length)conflict('Complete or reopen-and-resolve the open milestones before closing this grant.');
   }
   if(plan.requires.noActiveLinks){
    const {rows}=await session.query(`/*gr-link:active-exists*/ SELECT 1 AS ok FROM grant_gift_links WHERE tenant_id=$1 AND grant_id=$2 AND unlinked_at IS NULL LIMIT 1`,[tenant,grantId]);
    if(rows.length)conflict('Unlink the gifts linked to this award before rescinding it.');
    if(await netSpent(session,tenant,grantId)!==0)conflict('Reverse the spending recorded on this award before rescinding it.');
    const {rows:accepted}=await session.query(`/*gr-result:accepted-exists*/ SELECT 1 AS ok FROM grant_outcome_results r WHERE r.tenant_id=$1 AND r.grant_id=$2 AND r.action='accept' AND ${LATEST_RESULT('r')} LIMIT 1`,[tenant,grantId]);
    if(accepted.length)conflict('Withdraw the accepted outcome results on this award before rescinding it.');
   }
   const {patch}=plan,{rows:[row]}=await session.query(
    `/*gr-grant:stage*/ UPDATE grant_applications SET stage=$3,submitted_on=$4::date,decision_date=$5::date,awarded_cents=$6,award_period_start=$7::date,award_period_end=$8::date,version=version+1,updated_at=$9::timestamptz
     WHERE tenant_id=$1 AND grant_id=$2 AND version=$10 RETURNING ${RAW_GRANT}`,
    [tenant,grantId,patch.stage,patch.submittedOn,patch.decisionDate,patch.awardedCents,patch.awardPeriodStart,patch.awardPeriodEnd,now(),expected]);
   if(!row)conflict('Grant version conflict. Reload before retrying.');
   await appendEvent(session,{tenant,grantId,targetType:'application',targetId:grantId,action:'grant.stage_changed',actor,
    details:{from:plan.from,to:plan.to,reason:plan.reason,reopen:plan.reopen,fields:plan.fields,before:stageFields(existing),after:stageFields(mapGrant(row)),fromVersion:expected,toVersion:Number(row.version)}});
   return readGrantView(session,tenant,grantId,includeAdmin);
  });
 }

 async function amendAward(input){
  const {tenant,actor,includeAdmin}=actorOf(input),grantId=assertUuid(input.grantId,'Grant ID'),expected=expectedVersion(input.expectedVersion);
  return tenantPool.withTransaction(tenant,async session=>{
   await requireActiveMembership(session,tenant,actor);
   const existing=await lockGrant(session,tenant,grantId,'update',expected);
   if(existing.stage!=='awarded')conflict('Only an awarded grant can have its award amended.');
   const {linkedCents}=await linkTotals(session,tenant,grantId);
   const amend=rules.assertAwardAmendment({awardedCents:input.awardedCents,linkedCents,reason:input.reason,awardPeriodStart:input.awardPeriodStart,awardPeriodEnd:input.awardPeriodEnd});
   const spentCents=await netSpent(session,tenant,grantId);
   if(amend.awardedCents<spentCents)conflict('The award cannot be amended below the amount already spent.');
   if(amend.period){
    const {rows:outside}=await session.query(
     `/*gr-spend:outside*/ SELECT 1 AS one FROM grant_expenditures e WHERE e.tenant_id=$1 AND e.grant_id=$2 AND e.reverses_id IS NULL AND (e.spent_on<$3::date OR e.spent_on>$4::date)
       AND NOT EXISTS(SELECT 1 FROM grant_expenditures r WHERE r.tenant_id=$1 AND r.reverses_id=e.expenditure_id) LIMIT 1`,[tenant,grantId,amend.period.start,amend.period.end]);
    if(outside.length)conflict('Spending is already recorded outside this award period. Reverse it first, or keep its dates inside the period.');
   }
   const range=amend.period??{start:existing.awardPeriodStart,end:existing.awardPeriodEnd};
   const {rows:[row]}=await session.query(
    `/*gr-grant:award*/ UPDATE grant_applications SET awarded_cents=$3,award_period_start=$4::date,award_period_end=$5::date,version=version+1,updated_at=$6::timestamptz
     WHERE tenant_id=$1 AND grant_id=$2 AND version=$7 AND stage='awarded' RETURNING ${RAW_GRANT}`,[tenant,grantId,amend.awardedCents,range.start,range.end,now(),expected]);
   if(!row)conflict('Grant version conflict. Reload before retrying.');
   const after=mapGrant(row);
   await appendEvent(session,{tenant,grantId,targetType:'application',targetId:grantId,action:'grant.award_amended',actor,
    details:{reason:amend.reason,linkedCents,before:{awardedCents:existing.awardedCents,awardPeriodStart:existing.awardPeriodStart,awardPeriodEnd:existing.awardPeriodEnd},
     after:{awardedCents:after.awardedCents,awardPeriodStart:after.awardPeriodStart,awardPeriodEnd:after.awardPeriodEnd},fromVersion:expected,toVersion:after.version}});
   return readGrantView(session,tenant,grantId,includeAdmin);
  });
 }

 // ---- milestones: shared reads, locks and reminders ---------------------------------

 // Unlocked peek that finds the grant to lock first. A milestone hidden from the caller looks exactly like a missing one.
 async function milestonePeek(session,tenant,milestoneId,includeAdmin){
  const {rows:[row]}=await session.query('/*gr-milestone:peek*/ SELECT grant_id,admin_only FROM grant_milestones WHERE tenant_id=$1 AND milestone_id=$2',[tenant,milestoneId]);
  if(!row||(row.admin_only&&!includeAdmin))notFound('Milestone was not found.');
  return row.grant_id;
 }
 async function lockMilestone(session,tenant,milestoneId,expected,grantId){
  const {rows:[row]}=await session.query(`/*gr-milestone:lock*/ SELECT ${MILESTONE_COLUMNS} FROM grant_milestones WHERE tenant_id=$1 AND milestone_id=$2 FOR UPDATE`,[tenant,milestoneId]);
  if(!row||row.grant_id!==grantId)notFound('Milestone was not found.');
  if(Number(row.version)!==expected)conflict('Milestone version conflict. Reload before retrying.');
  return mapMilestone(row);
 }
 async function requireOwnerRole(session,tenant,ownerIdentityId){
  const {rows:[row]}=await session.query('/*membership:role*/ SELECT wimblo_platform.membership_role(requested.tenant_id,$2::uuid) AS role FROM (SELECT $1::uuid AS tenant_id) AS requested',[tenant,ownerIdentityId]);
  rules.assertOwnerRole(row?.role);
 }
 // The reminder shares the milestone transaction: a rolled-back change leaves no job, a failed enqueue leaves no change.
 async function enqueueReminder(session,tenant,milestone){
  if(milestone.reminderDaysBefore===null||milestone.status!=='open')return;
  if(!jobRepository||typeof jobRepository.enqueueInTransaction!=='function')fail('Milestone reminders require the durable job repository.');
  await jobRepository.enqueueInTransaction(session,{tenantId:tenant,kind:'grants.milestone_reminder',idempotencyKey:`grants.milestone-reminder:${milestone.milestoneId}:${milestone.version}`,
   payload:{milestoneId:milestone.milestoneId,grantId:milestone.grantId,milestoneVersion:milestone.version},availableAt:rules.reminderAvailableAt(milestone.dueDate,milestone.reminderDaysBefore,now())});
 }
 const milestoneDetails=milestone=>({name:milestone.name,kind:milestone.kind,dueDate:milestone.dueDate,ownerIdentityId:milestone.ownerIdentityId,reminderDaysBefore:milestone.reminderDaysBefore});

 // ---- milestones: create and update ---------------------------------------------------

 async function createMilestone(input){
  const {tenant,actor}=actorOf(input),grantId=assertUuid(input.grantId,'Grant ID'),expectedGrant=expectedVersion(input.expectedGrantVersion),fields=rules.normalizeMilestoneInput(input);
  const milestoneId=assertUuid(input.milestoneId??randomUUID(),'Milestone ID');
  return tenantPool.withTransaction(tenant,async session=>{
   await requireActiveMembership(session,tenant,actor);
   const grant=await lockGrant(session,tenant,grantId,'share',expectedGrant);
   rules.assertMilestoneWorkAllowed(grant.stage);
   await requireOwnerRole(session,tenant,fields.ownerIdentityId);
   const stamp=now(),{rows:[row]}=await session.query(
    `/*gr-milestone:insert*/ INSERT INTO grant_milestones(tenant_id,milestone_id,grant_id,name,kind,due_date,owner_identity_id,reminder_days_before,created_by_identity_id,created_at,updated_at)
     VALUES($1,$2,$3,$4,$5,$6::date,$7,$8,$9,$10::timestamptz,$10::timestamptz) RETURNING ${MILESTONE_COLUMNS}`,
    [tenant,milestoneId,grantId,fields.name,fields.kind,fields.dueDate,fields.ownerIdentityId,fields.reminderDaysBefore,actor,stamp]);
   const milestone=mapMilestone(row);
   await appendEvent(session,{tenant,grantId,targetType:'milestone',targetId:milestoneId,action:'milestone.created',actor,details:milestoneDetails(milestone)});
   await enqueueReminder(session,tenant,milestone);
   return milestone;
  });
 }

 async function updateMilestone(input){
  const {tenant,actor,includeAdmin}=actorOf(input),id=assertUuid(input.milestoneId,'Milestone ID'),expected=expectedVersion(input.expectedVersion),expectedGrant=expectedVersion(input.expectedGrantVersion);
  refuseKeys(input,['status','completedOn','documentId','reference','confirmed','adminOnly','grantId','version']);
  const patch=pick(input,['name','kind','dueDate','ownerIdentityId','reminderDaysBefore']);
  return tenantPool.withTransaction(tenant,async session=>{
   await requireActiveMembership(session,tenant,actor);
   const grantId=await milestonePeek(session,tenant,id,includeAdmin),grant=await lockGrant(session,tenant,grantId,'share',expectedGrant);
   const existing=await lockMilestone(session,tenant,id,expected,grantId);
   rules.assertMilestoneWorkAllowed(grant.stage);
   if(existing.status!=='open')conflict('A completed milestone must be reopened before it can be edited.');
   const {next,changedFields}=rules.normalizeMilestonePatch(existing,patch);
   if(changedFields.includes('ownerIdentityId'))await requireOwnerRole(session,tenant,next.ownerIdentityId);
   const {rows:[row]}=await session.query(
    `/*gr-milestone:update*/ UPDATE grant_milestones SET name=$3,kind=$4,due_date=$5::date,owner_identity_id=$6,reminder_days_before=$7,version=version+1,updated_at=$8::timestamptz
     WHERE tenant_id=$1 AND milestone_id=$2 AND version=$9 AND status='open' RETURNING ${MILESTONE_COLUMNS}`,
    [tenant,id,next.name,next.kind,next.dueDate,next.ownerIdentityId,next.reminderDaysBefore,now(),expected]);
   if(!row)conflict('Milestone version conflict. Reload before retrying.');
   const milestone=mapMilestone(row);
   await appendEvent(session,{tenant,grantId,targetType:'milestone',targetId:id,action:'milestone.updated',actor,
    details:{changedFields,before:Object.fromEntries(changedFields.map(key=>[key,existing[key]])),after:Object.fromEntries(changedFields.map(key=>[key,next[key]])),fromVersion:expected,toVersion:milestone.version}});
   await enqueueReminder(session,tenant,milestone);
   return milestone;
  });
 }

 // ---- milestones: completion and reopen --------------------------------------------------

 async function completeMilestone(input){
  const {tenant,actor,role,includeAdmin}=actorOf(input),id=assertUuid(input.milestoneId,'Milestone ID'),expected=expectedVersion(input.expectedVersion),expectedGrant=expectedVersion(input.expectedGrantVersion);
  const documentId=assertUuid(input.documentId,'Document ID');
  return tenantPool.withTransaction(tenant,async session=>{
   await requireActiveMembership(session,tenant,actor);
   const grantId=await milestonePeek(session,tenant,id,includeAdmin),grant=await lockGrant(session,tenant,grantId,'share',expectedGrant);
   const existing=await lockMilestone(session,tenant,id,expected,grantId);
   rules.assertMilestoneWorkAllowed(grant.stage);
   const {rows:[documentRow]}=await session.query(`/*gr-document:share*/ SELECT ${DOCUMENT_COLUMNS} FROM grant_documents WHERE tenant_id=$1 AND grant_id=$2 AND document_id=$3 FOR SHARE`,[tenant,grantId,documentId]);
   const document=documentRow?mapDocument(documentRow):null;
   let object=null;
   if(document?.source==='object')object=await lockObject(session,tenant,document.objectId,document.objectRevision);
   const proof=rules.assertMilestoneCompletion({milestone:existing,document,object,completedOn:input.completedOn,today:today(),actorRole:role,reference:input.reference,confirmed:input.confirmed});
   const {rows:[row]}=await session.query(
    `/*gr-milestone:complete*/ UPDATE grant_milestones SET status='completed',completed_on=$3::date,completion_document_id=$4,completion_reference=$5,completion_sha256=$6,completed_by_identity_id=$7,
       completed_at=$8::timestamptz,admin_only=$9,version=version+1,updated_at=$8::timestamptz
     WHERE tenant_id=$1 AND milestone_id=$2 AND version=$10 AND status='open' RETURNING ${MILESTONE_COLUMNS}`,
    [tenant,id,input.completedOn,documentId,proof.reference,proof.completionSha256,actor,now(),proof.adminOnly,expected]);
   if(!row)conflict('Milestone version conflict. Reload before retrying.');
   const milestone=mapMilestone(row);
   await appendEvent(session,{tenant,grantId,targetType:'milestone',targetId:id,action:'milestone.completed',actor,
    details:{completedOn:input.completedOn,documentId,reference:proof.reference,sha256:proof.completionSha256,adminOnly:proof.adminOnly,fromVersion:expected,toVersion:milestone.version}});
   return milestone;
  });
 }

 async function reopenMilestone(input){
  const {tenant,actor,includeAdmin}=actorOf(input),id=assertUuid(input.milestoneId,'Milestone ID'),expected=expectedVersion(input.expectedVersion),reason=requireReason(input.reason);
  return tenantPool.withTransaction(tenant,async session=>{
   await requireActiveMembership(session,tenant,actor);
   const grantId=await milestonePeek(session,tenant,id,includeAdmin),grant=await lockGrant(session,tenant,grantId,'share');
   const existing=await lockMilestone(session,tenant,id,expected,grantId);
   rules.assertMilestoneReopenAllowed(grant.stage);
   if(existing.status!=='completed')conflict('Only a completed milestone can be reopened.');
   // admin_only stays as it is: reopening must never expose a milestone that was hidden because of its evidence.
   const {rows:[row]}=await session.query(
    `/*gr-milestone:reopen*/ UPDATE grant_milestones SET status='open',completed_on=NULL,completion_document_id=NULL,completion_reference=NULL,completion_sha256=NULL,completed_by_identity_id=NULL,completed_at=NULL,
       version=version+1,updated_at=$3::timestamptz
     WHERE tenant_id=$1 AND milestone_id=$2 AND version=$4 AND status='completed' RETURNING ${MILESTONE_COLUMNS}`,[tenant,id,now(),expected]);
   if(!row)conflict('Milestone version conflict. Reload before retrying.');
   const milestone=mapMilestone(row),done=existing.completion;
   await appendEvent(session,{tenant,grantId,targetType:'milestone',targetId:id,action:'milestone.reopened',actor,
    details:{reason,previous:{documentId:done.documentId,sha256:done.sha256,reference:done.reference,completedOn:done.completedOn},fromVersion:expected,toVersion:milestone.version}});
   await enqueueReminder(session,tenant,milestone);
   return milestone;
  });
 }

 // ---- milestones: reads -------------------------------------------------------------------

 async function listMilestones(tenantId,options={}){
  const tenant=assertUuid(tenantId,'Tenant ID'),take=count(options.limit??50,'Limit',100),from=dateOrNull(options.from,'From'),to=dateOrNull(options.to,'To');
  if(from&&to){
   if(to<from)fail('The window must end on or after its start.');
   if((Date.parse(to)-Date.parse(from))/86_400_000>365)fail('The window can span at most 366 days.');
  }
  const status=enumOrNull(options.status,['open','completed'],'Status'),kind=enumOrNull(options.kind,rules.MILESTONE_KINDS,'Kind'),owner=optionalUuid(options.ownerIdentityId,'Owner'),grant=optionalUuid(options.grantId,'Grant ID');
  const cursor=rules.decodeCursor(options.cursor),includeAdmin=options.includeAdmin===true;
  return tenantPool.withTenantSession(tenant,async session=>{
   const {rows}=await session.query(
    `/*gr-milestone:list*/ SELECT ${milestoneColumns('m.')},g.name AS grant_name,g.funder_party_id,(m.status='open' AND m.due_date<$11::date) AS overdue
     FROM grant_milestones m JOIN grant_applications g ON g.tenant_id=$1 AND g.grant_id=m.grant_id
     WHERE m.tenant_id=$1 AND ($2::date IS NULL OR m.due_date>=$2::date) AND ($3::date IS NULL OR m.due_date<=$3::date) AND ($4::text IS NULL OR m.status=$4) AND ($5::text IS NULL OR m.kind=$5)
       AND ($6::uuid IS NULL OR m.owner_identity_id=$6) AND ($7::uuid IS NULL OR m.grant_id=$7) AND ($8::date IS NULL OR (m.due_date,m.milestone_id)>($8::date,$9::uuid)) AND ($10::boolean OR NOT m.admin_only)
     ORDER BY m.due_date,m.milestone_id LIMIT $12`,
    [tenant,from,to,status,kind,owner,grant,cursor?.d??null,cursor?.id??null,includeAdmin,today(),take+1]);
   const milestones=rows.slice(0,take).map(mapMilestoneItem),last=milestones.at(-1);
   return {milestones,nextCursor:rows.length>take&&last?rules.encodeCursor({d:last.dueDate,id:last.milestoneId}):null};
  });
 }

 async function getMilestone(tenantId,milestoneIdValue,{includeAdmin=false}={}){
  const tenant=assertUuid(tenantId,'Tenant ID'),id=assertUuid(milestoneIdValue,'Milestone ID'),admin=includeAdmin===true;
  return tenantPool.withTenantSession(tenant,async session=>{
   const {rows:[row]}=await session.query(
    `/*gr-milestone:get*/ SELECT ${milestoneColumns('m.')},g.name AS grant_name,g.funder_party_id,(m.status='open' AND m.due_date<$4::date) AS overdue
     FROM grant_milestones m JOIN grant_applications g ON g.tenant_id=$1 AND g.grant_id=m.grant_id WHERE m.tenant_id=$1 AND m.milestone_id=$2 AND ($3::boolean OR NOT m.admin_only)`,[tenant,id,admin,today()]);
   if(!row)return null;
   const {rows:events}=await session.query(
    `/*gr-event:milestone*/ SELECT event_id,target_type,target_id,action,actor_identity_id,details,at FROM grant_events WHERE tenant_id=$1 AND target_type='milestone' AND target_id=$2 ORDER BY at DESC,event_id DESC LIMIT 100`,[tenant,id]);
   return {milestone:mapMilestoneItem(row),events:events.map(mapEvent)};
  });
 }

 // A preliminary lookup supplies the worker actor. The final lookup takes the same
 // lifecycle locks as Grants writes and holds all source rows until CRM commits.
 async function getMilestoneForJob(tenantId,milestoneIdValue,{session,ownerIdentityId,grantId}={}){
  const tenant=assertUuid(tenantId,'Tenant ID'),id=assertUuid(milestoneIdValue,'Milestone ID');
  async function read(db){
   let ownerRole;
   if(session){
    for(const namespace of ['membership','module']){
     await db.query(`/*gr-reminder:lifecycle*/ SELECT pg_advisory_xact_lock(hashtextextended('wimblo:' || $2::text || ':' || tenant_id::text,0))
      FROM (SELECT $1::uuid AS tenant_id) scope`,[tenant,namespace]);
    }
    const {rows:enabled}=await db.query(`/*gr-reminder:modules*/ SELECT module_key FROM wimblo_platform.tenant_modules
     WHERE tenant_id=$1 AND module_key IN ('core','grants') AND state='enabled' ORDER BY module_key FOR SHARE`,[tenant]);
    if(enabled.length!==2)return {moduleSuspended:true};
    // Locks the active tenant, identity, Core module and membership, including current role.
    const {rows:[member]}=await db.query(`/*gr-reminder:actor*/ SELECT public.wimblo_crm_customization_role($2::uuid) AS role
     FROM tenants WHERE tenant_id=$1`,[tenant,ownerIdentityId]);
    ownerRole=member?.role??null;
    const {rows:[grant]}=await db.query(`/*gr-reminder:grant*/ SELECT grant_id FROM grant_applications
     WHERE tenant_id=$1 AND grant_id=$2 FOR SHARE`,[tenant,grantId]);
    if(!grant)return null;
   }
   const {rows:[row]}=await db.query(
    `/*gr-milestone:job*/ SELECT m.milestone_id,m.grant_id,g.name AS grant_name,g.stage AS grant_stage,g.funder_party_id,${FUNDER_PERSON('g.funder_party_id')},m.name,m.kind,
      m.due_date::text AS due_date,m.reminder_days_before,m.status,m.owner_identity_id,m.admin_only,m.version
     FROM grant_milestones m JOIN grant_applications g ON g.tenant_id=$1 AND g.grant_id=m.grant_id
     WHERE m.tenant_id=$1 AND m.milestone_id=$2${session?' FOR SHARE OF m':''}`,[tenant,id]);
   if(!row)return null;
   if(!session){
    const {rows:[member]}=await db.query('/*membership:role*/ SELECT wimblo_platform.membership_role(requested.tenant_id,$2::uuid) AS role FROM (SELECT $1::uuid AS tenant_id) AS requested',[tenant,row.owner_identity_id]);
    ownerRole=member?.role??null;
   }
   return {milestoneId:row.milestone_id,grantId:row.grant_id,grantName:row.grant_name,grantStage:row.grant_stage,funderPartyId:row.funder_party_id,
    ...(row.funder_person_id&&row.funder_person_id!==row.funder_party_id?{funderPersonId:row.funder_person_id}:{}),
    name:row.name,kind:row.kind,dueDate:row.due_date,reminderDaysBefore:row.reminder_days_before,status:row.status,
    ownerIdentityId:row.owner_identity_id,ownerRole,adminOnly:row.admin_only===true,version:Number(row.version)};
  }
  return session?read(session):tenantPool.withTenantSession(tenant,read);
 }

 // ---- documents ---------------------------------------------------------------------------------

 async function lockObject(session,tenant,objectId,revision){
  const {rows:[row]}=await session.query('/*gr-object:share*/ SELECT sha256,state,content_type,size_bytes::text AS size_bytes FROM object_metadata WHERE tenant_id=$1 AND object_id=$2 AND revision=$3 FOR SHARE',[tenant,objectId,revision]);
  return row??null;
 }

 async function createDocument(input){
  const {tenant,actor,role,includeAdmin}=actorOf(input),grantId=assertUuid(input.grantId,'Grant ID'),doc=rules.normalizeDocumentInput(input),documentId=assertUuid(input.documentId??randomUUID(),'Document ID');
  rules.assertCanRegisterDocument(doc,role);
  if(doc.source==='object'&&doc.objectId.startsWith('grantfile_'))fail('Use the original evidence upload.');
  return tenantPool.withTransaction(tenant,async session=>{
   await requireActiveMembership(session,tenant,actor);
   await lockGrant(session,tenant,grantId,'share');
   if(doc.supersedesDocumentId){
    const {rows}=await session.query('/*gr-document:supersedes*/ SELECT 1 AS ok FROM grant_documents WHERE tenant_id=$1 AND grant_id=$2 AND document_id=$3 AND ($4::boolean OR visibility=\'staff\') FOR SHARE',[tenant,grantId,doc.supersedesDocumentId,includeAdmin]);
    if(!rows.length)fail('The superseded document must belong to this grant.');
   }
   let sha256=doc.sha256,basis='staff_supplied',contentType=doc.contentType,sizeBytes=doc.sizeBytes;
   if(doc.source==='object'){
    const object=await lockObject(session,tenant,doc.objectId,doc.objectRevision);
    if(!object)fail('The stored object revision was not found.');
    if(object.state!=='active')conflict('The stored object is not active.');
    if(sha256!==null&&sha256!==object.sha256)fail('The SHA-256 does not match the stored object.');
    sha256=object.sha256;basis='object_catalog';contentType??=object.content_type;sizeBytes??=Number(object.size_bytes);
   }
   const {rows:[row]}=await session.query(
    `/*gr-document:insert*/ INSERT INTO grant_documents(tenant_id,document_id,grant_id,title,category,doc_status,evidence_date,visibility,source,object_id,object_revision,external_location,file_name,content_type,size_bytes,
       sha256,integrity_basis,supersedes_document_id,added_by_identity_id,created_at)
     VALUES($1,$2,$3,$4,$5,$6,$7::date,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20::timestamptz) RETURNING ${DOCUMENT_COLUMNS}`,
    [tenant,documentId,grantId,doc.title,doc.category,doc.docStatus,doc.evidenceDate,doc.visibility,doc.source,doc.objectId,doc.objectRevision,doc.externalLocation,doc.fileName,contentType,sizeBytes,
     sha256,basis,doc.supersedesDocumentId,actor,now()]);
   await appendEvent(session,{tenant,grantId,targetType:'document',targetId:documentId,action:'document.registered',actor,
    details:{title:doc.title,category:doc.category,docStatus:doc.docStatus,evidenceDate:doc.evidenceDate,visibility:doc.visibility,source:doc.source,sha256,supersedesDocumentId:doc.supersedesDocumentId}});
   return mapDocument(row);
  });
 }

 async function archiveDocument(input){
  const {tenant,actor}=actorOf(input,{admin:true}),id=assertUuid(input.documentId,'Document ID'),expected=expectedVersion(input.expectedVersion),reason=requireReason(input.reason);
  return tenantPool.withTransaction(tenant,async session=>{
   await requireActiveMembership(session,tenant,actor);
   const {rows:[peek]}=await session.query('/*gr-document:peek*/ SELECT grant_id FROM grant_documents WHERE tenant_id=$1 AND document_id=$2',[tenant,id]);
   if(!peek)notFound('Document was not found.');
   const grantId=peek.grant_id;
   await lockGrant(session,tenant,grantId,'share');
   const {rows:[locked]}=await session.query(`/*gr-document:lock*/ SELECT ${DOCUMENT_COLUMNS} FROM grant_documents WHERE tenant_id=$1 AND grant_id=$2 AND document_id=$3 FOR UPDATE`,[tenant,grantId,id]);
   if(!locked)notFound('Document was not found.');
   if(Number(locked.version)!==expected)conflict('Document version conflict. Reload before retrying.');
   if(locked.archived_at)conflict('This document is already archived.');
   // Counts every milestone, admin-only included: the caller is an admin here, but the rule is about the evidence chain, not visibility.
   const {rows:used}=await session.query(`/*gr-milestone:completed-by-doc*/ SELECT 1 AS ok FROM grant_milestones WHERE tenant_id=$1 AND completion_document_id=$2 AND status='completed' LIMIT 1`,[tenant,id]);
   if(used.length)conflict('This document is the evidence of a completed milestone. Reopen the milestone first.');
   const {rows:supporting}=await session.query(
    `/*gr-spend:evidence*/ SELECT 1 AS one WHERE EXISTS(SELECT 1 FROM grant_expenditures e WHERE e.tenant_id=$1 AND e.grant_id=$2 AND e.document_id=$3
       AND NOT EXISTS(SELECT 1 FROM grant_expenditures r WHERE r.tenant_id=$1 AND r.reverses_id=e.expenditure_id))
      OR EXISTS(SELECT 1 FROM grant_outcome_results u WHERE u.tenant_id=$1 AND u.grant_id=$2 AND u.document_id=$3 AND u.action IN ('submit','accept') AND ${LATEST_RESULT('u')})`,[tenant,grantId,id]);
   if(supporting.length)conflict('This document supports recorded spending or an outcome result. Reverse that spending or withdraw that result first.');
   const {rows:[row]}=await session.query(
    `/*gr-document:archive*/ UPDATE grant_documents SET archived_at=$3::timestamptz,archived_by_identity_id=$4,archive_reason=$5,version=version+1
     WHERE tenant_id=$1 AND document_id=$2 AND version=$6 AND archived_at IS NULL RETURNING ${DOCUMENT_COLUMNS}`,[tenant,id,now(),actor,reason,expected]);
   if(!row)conflict('Document version conflict. Reload before retrying.');
   await appendEvent(session,{tenant,grantId,targetType:'document',targetId:id,action:'document.archived',actor,details:{reason,fromVersion:expected,toVersion:Number(row.version)}});
   return mapDocument(row);
  });
 }

 // ---- spending ------------------------------------------------------------------------------------

 async function netSpent(session,tenant,grantId){
  const {rows:[sum]}=await session.query(`/*gr-spend:total*/ SELECT COALESCE(SUM(amount_cents),0)::text AS net FROM grant_expenditures WHERE tenant_id=$1 AND grant_id=$2`,[tenant,grantId]);
  return safe(sum.net,'Spent total');
 }
 // Rows every role can read may only point at a staff-visible, unarchived document of the same grant.
 async function requireShareableDocument(session,tenant,grantId,documentId){
  if(documentId===null)return;
  const {rows:[row]}=await session.query('/*gr-document:attach*/ SELECT visibility,archived_at FROM grant_documents WHERE tenant_id=$1 AND grant_id=$2 AND document_id=$3 FOR SHARE',[tenant,grantId,documentId]);
  if(!row)notFound('Document was not found.');
  if(row.visibility!=='staff')fail('An admin-only document cannot be attached to a record that viewers can read.');
  if(row.archived_at)conflict('An archived document cannot be attached.');
 }
 async function insertExpenditure(session,tenant,row){
  const {rows:[saved]}=await session.query(
   `/*gr-spend:insert*/ INSERT INTO grant_expenditures(tenant_id,expenditure_id,grant_id,currency,amount_cents,spent_on,category,description,document_id,reverses_id,reason,actor_identity_id)
    VALUES($1,$2,$3,$4,$5,$6::date,$7,$8,$9,$10,$11,$12) RETURNING ${EXPENDITURE_COLUMNS}`,
   [tenant,row.expenditureId,row.grantId,row.currency,row.amountCents,row.spentOn,row.category,row.description,row.documentId,row.reversesId,row.reason,row.actor]);
  return mapExpenditure(saved);
 }

 async function recordExpenditure(input){
  const {tenant,actor}=actorOf(input),expenditureId=assertUuid(input.requestId,'Request ID'),grantId=assertUuid(input.grantId,'Grant ID'),fields=rules.normalizeExpenditureInput(input,today());
  return tenantPool.withTransaction(tenant,async session=>{
   await requireActiveMembership(session,tenant,actor);
   const grant=await lockGrant(session,tenant,grantId,'update');
   // The request ID is the entry's ID, so a retry after a lost answer finds what it recorded instead of spending the money twice.
   const {rows:[known]}=await session.query(`/*gr-spend:replay*/ SELECT ${EXPENDITURE_COLUMNS} FROM grant_expenditures WHERE tenant_id=$1 AND expenditure_id=$2`,[tenant,expenditureId]);
   if(known){
    const entry=mapExpenditure(known);
    if(entry.grantId!==grantId||entry.actorIdentityId!==actor||entry.reversesId||Object.keys(fields).some(key=>entry[key]!==fields[key]))conflict('This request was already used for a different spending entry.');
    return entry;
   }
   await requireShareableDocument(session,tenant,grantId,fields.documentId);
   rules.assertSpendingAllowed({grant,netCents:await netSpent(session,tenant,grantId),amountCents:fields.amountCents,spentOn:fields.spentOn});
   const saved=await insertExpenditure(session,tenant,{...fields,expenditureId,grantId,currency:grant.currency,reversesId:null,reason:null,actor});
   await appendEvent(session,{tenant,grantId,targetType:'expenditure',targetId:saved.expenditureId,action:'expenditure.recorded',actor,
    details:{amountCents:saved.amountCents,currency:saved.currency,spentOn:saved.spentOn,category:saved.category}});
   return saved;
  });
 }

 async function reverseExpenditure(input){
  const {tenant,actor}=actorOf(input,{admin:true}),requestId=assertUuid(input.requestId,'Request ID'),id=assertUuid(input.expenditureId,'Expenditure ID'),reason=requireReason(input.reason);
  return tenantPool.withTransaction(tenant,async session=>{
   await requireActiveMembership(session,tenant,actor);
   const {rows:[peek]}=await session.query('/*gr-spend:peek*/ SELECT grant_id FROM grant_expenditures WHERE tenant_id=$1 AND expenditure_id=$2',[tenant,id]);
   if(!peek)notFound('Spending entry was not found.');
   const grantId=peek.grant_id,grant=await lockGrant(session,tenant,grantId,'update');
   // As for recording: the request ID is the reversal's ID, so a retry answers with what it already did, whatever happened to the grant since.
   const {rows:[known]}=await session.query(`/*gr-spend:replay*/ SELECT ${EXPENDITURE_COLUMNS} FROM grant_expenditures WHERE tenant_id=$1 AND expenditure_id=$2`,[tenant,requestId]);
   if(known){
    const entry=mapExpenditure(known);
    if(entry.reversesId!==id||entry.reason!==reason||entry.actorIdentityId!==actor)conflict('This request was already used for a different spending entry.');
    return entry;
   }
   if(grant.stage!=='awarded'&&grant.stage!=='closed')conflict('Spending can only be reversed on an awarded or closed grant.');
   const {rows:[original]}=await session.query(`/*gr-spend:get*/ SELECT ${EXPENDITURE_COLUMNS} FROM grant_expenditures WHERE tenant_id=$1 AND expenditure_id=$2`,[tenant,id]);
   if(!original)notFound('Spending entry was not found.');
   if(original.reverses_id)conflict('A reversal cannot be reversed. Record the spending again instead.');
   const {rows:done}=await session.query('/*gr-spend:reversed*/ SELECT 1 AS one FROM grant_expenditures WHERE tenant_id=$1 AND reverses_id=$2',[tenant,id]);
   if(done.length)conflict('This spending entry is already reversed.');
   const entry=mapExpenditure(original);
   const saved=await insertExpenditure(session,tenant,{expenditureId:requestId,grantId,currency:entry.currency,amountCents:-entry.amountCents,spentOn:entry.spentOn,category:entry.category,description:entry.description,documentId:null,reversesId:id,reason,actor});
   await appendEvent(session,{tenant,grantId,targetType:'expenditure',targetId:saved.expenditureId,action:'expenditure.reversed',actor,
    details:{reversesId:id,amountCents:saved.amountCents,currency:saved.currency}});
   return saved;
  });
 }

 // ---- outcomes ------------------------------------------------------------------------------------

 // Every reader sees outcomes and accepted results. Only writers see results that are pending, rejected or withdrawn, and an
 // admin-only evidence document is reduced to "restricted" in SQL for everyone else.
 async function readOutcomes(session,tenant,grantId,{admin,pending}){
  const {rows:outcomes}=await session.query(
   `/*gr-outcome:for-grant*/ SELECT o.outcome_id,o.grant_id,o.version,o.action,o.name,o.measure,o.unit_kind,o.direction,trim_scale(o.baseline)::text AS baseline,trim_scale(o.target)::text AS target,o.target_date::text AS target_date,
     o.reason,o.actor_identity_id,o.at,trim_scale(total.value)::text AS value,CASE WHEN o.direction='at_least' THEN total.value>=o.target ELSE total.value<=o.target END AS met,total.result_count
    FROM grant_outcomes o JOIN grant_outcomes f ON f.tenant_id=$1 AND f.outcome_id=o.outcome_id AND f.version=1
    CROSS JOIN LATERAL (SELECT CASE WHEN o.unit_kind IN ('count','hours') THEN sum(r.value) ELSE (array_agg(r.value ORDER BY r.period_end DESC))[1] END AS value,count(*)::int AS result_count
      FROM grant_outcome_results r WHERE r.tenant_id=$1 AND r.grant_id=$2 AND r.outcome_id=o.outcome_id AND r.action='accept' AND ${LATEST_RESULT('r')}) total
    WHERE o.tenant_id=$1 AND o.grant_id=$2 AND NOT EXISTS(SELECT 1 FROM grant_outcomes n WHERE n.tenant_id=$1 AND n.outcome_id=o.outcome_id AND n.version>o.version)
    ORDER BY f.at,o.outcome_id`,[tenant,grantId]);
  const {rows:results}=await session.query(
   `/*gr-result:for-grant*/ SELECT r.result_id,r.outcome_id,r.version,r.action,r.outcome_version,trim_scale(m.target)::text AS target,r.period_start::text AS period_start,r.period_end::text AS period_end,
     trim_scale(r.value)::text AS value,r.method,CASE WHEN $3::boolean OR d.visibility='staff' THEN d.document_id END AS document_id,CASE WHEN $3::boolean OR d.visibility='staff' THEN d.title END AS document_title,
     r.reason,r.actor_identity_id,r.at,s.actor_identity_id AS submitted_by_identity_id,s.at AS submitted_at
    FROM grant_outcome_results r JOIN grant_outcome_results s ON s.tenant_id=$1 AND s.result_id=r.result_id AND s.version=1
     JOIN grant_outcomes m ON m.tenant_id=$1 AND m.outcome_id=r.outcome_id AND m.version=r.outcome_version
     JOIN grant_documents d ON d.tenant_id=$1 AND d.document_id=r.document_id
    WHERE r.tenant_id=$1 AND r.grant_id=$2 AND ($4::boolean OR r.action='accept') AND ${LATEST_RESULT('r')}
    ORDER BY r.period_start DESC,s.at DESC,r.result_id`,[tenant,grantId,admin,pending]);
  return outcomes.map(row=>({...mapOutcome(row),results:results.filter(result=>result.outcome_id===row.outcome_id).map(mapResult)}));
 }

 // Every change locks the grant first, answers a repeated request with the current outcome, then appends one version. `apply` returns the outcome ID.
 async function changeOutcome(input,{table,operation,ids,body={},admin=false},apply){
  const {tenant,actor,role,includeAdmin}=actorOf(input,{admin}),grantId=assertUuid(input.grantId,'Grant ID'),requestId=assertUuid(input.requestId,'Request ID');
  const requestSha=recordChecksum({operation,grantId,...ids,...body});
  return tenantPool.withTransaction(tenant,async session=>{
   await requireActiveMembership(session,tenant,actor);
   const grant=await lockGrant(session,tenant,grantId,'update');
   const {rows:[known]}=await session.query(`/*gr-outcome:replay*/ SELECT outcome_id,request_sha256,actor_identity_id FROM ${table} WHERE tenant_id=$1 AND request_id=$2`,[tenant,requestId]);
   if(known&&(known.request_sha256!==requestSha||known.actor_identity_id!==actor))conflict('This request was already used for a different change.');
   const outcomeId=known?known.outcome_id:await apply({session,tenant,actor,role,includeAdmin,grant,grantId,requestId,requestSha});
   return (await readOutcomes(session,tenant,grantId,{admin:includeAdmin,pending:true})).find(item=>item.outcomeId===outcomeId);
  });
 }
 async function appendOutcome({session,tenant,actor,grantId,requestId,requestSha},outcomeId,version,action,fields,reason){
  await session.query(
   `/*gr-outcome:insert*/ INSERT INTO grant_outcomes(tenant_id,outcome_id,version,grant_id,action,name,measure,unit_kind,direction,baseline,target,target_date,reason,actor_identity_id,request_id,request_sha256)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::numeric,$11::numeric,$12::date,$13,$14,$15,$16)`,
   [tenant,outcomeId,version,grantId,action,fields.name,fields.measure,fields.unitKind,fields.direction,fields.baseline,fields.target,fields.targetDate,reason,actor,requestId,requestSha]);
  await appendEvent(session,{tenant,grantId,targetType:'outcome',targetId:outcomeId,action:`outcome.${action}`,actor,details:{unitKind:fields.unitKind,direction:fields.direction,toVersion:version}});
  return outcomeId;
 }
 async function currentOutcome({session,tenant,grantId},outcomeId,expected){
  const {rows:[row]}=await session.query(
   `/*gr-outcome:current*/ SELECT version,action,name,measure,unit_kind,direction,trim_scale(baseline)::text AS baseline,trim_scale(target)::text AS target,target_date::text AS target_date
    FROM grant_outcomes WHERE tenant_id=$1 AND grant_id=$2 AND outcome_id=$3 ORDER BY version DESC LIMIT 1`,[tenant,grantId,outcomeId]);
  if(!row)notFound('Outcome was not found.');
  if(Number(row.version)!==expected)conflict('Outcome version conflict. Reload before retrying.');
  if(row.action==='retire')conflict('This outcome is retired.');
  return {name:row.name,measure:row.measure,unitKind:row.unit_kind,direction:row.direction,baseline:row.baseline??null,target:row.target,targetDate:row.target_date};
 }

 async function createOutcome(input){
  const fields=rules.normalizeOutcomeInput(input);
  return changeOutcome(input,{table:'grant_outcomes',operation:'define',ids:{},body:fields},async change=>{
   rules.assertOutcomeWorkAllowed(change.grant.stage);
   return appendOutcome(change,randomUUID(),1,'define',fields,null);
  });
 }
 async function reviseOutcome(input){
  const outcomeId=assertUuid(input.outcomeId,'Outcome ID'),expected=expectedVersion(input.expectedVersion),reason=requireReason(input.reason),fields=rules.normalizeOutcomeInput(input);
  return changeOutcome(input,{table:'grant_outcomes',operation:'revise',ids:{outcomeId},body:{expected,reason,...fields}},async change=>{
   rules.assertOutcomeWorkAllowed(change.grant.stage);
   const existing=await currentOutcome(change,outcomeId,expected);
   if(existing.unitKind!==fields.unitKind)fail('The unit cannot change after an outcome is defined. Retire it and define a new one.');
   return appendOutcome(change,outcomeId,expected+1,'revise',fields,reason);
  });
 }
 async function retireOutcome(input){
  const outcomeId=assertUuid(input.outcomeId,'Outcome ID'),expected=expectedVersion(input.expectedVersion),reason=requireReason(input.reason);
  return changeOutcome(input,{table:'grant_outcomes',operation:'retire',ids:{outcomeId},body:{expected,reason},admin:true},async change=>{
   rules.assertOutcomeWorkAllowed(change.grant.stage);
   return appendOutcome(change,outcomeId,expected+1,'retire',await currentOutcome(change,outcomeId,expected),reason);
  });
 }

 // Only a scanned upload has a grant_evidence_files row, so a registered link or object can never support a result.
 async function requireStoredEvidence({session,tenant,grantId,includeAdmin},documentId){
  const {rows:[row]}=await session.query(
   `/*gr-result:evidence*/ SELECT d.visibility,d.archived_at,EXISTS(SELECT 1 FROM grant_evidence_files f JOIN object_metadata o ON o.tenant_id=$1 AND o.object_id=f.object_id AND o.revision=f.object_revision
      WHERE f.tenant_id=$1 AND f.grant_id=$2 AND f.document_id=d.document_id AND f.object_id=d.object_id AND f.object_revision=d.object_revision AND f.sha256=d.sha256 AND o.sha256=d.sha256 AND o.state='active') AS stored
    FROM grant_documents d WHERE d.tenant_id=$1 AND d.grant_id=$2 AND d.document_id=$3 FOR SHARE OF d`,[tenant,grantId,documentId]);
  if(!row||(row.visibility!=='staff'&&!includeAdmin))notFound('Document was not found.');
  if(row.archived_at)conflict('An archived document cannot support a result.');
  if(!row.stored)fail('A result needs evidence that was uploaded to this grant and passed the file scan.');
 }
 async function appendResult({session,tenant,actor,grantId,requestId,requestSha},row,action,reason){
  await session.query(
   `/*gr-result:insert*/ INSERT INTO grant_outcome_results(tenant_id,result_id,version,grant_id,outcome_id,outcome_version,action,period_start,period_end,value,method,document_id,reason,actor_identity_id,request_id,request_sha256)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8::date,$9::date,$10::numeric,$11,$12,$13,$14,$15,$16)`,
   [tenant,row.resultId,row.version,grantId,row.outcomeId,row.outcomeVersion,action,row.periodStart,row.periodEnd,row.value,row.method,row.documentId,reason,actor,requestId,requestSha]);
  await appendEvent(session,{tenant,grantId,targetType:'result',targetId:row.resultId,action:`result.${action}`,actor,details:{outcomeVersion:row.outcomeVersion,toVersion:row.version}});
  return row.outcomeId;
 }
 const requireAwarded=grant=>{if(grant.stage!=='awarded')conflict('Outcome results can only be submitted or accepted on an awarded grant.');};

 async function submitResult(input){
  const outcomeId=assertUuid(input.outcomeId,'Outcome ID'),expected=expectedVersion(input.expectedVersion),fields=rules.normalizeResultInput(input,today());
  return changeOutcome(input,{table:'grant_outcome_results',operation:'submit',ids:{outcomeId},body:{expected,...fields}},async change=>{
   requireAwarded(change.grant);
   const outcome=await currentOutcome(change,outcomeId,expected);
   rules.assertOutcomeValue(fields.value,outcome.unitKind,'Result');
   const {rows:overlap}=await change.session.query(
    `/*gr-result:overlap*/ SELECT 1 AS one FROM grant_outcome_results r WHERE r.tenant_id=$1 AND r.outcome_id=$2 AND r.period_start<=$4::date AND r.period_end>=$3::date
      AND r.action IN ('submit','accept') AND ${LATEST_RESULT('r')} LIMIT 1`,[change.tenant,outcomeId,fields.periodStart,fields.periodEnd]);
   if(overlap.length)conflict('Another submitted or accepted result already covers part of this period.');
   await requireStoredEvidence(change,fields.documentId);
   return appendResult(change,{...fields,resultId:randomUUID(),version:1,outcomeId,outcomeVersion:expected},'submit',null);
  });
 }
 async function reviewResult(input,action){
  const resultId=assertUuid(input.resultId,'Result ID'),expected=expectedVersion(input.expectedVersion),reason=action==='accept'?null:requireReason(input.reason);
  return changeOutcome(input,{table:'grant_outcome_results',operation:action,ids:{resultId},body:{expected,reason},admin:action!=='withdraw'},async change=>{
   const {rows:[row]}=await change.session.query(
    `/*gr-result:current*/ SELECT r.version,r.action,r.outcome_id,r.outcome_version,r.period_start::text AS period_start,r.period_end::text AS period_end,r.value::text AS value,r.method,r.document_id,s.actor_identity_id AS submitted_by
     FROM grant_outcome_results r JOIN grant_outcome_results s ON s.tenant_id=$1 AND s.result_id=r.result_id AND s.version=1
     WHERE r.tenant_id=$1 AND r.grant_id=$2 AND r.result_id=$3 ORDER BY r.version DESC LIMIT 1`,[change.tenant,change.grantId,resultId]);
   if(!row)notFound('Result was not found.');
   if(action==='accept')requireAwarded(change.grant);
   if(Number(row.version)!==expected)conflict('Result version conflict. Reload before retrying.');
   if(action==='withdraw'){
    if(row.action==='submit'?row.submitted_by!==change.actor:row.action==='accept'&&!change.includeAdmin)
     denied(row.action==='submit'?'Only the person who submitted a pending result can withdraw it.':'Only an owner or admin can withdraw an accepted result.');
    if(!['submit','accept'].includes(row.action))conflict('This result is already closed.');
   }else{
    if(row.action!=='submit')conflict('This result is not waiting for review.');
    if(row.submitted_by===change.actor)denied('Another owner or admin must review a result you submitted.');
    if(action==='accept')await requireStoredEvidence(change,row.document_id);
   }
   return appendResult(change,{resultId,version:expected+1,outcomeId:row.outcome_id,outcomeVersion:Number(row.outcome_version),periodStart:row.period_start,periodEnd:row.period_end,value:row.value,method:row.method,documentId:row.document_id},action,reason);
  });
 }
 const acceptResult=input=>reviewResult(input,'accept'),rejectResult=input=>reviewResult(input,'reject'),withdrawResult=input=>reviewResult(input,'withdraw');

 // ---- gift links ----------------------------------------------------------------------------------

 async function linkTotals(session,tenant,grantId){
  const {rows:[sum]}=await session.query(
   `/*gr-link:totals*/ SELECT COALESCE(SUM(amount_cents_at_link),0)::text AS linked_cents,COUNT(*)::int AS active_links FROM grant_gift_links WHERE tenant_id=$1 AND grant_id=$2 AND unlinked_at IS NULL`,[tenant,grantId]);
  return {linkedCents:safe(sum.linked_cents,'Linked total'),activeLinks:Number(sum.active_links)};
 }

 async function createGiftLink(input){
  const {tenant,actor}=actorOf(input),grantId=assertUuid(input.grantId,'Grant ID'),gift=input.gift;
  if(!gift||typeof gift!=='object')fail('A gift is required.');
  const giftId=assertUuid(gift.giftId,'Gift ID'),linkId=assertUuid(input.linkId??randomUUID(),'Link ID');
  const expectedGrant=input.expectedGrantVersion===undefined?null:expectedVersion(input.expectedGrantVersion);
  return tenantPool.withTransaction(tenant,async session=>{
   await requireActiveMembership(session,tenant,actor);
   const grant=await lockGrant(session,tenant,grantId,'update',expectedGrant);
   const {linkedCents,activeLinks}=await linkTotals(session,tenant,grantId);
   rules.assertGiftLinkable({gift,grant,linkedCents,activeLinks,today:today()});
   const {rows:[row]}=await session.query(
    `/*gr-link:insert*/ INSERT INTO grant_gift_links(tenant_id,link_id,grant_id,currency,gift_id,amount_cents_at_link,gift_date_at_link,linked_by_identity_id,linked_at)
     VALUES($1,$2,$3,$4,$5,$6,$7::date,$8,$9::timestamptz) RETURNING ${LINK_COLUMNS}`,[tenant,linkId,grantId,grant.currency,giftId,gift.amountCents,gift.giftDate,actor,now()]);
   await appendEvent(session,{tenant,grantId,targetType:'gift_link',targetId:linkId,action:'gift_link.created',actor,
    details:{giftId,partyId:gift.partyId,amountCents:gift.amountCents,currency:grant.currency,giftDate:gift.giftDate,linkedCentsBefore:linkedCents}});
   return mapLink(row);
  });
 }

 async function unlinkGift(input){
  const {tenant,actor}=actorOf(input),id=assertUuid(input.linkId,'Link ID'),expected=expectedVersion(input.expectedVersion),reason=requireReason(input.reason);
  return tenantPool.withTransaction(tenant,async session=>{
   await requireActiveMembership(session,tenant,actor);
   const {rows:[peek]}=await session.query('/*gr-link:peek*/ SELECT grant_id FROM grant_gift_links WHERE tenant_id=$1 AND link_id=$2',[tenant,id]);
   if(!peek)notFound('Gift link was not found.');
   const grantId=peek.grant_id;
   await lockGrant(session,tenant,grantId,'share');
   const {rows:[locked]}=await session.query(`/*gr-link:lock*/ SELECT ${LINK_COLUMNS} FROM grant_gift_links WHERE tenant_id=$1 AND link_id=$2 FOR UPDATE`,[tenant,id]);
   if(!locked)notFound('Gift link was not found.');
   if(Number(locked.version)!==expected)conflict('Gift link version conflict. Reload before retrying.');
   if(locked.unlinked_at)conflict('This gift is already unlinked.');
   const {rows:[row]}=await session.query(
    `/*gr-link:unlink*/ UPDATE grant_gift_links SET unlinked_at=$3::timestamptz,unlinked_by_identity_id=$4,unlink_reason=$5,version=version+1
     WHERE tenant_id=$1 AND link_id=$2 AND version=$6 AND unlinked_at IS NULL RETURNING ${LINK_COLUMNS}`,[tenant,id,now(),actor,reason,expected]);
   if(!row)conflict('Gift link version conflict. Reload before retrying.');
   await appendEvent(session,{tenant,grantId,targetType:'gift_link',targetId:id,action:'gift_link.unlinked',actor,
    details:{reason,giftId:locked.gift_id,amountCents:safe(locked.amount_cents_at_link,'Linked amount'),fromVersion:expected,toVersion:Number(row.version)}});
   return mapLink(row);
  });
 }

 async function giftHasActiveGrantLink(tenantId,giftIdValue){
  const tenant=assertUuid(tenantId,'Tenant ID'),giftId=assertUuid(giftIdValue,'Gift ID');
  const {rows}=await tenantPool.withTenantSession(tenant,session=>session.query('/*gr-link:gift-active*/ SELECT 1 AS ok FROM grant_gift_links WHERE tenant_id=$1 AND gift_id=$2 AND unlinked_at IS NULL LIMIT 1',[tenant,giftId]));
  return rows.length>0;
 }

 // A single statement observes award changes and active links together, without
 // holding a transaction open during cross-module fundraising reads.
 async function getReconciliationState(tenantId,grantIdValue){
  const tenant=assertUuid(tenantId,'Tenant ID'),grantId=assertUuid(grantIdValue,'Grant ID');
  return tenantPool.withTenantSession(tenant,async session=>{
   const {rows:[row]}=await session.query(`/*gr-link:state*/ SELECT g.version,
     ARRAY(SELECT l.link_id::text FROM grant_gift_links l
       WHERE l.tenant_id=g.tenant_id AND l.grant_id=g.grant_id AND l.unlinked_at IS NULL) AS link_ids
     FROM grant_applications g WHERE g.tenant_id=$1 AND g.grant_id=$2`,[tenant,grantId]);
   return row?{version:Number(row.version),linkIds:row.link_ids}:null;
  });
 }

 async function listActiveGiftLinks(tenantId,grantIdValue){
  const tenant=assertUuid(tenantId,'Tenant ID'),grantId=assertUuid(grantIdValue,'Grant ID');
  return tenantPool.withTenantSession(tenant,async session=>{
   const {rows}=await session.query(`/*gr-link:active*/ SELECT ${LINK_COLUMNS} FROM grant_gift_links WHERE tenant_id=$1 AND grant_id=$2 AND unlinked_at IS NULL ORDER BY linked_at,link_id`,[tenant,grantId]);
   return rows.map(mapLink);
  });
 }

 return Object.freeze({listGrants,getGrantDetail,createGrant,updateGrant,transitionStage,amendAward,createMilestone,updateMilestone,completeMilestone,reopenMilestone,listMilestones,getMilestone,getMilestoneForJob,
  createDocument,archiveDocument,createGiftLink,unlinkGift,listActiveGiftLinks,getReconciliationState,giftHasActiveGrantLink,
  recordExpenditure,reverseExpenditure,createOutcome,reviseOutcome,retireOutcome,submitResult,acceptResult,rejectResult,withdrawResult});
}
