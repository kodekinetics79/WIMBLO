import {STALE_RECORD} from '../../shared/staleRecord.js';
import {inGroup,requireUnmerged,resolveParty} from './partyGroup.js';
import {isSalesCurrency} from '../../shared/salesMoney.js';
import {updatePipelineSettings} from './salesPipelineSettings.js';
import {createHash,randomUUID} from 'node:crypto';
import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
import {madeWithKey} from './auditContext.js';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// Internal only. HTTP task inputs cannot supply a transaction callback or choose a creation event ID.
export const WORKER_TASK_GUARD=Symbol('workerTaskGuard');
const PARTY_TYPES=new Set(['person','organization']);
const PARTY_STATUSES=new Set(['active','inactive']);
const CONTACT_TYPES=new Set(['email','phone','address','website']);
const RELATIONSHIP_TYPES=new Set(['employee','owner','member','parent','partner','other']);
const RELATIONSHIP_STATUSES=new Set(['active','ended','merged']);
const STAGE_KINDS=new Set(['open','won','lost']);
const LEAD_STATUSES=new Set(['new','working','qualified','converted','disqualified']);
const LEAD_STATUS_TARGETS=new Set(['working','qualified','disqualified']);
const LEAD_TRANSITIONS={
  new:['working','qualified','disqualified'],
  working:['qualified','disqualified'],
  qualified:['working','disqualified'],
  disqualified:['working'],
  converted:[]
};
const OPPORTUNITY_STATUSES=new Set(['open','won','lost']);
const ACTIVITY_TYPES=new Set(['call','meeting','email','message','other']);
const TASK_STATUSES=new Set(['open','in_progress','completed','cancelled']);

const fail=(message)=>persistenceFail(PERSISTENCE_CODES.INVALID,message);
const uuid=(value,label)=>{
  if(typeof value!=='string'||!UUID.test(value))fail(`${label} must be a UUID.`);
  return value.toLowerCase();
};
const optionalUuid=(value,label)=>value===undefined||value===null?null:uuid(value,label);
const text=(value,label,max)=>{
  const out=typeof value==='string'?value.trim():'';
  if(!out||out.length>max)fail(`${label} must contain between 1 and ${max} characters.`);
  return out;
};
const optionalText=(value,label,max)=>{
  const out=value===undefined||value===null?null:typeof value==='string'?value.trim():'';
  if(out!==null&&(out===''||out.length>max))fail(`${label} must be empty or contain at most ${max} characters.`);
  return out;
};
const oneOf=(value,allowed,label)=>{if(!allowed.has(value))fail(`${label} is invalid.`);return value;};
const date=(value,label)=>{
  if(typeof value!=='string'||value.startsWith('0000')||!/^\d{4}-\d{2}-\d{2}$/.test(value)||Number.isNaN(Date.parse(value))||new Date(value).toISOString().slice(0,10)!==value)fail(`${label} must be an ISO calendar date.`);
  return value;
};
const optionalDate=(value,label)=>value===undefined||value===null?null:date(value,label);
const version=(value)=>{if(!Number.isSafeInteger(value)||value<1)fail('Expected version must be a positive integer.');return value;};
const count=(value,label,max)=>{if(!Number.isSafeInteger(value)||value<1||value>max)fail(`${label} must be between 1 and ${max}.`);return value;};
const safeOffset=(value)=>{if(!Number.isSafeInteger(value)||value<0)fail('Offset must be zero or a positive integer.');return value;};
const timestamp=()=>new Date().toISOString();
const instant=(value,label)=>{const parsed=new Date(value);if(Number.isNaN(parsed.getTime()))fail(`${label} must be a valid timestamp.`);return parsed.toISOString();};
const salesHash=values=>createHash('sha256').update(JSON.stringify(values)).digest('hex');
const replayed=result=>Object.defineProperty(result,'created',{value:false});
const salesConflict=()=>persistenceFail(PERSISTENCE_CODES.CONFLICT,'The Sales record changed or that ID is already in use.');
const currency=(value,scale)=>{
  const out=typeof value==='string'?value.trim().toUpperCase():'';
  if(!isSalesCurrency(out,scale))fail('Sales currency and minor units do not match.');
  return out;
};
// Legacy rows have no marker. Never infer the scale of a stored amount from
// a newly supported currency or from a caller-provided marker.
const reviewedCurrency=(row,scale)=>{
  const code=currency(row.currency,row.currency_scale);
  if((row.currency_scale??2)!==(scale??2))fail('Review the current currency scale before saving.');
  return code;
};
const storedScale=row=>row.currency_scale===0||row.currency_scale===3?{currencyScale:row.currency_scale}:{};
const cents=(value,label)=>{
  if(!Number.isSafeInteger(value)||value<0||value>Number.MAX_SAFE_INTEGER)fail(`${label} must be exact non-negative safe integer minor units.`);
  return value;
};
const probability=value=>{
  if(!Number.isSafeInteger(value)||value<0||value>100)fail('Probability must be between 0 and 100.');
  return value;
};

const CONTACT_ACTIONS=new Set(['correct','make_primary','retire','restore']);
const CONTACT_WORDS={email:'email',phone:'phone number',address:'address',website:'website'};
// What a correction may change on each kind of party: column and parser. Never the party type.
const required=(label,max)=>value=>text(value,label,max),optional=(label,max)=>value=>optionalText(value,label,max);
const DETAIL_FIELDS={
  person:{firstName:['first_name',required('First name',120)],middleName:['middle_name',optional('Middle name',120)],lastName:['last_name',required('Last name',160)],
    preferredName:['preferred_name',optional('Preferred name',160)],birthDate:['birth_date',value=>optionalDate(value,'Birth date')],
    deceased:['is_deceased',value=>{if(typeof value!=='boolean')fail('Deceased must be yes or no.');return value;}]},
  organization:{legalName:['legal_name',required('Legal name',240)],domain:['domain',optional('Domain',253)],industry:['industry',optional('Industry',120)]}
};

