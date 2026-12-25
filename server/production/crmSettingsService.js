import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {createSensitiveAuditService} from './sensitiveAuditService.js';
import {DEFAULT_ORGANIZATION_TYPE,MAX_TERM_LENGTH,ORGANIZATION_TYPES,TERM_CHARACTERS,TERMS,sameWording} from '../../shared/organizationWording.js';

const supportedLocale=value=>{
 try{return Intl.DateTimeFormat.supportedLocalesOf([value],{localeMatcher:'lookup'}).length===1;}
 catch{return false;}
};
const namedZone=value=>{
 if(/^[+-]/.test(value))return false;
 try{new Intl.DateTimeFormat('en',{timeZone:value});return true;}
 catch{return false;}
};
const fields={
 brandingName:z.string().trim().min(1).max(200).regex(/^[^\u0000-\u001f\u007f-\u009f]+$/u),
 locale:z.string().trim().min(1).max(64).refine(supportedLocale).transform(value=>Intl.getCanonicalLocales(value)[0]),
 defaultCurrency:z.string().trim().regex(/^[a-zA-Z]{3}$/).toUpperCase(),
 displayTimezone:z.string().trim().min(1).max(64).refine(namedZone)
};
const term=z.string().trim().min(1).max(MAX_TERM_LENGTH).regex(TERM_CHARACTERS);
const vocabulary={
 organizationType:z.enum(Object.keys(ORGANIZATION_TYPES)),
 wording:z.object(Object.fromEntries(Object.keys(TERMS).map(key=>[key,z.object({singular:term,plural:term}).strict().optional()]))).strict()
};
const schema=z.object({...fields,...vocabulary}).strict();
// Optional on writes so that a client which predates these two never erases saved values.
const updateSchema=z.object({...fields,organizationType:vocabulary.organizationType.optional(),wording:vocabulary.wording.optional(),
 expectedVersion:z.number().int().min(1).max(2147483647)}).strict();
const unchanged=(key,next,prior)=>key==='wording'?sameWording(next,prior):next===prior;
const uuid=z.string().uuid();
const denied=()=>persistenceFail(C.ISOLATION,'Workspace settings are unavailable.');
const conflict=()=>persistenceFail(C.CONFLICT,'Workspace settings changed. Reload before saving.');
function authorize(session,write){
 const {tenantId,identityId,tenant,membership}=session??{};
 const roles=write?['owner','admin']:['owner','admin','staff','viewer'];
 if(!uuid.safeParse(tenantId).success||!uuid.safeParse(identityId).success||
    tenant?.tenantId!==tenantId||tenant.status!=='active'||membership?.tenantId!==tenantId||
    membership.identityId!==identityId||membership.status!=='active'||!roles.includes(membership.role))denied();
 return {tenantId,identityId,role:membership.role};
}

// Only select the public preferences. Do not project arbitrary module config or edit
// the organization's legal name, financial records, document residency or module state.
async function current(db,{tenantId,identityId,role},write){
 const {rows:[row]}=await db.query(`/*settings:current*/ SELECT m.version,t.name,
   m.config->'brandingName' AS branding_name,m.config->'locale' AS locale,
   m.config->'defaultCurrency' AS default_currency,m.config->'displayTimezone' AS display_timezone,
   m.config->'organizationType' AS organization_type,m.config->'wording' AS wording
  FROM wimblo_platform.tenant_modules m JOIN tenants t ON t.tenant_id=m.tenant_id
  WHERE m.tenant_id=$1 AND m.module_key='core' AND t.status='active'
   AND wimblo_platform.membership_role($1,$2)=$3
   AND ${write?"m.state='enabled' FOR UPDATE OF m":"m.state IN ('enabled','suspended','retiring')"}`,
  [tenantId,identityId,role]);
 if(!row)denied();
 const parsed=schema.safeParse({
  brandingName:row.branding_name??row.name,locale:row.locale??'en-US',
  defaultCurrency:row.default_currency??'USD',displayTimezone:row.display_timezone??'UTC',
  organizationType:row.organization_type??DEFAULT_ORGANIZATION_TYPE,wording:row.wording??{}
 });
 if(!parsed.success)persistenceFail(C.UNAVAILABLE,'Stored workspace preferences need review.');
 return {version:Number(row.version),...parsed.data};
}

export function createCrmSettingsService({tenantPool,auditService}={}){
 if(typeof tenantPool?.withTransaction!=='function')throw new TypeError('Workspace settings require tenant transactions.');
 const audit=auditService??createSensitiveAuditService({tenantPool});
 async function read(session){
  const actor=authorize(session,false);
  return tenantPool.withTransaction(actor.tenantId,db=>current(db,actor,false),{readOnlySnapshot:true});
 }
 async function update(session,input){
  const actor=authorize(session,true),{tenantId,identityId,role}=actor;
  const parsed=updateSchema.safeParse(input);
  if(!parsed.success)persistenceFail(C.INVALID,'Workspace settings are invalid.');
  const {expectedVersion,...preferences}=parsed.data;
  return tenantPool.withTransaction(tenantId,async db=>{
   // Serialize with moduleService transitions, then reuse the Core admin guard from
   // migration 32. It locks the active identity, membership, tenant and enabled Core row.
   await db.query("/*settings:lifecycle*/ SELECT pg_advisory_xact_lock(hashtextextended('wimblo:module:' || $1::text,0))",[tenantId]);
   const {rows:[authority]}=await db.query('SELECT public.wimblo_crm_schedule_role($1::uuid) AS role',[identityId]);
   if(authority?.role!==role)denied();
   const before=await current(db,actor,true);
   if(before.version!==expectedVersion)conflict();
   const changedKeys=Object.keys(preferences).filter(key=>!unchanged(key,preferences[key],before[key]));
   if(!changedKeys.length)return before;
   const {rows:[saved]}=await db.query(`/*settings:update*/ UPDATE wimblo_platform.tenant_modules
    SET config=config || $3::jsonb,version=version+1,updated_at=now()
    WHERE tenant_id=$1 AND module_key='core' AND state='enabled' AND version=$2
     AND jsonb_typeof(config)='object' RETURNING version`,[tenantId,expectedVersion,JSON.stringify(preferences)]);
   if(!saved)conflict();
   // The same event identity and action let the module-event audit mirror deduplicate
   // the explicit audit record. Neither history contains old or new preference values or words.
   const eventId=randomUUID(),details={changedKeys,version:Number(saved.version)};
   await audit.recordInTransaction(db,{tenantId,actorIdentityId:identityId,auditSession:session,
    action:'access.workspace.settings_updated',targetType:'module',targetId:eventId,details});
   await db.query(`INSERT INTO wimblo_platform.module_events(tenant_id,event_id,module_key,event_type,actor_identity_id,details)
    VALUES($1,$2,'core','workspace.settings_updated',$3,$4::jsonb)`,[tenantId,eventId,identityId,JSON.stringify(details)]);
   return {...before,...preferences,version:Number(saved.version)};
  });
 }
 return Object.freeze({read,update});
}
