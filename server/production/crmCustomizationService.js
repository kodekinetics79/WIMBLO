import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';

const readers=['owner','admin','staff','viewer'],writers=['owner','admin','staff'],admins=['owner','admin'];
const invalid=message=>persistenceFail(C.INVALID,message);
const conflict=message=>persistenceFail(C.CONFLICT,message);
const uuid=z.string().uuid();
const clean=(value,max)=>{
 if(typeof value!=='string'||/[\u0000-\u001f\u007f]/.test(value)||!value.isWellFormed())invalid('Invalid profile text.');
 const text=value.trim();
 if(!text||text.length>max)invalid('Invalid profile text length.');
 return text;
};
const key=text=>text.toLowerCase().normalize('NFC');

export function normalizeLabels(values){
 if(!Array.isArray(values)||values.length>50)invalid('Use at most 50 tags or list names.');
 const labels=values.map(value=>clean(value,80));
 if(labels.some(label=>label.includes(','))||new Set(labels.map(key)).size!==labels.length)invalid('Use distinct labels without commas.');
 return labels;
}

export async function authorizeCustomization(session,input,{moduleService,auditService,action='read',roles=readers}){
 const {tenantId,actorIdentityId,actorRole,auditSession}=input;
 const deny=()=>persistenceFail(C.ISOLATION,'Workspace customization is unavailable.');
 if(!roles.includes(actorRole))deny();
 await auditService.assertActor(session,tenantId,actorIdentityId,auditSession);
 const {rows:[actor]}=await session.query('/*customization:role*/ SELECT public.wimblo_crm_customization_role($1::uuid) AS role',[actorIdentityId]);
 if(actor?.role!==actorRole||!(await moduleService.authorize({tenantId,code:'core',action},session))?.allowed)deny();
 return actor.role;
}

function normalizeFields(values,definitions){
 if(!values||typeof values!=='object'||Array.isArray(values)||Object.keys(values).length>50)invalid('Invalid field values.');
 const byId=new Map(definitions.map(row=>[row.field_id,row.field_type]));
 const checked={};
 for(const [id,value] of Object.entries(values)){
  const type=byId.get(id);
  if(type==='text')checked[id]=clean(value,500);
  else if(type==='number'&&Number.isFinite(value)&&Math.abs(value)<=Number.MAX_SAFE_INTEGER)checked[id]=value;
  else if(type==='boolean'&&typeof value==='boolean')checked[id]=value;
  else if(type==='date'&&typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&!value.startsWith('0000-')&&
          Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value)checked[id]=value;
  else invalid('Invalid custom field or value.');
 }
 return checked;
}
const field=row=>({fieldId:row.field_id,label:row.label,fieldType:row.field_type,version:Number(row.version)});
const profile=(partyId,row)=>({partyId,fieldValues:row?.field_values??{},tags:row?.tags??[],lists:row?.lists??[],version:Number(row?.version??0)});