export const normalizeContact=(type,value)=>{
  const raw=text(value,'Contact value',500);
  if(type==='email')return raw.toLowerCase();
  if(type==='phone')return raw.replace(/[^\d+]/g,'').toLowerCase();
  if(type==='website')return raw.replace(/^https?:\/\//i,'').replace(/\/$/,'').toLowerCase();
  return raw.replace(/\s+/g,' ').toLowerCase();
};

const mapPerson=row=>row?{
  firstName:row.first_name,
  middleName:row.middle_name??null,
  lastName:row.last_name,
  preferredName:row.preferred_name??null,
  birthDate:row.birth_date??null,
  isDeceased:row.is_deceased===true
}:null;
const mapOrganization=row=>row?{
  legalName:row.legal_name,
  domain:row.domain??null,
  industry:row.industry??null,
  employeeCount:row.employee_count===null?null:Number(row.employee_count),
  foundedOn:row.founded_on??null
}:null;
const mapParty=(row,subtype)=>{
  if(!row)return null;
  const mapped={
    tenantId:row.tenant_id,
    partyId:row.party_id,
    partyType:row.party_type,
    displayName:row.display_name,
    status:row.status,
    ...(row.import_retired_at?{importRetiredAt:row.import_retired_at}:{}),
    version:Number(row.version),
    createdAt:row.created_at,
    updatedAt:row.updated_at
  };
  if(row.party_type==='person')mapped.person=mapPerson(subtype??row);
  else if(row.party_type==='organization')mapped.organization=mapOrganization(subtype??row);
  else persistenceFail(PERSISTENCE_CODES.INVALID,'Party type is invalid.');
  return mapped;
};
const mapContact=row=>row?{
  tenantId:row.tenant_id,
  contactId:row.contact_id,
  partyId:row.party_id,
  type:row.type,
  normalizedValue:row.normalized_value,
  displayValue:row.display_value,
  status:row.status,
  ...(row.import_retired_at?{importRetiredAt:row.import_retired_at}:{}),
  isPrimary:row.is_primary===true,
  verifiedAt:row.verified_at??null,
  version:Number(row.version),
  createdAt:row.created_at,
  updatedAt:row.updated_at
}:null;
const mapRelationship=row=>row?{
  tenantId:row.tenant_id,
  relationshipId:row.relationship_id,
  fromPartyId:row.from_party_id,
  toPartyId:row.to_party_id,
  type:row.type,
  status:row.status,
  ...(row.import_retired_at?{importRetiredAt:row.import_retired_at}:{}),
  effectiveFrom:row.effective_from,
  effectiveTo:row.effective_to??null,
  version:Number(row.version),
  createdAt:row.created_at,
  updatedAt:row.updated_at
}:null;
const mapPipeline=row=>row?{
  tenantId:row.tenant_id,
  pipelineId:row.pipeline_id,
  name:row.name,
  isDefault:row.is_default===true,
  status:row.status,
  version:Number(row.version),
  createdAt:row.created_at,
  updatedAt:row.updated_at
}:null;
const mapStage=row=>row?{
  tenantId:row.tenant_id,
  stageId:row.stage_id,
  pipelineId:row.pipeline_id,
  name:row.name,
  kind:row.kind,
  position:Number(row.position),
  probability:Number(row.probability),
  version:Number(row.version),
  createdAt:row.created_at,
  updatedAt:row.updated_at
}:null;
const mapLead=row=>row?{
  tenantId:row.tenant_id,
  leadId:row.lead_id,
  ...(row.party_snapshot??{}),
  partyId:row.party_id,
  pipelineId:row.pipeline_id,
  stageId:row.stage_id,
  source:row.source,
  status:row.status,
  ownerIdentityId:row.owner_identity_id??null,
  expectedValueCents:Number(row.expected_value_cents),
  currency:row.currency,...storedScale(row),
  probability:Number(row.probability),
  expectedCloseDate:row.close_day??row.expected_close_date,
  ownerVersion:Number(row.owner_version??1),
  convertedOpportunityId:row.converted_opportunity_id??null,
  version:Number(row.version),
  createdAt:row.created_at,
  updatedAt:row.updated_at
}:null;
const mapOpportunity=row=>row?{
  tenantId:row.tenant_id,
  opportunityId:row.opportunity_id,
  partyId:row.party_id,
  pipelineId:row.pipeline_id,
  stageId:row.stage_id,
  leadId:row.lead_id??null,
  name:row.name,
  amountCents:Number(row.amount_cents),
  currency:row.currency,...storedScale(row),
  probability:Number(row.probability),
  expectedCloseDate:row.close_day??row.expected_close_date,
  ownerVersion:Number(row.owner_version??1),
  status:row.status,
  ownerIdentityId:row.owner_identity_id??null,
  version:Number(row.version),
  createdAt:row.created_at,
  updatedAt:row.updated_at
}:null;
const mapSubject=row=>row?{tenantId:row.tenant_id,subjectId:row.subject_id,subjectType:row.subject_type,ownerIdentityId:row.owner_identity_id??null,version:Number(row.version),createdAt:row.created_at,updatedAt:row.updated_at}:null;
// Send the assignment rule with saved task details without exposing event or attendee IDs.
const writerOwnerRule=`(EXISTS(SELECT 1 FROM event_follow_ups f
 WHERE f.tenant_id=crm_tasks.tenant_id AND f.task_id=crm_tasks.task_id)
 OR EXISTS(SELECT 1 FROM service_case_tasks link
  WHERE link.tenant_id=crm_tasks.tenant_id AND link.task_id=crm_tasks.task_id)) AS requires_writer_owner`;
const mapTask=row=>row?{...(row.requires_writer_owner?{requiresWriterOwner:true}:{}),tenantId:row.tenant_id,taskId:row.task_id,subjectId:row.subject_id,title:row.title,details:row.details??null,status:row.status,ownerIdentityId:row.owner_identity_id,dueAt:row.due_at??null,reminderAt:row.reminder_at??null,completedAt:row.completed_at??null,version:Number(row.version),createdAt:row.created_at,updatedAt:row.updated_at}:null;
const mapTaskSummary=row=>row?{tenantId:row.tenant_id,taskId:row.task_id,subjectId:row.subject_id,title:row.title,status:row.status,ownerIdentityId:row.owner_identity_id,dueAt:row.due_at??null,reminderAt:row.reminder_at??null,completedAt:row.completed_at??null,version:Number(row.version),createdAt:row.created_at,updatedAt:row.updated_at}:null;
const mapNote=row=>row?{tenantId:row.tenant_id,noteId:row.note_id,subjectId:row.subject_id,title:row.title,currentRevision:Number(row.current_revision),version:Number(row.version),createdAt:row.created_at,updatedAt:row.updated_at}:null;
const mapNoteDetail=row=>row?{...mapNote(row),body:row.body,revisionOccurredAt:row.revision_occurred_at}:null;
const mapAttachment=row=>row?{tenantId:row.tenant_id,linkId:row.link_id,subjectId:row.subject_id,objectId:row.object_id,objectRevision:Number(row.object_revision),fileName:row.file_name,contentType:row.content_type,sizeBytes:Number(row.size_bytes),actorIdentityId:row.actor_identity_id,occurredAt:row.occurred_at,accessPolicy:{scope:'tenant-metadata-reference',grantsByteAccess:false}}:null;

export function createCrmRepository({tenantPool,jobRepository=null,auditService=null,clock=timestamp}={}){
  if(!tenantPool||typeof tenantPool.withTenantSession!=='function'||typeof tenantPool.withTransaction!=='function')persistenceFail(PERSISTENCE_CODES.INVALID,'A tenant PostgreSQL pool is required.');
  if(typeof clock!=='function')persistenceFail(PERSISTENCE_CODES.INVALID,'A clock function is required.');
  const now=()=>new Date(clock()).toISOString();

  async function registerSubject(session,{tenantId,subjectId,subjectType,ownerIdentityId=null}){
    const column=subjectType==='party'?'party_id':subjectType==='lead'?'lead_id':'opportunity_id';
    const inserted=await session.query(
      `/*subject:register*/ INSERT INTO crm_subjects(tenant_id,subject_id,subject_type,${column},owner_identity_id,created_at,updated_at)
       VALUES($1,$2,$3,$2,$4,$5::timestamptz,$5::timestamptz) ON CONFLICT (tenant_id,subject_id) DO NOTHING
       RETURNING tenant_id,subject_id,subject_type,party_id,lead_id,opportunity_id`,
      [tenantId,subjectId,subjectType,ownerIdentityId,now()]
    );
    if(inserted.rowCount)return;
    const {rows:[existing]}=await session.query(
      `/*subject:registered*/ SELECT tenant_id,subject_id,subject_type,party_id,lead_id,opportunity_id
       FROM crm_subjects WHERE tenant_id=$1 AND subject_id=$2 FOR SHARE`,
      [tenantId,subjectId]
    );
    if(!existing||existing.subject_type!==subjectType||existing[column]!==subjectId)persistenceFail(PERSISTENCE_CODES.CONFLICT,'CRM subject identity collision.');
  }

  async function getSubjectWithSession(session,tenant,subjectId,{lock=false}={}){
    const {rows:[row]}=await session.query(
      `/*subject:${lock?'lock':'get'}*/ SELECT tenant_id,subject_id,subject_type,owner_identity_id,version,created_at,updated_at
       FROM crm_subjects WHERE tenant_id=$1 AND subject_id=$2${lock?' FOR UPDATE':''}`,
      [tenant,subjectId]
    );
    if(!row)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'CRM subject was not found.');
    return row;
  }

  async function getSubject(tenantId,subjectId){
    const tenant=uuid(tenantId,'Tenant ID'),subject=uuid(subjectId,'Subject ID');
    return tenantPool.withTenantSession(tenant,async session=>mapSubject(await getSubjectWithSession(session,tenant,subject)));
  }

  async function requireActiveMembership(session,tenant,identity,{actor=true}={}){
    if(actor&&auditService)await auditService.assertActor(session,tenant,identity);
    const {rows:[row]}=await session.query(
      `/*membership:active*/ SELECT wimblo_platform.active_membership($1,$2) AS active`,
      [tenant,identity]
    );
    if(!row?.active)persistenceFail(PERSISTENCE_CODES.ISOLATION,'Active tenant membership is required.',{reason:'inactive_membership'});
  }

  async function appendEvent(session,{tenantId,eventId=randomUUID(),targetType,targetId,action,actorIdentityId=null,details={}}){
    await session.query(
      `/*party-event:insert*/ INSERT INTO party_events(tenant_id,event_id,target_type,target_id,action,actor_identity_id,details,at)
       VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::timestamptz)`,
      [tenantId,eventId,targetType,targetId,action,actorIdentityId,JSON.stringify(madeWithKey(details)),now()]
    );
  }

  function personWork(input){
    const tenant=uuid(input.tenantId,'Tenant ID'),partyId=uuid(input.partyId??randomUUID(),'Party ID');
    const displayName=text(input.displayName,'Display name',200),firstName=text(input.firstName,'First name',120),lastName=text(input.lastName,'Last name',160);
    const status=input.status===undefined?'active':oneOf(input.status,PARTY_STATUSES,'Party status'),actor=uuid(input.actorIdentityId,'Actor identity ID');
    return {tenant,run:async session=>{
      await requireActiveMembership(session,tenant,actor);
      const {rows:[party]}=await session.query(
        `/*party:insert*/ INSERT INTO parties(tenant_id,party_id,party_type,display_name,status,created_at,updated_at)
         VALUES($1,$2,'person',$3,$4,$5::timestamptz,$5::timestamptz)
         RETURNING tenant_id,party_id,party_type,display_name,status,version,created_at,updated_at`,
        [tenant,partyId,displayName,status,now()]
      );
      const {rows:[person]}=await session.query(
        `/*person:insert*/ INSERT INTO people(tenant_id,party_id,first_name,middle_name,last_name,preferred_name,birth_date,is_deceased)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8)
         RETURNING tenant_id,party_id,first_name,middle_name,last_name,preferred_name,birth_date::text AS birth_date,is_deceased`,
        [tenant,partyId,firstName,optionalText(input.middleName,'Middle name',120),lastName,optionalText(input.preferredName,'Preferred name',160),optionalDate(input.birthDate,'Birth date'),input.isDeceased===true]
      );
      await registerSubject(session,{tenantId:tenant,subjectId:partyId,subjectType:'party'});
      await appendEvent(session,{tenantId:tenant,targetType:'party',targetId:partyId,action:'party.created',actorIdentityId:actor,details:{partyType:'person',displayName}});
      return {...mapParty(party),person:mapPerson(person)};
    }};
  }
  // The `In` forms write inside a transaction the caller already holds, so one decision can make a record and use it.
  const createPerson=async input=>{const work=personWork(input);return tenantPool.withTransaction(work.tenant,work.run);};
  const createPersonIn=(session,input)=>personWork(input).run(session);

  async function createOrganization(input){
    const tenant=uuid(input.tenantId,'Tenant ID'),partyId=uuid(input.partyId??randomUUID(),'Party ID');
    const displayName=text(input.displayName,'Display name',200),legalName=text(input.legalName,'Legal name',240);
    const domain=optionalText(input.domain,'Domain',253),industry=optionalText(input.industry,'Industry',120);
    const status=input.status===undefined?'active':oneOf(input.status,PARTY_STATUSES,'Party status');
    if(input.employeeCount!==undefined&&input.employeeCount!==null&&(!Number.isSafeInteger(input.employeeCount)||input.employeeCount<0))fail('Employee count must be a non-negative integer.');
    const actor=uuid(input.actorIdentityId,'Actor identity ID');
    return tenantPool.withTransaction(tenant,async session=>{
      await requireActiveMembership(session,tenant,actor);
      const {rows:[party]}=await session.query(
        `/*party:insert*/ INSERT INTO parties(tenant_id,party_id,party_type,display_name,status,created_at,updated_at)
         VALUES($1,$2,'organization',$3,$4,$5::timestamptz,$5::timestamptz)
         RETURNING tenant_id,party_id,party_type,display_name,status,version,created_at,updated_at`,
        [tenant,partyId,displayName,status,now()]
      );
      const {rows:[organization]}=await session.query(
        `/*organization:insert*/ INSERT INTO organizations(tenant_id,party_id,legal_name,domain,industry,employee_count,founded_on)
         VALUES($1,$2,$3,$4,$5,$6,$7)
         RETURNING tenant_id,party_id,legal_name,domain,industry,employee_count,founded_on`,
        [tenant,partyId,legalName,domain,industry,input.employeeCount??null,optionalDate(input.foundedOn,'Founded on')]
      );
      await registerSubject(session,{tenantId:tenant,subjectId:partyId,subjectType:'party'});
      await appendEvent(session,{tenantId:tenant,targetType:'party',targetId:partyId,action:'party.created',actorIdentityId:actor,details:{partyType:'organization',displayName}});
      return {...mapParty(party),organization:mapOrganization(organization)};
    });
  }

  async function getParty(tenantId,partyId){
    const tenant=uuid(tenantId,'Tenant ID'),id=uuid(partyId,'Party ID');
    const {rows:[row]}=await tenantPool.withTenantSession(tenant,session=>session.query(
      `/*party:get*/ SELECT p.*,pe.first_name,pe.middle_name,pe.last_name,pe.preferred_name,pe.birth_date::text AS birth_date,pe.is_deceased,
         o.legal_name,o.domain,o.industry,o.employee_count,o.founded_on
       FROM parties p
       LEFT JOIN people pe ON pe.tenant_id=p.tenant_id AND pe.party_id=p.party_id
       LEFT JOIN organizations o ON o.tenant_id=p.tenant_id AND o.party_id=p.party_id
       WHERE p.tenant_id=$1 AND p.party_id=$2`,
      [tenant,id]
    ));
    if(!row)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Party was not found.');
    return mapParty(row);
  }

  async function listParties(tenantId,{type=null,search=null,limit=50,offset=0,excludeMerged=false}={}){
    const tenant=uuid(tenantId,'Tenant ID'),take=count(limit,'Limit',100),skip=safeOffset(offset);
    if(type!==null)oneOf(type,PARTY_TYPES,'Party type');
    if(search!==null&&search!==undefined)text(search,'Search',100);
    if(typeof excludeMerged!=='boolean')fail('Exclude merged must be true or false.');
    const values=[tenant,type,typeof search==='string'?search.replace(/[\\%_]/g,'\\$&'):search,take,skip];
    const {rows}=await tenantPool.withTenantSession(tenant,session=>session.query(
      `/*party:list*/ SELECT p.*,pe.first_name,pe.middle_name,pe.last_name,pe.preferred_name,pe.birth_date::text AS birth_date,pe.is_deceased,
         o.legal_name,o.domain,o.industry,o.employee_count,o.founded_on
       FROM parties p
       LEFT JOIN people pe ON pe.tenant_id=p.tenant_id AND pe.party_id=p.party_id
       LEFT JOIN organizations o ON o.tenant_id=p.tenant_id AND o.party_id=p.party_id
       WHERE p.tenant_id=$1 AND ($2::text IS NULL OR p.party_type=$2) AND ($3::text IS NULL OR p.display_name ILIKE '%' || $3 || '%' ESCAPE '\\')${excludeMerged?" AND p.status<>'merged'":''}
       ORDER BY p.display_name,p.party_id
       LIMIT $4 OFFSET $5`,
      values
    ));
    return rows.map(row=>mapParty(row));
  }

  async function updateParty(input){
    const tenant=uuid(input.tenantId,'Tenant ID'),partyId=uuid(input.partyId,'Party ID'),expected=version(input.expectedVersion);
    if(input.displayName===undefined&&input.status===undefined)fail('Party update requires display name or status.');
    const displayName=input.displayName===undefined?null:text(input.displayName,'Display name',200);
    const status=input.status===undefined?null:oneOf(input.status,PARTY_STATUSES,'Party status'),actor=uuid(input.actorIdentityId,'Actor identity ID');
    return tenantPool.withTransaction(tenant,async session=>{
      await requireActiveMembership(session,tenant,actor);
      const {rows:[row]}=await session.query(
        `/*party:update*/ UPDATE parties SET display_name=COALESCE($3,display_name),status=COALESCE($4,status),version=version+1,updated_at=$5::timestamptz
         WHERE tenant_id=$1 AND party_id=$2 AND version=$6 AND status<>'merged' AND import_retired_at IS NULL
         RETURNING tenant_id,party_id,party_type,display_name,status,version,created_at,updated_at`,
        [tenant,partyId,displayName,status,now(),expected]
      );
      if(!row){await requireUnmerged(session,tenant,partyId);persistenceFail(PERSISTENCE_CODES.CONFLICT,'Party version conflict. Reload before retrying.');}
      await appendEvent(session,{tenantId:tenant,targetType:'party',targetId:partyId,action:'party.updated',actorIdentityId:actor,details:{displayName,status}});
      return mapParty(row);
    });
  }

  function contactWork(input){
    const tenant=uuid(input.tenantId,'Tenant ID'),contactId=uuid(input.contactId??randomUUID(),'Contact ID'),partyId=uuid(input.partyId,'Party ID');
    const type=oneOf(input.type,CONTACT_TYPES,'Contact type'),normalized=normalizeContact(type,input.value),display=input.displayValue===undefined?text(input.value,'Contact value',500):text(input.displayValue,'Display value',500);
    const actor=uuid(input.actorIdentityId,'Actor identity ID');
    return {tenant,run:async session=>{
      await requireActiveMembership(session,tenant,actor);
      await requireUnmerged(session,tenant,partyId);
      if(input.isPrimary===true){
        const {rows:demoted=[]}=await session.query(
          `/*contact:demote-primary*/ UPDATE contact_points SET is_primary=false,version=version+1,updated_at=$4::timestamptz
           WHERE tenant_id=$1 AND party_id=$2 AND type=$3 AND is_primary AND status='active' RETURNING contact_id`,
          [tenant,partyId,type,now()]
        );
        // The demotion changes business data, so it gets a history event like every other contact change.
        for(const old of demoted)await appendEvent(session,{tenantId:tenant,targetType:'contact',targetId:old.contact_id,action:'contact.updated',actorIdentityId:actor,details:{type,isPrimary:false,replacedBy:contactId}});
      }
      const {rows:[row]}=await session.query(
        `/*contact:insert*/ INSERT INTO contact_points(tenant_id,contact_id,party_id,type,normalized_value,display_value,is_primary,verified_at,created_at,updated_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8::timestamptz,$9::timestamptz,$9::timestamptz)
         RETURNING tenant_id,contact_id,party_id,type,normalized_value,display_value,status,is_primary,verified_at,version,created_at,updated_at`,
        [tenant,contactId,partyId,type,normalized,display,input.isPrimary===true,input.verifiedAt===undefined||input.verifiedAt===null?null:new Date(input.verifiedAt).toISOString(),now()]
      );
      await appendEvent(session,{tenantId:tenant,targetType:'contact',targetId:contactId,action:'contact.created',actorIdentityId:actor,details:{type,normalizedValue:normalized}});
      return mapContact(row);
    }};
  }
  const createContact=async input=>{const work=contactWork(input);return tenantPool.withTransaction(work.tenant,work.run);};
  const createContactIn=(session,input)=>contactWork(input).run(session);

  async function listContacts(tenantId,{partyId=null,limit=50,offset=0}={}){
    const tenant=uuid(tenantId,'Tenant ID'),take=count(limit,'Limit',100),skip=safeOffset(offset),party=partyId===null?null:uuid(partyId,'Party ID');
    const {rows}=await tenantPool.withTenantSession(tenant,session=>session.query(
      `/*contact:list*/ SELECT tenant_id,contact_id,party_id,type,normalized_value,display_value,status,is_primary,verified_at,version,created_at,updated_at,import_retired_at
       FROM contact_points WHERE tenant_id=$1 AND ($2::uuid IS NULL OR party_id=$2)
       ORDER BY is_primary DESC,type,contact_id LIMIT $3 OFFSET $4`,
      [tenant,party,take,skip]
    ));
    return rows.map(mapContact);
  }

  async function createRelationship(input){
    const tenant=uuid(input.tenantId,'Tenant ID'),relationshipId=uuid(input.relationshipId??randomUUID(),'Relationship ID');
    const fromPartyId=uuid(input.fromPartyId,'From party ID'),toPartyId=uuid(input.toPartyId,'To party ID');
    if(fromPartyId===toPartyId)persistenceFail(PERSISTENCE_CODES.INVALID,'A relationship cannot link the same party.');
    const type=oneOf(input.type,RELATIONSHIP_TYPES,'Relationship type'),effectiveFrom=date(input.effectiveFrom,'Effective from');
    const status=input.status===undefined?'active':oneOf(input.status,RELATIONSHIP_STATUSES,'Relationship status'),effectiveTo=optionalDate(input.effectiveTo,'Effective to'),actor=uuid(input.actorIdentityId,'Actor identity ID');
    if(status==='merged')fail('A new relationship cannot claim a merge.');
    if(status==='ended'&&!effectiveTo||effectiveTo&&effectiveTo<effectiveFrom)fail('Relationship end date must be on or after its start date.');
    return tenantPool.withTransaction(tenant,async session=>{
      await requireActiveMembership(session,tenant,actor);
      const {rows:[row]}=await session.query(
        `/*relationship:insert*/ INSERT INTO relationships(tenant_id,relationship_id,from_party_id,to_party_id,type,status,effective_from,effective_to,created_at,updated_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz,$9::timestamptz)
         RETURNING tenant_id,relationship_id,from_party_id,to_party_id,type,status,effective_from::text,effective_to::text,version,created_at,updated_at`,
        [tenant,relationshipId,fromPartyId,toPartyId,type,status,effectiveFrom,effectiveTo,now()]
      );
      await appendEvent(session,{tenantId:tenant,targetType:'relationship',targetId:relationshipId,action:'relationship.created',actorIdentityId:actor,details:{type,fromPartyId,toPartyId}});
      return mapRelationship(row);
    });
  }

  async function updateRelationship(input){
    const tenant=uuid(input.tenantId,'Tenant ID'),id=uuid(input.relationshipId,'Relationship ID'),actor=uuid(input.actorIdentityId,'Actor identity ID'),expected=version(input.expectedVersion);
    const status=oneOf(input.status,new Set(['active','ended']),'Relationship status'),effectiveTo=optionalDate(input.effectiveTo,'Effective to'),reason=text(input.reason,'Change reason',1000);
    if(reason.length<10)fail('Change reason must contain at least 10 characters.');
    if(status==='ended'&&!effectiveTo||status==='active'&&effectiveTo)fail('Ended relationships require an end date; reactivation clears it.');
    return tenantPool.withTransaction(tenant,async session=>{
      await requireActiveMembership(session,tenant,actor);
      const {rows:[current]}=await session.query(`/*relationship:lock*/ SELECT tenant_id,relationship_id,from_party_id,to_party_id,type,status,effective_from::text,effective_to::text,version,created_at,updated_at,import_retired_at FROM relationships WHERE tenant_id=$1 AND relationship_id=$2 FOR UPDATE`,[tenant,id]);
      if(!current)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Relationship was not found.');
      if(Number(current.version)!==expected)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Relationship version conflict. Reload and review the saved record.');
      if(current.status==='merged')persistenceFail(PERSISTENCE_CODES.CONFLICT,'Merged relationship history cannot be changed.');
      if(current.import_retired_at)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Reversed relationship history cannot be changed.');
      if(current.status===status)fail('The relationship already has this status.');
      if(effectiveTo&&effectiveTo<current.effective_from)fail('Relationship end date must be on or after its start date.');
      const {rows:[updated]}=await session.query(`/*relationship:update*/ UPDATE relationships SET status=$4,effective_to=$5::date,version=version+1,updated_at=$6::timestamptz WHERE tenant_id=$1 AND relationship_id=$2 AND version=$3 RETURNING tenant_id,relationship_id,from_party_id,to_party_id,type,status,effective_from::text,effective_to::text,version,created_at,updated_at`,[tenant,id,expected,status,effectiveTo,now()]);
      if(!updated)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Relationship version conflict.');
      await appendEvent(session,{tenantId:tenant,targetType:'relationship',targetId:id,action:'relationship.updated',actorIdentityId:actor,details:{reason,fromStatus:current.status,toStatus:status,fromEffectiveTo:current.effective_to,toEffectiveTo:effectiveTo,fromVersion:expected,toVersion:Number(updated.version)}});
      return mapRelationship(updated);
    });
  }

  // Correcting saved details and contacts. History names the changed fields, never the old or new values,
  // because events and their audit mirror are append-only. withTransaction already holds the tenant write
  // gate, so these row locks cannot cross a merge, an import or another correction.
  const refuseChange=message=>persistenceFail(PERSISTENCE_CODES.CONFLICT,message,{refusal:message});
  const CHANGED=STALE_RECORD;
  const REVERSED='This record came from a reversed import and cannot be changed.';
  const correctionReason=value=>{const out=text(value,'Change reason',1000);if(out.length<10)fail('Change reason must contain at least 10 characters.');return out;};

  async function lockParty(session,tenant,partyId,actor){
    await requireUnmerged(session,tenant,partyId);
    const {rows:[party]}=await session.query('/*correct:party-lock*/ SELECT party_type,display_name,status,version,import_retired_at FROM parties WHERE tenant_id=$1 AND party_id=$2 FOR UPDATE',[tenant,partyId]);
    if(!party)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Party was not found.');
    return party;
  }

  async function updateDetails(input){
    const tenant=uuid(input.tenantId,'Tenant ID'),partyId=uuid(input.partyId,'Party ID'),actor=uuid(input.actorIdentityId,'Actor identity ID');
    const expected=version(input.expectedVersion),reason=correctionReason(input.reason),changes=input.changes;
    const displayName=input.displayName===undefined?undefined:text(input.displayName,'Display name',200);
    if(!changes||typeof changes!=='object'||Array.isArray(changes))fail('Changes are required.');
    return tenantPool.withTransaction(tenant,async session=>{
      await requireActiveMembership(session,tenant,actor);
      const party=await lockParty(session,tenant,partyId,actor);
      if(party.import_retired_at)refuseChange(REVERSED);
      if(Number(party.version)!==expected)refuseChange(CHANGED);
      const person=party.party_type==='person',fields=DETAIL_FIELDS[party.party_type];
      for(const name of Object.keys(changes))if(!Object.hasOwn(fields,name))fail('That field cannot be changed on this record.');
      const table=person?'people':'organizations';
      const columns=Object.values(fields).map(([column])=>column==='birth_date'?'birth_date::text AS birth_date':column);
      const {rows:[current]}=await session.query(`/*correct:subtype-lock*/ SELECT ${columns.join(',')} FROM ${table} WHERE tenant_id=$1 AND party_id=$2 FOR UPDATE`,[tenant,partyId]);
      if(!current)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Party details were not found.');
      const next={},changed=[];
      for(const [name,[column,parse]] of Object.entries(fields)){
        next[column]=changes[name]===undefined?current[column]:parse(changes[name]);
        if(next[column]!==current[column])changed.push(name);
      }
      if(next.birth_date&&changed.includes('birthDate')&&next.birth_date>now().slice(0,10))fail('Birth date cannot be in the future.');
      if(displayName!==undefined&&displayName!==party.display_name)changed.push('displayName');
      if(!changed.length)fail('Nothing changed.');
      const names=Object.keys(next);
      await session.query(`/*correct:subtype*/ UPDATE ${table} SET ${names.map((column,i)=>`${column}=$${i+4}`).join(',')},updated_at=$3::timestamptz WHERE tenant_id=$1 AND party_id=$2`,
        [tenant,partyId,now(),...names.map(column=>next[column])]);
      const {rows:[updated]}=await session.query(
        `/*correct:party*/ UPDATE parties SET display_name=COALESCE($4,display_name),version=version+1,updated_at=$5::timestamptz
         WHERE tenant_id=$1 AND party_id=$2 AND version=$3 RETURNING tenant_id,party_id,party_type,display_name,status,version,created_at,updated_at`,
        [tenant,partyId,expected,displayName??null,now()]);
      if(!updated)refuseChange(CHANGED);
      await appendEvent(session,{tenantId:tenant,targetType:'party',targetId:partyId,action:'party.details_corrected',actorIdentityId:actor,details:{changedFields:changed.sort(),reason,toVersion:Number(updated.version)}});
      const {rows:[row]}=await session.query(
        `/*correct:read*/ SELECT ${person?'first_name,middle_name,last_name,preferred_name,birth_date::text AS birth_date,is_deceased':'legal_name,domain,industry,employee_count,founded_on::text AS founded_on'}
         FROM ${table} WHERE tenant_id=$1 AND party_id=$2`,[tenant,partyId]);
      return {...mapParty(updated),...(person?{person:mapPerson(row)}:{organization:mapOrganization(row)})};
    });
  }

  async function updateContact(input){
    const tenant=uuid(input.tenantId,'Tenant ID'),contactId=uuid(input.contactId,'Contact ID'),actor=uuid(input.actorIdentityId,'Actor identity ID');
    const expected=version(input.expectedVersion),reason=correctionReason(input.reason),action=oneOf(input.action,CONTACT_ACTIONS,'Contact action');
    if((action==='correct')!==(input.value!==undefined))fail('A new value is sent only with a correction.');
    return tenantPool.withTransaction(tenant,async session=>{
      await requireActiveMembership(session,tenant,actor);
      const {rows:[found]}=await session.query('/*correct:contact-find*/ SELECT party_id,type FROM contact_points WHERE tenant_id=$1 AND contact_id=$2',[tenant,contactId]);
      if(!found)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Contact was not found.');
      const {party_id:partyId,type}=found;
      const party=await lockParty(session,tenant,partyId,actor);
      if(party.import_retired_at)refuseChange(REVERSED);
      const {rows:siblings}=await session.query(
        `/*correct:contacts-lock*/ SELECT contact_id,normalized_value,display_value,status,is_primary,version,verified_at,import_retired_at
         FROM contact_points WHERE tenant_id=$1 AND party_id=$2 AND type=$3 ORDER BY contact_id FOR UPDATE`,[tenant,partyId,type]);
      const current=siblings.find(row=>row.contact_id===contactId);
      if(current.import_retired_at)refuseChange(REVERSED);
      if(Number(current.version)!==expected)refuseChange(CHANGED);
      const retired=current.status==='retired';
      if(retired&&(action==='correct'||action==='make_primary'))refuseChange('This contact is retired. Use it again before changing it.');
      let {normalized_value:normalized,display_value:display,status,is_primary:primary,verified_at:verified}=current;
      let consentWasGiven=false;
      if(action==='correct'){
        display=text(input.value,'Contact value',500);normalized=normalizeContact(type,display);
        if(!normalized||normalized.length>320)fail('Contact value is invalid.');
        if(normalized===current.normalized_value&&display===current.display_value)fail('Nothing changed.');
        const {rows:[taken]}=await session.query('/*correct:contact-taken*/ SELECT party_id FROM contact_points WHERE tenant_id=$1 AND type=$2 AND normalized_value=$3 AND contact_id<>$4',[tenant,type,normalized,contactId]);
        // Never a name or a link: the other record is not shown to someone who only tried its address.
        if(taken)refuseChange(`This ${CONTACT_WORDS[type]} is already ${taken.party_id===partyId?'saved on this record':'on another record'}.`);
        // A change of letter case is the same address, so it cannot clear the mark.
        if(status==='invalid'&&normalized===current.normalized_value)refuseChange('This contact is marked invalid. Enter a different value.');
        verified=null;
        // "Invalid" belonged to the old value. The main contact in use stays main: this one then comes back as not main.
        if(status==='invalid'){
          status='active';
          if(siblings.some(row=>row.contact_id!==contactId&&row.is_primary&&row.status==='active'))primary=false;
        }
        if(type!=='website'){
          const {rows:[decision]}=await session.query('/*correct:consent*/ SELECT consent,contact_version,party_id FROM marketing_contact_events WHERE tenant_id=$1 AND contact_id=$2 ORDER BY version DESC LIMIT 1',[tenant,contactId]);
          consentWasGiven=decision?.consent==='granted'&&decision.contact_version===current.version&&decision.party_id===partyId;
        }
      }else if(action==='make_primary'){
        if(primary)fail('Nothing changed.');
        if(status!=='active')refuseChange('Only an active contact can be the main one.');
        const {rows:demoted}=await session.query(
          `/*contact:demote-primary*/ UPDATE contact_points SET is_primary=false,version=version+1,updated_at=$4::timestamptz
           WHERE tenant_id=$1 AND party_id=$2 AND type=$3 AND is_primary AND status='active' RETURNING contact_id`,
          [tenant,partyId,type,now()]);
        for(const old of demoted)await appendEvent(session,{tenantId:tenant,targetType:'contact',targetId:old.contact_id,action:'contact.updated',actorIdentityId:actor,details:{type,isPrimary:false,replacedBy:contactId}});
        primary=true;
      }else if(action==='retire'){
        if(retired)fail('Nothing changed.');
        status='retired';primary=false;
      }else{
        if(!retired)fail('Nothing changed.');
        status='active';primary=false;
      }
      const {rows:[row]}=await session.query(
        `/*correct:contact*/ UPDATE contact_points SET normalized_value=$4,display_value=$5,status=$6,is_primary=$7,verified_at=$8::timestamptz,version=version+1,updated_at=$9::timestamptz
         WHERE tenant_id=$1 AND contact_id=$2 AND version=$3
         RETURNING tenant_id,contact_id,party_id,type,normalized_value,display_value,status,is_primary,verified_at,version,created_at,updated_at`,
        [tenant,contactId,expected,normalized,display,status,primary,verified,now()]);
      if(!row)refuseChange(CHANGED);
      await appendEvent(session,{tenantId:tenant,targetType:'contact',targetId:contactId,action:'contact.corrected',actorIdentityId:actor,details:{type,action,reason,toVersion:Number(row.version)}});
      return {contact:mapContact(row),consentWasGiven};
    });
  }

  async function listRelationships(tenantId,{partyId=null,direction='both',limit=50,offset=0}={}){
    const tenant=uuid(tenantId,'Tenant ID'),take=count(limit,'Limit',100),skip=safeOffset(offset),party=partyId===null?null:uuid(partyId,'Party ID');
    if(!['both','from','to'].includes(direction))fail('Relationship direction is invalid.');
    const {rows}=await tenantPool.withTenantSession(tenant,session=>session.query(
      `/*relationship:list*/ SELECT tenant_id,relationship_id,from_party_id,to_party_id,type,status,effective_from::text,effective_to::text,version,created_at,updated_at,import_retired_at
       FROM relationships WHERE tenant_id=$1 AND ($2::uuid IS NULL OR (from_party_id=$2 AND $3::text IN ('from','both')) OR (to_party_id=$2 AND $3::text IN ('to','both')))
       ORDER BY effective_from DESC,relationship_id LIMIT $4 OFFSET $5`,
      [tenant,party,direction,take,skip]
    ));
    return rows.map(mapRelationship);
  }

  async function appendStageEvent(session,{tenantId,eventId=randomUUID(),opportunityId,pipelineId,fromStageId=null,toStageId,action,actorIdentityId=null,details={}}){
    await session.query(
      `/*stage-event:insert*/ INSERT INTO opportunity_stage_events(tenant_id,event_id,opportunity_id,pipeline_id,from_stage_id,to_stage_id,action,actor_identity_id,details,at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::timestamptz)`,
      [tenantId,eventId,opportunityId,pipelineId,fromStageId,toStageId,action,actorIdentityId,JSON.stringify(details),now()]
    );
  }

  // Re-read the current writer and Sales state in the write transaction. The
  // role function locks the active tenant, identity, membership and Core state.
  async function salesWriter(session,input,tenant,adminOnly=false){
    // Keep actorless internal bootstrap calls separate. Authenticated writes
    // require a current actor, and only authenticated writes may replay.
    if(!adminOnly&&input.actorIdentityId===undefined&&!input.actorRole&&!auditService)return null;
    const actor=uuid(input.actorIdentityId,'Actor identity ID');
    const {rows:[writer]}=await session.query(
      `/*sales:writer*/ SELECT public.wimblo_crm_customization_role($2::uuid) AS role
       FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key='sales' AND state='enabled' FOR SHARE`,
      [tenant,actor]);
    if(!(adminOnly?['owner','admin']:['owner','admin','staff']).includes(writer?.role))persistenceFail(PERSISTENCE_CODES.ISOLATION,'Sales write access is unavailable.');
    return actor;
  }

  // Subject ownership and commercial terms have independent revisions. Legacy
  // clients may omit the owner revision only before the first reassignment.
  function checkSalesOwnerVersion(input,row){
    const expected=input.expectedOwnerVersion===undefined?1:version(input.expectedOwnerVersion);
    if(Number(row.owner_version)!==expected)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Sales ownership changed. Reload before retrying.');
    return expected;
  }

  async function salesOwner(session,owner){
    if(!owner)return;
    const {rows:[member]}=await session.query('/*sales:owner*/ SELECT public.wimblo_crm_customization_role($1::uuid) AS role',[owner]);
    if(!['owner','admin','staff'].includes(member?.role))persistenceFail(PERSISTENCE_CODES.ISOLATION,'An active Sales owner is required.');
  }

  async function salesStage(session,tenant,stageId,partyId=null){
    const partyJoin=partyId?"JOIN parties a ON a.tenant_id=s.tenant_id AND a.party_id=$3 AND a.status='active'":'';
    const {rows:[stage]}=await session.query(
      `/*pipeline-stage:get*/ SELECT s.stage_id,s.pipeline_id,s.kind,s.probability,p.version AS pipeline_version
       FROM pipeline_stages s JOIN pipelines p ON p.tenant_id=s.tenant_id AND p.pipeline_id=s.pipeline_id AND p.status='active'
       ${partyJoin} WHERE s.tenant_id=$1 AND s.stage_id=$2 FOR SHARE`,
      partyId?[tenant,stageId,partyId]:[tenant,stageId]);
    if(!stage)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'An active Sales reference was not found.');
    return stage;
  }

  const ensureDefaultPipeline=input=>savePipeline(input,true);
  const createPipeline=input=>savePipeline(input,false);

  async function savePipeline(input,isDefault){
    if(!isDefault&&(!['owner','admin'].includes(input.actorRole)||typeof auditService?.recordInTransaction!=='function')){
      persistenceFail(PERSISTENCE_CODES.ISOLATION,'Pipeline administration is unavailable.');
    }
    const tenant=uuid(input.tenantId,'Tenant ID'),name=text(input.name,'Pipeline name',200);
    const pipelineId=uuid(isDefault?input.pipelineId??randomUUID():input.pipelineId,'Pipeline ID');
    const stages=Array.isArray(input.stages)?input.stages:[];
    if(stages.length<3||stages.length>100)fail('A pipeline requires between 3 and 100 stages.');
    if(stages.some(stage=>!stage||typeof stage!=='object'))fail('Invalid pipeline stage.');
    if(!isDefault&&stages.some(stage=>!Number.isSafeInteger(stage.position)))fail('Stage position must be a number.');
    const kinds=stages.map(stage=>stage.kind);
    if(!kinds.includes('open')||kinds.filter(kind=>kind==='won').length!==1||kinds.filter(kind=>kind==='lost').length!==1)fail('A pipeline requires at least one open stage and exactly one won and one lost stage.');
    const positions=stages.map(stage=>Number(stage?.position));
    if(new Set(positions).size!==positions.length||positions.some(position=>!Number.isSafeInteger(position)||position<1||position>100))fail('Pipeline stage positions must be unique integers between 1 and 100.');
    const normalized=stages.map(stage=>({
      stageId:uuid(stage.stageId,'Stage ID'),
      name:text(stage.name,'Stage name',160),
      kind:oneOf(stage.kind,STAGE_KINDS,'Stage kind'),
      position:Number(stage.position),
      probability:probability(stage.probability)
    })).sort((left,right)=>left.position-right.position);
    if(new Set(normalized.map(stage=>stage.stageId)).size!==normalized.length)fail('Pipeline stage IDs must be distinct.');
    if(!isDefault){
      const stageNames=normalized.map(stage=>stage.name.normalize('NFKC').toLowerCase());
      if(new Set(stageNames).size!==normalized.length)fail('Pipeline stage names must be distinct.');
      if([name,...stageNames].some(label=>/[\u0000-\u001f\u007f]/u.test(label)))fail('Invalid pipeline or stage name.');
    }
    const open=normalized.filter(stage=>stage.kind==='open'),won=normalized.find(stage=>stage.kind==='won'),lost=normalized.find(stage=>stage.kind==='lost');
    const firstTerminal=Math.min(won.position,lost.position);
    if(open.some(stage=>stage.position>=firstTerminal))fail('Open stages must be ordered before terminal won and lost stages.');
    if(won.probability!==100||lost.probability!==0)fail('The won stage must use probability 100 and the lost stage probability 0.');
    return tenantPool.withTransaction(tenant,async session=>{
      const actor=await salesWriter(session,input,tenant,!isDefault);
      await session.query("/*pipeline:lock*/ SELECT pg_advisory_xact_lock(hashtextextended('wimblo:pipeline-default:' || $1::text,0))",[tenant]);
      const {rows:[primary]}=await session.query(
        `/*pipeline:default*/ SELECT tenant_id,pipeline_id,name,is_default,status,version,created_at,updated_at
         FROM pipelines WHERE tenant_id=$1 AND is_default FOR UPDATE`,
        [tenant]
      );
      let existing=primary;
      if(!isDefault){
        if(primary?.status!=='active')persistenceFail(PERSISTENCE_CODES.CONFLICT,'Set up an active default pipeline first.');
        // The append-only audit identifies the creator without trusting a replay's actor claim.
        const {rows:matches}=await session.query(
          `/*pipeline:named*/ SELECT p.*,
             (SELECT a.actor_identity_id FROM wimblo_platform.sensitive_audit a
              WHERE a.tenant_id=p.tenant_id AND a.action='sales.pipeline.created'
                AND a.target_type='pipeline' AND a.target_id=p.pipeline_id::text ORDER BY a.audit_id LIMIT 1) AS creator_id
           FROM pipelines p WHERE p.tenant_id=$1 AND (p.pipeline_id=$2 OR lower(btrim(name))=lower(btrim($3::text))) FOR UPDATE OF p`,
          [tenant,pipelineId,name]);
        existing=matches[0];
        if(matches.length>1||existing&&(existing.pipeline_id!==pipelineId||existing.name!==name||existing.is_default||
          existing.status!=='active'||Number(existing.version)!==1||existing.creator_id!==actor))salesConflict();
      }
      if(existing){
        const {rows:stageRows}=await session.query(
          `/*pipeline-stage:list*/ SELECT tenant_id,stage_id,pipeline_id,name,kind,position,probability,version,created_at,updated_at
           FROM pipeline_stages WHERE tenant_id=$1 AND pipeline_id=$2 ORDER BY position`,
          [tenant,existing.pipeline_id]
        );
        const savedStages=stageRows.map(mapStage);
        if(!isDefault&&(savedStages.length!==normalized.length||savedStages.some((stage,i)=>
          stage.version!==1||Object.entries(normalized[i]).some(([key,value])=>stage[key]!==value))))salesConflict();
        return Object.defineProperty({...mapPipeline(existing),stages:savedStages},'created',{value:false});
      }
      const {rows:[pipeline]}=await session.query(
        `/*pipeline:insert*/ INSERT INTO pipelines(tenant_id,pipeline_id,name,is_default,status,created_at,updated_at)
         VALUES($1,$2,$3,$5,'active',$4::timestamptz,$4::timestamptz) ON CONFLICT DO NOTHING
         RETURNING tenant_id,pipeline_id,name,is_default,status,version,created_at,updated_at`,
        [tenant,pipelineId,name,now(),isDefault]
      );
      if(!pipeline)salesConflict();
      const inserted=[];
      for(const stage of normalized){
        const {rows:[row]}=await session.query(
          `/*pipeline-stage:insert*/ INSERT INTO pipeline_stages(tenant_id,stage_id,pipeline_id,name,kind,position,probability,created_at,updated_at)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8::timestamptz,$8::timestamptz) ON CONFLICT (tenant_id,stage_id) DO NOTHING
           RETURNING tenant_id,stage_id,pipeline_id,name,kind,position,probability,version,created_at,updated_at`,
          [tenant,stage.stageId,pipelineId,stage.name,stage.kind,stage.position,stage.probability,now()]
        );
        if(!row)salesConflict();
        inserted.push(mapStage(row));
      }
      if(!isDefault)await auditService.recordInTransaction(session,{
        tenantId:tenant,actorIdentityId:actor,auditSession:input.auditSession,action:'sales.pipeline.created',
        targetType:'pipeline',targetId:pipelineId,details:{version:Number(pipeline.version),stageCount:inserted.length}
      });
      return Object.defineProperty({...mapPipeline(pipeline),stages:inserted},'created',{value:true});
    });
  }

  async function createLead(input){
    const tenant=uuid(input.tenantId,'Tenant ID'),leadId=uuid(input.leadId??randomUUID(),'Lead ID'),partyId=uuid(input.partyId,'Party ID'),pipelineId=uuid(input.pipelineId,'Pipeline ID'),stageId=uuid(input.stageId,'Stage ID');
    const source=text(input.source,'Lead source',120),expectedValueCents=cents(input.expectedValueCents,'Expected value'),money=currency(input.currency,input.currencyScale),chance=probability(input.probability),expectedCloseDate=date(input.expectedCloseDate,'Expected close date');
    const ownerIdentityId=optionalUuid(input.ownerIdentityId,'Owner identity ID');
    const expectedPipeline=input.expectedPipelineVersion===undefined?undefined:version(input.expectedPipelineVersion);
    return tenantPool.withTransaction(tenant,async session=>{
      const actor=await salesWriter(session,input,tenant);
      await requireUnmerged(session,tenant,partyId);
      const stage=await salesStage(session,tenant,stageId,partyId);
      await salesOwner(session,ownerIdentityId);
      // Preserve stored request digests for callers that never supplied a revision.
      const fields=[Boolean(input.leadId),leadId,partyId,pipelineId,stageId,source,ownerIdentityId,expectedValueCents,money,chance,expectedCloseDate];
      if(expectedPipeline!==undefined)fields.push(expectedPipeline);
      if(input.currencyScale!==undefined)fields.push({currencyScale:input.currencyScale});
      const requestSha256=salesHash(fields);
      if(stage.pipeline_id!==pipelineId)persistenceFail(PERSISTENCE_CODES.INVALID,'Pipeline stage does not belong to the requested pipeline.');
      if(stage.kind!=='open')persistenceFail(PERSISTENCE_CODES.INVALID,'A new lead must start in an open stage.');
      // The pipeline is locked by salesStage. An outdated revision can only replay an earlier success.
      const stale=expectedPipeline!==undefined&&Number(stage.pipeline_version)!==expectedPipeline;
      const {rows:[lead]}=stale?{rows:[]}:await session.query(
        `/*lead:insert*/ INSERT INTO leads(tenant_id,lead_id,party_id,pipeline_id,stage_id,source,status,owner_identity_id,expected_value_cents,currency,probability,expected_close_date,created_at,updated_at,currency_scale)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::timestamptz,$13::timestamptz,$14)
         ON CONFLICT (tenant_id,lead_id) DO NOTHING
         RETURNING tenant_id,lead_id,party_id,pipeline_id,stage_id,source,status,owner_identity_id,expected_value_cents,currency,currency_scale,probability,expected_close_date::text AS expected_close_date,converted_opportunity_id,version,created_at,updated_at`,
        [tenant,leadId,partyId,pipelineId,stageId,source,'new',ownerIdentityId,expectedValueCents,money,chance,expectedCloseDate,now(),input.currencyScale??null]
      );
      if(!lead){
        if(!input.leadId||!actor)salesConflict();
        const {rows:[prior]}=await session.query(
          `/*lead:replay*/ SELECT l.*,l.expected_close_date::text AS close_day,e.actor_identity_id,e.details
           FROM leads l JOIN party_events e ON e.tenant_id=l.tenant_id AND e.target_type='party' AND e.target_id=l.party_id
             AND e.action='lead.created' AND e.details->>'leadId'=l.lead_id::text
           JOIN crm_subjects c ON c.tenant_id=l.tenant_id AND c.lead_id=l.lead_id AND c.subject_id=l.lead_id AND c.version=1
           WHERE l.tenant_id=$1 AND l.lead_id=$2 FOR SHARE OF l,c`,[tenant,leadId]);
        if(!prior||prior.actor_identity_id!==actor||prior.details.requestSha256!==requestSha256||prior.status!=='new'||Number(prior.version)!==1||
           prior.party_id!==partyId||prior.pipeline_id!==pipelineId||prior.stage_id!==stageId||prior.source!==source||prior.owner_identity_id!==ownerIdentityId||
           Number(prior.expected_value_cents)!==expectedValueCents||prior.currency!==money||(prior.currency_scale??2)!==(input.currencyScale??2)||prior.probability!==chance||prior.close_day!==expectedCloseDate)salesConflict();
        return replayed(mapLead(prior));
      }
      await registerSubject(session,{tenantId:tenant,subjectId:leadId,subjectType:'lead',ownerIdentityId});
      if(actor)await appendEvent(session,{tenantId:tenant,targetType:'party',targetId:partyId,action:'lead.created',actorIdentityId:actor,details:{leadId,requestSha256}});
      return mapLead(lead);
    });
  }

  const leadPerson=async(session,tenant,partyId)=>(await resolveParty(session,tenant,partyId))?.survivorId??partyId;

  // Qualification and conversion must lock the same commercial and ownership revisions.
  async function lockSalesLead(session,tenant,leadId){
    const {rows:[lead]}=await session.query(
      `/*lead:lock*/ SELECT l.tenant_id,l.lead_id,l.party_id,pipeline_id,stage_id,source,status,l.owner_identity_id,expected_value_cents,currency,currency_scale,probability,expected_close_date::text AS expected_close_date,converted_opportunity_id,l.version,l.created_at,l.updated_at,c.version AS owner_version
       FROM leads l JOIN crm_subjects c ON c.tenant_id=l.tenant_id AND c.lead_id=l.lead_id AND c.subject_id=l.lead_id
         AND c.owner_identity_id IS NOT DISTINCT FROM l.owner_identity_id
       WHERE l.tenant_id=$1 AND l.lead_id=$2 FOR UPDATE OF l,c`,
      [tenant,leadId]
    );
    if(!lead)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Lead was not found.');
    return lead;
  }

  async function changeLeadStatus(input){
    const tenant=uuid(input.tenantId,'Tenant ID'),leadId=uuid(input.leadId,'Lead ID');
    const status=oneOf(input.status,LEAD_STATUS_TARGETS,'Lead status');
    const expected=version(input.expectedVersion),ownerVersion=version(input.expectedOwnerVersion);
    if(typeof auditService?.assertActor!=='function')persistenceFail(PERSISTENCE_CODES.ISOLATION,'Lead status changes require an audited session.');
    return tenantPool.withTransaction(tenant,async session=>{
      const actor=await salesWriter(session,input,tenant);
      await auditService.assertActor(session,tenant,actor,input.auditSession);
      const lead=await lockSalesLead(session,tenant,leadId);
      checkSalesOwnerVersion(input,lead);
      reviewedCurrency(lead,input.currencyScale);
      const current=Number(lead.version);
      if(current!==expected){
        // The status alone cannot prove a retry. A later reopen may revisit the same status.
        if(current!==expected+1||lead.status!==status)salesConflict();
        const {rows:[prior]}=await session.query(
          `/*lead:status-replay*/ SELECT actor_identity_id,details FROM party_events
           WHERE tenant_id=$1 AND target_type='party' AND ${inGroup('target_id',2)} AND action='lead.status_changed'
             AND details->>'leadId'=$3 AND details->>'version'=$4 ORDER BY at DESC LIMIT 1`,
          [tenant,lead.party_id,leadId,String(current)]);
        const details=prior?.details;
        if(!details||prior.actor_identity_id!==actor||details.leadId!==leadId||details.previousVersion!==expected||
           details.version!==current||details.ownerVersion!==ownerVersion||details.status!==status||
           !LEAD_TRANSITIONS[details.previousStatus]?.includes(status))salesConflict();
        return mapLead(lead);
      }
      if(!LEAD_TRANSITIONS[lead.status]?.includes(status))persistenceFail(PERSISTENCE_CODES.CONFLICT,'The lead cannot move to that status.');
      // A lead stays on the record it was opened for. Its person is that record or the one it was merged into.
      const person=await leadPerson(session,tenant,lead.party_id);
      const stage=await salesStage(session,tenant,lead.stage_id,person);
      if(stage.pipeline_id!==lead.pipeline_id||stage.kind!=='open')salesConflict();
      await salesOwner(session,lead.owner_identity_id);
      const {rows:[updated]}=await session.query(
        `/*lead:status*/ UPDATE leads SET status=$3,version=version+1,updated_at=$4::timestamptz
         WHERE tenant_id=$1 AND lead_id=$2 AND version=$5
         RETURNING *,expected_close_date::text AS close_day`,
        [tenant,leadId,status,now(),expected]);
      if(!updated)salesConflict();
      await appendEvent(session,{tenantId:tenant,targetType:'party',targetId:person,action:'lead.status_changed',actorIdentityId:actor,
        details:{leadId,previousStatus:lead.status,status,previousVersion:expected,version:Number(updated.version),ownerVersion}});
      return mapLead({...updated,owner_version:ownerVersion});
    });
  }

  async function convertLead(input){
    const tenant=uuid(input.tenantId,'Tenant ID'),leadId=uuid(input.leadId,'Lead ID'),opportunityId=uuid(input.opportunityId??randomUUID(),'Opportunity ID'),expected=version(input.expectedVersion);
    const name=text(input.name,'Opportunity name',200),requestedAmount=input.amountCents===undefined||input.amountCents===null?null:cents(input.amountCents,'Opportunity amount'),requestedCurrency=input.currency===undefined||input.currency===null?null:currency(input.currency,input.currencyScale),chance=probability(input.probability),expectedCloseDate=date(input.expectedCloseDate,'Expected close date');
    return tenantPool.withTransaction(tenant,async session=>{
      const actor=await salesWriter(session,input,tenant);
      const lead=await lockSalesLead(session,tenant,leadId);
      const ownerVersion=checkSalesOwnerVersion(input,lead);
      const convertedAlready=lead.status==='converted';
      if(convertedAlready){
        if(!actor||!input.opportunityId||lead.converted_opportunity_id!==opportunityId||Number(lead.version)!==expected+1)salesConflict();
      }else if(Number(lead.version)!==expected)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Lead version conflict. Reload before retrying.');
      if(lead.status==='disqualified')fail('Disqualified leads cannot be converted.');
      const person=await leadPerson(session,tenant,lead.party_id);
      const stage=await salesStage(session,tenant,lead.stage_id,person);
      if(stage.pipeline_id!==lead.pipeline_id||stage.kind!=='open')fail('A lead can convert only from an open stage in its pipeline.');
      await salesOwner(session,lead.owner_identity_id);
      const money=reviewedCurrency(lead,input.currencyScale),amount=requestedAmount??cents(Number(lead.expected_value_cents),'Opportunity amount');
      const fields=[Boolean(input.opportunityId),leadId,opportunityId,expected,ownerVersion,name,requestedAmount,requestedCurrency,chance,expectedCloseDate,lead.party_id,lead.pipeline_id,lead.stage_id,lead.owner_identity_id];
      if(input.currencyScale!==undefined)fields.push({currencyScale:input.currencyScale});
      const requestSha256=salesHash(fields);
      if(convertedAlready){
        const {rows:[prior]}=await session.query(
          `/*opportunity:replay*/ SELECT o.*,o.expected_close_date::text AS close_day,e.actor_identity_id,e.details
           FROM opportunities o JOIN opportunity_stage_events e ON e.tenant_id=o.tenant_id AND e.opportunity_id=o.opportunity_id
             AND e.action='opportunity.created' AND e.to_stage_id=o.stage_id
           JOIN crm_subjects c ON c.tenant_id=o.tenant_id AND c.opportunity_id=o.opportunity_id AND c.subject_id=o.opportunity_id AND c.version=1
           WHERE o.tenant_id=$1 AND o.opportunity_id=$2 AND o.lead_id=$3 FOR SHARE OF o,c`,[tenant,opportunityId,leadId]);
        if(!prior||prior.actor_identity_id!==actor||prior.details.requestSha256!==requestSha256||Number(prior.version)!==1||prior.status!=='open'||
           await leadPerson(session,tenant,prior.party_id)!==person||prior.pipeline_id!==lead.pipeline_id||prior.stage_id!==lead.stage_id||prior.owner_identity_id!==lead.owner_identity_id||
           prior.name!==name||Number(prior.amount_cents)!==amount||prior.currency!==money||(prior.currency_scale??2)!==(input.currencyScale??2)||prior.probability!==chance||prior.close_day!==expectedCloseDate)salesConflict();
        return replayed({lead:mapLead(lead),opportunity:mapOpportunity(prior)});
      }
      if(requestedCurrency!==null&&requestedCurrency!==money)fail('Opportunity currency must match the lead currency.');
      const {rows:[opportunity]}=await session.query(
        `/*opportunity:insert*/ INSERT INTO opportunities(tenant_id,opportunity_id,party_id,pipeline_id,stage_id,lead_id,name,amount_cents,currency,probability,expected_close_date,status,owner_identity_id,created_at,updated_at,currency_scale)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::timestamptz,$14::timestamptz,$15) ON CONFLICT DO NOTHING
         RETURNING tenant_id,opportunity_id,party_id,pipeline_id,stage_id,lead_id,name,amount_cents,currency,currency_scale,probability,expected_close_date::text AS expected_close_date,status,owner_identity_id,version,created_at,updated_at`,
        [tenant,opportunityId,person,lead.pipeline_id,lead.stage_id,leadId,name,amount,money,chance,expectedCloseDate,'open',lead.owner_identity_id,now(),lead.currency_scale??null]
      );
      if(!opportunity)salesConflict();
      await registerSubject(session,{tenantId:tenant,subjectId:opportunityId,subjectType:'opportunity',ownerIdentityId:lead.owner_identity_id});
      const {rows:[converted]}=await session.query(
        `/*lead:convert*/ UPDATE leads SET status='converted',converted_opportunity_id=$3,version=version+1,updated_at=$4::timestamptz
         WHERE tenant_id=$1 AND lead_id=$2
         RETURNING tenant_id,lead_id,party_id,pipeline_id,stage_id,source,status,owner_identity_id,expected_value_cents,currency,currency_scale,probability,expected_close_date::text AS expected_close_date,converted_opportunity_id,version,created_at,updated_at`,
        [tenant,leadId,opportunityId,now()]
      );
      await appendStageEvent(session,{tenantId:tenant,opportunityId,pipelineId:lead.pipeline_id,fromStageId:null,toStageId:lead.stage_id,action:'opportunity.created',actorIdentityId:actor,details:{leadId,requestSha256}});
      return {lead:mapLead({...converted,owner_version:ownerVersion}),opportunity:mapOpportunity(opportunity)};
    });
  }

  async function changeOpportunityStage(input){
    const tenant=uuid(input.tenantId,'Tenant ID'),opportunityId=uuid(input.opportunityId,'Opportunity ID'),stageId=uuid(input.stageId,'Stage ID'),expected=version(input.expectedVersion);
    return tenantPool.withTransaction(tenant,async session=>{
      const actor=await salesWriter(session,input,tenant);
      const {rows:[opportunity]}=await session.query(
        `/*opportunity:lock*/ SELECT o.tenant_id,o.opportunity_id,o.pipeline_id,o.stage_id,o.status,o.currency,o.currency_scale,o.version,c.version AS owner_version
         FROM opportunities o JOIN crm_subjects c ON c.tenant_id=o.tenant_id AND c.opportunity_id=o.opportunity_id AND c.subject_id=o.opportunity_id
           AND c.owner_identity_id IS NOT DISTINCT FROM o.owner_identity_id
         WHERE o.tenant_id=$1 AND o.opportunity_id=$2 FOR UPDATE OF o,c`,
        [tenant,opportunityId]
      );
      if(!opportunity)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Opportunity was not found.');
      if(Number(opportunity.version)!==expected)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Opportunity version conflict. Reload before retrying.');
      const ownerVersion=checkSalesOwnerVersion(input,opportunity);
      reviewedCurrency(opportunity,input.currencyScale);
      if(stageId===opportunity.stage_id)fail('Opportunity is already in that stage.');
      const stage=await salesStage(session,tenant,stageId);
      const expectedPipeline=input.expectedPipelineVersion===undefined?1:version(input.expectedPipelineVersion);
      if(Number(stage.pipeline_version)!==expectedPipeline)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Pipeline changed. Reload before moving the opportunity.');
      if(stage.pipeline_id!==opportunity.pipeline_id)persistenceFail(PERSISTENCE_CODES.INVALID,'Pipeline stage does not belong to the opportunity pipeline.');
      const status=stage.kind==='won'?'won':stage.kind==='lost'?'lost':'open';
      const {rows:[updated]}=await session.query(
        `/*opportunity:stage*/ UPDATE opportunities SET stage_id=$3,status=$4,probability=$5,version=version+1,updated_at=$6::timestamptz
         WHERE tenant_id=$1 AND opportunity_id=$2
         RETURNING tenant_id,opportunity_id,party_id,pipeline_id,stage_id,lead_id,name,amount_cents,currency,currency_scale,probability,expected_close_date::text AS expected_close_date,status,owner_identity_id,version,created_at,updated_at`,
        [tenant,opportunityId,stageId,status,stage.probability,now()]
      );
      await appendStageEvent(session,{tenantId:tenant,opportunityId,pipelineId:opportunity.pipeline_id,fromStageId:opportunity.stage_id,toStageId:stageId,action:'opportunity.stage_changed',actorIdentityId:actor,details:{status,probability:stage.probability}});
      return mapOpportunity({...updated,owner_version:ownerVersion});
    });
  }

  async function listOpportunityHistory(tenantId,{opportunityId,expectedVersion,offset=0}){
    const tenant=uuid(tenantId,'Tenant ID'),id=uuid(opportunityId,'Opportunity ID');
    const expected=version(expectedVersion),skip=safeOffset(offset);
    return tenantPool.withTenantSession(tenant,async session=>{
      // Bind the page to the same board revision in a single statement snapshot.
      const {rows}=await session.query(
        `/*stage-event:page*/ SELECT o.version,e.event_id,e.from_stage_id,e.to_stage_id,e.at
         FROM opportunities o LEFT JOIN LATERAL (
           SELECT event_id,from_stage_id,to_stage_id,at FROM opportunity_stage_events
           WHERE tenant_id=o.tenant_id AND opportunity_id=o.opportunity_id
           ORDER BY at DESC,event_id DESC LIMIT 11 OFFSET $3
         ) e ON true
         WHERE o.tenant_id=$1 AND o.opportunity_id=$2
         ORDER BY e.at DESC,e.event_id DESC`,[tenant,id,skip]);
      if(!rows.length)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Opportunity was not found.');
      if(Number(rows[0].version)!==expected)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Opportunity changed. Reload the board.');
      const events=rows.slice(0,10).filter(row=>row.event_id).map(row=>({
        eventId:row.event_id,fromStageId:row.from_stage_id,toStageId:row.to_stage_id,at:row.at
      }));
      return {events,hasMore:rows.length>10};
    });
  }

  async function listPipelines(tenantId,{limit=50,offset=0}={}){
    const tenant=uuid(tenantId,'Tenant ID'),take=count(limit,'Limit',100),skip=safeOffset(offset);
    // Page parents first and read their stage order and revision in the same snapshot.
    const {rows}=await tenantPool.withTenantSession(tenant,session=>session.query(
      `/*pipeline:list*/ SELECT p.*,s.stage_id,s.kind,s.position,s.probability,s.name AS stage_name,
         s.version AS stage_version,s.created_at AS stage_created_at,s.updated_at AS stage_updated_at
       FROM (SELECT tenant_id,pipeline_id,name,is_default,status,version,created_at,updated_at
             FROM pipelines WHERE tenant_id=$1 ORDER BY is_default DESC,name,pipeline_id LIMIT $2 OFFSET $3) p
       LEFT JOIN pipeline_stages s ON s.tenant_id=p.tenant_id AND s.pipeline_id=p.pipeline_id
       ORDER BY p.is_default DESC,p.name,p.pipeline_id,s.position`,
      [tenant,take,skip]
    ));
    const byPipeline=new Map();
    for(const row of rows){
      if(!byPipeline.has(row.pipeline_id))byPipeline.set(row.pipeline_id,{...mapPipeline(row),stages:[]});
      if(row.stage_id)byPipeline.get(row.pipeline_id).stages.push(mapStage({
        ...row,name:row.stage_name,version:row.stage_version,created_at:row.stage_created_at,updated_at:row.stage_updated_at
      }));
    }
    return [...byPipeline.values()];
  }

  async function listLeads(tenantId,{status=null,pipelineId=null,limit=50,offset=0}={}){
    const pipeline=optionalUuid(pipelineId,'Pipeline ID');
    const tenant=uuid(tenantId,'Tenant ID'),take=count(limit,'Limit',100),skip=safeOffset(offset);
    if(status!==null)oneOf(status,LEAD_STATUSES,'Lead status');
    const {rows}=await tenantPool.withTenantSession(tenant,session=>session.query(
      `/*lead:list*/ SELECT tenant_id,lead_id,party_id,pipeline_id,stage_id,source,status,owner_identity_id,expected_value_cents,currency,currency_scale,probability,
         expected_close_date::text AS close_day,converted_opportunity_id,version,created_at,updated_at,
         (SELECT c.version FROM crm_subjects c WHERE c.tenant_id=leads.tenant_id AND c.subject_id=leads.lead_id AND c.lead_id=leads.lead_id) AS owner_version,
         (SELECT json_build_object('partyDisplayName',p.display_name,'partyStatus',p.status) FROM parties p WHERE p.tenant_id=leads.tenant_id AND p.party_id=leads.party_id) AS party_snapshot
       FROM leads WHERE tenant_id=$1 AND ($2::text IS NULL OR status=$2)${pipeline?' AND pipeline_id=$5':''} ORDER BY expected_close_date,lead_id LIMIT $3 OFFSET $4`,
      [tenant,status,take,skip,...(pipeline?[pipeline]:[])]
    ));
    return rows.map(mapLead);
  }

  async function listOpportunities(tenantId,{status=null,pipelineId=null,limit=50,offset=0}={}){
    const pipeline=optionalUuid(pipelineId,'Pipeline ID');
    const tenant=uuid(tenantId,'Tenant ID'),take=count(limit,'Limit',100),skip=safeOffset(offset);
    if(status!==null)oneOf(status,OPPORTUNITY_STATUSES,'Opportunity status');
    const {rows}=await tenantPool.withTenantSession(tenant,session=>session.query(
      `/*opportunity:list*/ SELECT tenant_id,opportunity_id,party_id,pipeline_id,stage_id,lead_id,name,amount_cents,currency,currency_scale,probability,
         expected_close_date::text AS close_day,status,owner_identity_id,version,created_at,updated_at,
         (SELECT c.version FROM crm_subjects c WHERE c.tenant_id=opportunities.tenant_id AND c.subject_id=opportunities.opportunity_id AND c.opportunity_id=opportunities.opportunity_id) AS owner_version
       FROM opportunities WHERE tenant_id=$1 AND ($2::text IS NULL OR status=$2)${pipeline?' AND pipeline_id=$5':''} ORDER BY expected_close_date,opportunity_id LIMIT $3 OFFSET $4`,
      [tenant,status,take,skip,...(pipeline?[pipeline]:[])]
    ));
    return rows.map(mapOpportunity);
  }

  async function getSubjectType(tenantId,subjectId){
    const tenant=uuid(tenantId,'Tenant ID'),subject=uuid(subjectId,'Subject ID');
    return tenantPool.withTenantSession(tenant,async session=>(await getSubjectWithSession(session,tenant,subject)).subject_type);
  }

  async function getTaskSubject(tenantId,taskId){
    const tenant=uuid(tenantId,'Tenant ID'),task=uuid(taskId,'Task ID');
    const {rows:[row]}=await tenantPool.withTenantSession(tenant,session=>session.query(`/*task:subject*/ SELECT t.subject_id,s.subject_type FROM crm_tasks t JOIN crm_subjects s ON s.tenant_id=t.tenant_id AND s.subject_id=t.subject_id WHERE t.tenant_id=$1 AND t.task_id=$2`,[tenant,task]));
    if(!row)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Task was not found.');return {subjectId:row.subject_id,subjectType:row.subject_type};
  }

  function decodeArtifactCursor(value,tenant,subject,kind){
    if(value==null)return null;
    try{
      if(typeof value!=='string'||value.length>1000)throw new Error();
      const decoded=Buffer.from(value,'base64url');if(decoded.toString('base64url')!==value)throw new Error();
      const parsed=JSON.parse(decoded.toString('utf8')),validInstant=candidate=>typeof candidate==='string'&&!Number.isNaN(Date.parse(candidate))&&new Date(candidate).toISOString()===candidate;
      if(parsed.kind!==kind||parsed.tenantId!==tenant||parsed.subjectId!==subject||!validInstant(parsed.asOf)||!validInstant(parsed.lastAt)||parsed.lastAt>parsed.asOf||typeof parsed.lastId!=='string'||!UUID.test(parsed.lastId))throw new Error();
      return parsed;
    }catch{persistenceFail(PERSISTENCE_CODES.INVALID,'Saved work cursor is invalid.');}
  }

  async function listTasks(tenantId,{subjectId,limit=50,cursor=null}={}){
    const tenant=uuid(tenantId,'Tenant ID'),subject=uuid(subjectId,'Subject ID'),take=count(limit,'Limit',100),decoded=decodeArtifactCursor(cursor,tenant,subject,'task'),asOf=decoded?.asOf??now();
    const {rows}=await tenantPool.withTenantSession(tenant,session=>session.query(`/*task:list*/ SELECT tenant_id,task_id,subject_id,title,status,owner_identity_id,due_at,reminder_at,completed_at,version,created_at,updated_at FROM crm_tasks WHERE tenant_id=$1 AND subject_id=$2 AND created_at<=$3::timestamptz AND ($4::timestamptz IS NULL OR (created_at,task_id)<($4::timestamptz,$5::uuid)) ORDER BY created_at DESC,task_id DESC LIMIT $6`,[tenant,subject,asOf,decoded?.lastAt??null,decoded?.lastId??null,take+1]));
    const tasks=rows.slice(0,take).map(mapTaskSummary),last=tasks.at(-1),nextCursor=rows.length>take&&last?Buffer.from(JSON.stringify({kind:'task',tenantId:tenant,subjectId:subject,asOf,lastAt:new Date(last.createdAt).toISOString(),lastId:last.taskId})).toString('base64url'):null;
    return {tasks,nextCursor,asOf};
  }

  async function getTask(tenantId,taskId,{creationEventId}={}){
    const tenant=uuid(tenantId,'Tenant ID'),task=uuid(taskId,'Task ID');
    const args=[tenant,task];
    if(creationEventId!==undefined)args.push(uuid(creationEventId,'Creation event ID'));
    const match=creationEventId===undefined?'':`,EXISTS(SELECT 1 FROM crm_task_events e WHERE e.tenant_id=$1 AND e.task_id=$2
      AND e.subject_id=crm_tasks.subject_id AND e.action='created' AND e.event_id=$3) AS creation_matches`;
    const {rows:[row]}=await tenantPool.withTenantSession(tenant,session=>session.query(`/*task:get*/ SELECT tenant_id,task_id,subject_id,title,details,status,owner_identity_id,due_at,reminder_at,completed_at,version,created_at,updated_at,${writerOwnerRule}${match} FROM crm_tasks WHERE tenant_id=$1 AND task_id=$2`,args));
    if(!row)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Task was not found.');
    if(creationEventId!==undefined&&row.creation_matches!==true)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Task creation event does not match.',{reason:'task_identity_conflict'});
    return mapTask(row);
  }

  async function getNoteSubject(tenantId,noteId){
    const tenant=uuid(tenantId,'Tenant ID'),note=uuid(noteId,'Note ID');
    const {rows:[row]}=await tenantPool.withTenantSession(tenant,session=>session.query(`/*note:subject*/ SELECT n.subject_id,s.subject_type FROM crm_notes n JOIN crm_subjects s ON s.tenant_id=n.tenant_id AND s.subject_id=n.subject_id WHERE n.tenant_id=$1 AND n.note_id=$2`,[tenant,note]));
    if(!row)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Note was not found.');return {subjectId:row.subject_id,subjectType:row.subject_type};
  }

  async function listNotes(tenantId,{subjectId,limit=50,cursor=null}={}){
    const tenant=uuid(tenantId,'Tenant ID'),subject=uuid(subjectId,'Subject ID'),take=count(limit,'Limit',100),decoded=decodeArtifactCursor(cursor,tenant,subject,'note'),asOf=decoded?.asOf??now();
    const {rows}=await tenantPool.withTenantSession(tenant,session=>session.query(`/*note:list*/ SELECT tenant_id,note_id,subject_id,title,current_revision,version,created_at,updated_at FROM crm_notes WHERE tenant_id=$1 AND subject_id=$2 AND created_at<=$3::timestamptz AND ($4::timestamptz IS NULL OR (created_at,note_id)<($4::timestamptz,$5::uuid)) ORDER BY created_at DESC,note_id DESC LIMIT $6`,[tenant,subject,asOf,decoded?.lastAt??null,decoded?.lastId??null,take+1]));
    const notes=rows.slice(0,take).map(mapNote),last=notes.at(-1),nextCursor=rows.length>take&&last?Buffer.from(JSON.stringify({kind:'note',tenantId:tenant,subjectId:subject,asOf,lastAt:new Date(last.createdAt).toISOString(),lastId:last.noteId})).toString('base64url'):null;
    return {notes,nextCursor,asOf};
  }

  async function createActivity(input){
    const tenant=uuid(input.tenantId,'Tenant ID'),activityId=uuid(input.activityId??randomUUID(),'Activity ID'),subjectId=uuid(input.subjectId,'Subject ID'),actor=uuid(input.actorIdentityId,'Actor identity ID');
    const type=oneOf(input.activityType,ACTIVITY_TYPES,'Activity type'),summary=text(input.summary,'Activity summary',500),outcome=optionalText(input.outcome,'Activity outcome',2000),occurredAt=instant(input.occurredAt??now(),'Activity occurrence');
    if(occurredAt>now())fail('Activity occurrence cannot be in the future.');
    return tenantPool.withTransaction(tenant,async session=>{
      await getSubjectWithSession(session,tenant,subjectId);await requireActiveMembership(session,tenant,actor);
      const {rows:[row]}=await session.query(
        `/*activity:insert*/ INSERT INTO crm_activities(tenant_id,activity_id,subject_id,activity_type,summary,outcome,actor_identity_id,occurred_at,created_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8::timestamptz,$9::timestamptz)
         RETURNING tenant_id,activity_id,subject_id,activity_type,summary,outcome,actor_identity_id,occurred_at,created_at`,
        [tenant,activityId,subjectId,type,summary,outcome,actor,occurredAt,now()]
      );
      return {tenantId:row.tenant_id,activityId:row.activity_id,subjectId:row.subject_id,activityType:row.activity_type,summary:row.summary,outcome:row.outcome??null,actorIdentityId:row.actor_identity_id,occurredAt:row.occurred_at,createdAt:row.created_at};
    });
  }

  async function appendTaskEvent(session,{tenant,taskId,subjectId,action,actor,details={},eventId=randomUUID()}){
    if(auditService)await auditService.recordInTransaction(session,{tenantId:tenant,actorIdentityId:actor,action:`crm.task.${action}`,targetType:'task',targetId:taskId,details});
    await session.query(
      `/*task-event:insert*/ INSERT INTO crm_task_events(tenant_id,event_id,task_id,subject_id,action,actor_identity_id,details,occurred_at)
       VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::timestamptz)`,
      [tenant,eventId,taskId,subjectId,action,actor,JSON.stringify(details),now()]
    );
  }

  async function enqueueReminder(session,{tenant,taskId,subjectId,taskVersion,reminderAt}){
    if(!reminderAt)return;
    if(!jobRepository||typeof jobRepository.enqueueInTransaction!=='function')persistenceFail(PERSISTENCE_CODES.INVALID,'Task reminders require the durable job repository.');
    await jobRepository.enqueueInTransaction(session,{tenantId:tenant,kind:'crm.task_reminder',idempotencyKey:`crm.task-reminder:${taskId}:${taskVersion}`,payload:{taskId,subjectId,expectedTaskVersion:taskVersion},availableAt:reminderAt});
  }

  async function createTask(input){
    const tenant=uuid(input.tenantId,'Tenant ID');
    const insert=prepareTask(tenant,input);
    return tenantPool.withTransaction(tenant,insert);
  }

  // Composite workflows must write the task, timeline and source link atomically.
  async function createTaskInTransaction(session,input){
    return prepareTask(uuid(input.tenantId,'Tenant ID'),input)(session);
  }

  function prepareTask(tenant,input){
    const taskId=uuid(input.taskId??randomUUID(),'Task ID'),subjectId=uuid(input.subjectId,'Subject ID'),owner=uuid(input.ownerIdentityId,'Owner identity ID'),actor=uuid(input.actorIdentityId,'Actor identity ID');
    const title=text(input.title,'Task title',300),details=optionalText(input.details,'Task details',4000),dueAt=input.dueAt==null?null:instant(input.dueAt,'Task due time'),reminderAt=input.reminderAt==null?null:instant(input.reminderAt,'Task reminder time');
    return async session=>{
      const eventId=input[WORKER_TASK_GUARD]?uuid(await input[WORKER_TASK_GUARD](session),'Creation event ID'):undefined;
      await getSubjectWithSession(session,tenant,subjectId);await requireActiveMembership(session,tenant,owner,{actor:false});await requireActiveMembership(session,tenant,actor);
      const created=now();
      const {rows:[row]}=await session.query(
        `/*task:insert*/ INSERT INTO crm_tasks(tenant_id,task_id,subject_id,title,details,status,owner_identity_id,due_at,reminder_at,created_at,updated_at)
         VALUES($1,$2,$3,$4,$5,'open',$6,$7::timestamptz,$8::timestamptz,$9::timestamptz,$9::timestamptz) RETURNING *`,
        [tenant,taskId,subjectId,title,details,owner,dueAt,reminderAt,created]
      );
      await appendTaskEvent(session,{tenant,eventId,taskId,subjectId,action:'created',actor,details:{status:'open'}});
      await enqueueReminder(session,{tenant,taskId,subjectId,taskVersion:Number(row.version),reminderAt});
      return mapTask(row);
    };
  }

  async function updateTask(input){
    const tenant=uuid(input.tenantId,'Tenant ID'),taskId=uuid(input.taskId,'Task ID'),expected=version(input.expectedVersion),actor=uuid(input.actorIdentityId,'Actor identity ID');
    if(input.title===undefined&&input.details===undefined&&input.status===undefined&&input.ownerIdentityId===undefined&&input.dueAt===undefined&&input.reminderAt===undefined)fail('Task update requires at least one change.');
    return tenantPool.withTransaction(tenant,async session=>{
      const {rows:[current]}=await session.query(`/*task:lock*/ SELECT *,${writerOwnerRule} FROM crm_tasks WHERE tenant_id=$1 AND task_id=$2 FOR UPDATE`,[tenant,taskId]);
      if(!current)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Task was not found.');
      if(Number(current.version)!==expected)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Task version conflict. Reload before retrying.');
      await requireActiveMembership(session,tenant,actor);
      const owner=input.ownerIdentityId===undefined?current.owner_identity_id:uuid(input.ownerIdentityId,'Owner identity ID');
      if(owner!==current.owner_identity_id){
        if(current.requires_writer_owner){
          const {rows:[member]}=await session.query('/*task:follow-up-owner*/ SELECT public.wimblo_crm_customization_role($1::uuid) AS role',[owner]);
          if(!['owner','admin','staff'].includes(member?.role))persistenceFail(PERSISTENCE_CODES.CONFLICT,'Choose an active owner, administrator or staff member.');
        }
        await requireActiveMembership(session,tenant,owner,{actor:false});
      }
      const status=input.status===undefined?current.status:oneOf(input.status,TASK_STATUSES,'Task status');
      const completedAt=status==='completed'?(current.completed_at??now()):null;
      const reminderAt=input.reminderAt===undefined?current.reminder_at:input.reminderAt===null?null:instant(input.reminderAt,'Task reminder time');
      const {rows:[row]}=await session.query(
        `/*task:update*/ UPDATE crm_tasks SET title=$3,details=$4,status=$5,owner_identity_id=$6,due_at=$7::timestamptz,reminder_at=$8::timestamptz,completed_at=$9::timestamptz,version=version+1,updated_at=$10::timestamptz
         WHERE tenant_id=$1 AND task_id=$2 AND version=$11 RETURNING *`,
        [tenant,taskId,input.title===undefined?current.title:text(input.title,'Task title',300),input.details===undefined?current.details:optionalText(input.details,'Task details',4000),status,owner,input.dueAt===undefined?current.due_at:input.dueAt===null?null:instant(input.dueAt,'Task due time'),reminderAt,completedAt,now(),expected]
      );
      if(!row)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Task version conflict. Reload before retrying.');
      const action=current.status!=='completed'&&status==='completed'?'completed':current.status==='completed'&&status!=='completed'?'reopened':current.status!=='cancelled'&&status==='cancelled'?'cancelled':'updated';
      await appendTaskEvent(session,{tenant,taskId,subjectId:current.subject_id,action,actor,details:{status}});
      await enqueueReminder(session,{tenant,taskId,subjectId:current.subject_id,taskVersion:Number(row.version),reminderAt:status==='completed'||status==='cancelled'?null:reminderAt});
      return mapTask({...row,requires_writer_owner:current.requires_writer_owner});
    });
  }

  async function processTaskReminder(input){
    const tenant=uuid(input.tenantId,'Tenant ID'),taskId=uuid(input.taskId,'Task ID'),expected=version(input.expectedTaskVersion),eventId=uuid(input.jobId,'Job ID'),at=now();
    const suppressed=reason=>({outcome:'suppressed',reason,taskId});
    return tenantPool.withTransaction(tenant,async session=>{
      const {rows:[task]}=await session.query(
        `/*task-reminder:lock*/ SELECT t.*,s.subject_id AS validated_subject_id,s.subject_type,
           wimblo_platform.active_membership(t.tenant_id,t.owner_identity_id) AS owner_active
         FROM crm_tasks t LEFT JOIN crm_subjects s ON s.tenant_id=t.tenant_id AND s.subject_id=t.subject_id
         WHERE t.tenant_id=$1 AND t.task_id=$2 FOR UPDATE OF t`,[tenant,taskId]);
      if(!task)return suppressed('missing_task');
      const {rows:[existing]}=await session.query(
        `/*task-reminder:event*/ SELECT event_id,task_id,subject_id,action FROM crm_task_events
         WHERE tenant_id=$1 AND event_id=$2`,[tenant,eventId]);
      if(existing){
        if(existing.task_id!==taskId||existing.subject_id!==task.subject_id||existing.action!=='reminder_due')persistenceFail(PERSISTENCE_CODES.CONFLICT,'Reminder event identity conflicts with another task history event.');
        return {outcome:'delivered',taskId,subjectId:task.subject_id,eventId,replayed:true};
      }
      if(!task.validated_subject_id||!task.subject_type)return suppressed('missing_subject');
      if(Number(task.version)!==expected)return suppressed('stale_task');
      if(task.status==='completed'||task.status==='cancelled')return suppressed(task.status);
      if(!task.reminder_at)return suppressed('unscheduled');
      if(new Date(task.reminder_at)>new Date(at))return suppressed('rescheduled');
      if(task.owner_active!==true)return suppressed('inactive_owner');
      await session.query(
        `/*task-reminder:event-insert*/ INSERT INTO crm_task_events(tenant_id,event_id,task_id,subject_id,action,actor_identity_id,details,occurred_at)
         VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::timestamptz)`,
        [tenant,eventId,taskId,task.subject_id,'reminder_due',task.owner_identity_id,JSON.stringify({jobId:eventId,expectedTaskVersion:expected,reminderAt:new Date(task.reminder_at).toISOString()}),at]);
      const cleared=await session.query(
        `/*task-reminder:clear*/ UPDATE crm_tasks SET reminder_at=NULL,version=version+1,updated_at=$3::timestamptz
         WHERE tenant_id=$1 AND task_id=$2 AND version=$4 RETURNING *`,[tenant,taskId,at,expected]);
      if(!cleared.rowCount)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Task reminder changed before delivery could be recorded.');
      return {outcome:'delivered',taskId,subjectId:task.subject_id,eventId,replayed:false};
    });
  }

  async function createNote(input){
    const tenant=uuid(input.tenantId,'Tenant ID'),noteId=uuid(input.noteId??randomUUID(),'Note ID'),subjectId=uuid(input.subjectId,'Subject ID'),actor=uuid(input.actorIdentityId,'Actor identity ID'),title=text(input.title,'Note title',300),body=text(input.body,'Note body',10000);
    return tenantPool.withTransaction(tenant,async session=>{
      await getSubjectWithSession(session,tenant,subjectId);await requireActiveMembership(session,tenant,actor);
      const at=now();
      const {rows:[note]}=await session.query(`/*note:insert*/ INSERT INTO crm_notes(tenant_id,note_id,subject_id,title,created_at,updated_at) VALUES($1,$2,$3,$4,$5::timestamptz,$5::timestamptz) RETURNING *`,[tenant,noteId,subjectId,title,at]);
      await session.query(`/*note-revision:insert*/ INSERT INTO crm_note_revisions(tenant_id,note_id,revision,subject_id,body,actor_identity_id,occurred_at) VALUES($1,$2,1,$3,$4,$5,$6::timestamptz)`,[tenant,noteId,subjectId,body,actor,at]);
      return mapNote(note);
    });
  }

  async function reviseNote(input){
    const tenant=uuid(input.tenantId,'Tenant ID'),noteId=uuid(input.noteId,'Note ID'),expected=version(input.expectedVersion),actor=uuid(input.actorIdentityId,'Actor identity ID'),body=text(input.body,'Note body',10000);
    return tenantPool.withTransaction(tenant,async session=>{
      const {rows:[note]}=await session.query(`/*note:lock*/ SELECT * FROM crm_notes WHERE tenant_id=$1 AND note_id=$2 FOR UPDATE`,[tenant,noteId]);
      if(!note)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Note was not found.');
      if(Number(note.version)!==expected)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Note version conflict. Reload before retrying.');
      await requireActiveMembership(session,tenant,actor);const next=Number(note.current_revision)+1,at=now();
      await session.query(`/*note-revision:insert*/ INSERT INTO crm_note_revisions(tenant_id,note_id,revision,subject_id,body,actor_identity_id,occurred_at) VALUES($1,$2,$3,$4,$5,$6,$7::timestamptz) RETURNING *`,[tenant,noteId,next,note.subject_id,body,actor,at]);
      const {rows:[updated]}=await session.query(`/*note:update*/ UPDATE crm_notes SET current_revision=$3,version=version+1,updated_at=$4::timestamptz WHERE tenant_id=$1 AND note_id=$2 AND version=$5 RETURNING *`,[tenant,noteId,next,at,expected]);
      return mapNote(updated);
    });
  }

  async function getNote(tenantId,noteId){
    const tenant=uuid(tenantId,'Tenant ID'),note=uuid(noteId,'Note ID');
    const {rows:[row]}=await tenantPool.withTenantSession(tenant,session=>session.query(`/*note:get-current*/ SELECT n.tenant_id,n.note_id,n.subject_id,n.title,n.current_revision,n.version,n.created_at,n.updated_at,r.body,r.occurred_at AS revision_occurred_at FROM crm_notes n JOIN crm_note_revisions r ON r.tenant_id=n.tenant_id AND r.note_id=n.note_id AND r.revision=n.current_revision WHERE n.tenant_id=$1 AND n.note_id=$2`,[tenant,note]));
    if(!row)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Note was not found.');return mapNoteDetail(row);
  }

  async function linkAttachment(input){
    const tenant=uuid(input.tenantId,'Tenant ID'),linkId=uuid(input.linkId??randomUUID(),'Attachment link ID'),subjectId=uuid(input.subjectId,'Subject ID'),actor=uuid(input.actorIdentityId,'Actor identity ID');
    const objectId=text(input.objectId,'Object ID',500),objectRevision=version(input.objectRevision),fileName=text(input.fileName,'File name',255);
    return tenantPool.withTransaction(tenant,async session=>{
      await getSubjectWithSession(session,tenant,subjectId);await requireActiveMembership(session,tenant,actor);
      const {rows:[object]}=await session.query(`/*object:active*/ SELECT tenant_id,object_id,revision,content_type,size_bytes,state FROM object_metadata WHERE tenant_id=$1 AND object_id=$2 AND revision=$3 AND state='active' FOR UPDATE`,[tenant,objectId,objectRevision]);
      if(!object)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Active object revision was not found.');
      const {rows:[managed]}=await session.query(`/*object:managed-document*/ SELECT 1 AS managed WHERE EXISTS(SELECT 1 FROM crm_document_revisions WHERE tenant_id=$1 AND object_id=$2 AND object_revision=$3) OR EXISTS(SELECT 1 FROM crm_document_scans WHERE tenant_id=$1 AND object_id=$2 AND object_revision=$3)`,[tenant,objectId,objectRevision]);
      if(managed)persistenceFail(PERSISTENCE_CODES.ISOLATION,'Private document objects cannot be linked through legacy attachment metadata.');
      const {rows:[row]}=await session.query(`/*attachment:insert*/ INSERT INTO crm_attachment_links(tenant_id,link_id,subject_id,object_id,object_revision,file_name,content_type,size_bytes,actor_identity_id,occurred_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::timestamptz) RETURNING *`,[tenant,linkId,subjectId,objectId,objectRevision,fileName,object.content_type,object.size_bytes,actor,now()]);
      return mapAttachment(row);
    });
  }

  async function changeSubjectOwner(input){
    const tenant=uuid(input.tenantId,'Tenant ID'),subjectId=uuid(input.subjectId,'Subject ID'),owner=optionalUuid(input.newOwnerIdentityId,'Owner identity ID'),expected=version(input.expectedVersion),actor=uuid(input.actorIdentityId,'Actor identity ID');
    return tenantPool.withTransaction(tenant,async session=>{
      // Determine the immutable subject type before taking row locks. Sales
      // conversion, stage changes and reassignment all take the write gate first.
      const subject=await getSubjectWithSession(session,tenant,subjectId);
      const sales=subject.subject_type==='lead'||subject.subject_type==='opportunity';
      if(sales)await salesWriter(session,input,tenant);
      const current=await getSubjectWithSession(session,tenant,subjectId,{lock:true});
      if(current.subject_type!==subject.subject_type||Number(current.version)!==expected)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Subject version conflict. Reload before retrying.');
      await requireActiveMembership(session,tenant,actor);
      if(sales)await salesOwner(session,owner);
      else if(owner)await requireActiveMembership(session,tenant,owner,{actor:false});
      if((current.owner_identity_id??null)===owner)fail('Subject owner must change.');
      const {rows:[updated]}=await session.query(`/*subject:owner-update*/ UPDATE crm_subjects SET owner_identity_id=$3,version=version+1,updated_at=$4::timestamptz WHERE tenant_id=$1 AND subject_id=$2 AND version=$5 RETURNING *`,[tenant,subjectId,owner,now(),expected]);
      if(!updated)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Subject version conflict. Reload before retrying.');
      if(sales){
        const isLead=current.subject_type==='lead',table=isLead?'leads':'opportunities',idColumn=isLead?'lead_id':'opportunity_id';
        const synced=await session.query(
          `/*${current.subject_type}:owner-sync*/ UPDATE ${table} SET owner_identity_id=$3,updated_at=$4::timestamptz
           WHERE tenant_id=$1 AND ${idColumn}=$2 AND owner_identity_id IS NOT DISTINCT FROM $5${isLead?" AND status<>'converted'":''}`,
          [tenant,subjectId,owner,now(),current.owner_identity_id]);
        if(synced.rowCount!==1)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Sales ownership could not be synchronized.');
      }
      await session.query(`/*ownership-event:insert*/ INSERT INTO crm_ownership_events(tenant_id,event_id,subject_id,from_owner_identity_id,to_owner_identity_id,actor_identity_id,occurred_at) VALUES($1,$2,$3,$4,$5,$6,$7::timestamptz)`,[tenant,randomUUID(),subjectId,current.owner_identity_id,owner,actor,now()]);
      return mapSubject(updated);
    });
  }

  function decodeCursor(value,tenant,subject){
    if(value==null)return null;
    try{
      if(typeof value!=='string'||value.length>1500)throw new Error();
      const parsed=JSON.parse(Buffer.from(value,'base64url').toString('utf8'));
      const validInstant=candidate=>typeof candidate==='string'&&!Number.isNaN(Date.parse(candidate))&&new Date(candidate).toISOString()===candidate;
      if(parsed.tenantId!==tenant||parsed.subjectId!==subject||!validInstant(parsed.asOf)||!validInstant(parsed.lastAt)||parsed.lastAt>parsed.asOf||!Number.isInteger(parsed.lastRank)||parsed.lastRank<1||parsed.lastRank>6||typeof parsed.lastKey!=='string'||!UUID.test(parsed.lastKey)||!Number.isSafeInteger(parsed.lastVersion)||parsed.lastVersion<1)throw new Error();
      return parsed;
    }catch{persistenceFail(PERSISTENCE_CODES.INVALID,'Timeline cursor is invalid.');}
  }

  async function listTimeline({tenantId,subjectId,limit=50,cursor=null}){
    const tenant=uuid(tenantId,'Tenant ID'),subject=uuid(subjectId,'Subject ID'),take=count(limit,'Limit',100),decoded=decodeCursor(cursor,tenant,subject),asOf=decoded?.asOf??now();
    return tenantPool.withTenantSession(tenant,async session=>{
      await getSubjectWithSession(session,tenant,subject);
      const {rows}=await session.query(`/*timeline:list*/
       WITH timeline AS (
        SELECT 'activity'::text source_kind,5 source_rank,activity_id::text source_key,1 source_version,occurred_at,created_at AS recorded_at,summary FROM crm_activities WHERE tenant_id=$1 AND subject_id=$2
        UNION ALL SELECT 'task',4,event_id::text,1,occurred_at,recorded_at,CASE WHEN action='reminder_due' THEN 'Task reminder due' ELSE 'Task ' || action END FROM crm_task_events WHERE tenant_id=$1 AND subject_id=$2
        UNION ALL SELECT 'note',3,note_id::text,revision,occurred_at,recorded_at,'Note revised' FROM crm_note_revisions WHERE tenant_id=$1 AND subject_id=$2
        UNION ALL SELECT 'attachment',2,link_id::text,object_revision,occurred_at,recorded_at,'Attachment: ' || file_name FROM crm_attachment_links WHERE tenant_id=$1 AND subject_id=$2
        UNION ALL SELECT 'ownership',1,event_id::text,1,occurred_at,recorded_at,'Owner changed' FROM crm_ownership_events WHERE tenant_id=$1 AND subject_id=$2
        UNION ALL SELECT 'text',6,message_id::text,1,created_at,created_at,CASE direction WHEN 'in' THEN 'Text received: ' ELSE 'Text sent: ' END || left(body,160) FROM sms_messages WHERE tenant_id=$1 AND party_id=ANY(public.wimblo_crm_party_group($2)) AND status IN ('received','sent','delivered','undelivered','unconfirmed','attempted')
       ) SELECT source_kind,source_rank,source_key,source_version,occurred_at,summary FROM timeline
       WHERE recorded_at <= $3::timestamptz AND occurred_at <= $3::timestamptz AND ($4::timestamptz IS NULL OR (occurred_at,source_rank,source_key,source_version) < ($4::timestamptz,$5::integer,$6::text,$7::integer))
       ORDER BY occurred_at DESC,source_rank DESC,source_key DESC,source_version DESC LIMIT $8`,[tenant,subject,asOf,decoded?.lastAt??null,decoded?.lastRank??null,decoded?.lastKey??null,decoded?.lastVersion??null,take+1]);
      const page=rows.slice(0,take).map(row=>({kind:row.source_kind,id:row.source_key,version:Number(row.source_version),occurredAt:row.occurred_at,summary:row.summary}));
      const more=rows.length>take,last=page.at(-1);
      const nextCursor=more&&last?Buffer.from(JSON.stringify({tenantId:tenant,subjectId:subject,asOf,lastAt:last.occurredAt,lastRank:Number(rows[take-1].source_rank),lastKey:last.id,lastVersion:last.version})).toString('base64url'):null;
      return {items:page,nextCursor,asOf};
    });
  }

  return Object.freeze({createPerson,createPersonIn,createContactIn,createOrganization,getParty,listParties,updateParty,createContact,listContacts,createRelationship,updateRelationship,updateDetails,updateContact,listRelationships,
    updatePipelineSettings:input=>updatePipelineSettings({tenantPool,auditService,clock},input),
    ensureDefaultPipeline,createPipeline,createLead,changeLeadStatus,convertLead,changeOpportunityStage,listOpportunityHistory,listPipelines,listLeads,listOpportunities,getSubject,getSubjectType,getTaskSubject,listTasks,getTask,getNoteSubject,listNotes,createActivity,createTask,createTaskInTransaction,updateTask,processTaskReminder,createNote,getNote,reviseNote,linkAttachment,changeSubjectOwner,listTimeline});
}
