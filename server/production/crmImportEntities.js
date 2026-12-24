import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
import {normalizeContact} from './crmRepository.js';

const PARTY_TYPES=new Set(['people','organizations']);
const CONTACT_TYPES=new Set(['email','phone','address','website']);
const RELATIONSHIP_TYPES=new Set(['employee','owner','member','parent','partner','other']);
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const invalid=(field,code='INVALID_VALUE')=>{throw Object.assign(new Error('Invalid import row value.'),{field,code});};
const oneOf=(value,allowed,field)=>{if(!allowed.has(value))invalid(field);return value;};
const isoDate=value=>{
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value)||value.startsWith('0000'))invalid('effective_from');
 const date=new Date(value);
 if(!Number.isFinite(date.getTime())||date.toISOString().slice(0,10)!==value)invalid('effective_from');
 return value;
};
const normalizeInputContact=(type,value)=>{
 // Use the same canonicalization as manually created contact points, but refuse
 // values whose apparent meaning would otherwise be silently discarded.
 if(type==='email'&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value))invalid('value');
 if(type==='phone'&&!/^[+\d\s().-]+$/.test(value))invalid('value');
 if(type==='website'){
  try{
   if(/\s/.test(value)||(/:\/\//.test(value)&&!/^https?:\/\//i.test(value)))invalid('value');
   const url=new URL(/^https?:\/\//i.test(value)?value:`https://${value}`);
   if(!url.hostname||url.username||url.password||!['http:','https:'].includes(url.protocol))invalid('value');
  }catch{invalid('value');}
 }
 let normalized;
 try{normalized=normalizeContact(type,value);}catch{invalid('value');}
 if(!normalized||Array.from(normalized).length>320)invalid('value','MAX_LENGTH');
 if(type==='phone'&&!/^\+?\d{7,15}$/.test(normalized))invalid('value');
 return normalized;
};
const template=(mapping,fieldLimits,transform,optional=[])=>Object.freeze({
 mapping:Object.freeze(mapping),fieldLimits:Object.freeze(fieldLimits),required:Object.freeze(Object.values(mapping).filter(field=>!optional.includes(field))),optional:Object.freeze(optional),strictHeaders:true,transform
});
const templates=Object.freeze({
 organizations:template({externalKey:'external_key',displayName:'display_name',legalName:'legal_name',existingPartyId:'existing_party_id'},{external_key:300,display_name:200,legal_name:240,existing_party_id:36},raw=>{
  const chosen=raw.existing_party_id||null;
  if(chosen&&!UUID.test(chosen))invalid('existing_party_id');
  return {displayName:raw.display_name,legalName:raw.legal_name,existingPartyId:chosen?.toLowerCase()??null};
 },['existing_party_id']),
 contacts:template({externalKey:'external_key',partyType:'party_type',partyExternalKey:'party_external_key',type:'type',value:'value'},{external_key:300,party_type:13,party_external_key:300,type:7,value:500},raw=>{
  const partyType=oneOf(raw.party_type,PARTY_TYPES,'party_type'),type=oneOf(raw.type,CONTACT_TYPES,'type');
  return {partyType,partyExternalKey:raw.party_external_key,type,value:raw.value,normalizedValue:normalizeInputContact(type,raw.value)};
 }),
 relationships:template({externalKey:'external_key',fromPartyType:'from_party_type',fromPartyExternalKey:'from_party_external_key',toPartyType:'to_party_type',toPartyExternalKey:'to_party_external_key',type:'type',effectiveFrom:'effective_from'},{external_key:300,from_party_type:13,from_party_external_key:300,to_party_type:13,to_party_external_key:300,type:8,effective_from:10},raw=>({
  fromPartyType:oneOf(raw.from_party_type,PARTY_TYPES,'from_party_type'),fromPartyExternalKey:raw.from_party_external_key,toPartyType:oneOf(raw.to_party_type,PARTY_TYPES,'to_party_type'),toPartyExternalKey:raw.to_party_external_key,type:oneOf(raw.type,RELATIONSHIP_TYPES,'type'),effectiveFrom:isoDate(raw.effective_from)
 }))
});
export function parseExtendedCsv(csv,entityType,parseCsv){
 if(!Object.hasOwn(templates,entityType))persistenceFail(PERSISTENCE_CODES.INVALID,'Import entity type is invalid.');
 return parseCsv(csv,templates[entityType]);
}

const conflict=(row,message)=>persistenceFail(PERSISTENCE_CODES.CONFLICT,`Import row ${row.rowNumber}: ${message}`);
const compare=(left,right)=>left<right?-1:left>right?1:0;
const ordered=rows=>[...rows].sort((a,b)=>compare(a.externalKey,b.externalKey));
const nameKey=value=>value.trim().replace(/\s+/gu,' ').toLowerCase();
const refKey=(type,key)=>JSON.stringify([type,key]);
const ref=(type,key)=>({type,key});
const version=value=>Number.isSafeInteger(Number(value))&&Number(value)>=1?Number(value):null;

// Resolve only tenant/source-specific typed keys. No name matching, guessed IDs,
// or fallback to another source system. Include the original source mapping and
// canonical party versions in the preview digest, then lock/recheck on commit.
async function resolveParties(session,{tenantId,sourceSystem,parsed,lock},extractRefs){
 const unique=new Map();
 for(const row of parsed.rows)for(const requested of extractRefs(row))unique.set(refKey(requested.type,requested.key),requested);
 const requested=[...unique.values()].sort((a,b)=>compare(a.type,b.type)||compare(a.key,b.key));
 const found=new Map();
 if(requested.length){
  const {rows}=await session.query(
   `/*import-entity:references*/ SELECT m.entity_type,m.external_key,m.target_subject_id,m.source_row_hash,m.target_version,p.version AS current_target_version,p.party_type,p.status
     FROM crm_import_source_mappings m JOIN parties p ON p.tenant_id=m.tenant_id AND p.party_id=m.target_subject_id
     JOIN unnest($3::text[],$4::text[]) AS wanted(entity_type,external_key) ON wanted.entity_type=m.entity_type AND wanted.external_key=m.external_key
     WHERE m.tenant_id=$1 AND m.source_system=$2 AND m.entity_type IN ('people','organizations')
     ORDER BY m.entity_type,m.external_key${lock?' FOR UPDATE OF m,p':''}`,
   [tenantId,sourceSystem,requested.map(item=>item.type),requested.map(item=>item.key)]
  );
  for(const candidate of rows)found.set(refKey(candidate.entity_type,candidate.external_key),candidate);
 }
 return (row,requestedRef)=>{
  const resolved=found.get(refKey(requestedRef.type,requestedRef.key)),expectedType=requestedRef.type==='people'?'person':'organization';
  const current=resolved&&version(resolved.current_target_version);
  if(!resolved||resolved.party_type!==expectedType||resolved.status!=='active'||!current||current!==version(resolved.target_version))conflict(row,'Party source reference is missing, inactive or stale and needs review.');
  return {partyId:resolved.target_subject_id,partyVersion:current,sourceRowHash:resolved.source_row_hash};
 };
}
const rejectChanged=(row,mapping)=>{
 if(mapping&&mapping.source_row_hash!==row.rowHash)conflict(row,'Mapped record changed; review it manually before importing.');
};
const ensureResultVersion=(result,row)=>{
 const value=version(result.rows[0]?.version);
 if(!value)conflict(row,'Target record changed or was not created.');
 return value;
};

async function resolveOrganizations(session,{tenantId,sourceSystem,parsed,byKey,lock}){
 const facts=new Map(),names=new Map(),targets=new Set();
 for(const row of ordered(parsed.rows)){
  const mapping=byKey.get(row.externalKey);
  for(const name of new Set([nameKey(row.displayName),nameKey(row.legalName)])){
   if(names.has(name))conflict(row,'Duplicate organization name in this file; review the rows.');
   names.set(name,row.externalKey);
  }
  if(mapping&&row.existingPartyId&&mapping.target_subject_id!==row.existingPartyId)conflict(row,'Selected organization differs from the existing source mapping; review the row.');
  const chosenTarget=mapping?.target_subject_id??row.existingPartyId;
  if(chosenTarget){
   if(targets.has(chosenTarget))conflict(row,'Duplicate target organization in this file; review the rows.');
   targets.add(chosenTarget);
  }
  if(row.existingPartyId){
   const {rows:[selected]}=await session.query(
    `/*import-entity:organization-link*/ SELECT p.party_id,p.version
      FROM parties p JOIN organizations o ON o.tenant_id=p.tenant_id AND o.party_id=p.party_id
      WHERE p.tenant_id=$1 AND p.party_id=$2 AND p.party_type='organization' AND p.status='active'
      AND p.display_name=$3 AND o.legal_name=$4
      AND NOT EXISTS(SELECT 1 FROM crm_import_source_mappings m WHERE m.tenant_id=$1 AND m.source_system=$5 AND m.entity_type='organizations' AND m.target_subject_id=p.party_id AND m.external_key<>$6)${lock?' FOR UPDATE OF p,o':''}`,
    [tenantId,row.existingPartyId,row.displayName,row.legalName,sourceSystem,row.externalKey]
   );
   const selectedVersion=version(selected?.version);
   if(!selected||!selectedVersion||mapping&&(selectedVersion!==version(mapping.current_target_version)||mapping.source_row_hash!==row.rowHash))conflict(row,'Selected organization is unavailable, already mapped in this source, or its names or mapping changed; review it.');
   // A selected existing record is only an explicit link, never an overwrite.
   facts.set(row.externalKey,mapping?{}:{linkedTargetId:selected.party_id,linkedTargetVersion:selectedVersion});
   continue;
  }
  const {rows:[duplicate]}=await session.query(
   `/*import-entity:organization-duplicate*/ SELECT p.party_id FROM parties p JOIN organizations o ON o.tenant_id=p.tenant_id AND o.party_id=p.party_id
     WHERE p.tenant_id=$1 AND p.party_type='organization' AND ($4::uuid IS NULL OR p.party_id<>$4)
     AND (lower(regexp_replace(btrim(p.display_name),'[[:space:]]+',' ','g')) IN (lower(regexp_replace(btrim($2::text),'[[:space:]]+',' ','g')),lower(regexp_replace(btrim($3::text),'[[:space:]]+',' ','g')))
      OR lower(regexp_replace(btrim(o.legal_name),'[[:space:]]+',' ','g')) IN (lower(regexp_replace(btrim($2::text),'[[:space:]]+',' ','g')),lower(regexp_replace(btrim($3::text),'[[:space:]]+',' ','g'))))
     LIMIT 1`,
   [tenantId,row.displayName,row.legalName,mapping?.target_subject_id??null]
  );
  if(duplicate)conflict(row,'Duplicate organization name; select and review the existing record before importing.');
  facts.set(row.externalKey,{});
 }
 return facts;
}
async function applyOrganization(session,{tenantId,row,mapping,now,targetId}){
 if(mapping){
  const {rows:[party]}=await session.query(
   `/*import-entity:organization-party-update*/ UPDATE parties SET display_name=$3,version=version+1,updated_at=$4
     WHERE tenant_id=$1 AND party_id=$2 AND version=$5 AND party_type='organization' AND status='active' RETURNING version`,
   [tenantId,mapping.target_subject_id,row.displayName,now,mapping.target_version]
  );
  if(!party||!version(party.version))conflict(row,'Organization target is stale or changed.');
  const updated=await session.query(
   '/*import-entity:organization-update*/ UPDATE organizations SET legal_name=$3,updated_at=$4 WHERE tenant_id=$1 AND party_id=$2',
   [tenantId,mapping.target_subject_id,row.legalName,now]
  );
  if(updated.rowCount!==1)conflict(row,'Organization subtype is missing or changed.');
  return {targetId:mapping.target_subject_id,targetVersion:version(party.version),targetType:'party',action:'party.updated'};
 }
 await session.query(
  "/*import-entity:organization-party-insert*/ INSERT INTO parties(tenant_id,party_id,party_type,display_name,status,created_at,updated_at) VALUES($1,$2,'organization',$3,'active',$4,$4)",
  [tenantId,targetId,row.displayName,now]
 );
 await session.query(
  '/*import-entity:organization-insert*/ INSERT INTO organizations(tenant_id,party_id,legal_name,created_at,updated_at) VALUES($1,$2,$3,$4,$4)',
  [tenantId,targetId,row.legalName,now]
 );
 await session.query(
  "/*import-entity:organization-subject-insert*/ INSERT INTO crm_subjects(tenant_id,subject_id,subject_type,party_id,created_at,updated_at) VALUES($1,$2,'party',$2,$3,$3)",
  [tenantId,targetId,now]
 );
 return {targetId,targetVersion:1,targetType:'party',action:'party.created'};
}

async function resolveContacts(session,scope){
 const {tenantId,parsed,byKey}=scope;
 const lookup=await resolveParties(session,scope,row=>[ref(row.partyType,row.partyExternalKey)]);
 const facts=new Map(),seen=new Set();
 for(const row of ordered(parsed.rows)){
  const mapping=byKey.get(row.externalKey);rejectChanged(row,mapping);
  const party=lookup(row,ref(row.partyType,row.partyExternalKey)),identity=JSON.stringify([row.type,row.normalizedValue]);
  if(seen.has(identity))conflict(row,'Duplicate normalized contact in this file; review the rows.');
  seen.add(identity);
  const {rows:[existing]}=await session.query(
   '/*import-entity:contact-duplicate*/ SELECT contact_id,party_id,status FROM contact_points WHERE tenant_id=$1 AND type=$2 AND normalized_value=$3',
   [tenantId,row.type,row.normalizedValue]
  );
  if(mapping){
   if(!existing||existing.contact_id!==mapping.target_subject_id||existing.party_id!==party.partyId||existing.status!=='active')conflict(row,'Mapped contact no longer matches its intended active record; review it.');
  }else if(existing)conflict(row,'Duplicate normalized contact; review the existing record.');
  facts.set(row.externalKey,{party});
 }
 return facts;
}
async function applyContact(session,{tenantId,row,mapping,facts,now,targetId}){
 if(mapping)conflict(row,'Mapped contact changes require manual review.');
 const result=await session.query(
  "/*import-entity:contact-insert*/ INSERT INTO contact_points(tenant_id,contact_id,party_id,type,normalized_value,display_value,is_primary,verified_at,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,false,NULL,$7,$7) RETURNING version",
  [tenantId,targetId,facts.party.partyId,row.type,row.normalizedValue,row.value,now]
 );
 return {targetId,targetVersion:ensureResultVersion(result,row),targetType:'contact',action:'contact.created'};
}
async function resolveRelationships(session,scope){
 const {tenantId,parsed,byKey}=scope;
 const lookup=await resolveParties(session,scope,row=>[ref(row.fromPartyType,row.fromPartyExternalKey),ref(row.toPartyType,row.toPartyExternalKey)]);
 const facts=new Map(),seen=new Set();
 for(const row of ordered(parsed.rows)){
  const mapping=byKey.get(row.externalKey);rejectChanged(row,mapping);
  const fromParty=lookup(row,ref(row.fromPartyType,row.fromPartyExternalKey)),toParty=lookup(row,ref(row.toPartyType,row.toPartyExternalKey));
  if(fromParty.partyId===toParty.partyId)conflict(row,'A relationship cannot link the same party.');
  const identity=JSON.stringify([fromParty.partyId,toParty.partyId,row.type]);
  if(seen.has(identity))conflict(row,'Duplicate active relationship in this file; review the rows.');
  seen.add(identity);
  const {rows:[existing]}=await session.query(
   "/*import-entity:relationship-duplicate*/ SELECT relationship_id,status,effective_from::text AS effective_from FROM relationships WHERE tenant_id=$1 AND from_party_id=$2 AND to_party_id=$3 AND type=$4 AND status='active'",
   [tenantId,fromParty.partyId,toParty.partyId,row.type]
  );
  if(mapping){
   if(!existing||existing.relationship_id!==mapping.target_subject_id||existing.status!=='active'||existing.effective_from!==row.effectiveFrom)conflict(row,'Mapped relationship no longer matches its intended active record; review it.');
  }else if(existing)conflict(row,'Duplicate active relationship; review the existing record.');
  facts.set(row.externalKey,{fromParty,toParty});
 }
 return facts;
}
async function applyRelationship(session,{tenantId,row,mapping,facts,now,targetId}){
 if(mapping)conflict(row,'Mapped relationship changes require manual review.');
 const result=await session.query(
  "/*import-entity:relationship-insert*/ INSERT INTO relationships(tenant_id,relationship_id,from_party_id,to_party_id,type,status,effective_from,created_at,updated_at) VALUES($1,$2,$3,$4,$5,'active',$6::date,$7,$7) RETURNING version",
  [tenantId,targetId,facts.fromParty.partyId,facts.toParty.partyId,row.type,row.effectiveFrom,now]
 );
 return {targetId,targetVersion:ensureResultVersion(result,row),targetType:'relationship',action:'relationship.created'};
}
const adapters=Object.freeze({
 organizations:Object.freeze({
  snapshotJoin:'JOIN organizations o ON o.tenant_id=m.tenant_id AND o.party_id=m.target_subject_id JOIN parties p ON p.tenant_id=o.tenant_id AND p.party_id=o.party_id',
  resolve:resolveOrganizations,apply:applyOrganization
 }),
 contacts:Object.freeze({
  snapshotJoin:'JOIN contact_points p ON p.tenant_id=m.tenant_id AND p.contact_id=m.target_subject_id',
  resolve:resolveContacts,apply:applyContact
 }),
 relationships:Object.freeze({
  snapshotJoin:'JOIN relationships p ON p.tenant_id=m.tenant_id AND p.relationship_id=m.target_subject_id',
  resolve:resolveRelationships,apply:applyRelationship
 })
});
export function getExtendedImportAdapter(entityType){
 if(!Object.hasOwn(adapters,entityType))persistenceFail(PERSISTENCE_CODES.INVALID,'Import entity type is invalid.');
 return adapters[entityType];
}