export function createCrmCustomizationService({tenantPool,moduleService,auditService,clock=()=>new Date()}={}){
 if(!tenantPool?.withTransaction||!moduleService?.authorize||!auditService?.assertActor||!auditService?.recordInTransaction)throw new TypeError('Profile transactions, module access and audit are required.');
 const transaction=(input,roles,fn)=>tenantPool.withTransaction(input.tenantId,async session=>{
  await authorizeCustomization(session,input,{moduleService,auditService,roles,action:roles===readers?'read':'write'});
  return fn(session);
 });
 const audit=(session,input,action,targetType,targetId,details)=>auditService.recordInTransaction(session,{
  tenantId:input.tenantId,actorIdentityId:input.actorIdentityId,auditSession:input.auditSession,action,targetType,targetId,details});
 const definitions=async(session,tenantId)=>(await session.query(
  '/*customization:fields*/ SELECT field_id,label,field_type,version FROM crm_field_definitions WHERE tenant_id=$1 ORDER BY created_at,field_id',[tenantId])).rows;
 const listFields=input=>transaction(input,readers,async session=>({fields:(await definitions(session,input.tenantId)).map(field)}));

 const createField=input=>transaction(input,admins,async session=>{
  const label=clean(input.label,80),{tenantId,actorIdentityId,fieldType}=input;
  if(!['text','number','date','boolean'].includes(fieldType))invalid('Invalid custom field type.');
  const fields=await definitions(session,tenantId);
  if(fields.length>=50)conflict('The workspace already has 50 fields.');
  if(fields.some(row=>key(row.label)===key(label)))conflict('This field name is already in use.');
  const {rows:[row]}=await session.query(
   '/*customization:field-create*/ INSERT INTO crm_field_definitions(tenant_id,field_id,label,field_type,owner_identity_id,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$6) RETURNING field_id,label,field_type,version',
   [tenantId,randomUUID(),label,fieldType,actorIdentityId,new Date(clock()).toISOString()]);
  await audit(session,input,'crm.field.created','crm_field',row.field_id,{fieldType,version:row.version});
  return {field:field(row)};
 });

 async function load(session,{tenantId,partyId},write){
  if(!uuid.safeParse(partyId).success)invalid('Invalid party ID.');
  const {rows:[party]}=await session.query(
   '/*customization:party*/ SELECT party_id,status FROM parties WHERE tenant_id=$1 AND party_id=$2'+(write?' FOR UPDATE':''),[tenantId,partyId]);
  if(!party)persistenceFail(C.NOT_FOUND,'Party not found.');
  if(write&&party.status!=='active')conflict('Only active records can be edited.');
  const {rows:[row]}=await session.query(
   '/*customization:profile-read*/ SELECT field_values,tags,lists,version FROM crm_party_profiles WHERE tenant_id=$1 AND party_id=$2'+(write?' FOR UPDATE':''),[tenantId,partyId]);
  return profile(party.party_id,row);
 }
 const getProfile=input=>transaction(input,readers,async session=>({profile:await load(session,input,false)}));
 const saveProfile=input=>transaction(input,writers,async session=>{
  const {tenantId,partyId,expectedVersion,actorIdentityId}=input;
  if(!Number.isSafeInteger(expectedVersion)||expectedVersion<0)invalid('A saved profile version is required.');
  const current=await load(session,input,true);
  if(current.version!==expectedVersion)conflict('The profile has changed.');
  const values=normalizeFields(input.fieldValues,await definitions(session,tenantId));
  const tags=normalizeLabels(input.tags),lists=normalizeLabels(input.lists);
  if(!current.version&&!Object.keys(values).length&&!tags.length&&!lists.length)invalid('An empty profile does not require saving.');
  const {rows:[saved]}=await session.query(
   '/*customization:profile-save*/ INSERT INTO crm_party_profiles(tenant_id,party_id,field_values,tags,lists,updated_by_identity_id,created_at,updated_at) '+
   'VALUES($1,$2,$3::jsonb,$4::text[],$5::text[],$6,$7,$7) ON CONFLICT(tenant_id,party_id) DO UPDATE SET '+
   'field_values=EXCLUDED.field_values,tags=EXCLUDED.tags,lists=EXCLUDED.lists,updated_by_identity_id=EXCLUDED.updated_by_identity_id,'+
   'updated_at=EXCLUDED.updated_at,version=crm_party_profiles.version+1 WHERE crm_party_profiles.version=$8 RETURNING party_id,field_values,tags,lists,version',
   [tenantId,partyId,JSON.stringify(values),tags,lists,actorIdentityId,new Date(clock()).toISOString(),expectedVersion]);
  if(!saved)conflict('The profile has changed.');
  await audit(session,input,'crm.profile.updated','party',saved.party_id,{fromVersion:expectedVersion,toVersion:saved.version,
   fieldCount:Object.keys(values).length,tagCount:tags.length,listCount:lists.length});
  return {profile:profile(saved.party_id,saved)};
 });
 return Object.freeze({listFields,createField,getProfile,saveProfile});
}
