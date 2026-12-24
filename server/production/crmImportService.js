import {createHash,createHmac,randomUUID,timingSafeEqual} from 'node:crypto';
import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
import {parseExtendedCsv,getExtendedImportAdapter} from './crmImportEntities.js';

// shortcut: commit runs ~5 statements per row one by one in a single transaction, so rows are capped at 1000 (~5000 round trips). Batch the inserts with unnest before raising this.
export const IMPORT_LIMITS=Object.freeze({maxBytes:1024*1024,maxRows:1000,maxColumns:64,maxCellBytes:4096});
const REQUIRED=['external_key','display_name','first_name','last_name'];
const IMPORT_ROLES=new Set(['owner','admin']);
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fail=message=>persistenceFail(PERSISTENCE_CODES.INVALID,message);
const digest=value=>createHash('sha256').update(value).digest('hex');
const MAPPING=Object.freeze({externalKey:'external_key',displayName:'display_name',firstName:'first_name',lastName:'last_name'});
const FIELD_LIMITS=Object.freeze({external_key:300,display_name:200,first_name:120,last_name:160,existing_party_id:36});
const compareKeys=(left,right)=>left<right?-1:left>right?1:0;

function parseCells(source){
 const rows=[];let row=[],cell='',quoted=false,afterQuote=false;
 for(let index=0;index<source.length;index++){
  const char=source[index];
  if(char==='\0')fail('CSV contains a NUL byte.');
  if(quoted){
   if(char==='"'){
    if(source[index+1]==='"'){cell+='"';index++;}
    else {quoted=false;afterQuote=true;}
   }else cell+=char;
   continue;
  }
  if(afterQuote&&char!==','&&char!=='\n'&&char!=='\r')fail('CSV quote is malformed.');
  if(char==='"'){if(cell.length||afterQuote)fail('CSV quote is malformed.');quoted=true;continue;}
  if(char===','){row.push(cell);cell='';afterQuote=false;continue;}
  if(char==='\n'||char==='\r'){
   if(char==='\r'&&source[index+1]==='\n')index++;
   const nonblank=row.length>0||cell.length>0||afterQuote;
   row.push(cell);cell='';afterQuote=false;
   if(nonblank)rows.push(row);
   row=[];
   continue;
  }
  cell+=char;
 }
 if(quoted)fail('CSV quote is malformed.');
 if(cell||row.length||afterQuote){row.push(cell);rows.push(row);}
 return rows;
}

// Shared strict CSV parser. The people mapping digest and legacy row hashes stay unchanged
// for files without explicit link metadata; extended types share limits and validation.
export function parseCsv(csv,{required,fieldLimits,mapping,optional=[],strictHeaders=true,transform=()=>({})}){
 if(typeof csv!=='string')fail('CSV text is required.');
 if(csv.includes('\uFFFD'))fail('CSV encoding is invalid.');
 const bytes=Buffer.byteLength(csv,'utf8');
 if(bytes<1||bytes>IMPORT_LIMITS.maxBytes)fail('CSV byte limit was exceeded.');
 const matrix=parseCells(csv.startsWith('\uFEFF')?csv.slice(1):csv);
 if(!matrix.length)fail('CSV header is required.');
 const headers=matrix[0].map(value=>value.trim());
 if(headers.length>IMPORT_LIMITS.maxColumns||headers.some(value=>!value)||new Set(headers).size!==headers.length)fail('CSV headers are invalid.');
 for(const name of required)if(!headers.includes(name))fail('CSV required header is missing.');
 const ignoredColumnCount=headers.filter(name=>!required.includes(name)&&!optional.includes(name)).length;
 if(strictHeaders&&ignoredColumnCount)fail('CSV contains an unsupported header.');
 if(matrix.length===1)fail('CSV must contain at least one data row.');
 if(matrix.length-1>IMPORT_LIMITS.maxRows)fail('CSV row limit was exceeded.');
 const rows=[],errors=[],externalKeys=new Set();
 for(let i=1;i<matrix.length;i++){
  const values=matrix[i];
  if(values.some(value=>Buffer.byteLength(value,'utf8')>IMPORT_LIMITS.maxCellBytes))fail('CSV cell limit was exceeded.');
  if(values.length!==headers.length){errors.push({rowNumber:i+1,field:'row',code:'COLUMN_COUNT'});continue;}
  const raw=Object.fromEntries(headers.map((name,index)=>[name,values[index].trim()]));
  const missing=required.find(name=>!raw[name]);
  if(missing){errors.push({rowNumber:i+1,field:missing,code:'REQUIRED'});continue;}
  const tooLong=[...required,...optional].find(name=>raw[name]&&fieldLimits[name]!==undefined&&Array.from(raw[name]).length>fieldLimits[name]);
  if(tooLong){errors.push({rowNumber:i+1,field:tooLong,code:'MAX_LENGTH'});continue;}
  if(externalKeys.has(raw.external_key)){errors.push({rowNumber:i+1,field:'external_key',code:'DUPLICATE_EXTERNAL_KEY'});continue;}
  externalKeys.add(raw.external_key);
  let fields;
  try{fields=transform(raw);}
  catch(error){
   // Only controlled, bounded row issues are returned to the browser. Never expose raw cells/errors.
   if(![...required,...optional].includes(error?.field)||typeof error.code!=='string'||!/^[A-Z_]{2,40}$/.test(error.code))throw error;
   errors.push({rowNumber:i+1,field:error.field,code:error.code});continue;
  }
  const sourceFields=strictHeaders?Object.fromEntries([...required,...optional].filter(name=>name in raw).map(name=>[name,raw[name]])):{...raw};delete sourceFields.existing_party_id;
  rows.push({rowNumber:i+1,externalKey:raw.external_key,...fields,rowHash:digest(JSON.stringify(sourceFields))});
 }
 return {rows,errors:errors.slice(0,100),rowCount:matrix.length-1,validCount:rows.length,invalidCount:errors.length,ignoredColumnCount,byteCount:bytes,sourceSha256:digest(Buffer.from(csv,'utf8')),mappingSha256:digest(JSON.stringify(mapping))};
}

export function parsePeopleCsv(csv){
 return parseCsv(csv,{required:REQUIRED,fieldLimits:FIELD_LIMITS,mapping:MAPPING,optional:['existing_party_id'],strictHeaders:false,transform:raw=>{
  if(raw.existing_party_id&&!UUID.test(raw.existing_party_id))throw Object.assign(new Error('Invalid selected party ID.'),{field:'existing_party_id',code:'INVALID_ID'});
  return {displayName:raw.display_name,firstName:raw.first_name,lastName:raw.last_name,existingPartyId:raw.existing_party_id?.toLowerCase()||null};
 }});
}

const entityTypeOf=input=>{
 const type=input.entityType===undefined?'people':input.entityType;
 if(!['people','organizations','contacts','relationships'].includes(type))fail('Import entity type is invalid.');
 return type;
};
const parseEntity=(csv,entityType)=>entityType==='people'?parsePeopleCsv(csv):parseExtendedCsv(csv,entityType,parseCsv);

const importIdentity=input=>{
 const key=typeof input.idempotencyKey==='string'?input.idempotencyKey.trim():'',source=typeof input.sourceSystem==='string'?input.sourceSystem.trim():'';
 const actor=typeof input.actorIdentityId==='string'?input.actorIdentityId.toLowerCase():'';
 if(!key||key.length>200||!source||source.length>120||!UUID.test(actor))fail('Import identity is invalid.');
 return {key,source,actor};
};

async function assertActiveActor(session,tenantId,actorIdentityId){
 const {rows:[member]}=await session.query('/*import-actor:active*/ SELECT wimblo_platform.active_membership($1,$2) AS active',[tenantId,actorIdentityId]);
 if(member?.active!==true)persistenceFail(PERSISTENCE_CODES.ISOLATION,'An active tenant membership is required for import.');
}
// Serialize imports per tenant so a competing import cannot create an unmapped duplicate
// while another import is committing. Canonical manual creation remains a reviewed race.
async function lockImport(session,tenantId){
 await session.query("/*import-tenant:lock*/ SELECT pg_advisory_xact_lock(hashtext('wimblo:crm-import'),hashtext($1::text))",[tenantId]);
}

async function authorize(moduleService,input){
 if(!IMPORT_ROLES.has(input.actorRole))persistenceFail(PERSISTENCE_CODES.ISOLATION,'An authorized import role is required.');
 const result=await moduleService.authorize({tenantId:input.tenantId,code:'core',action:'write'});
 if(!result?.allowed)persistenceFail(PERSISTENCE_CODES.ISOLATION,'Import capability is unavailable.');
}

const publicReversal=receipt=>({batchId:receipt.batchId,entityType:receipt.entityType,reversedCount:receipt.reversedCount,reversedAt:receipt.reversedAt});

const mapBatch=row=>({
 batchId:row.batch_id,idempotencyKey:row.idempotency_key,sourceSystem:row.source_system,entityType:row.entity_type,status:row.status,
 sourceSha256:row.source_sha256,mappingSha256:row.mapping_sha256,previewSha256:row.preview_sha256,rowCount:Number(row.row_count),
 validCount:Number(row.valid_count),invalidCount:Number(row.invalid_count),insertedCount:Number(row.inserted_count),
 updatedCount:Number(row.updated_count),unchangedCount:Number(row.unchanged_count),version:Number(row.version),expiresAt:row.expires_at,
 ...(row.reversal_receipt?{reversal:publicReversal(row.reversal_receipt)}:{})
});

// Mirrors crmRepository appendEvent. The event records source identity, not raw CSV rows.
async function appendImportEvent(session,{tenantId,targetId,targetType,action,batch,externalKey,at}){
 if(!['party','contact','relationship'].includes(targetType))fail('Import target type is invalid.');
 const adapter=reversalKinds[batch.entity_type],base=`/*import-party-event:insert*/ INSERT INTO party_events(tenant_id,event_id,target_type,target_id,action,actor_identity_id,details,at)`;
 // Fingerprint only records that this batch actually creates. An update or
 // explicit existing-record link must never qualify as a fresh creation proof.
 const creation=action===`${targetType}.created`;
 if(creation&&(!adapter||adapter.targetType!==targetType))fail('Import creation target type is invalid.');
 const values=creation?`SELECT $1,$2,'${targetType}',$3,$4,$5,$6::jsonb||jsonb_build_object('targetSha256',${targetFingerprint(adapter)},'sourceRowHash',m.source_row_hash::text),$7::timestamptz
   FROM crm_import_source_mappings m ${adapter.join}
   WHERE m.tenant_id=$1 AND m.target_subject_id=$3 AND m.last_batch_id=($6::jsonb->>'batchId')::uuid
     AND m.source_system=$6::jsonb->>'sourceSystem' AND m.external_key=$6::jsonb->>'externalKey' AND m.entity_type='${batch.entity_type}'`
   :`VALUES($1,$2,'${targetType}',$3,$4,$5,$6::jsonb,$7::timestamptz)`;
 const inserted=await session.query(base+' '+values,
  [tenantId,randomUUID(),targetId,action,batch.actor_identity_id,JSON.stringify({batchId:batch.batch_id,sourceSystem:batch.source_system,externalKey}),at]);
 if(inserted.rowCount!==1)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Import audit event could not be saved.');
}

const peopleJoin='JOIN people pe ON pe.tenant_id=m.tenant_id AND pe.party_id=m.target_subject_id JOIN parties p ON p.tenant_id=pe.tenant_id AND p.party_id=pe.party_id';

// Explicit, stable business-field and timestamp hashes avoid persisting raw
// personal data or depending on incidental columns added in future migrations. For old imports
// without an immutable creation fingerprint, review fails closed.
const reversalKinds=Object.freeze({
 people:{join:peopleJoin,table:'parties',id:'party_id',targetType:'party',status:'inactive',extra:"p.party_type='person'",lock:'m,p,pe',
  fields:'p.party_type,p.display_name,p.status,p.version,pe.first_name,pe.middle_name,pe.last_name,pe.preferred_name,pe.birth_date,pe.is_deceased,extract(epoch from pe.created_at),extract(epoch from pe.updated_at)'},
 organizations:{join:getExtendedImportAdapter('organizations').snapshotJoin,table:'parties',id:'party_id',targetType:'party',status:'inactive',extra:"p.party_type='organization'",lock:'m,p,o',
  fields:'p.party_type,p.display_name,p.status,p.version,o.legal_name,o.domain,o.industry,o.employee_count,o.founded_on,extract(epoch from o.created_at),extract(epoch from o.updated_at)'},
 contacts:{join:getExtendedImportAdapter('contacts').snapshotJoin,table:'contact_points',id:'contact_id',targetType:'contact',status:'retired',extra:'NOT p.is_primary AND p.verified_at IS NULL',lock:'m,p',
  fields:'p.party_id,p.type,p.normalized_value,p.display_value,p.status,p.is_primary,extract(epoch from p.verified_at),p.version'},
 relationships:{join:getExtendedImportAdapter('relationships').snapshotJoin,table:'relationships',id:'relationship_id',targetType:'relationship',status:'ended',extra:'p.effective_to IS NULL',lock:'m,p',
  fields:'p.from_party_id,p.to_party_id,p.type,p.status,p.effective_from,p.effective_to,p.version'}
});
const targetFingerprint=adapter=>`encode(sha256(convert_to(jsonb_build_array(${adapter.fields},extract(epoch from p.created_at),extract(epoch from p.updated_at),extract(epoch from m.created_at),extract(epoch from m.updated_at))::text,'UTF8')),'hex')`;

async function resolvePeople(session,{tenantId,sourceSystem,parsed,byKey,lock}){
 const facts=new Map(),selected=parsed.rows.filter(row=>row.existingPartyId);
 if(selected.length){
  const ids=[...new Set(selected.map(row=>row.existingPartyId))].sort(compareKeys);
  const {rows}=await session.query(`/*import-people:linked*/ SELECT p.party_id,p.version,p.status,p.display_name,pe.first_name,pe.last_name FROM parties p JOIN people pe ON pe.tenant_id=p.tenant_id AND pe.party_id=p.party_id WHERE p.tenant_id=$1 AND p.party_type='person' AND p.party_id=ANY($2::uuid[]) ORDER BY p.party_id${lock?' FOR UPDATE OF p,pe':''}`,[tenantId,ids]);
  const selectedById=new Map(rows.map(row=>[row.party_id,row]));
  const {rows:priorLinks}=await session.query("/*import-people:linked-keys*/ SELECT external_key,target_subject_id FROM crm_import_source_mappings WHERE tenant_id=$1 AND source_system=$2 AND entity_type='people' AND target_subject_id=ANY($3::uuid[])",[tenantId,sourceSystem,ids]);
  if(ids.length!==selected.length||selected.some(row=>priorLinks.some(link=>link.target_subject_id===row.existingPartyId&&link.external_key!==row.externalKey)))
   persistenceFail(PERSISTENCE_CODES.CONFLICT,'A selected person already has another source key. Review the duplicate source records.');
  for(const row of selected){
   const target=selectedById.get(row.existingPartyId),mapping=byKey.get(row.externalKey);
   if(!target||target.status!=='active'||target.display_name!==row.displayName||target.first_name!==row.firstName||target.last_name!==row.lastName||mapping&&(mapping.target_subject_id!==row.existingPartyId||mapping.source_row_hash!==row.rowHash||Number(mapping.target_version)!==Number(target.version)))
    persistenceFail(PERSISTENCE_CODES.CONFLICT,'The selected existing person does not match the import row.');
   if(!mapping)facts.set(row.externalKey,{linkedTargetId:target.party_id,linkedTargetVersion:Number(target.version)});
  }
 }
 // Do not infer person identity from a name. Block exact name candidates (including
 // within a file), and require a reviewed explicit UUID or different source data.
 const changed=parsed.rows.filter(row=>{const mapping=byKey.get(row.externalKey);return mapping?mapping.source_row_hash!==row.rowHash:!facts.has(row.externalKey);});
 if(changed.length){
  const personName=row=>JSON.stringify([row.displayName,row.firstName,row.lastName].map(value=>value.trim().replace(/\s+/gu,' ').toLowerCase()));
  const allCounts=new Map();
  for(const row of parsed.rows){const name=personName(row);allCounts.set(name,(allCounts.get(name)??0)+1);}
  if(changed.some(row=>allCounts.get(personName(row))>1))persistenceFail(PERSISTENCE_CODES.CONFLICT,'Potential duplicate person names in the CSV require review.');
  const {rows}=await session.query(
   `/*import-people:duplicates*/ SELECT 1 FROM unnest($2::text[],$3::text[],$4::text[],$5::uuid[]) AS candidate(display_name,first_name,last_name,target_id) JOIN parties p ON p.tenant_id=$1 AND p.party_type='person' AND p.party_id IS DISTINCT FROM candidate.target_id AND lower(regexp_replace(btrim(p.display_name),'[[:space:]]+',' ','g'))=lower(regexp_replace(btrim(candidate.display_name),'[[:space:]]+',' ','g')) JOIN people pe ON pe.tenant_id=p.tenant_id AND pe.party_id=p.party_id AND lower(regexp_replace(btrim(pe.first_name),'[[:space:]]+',' ','g'))=lower(regexp_replace(btrim(candidate.first_name),'[[:space:]]+',' ','g')) AND lower(regexp_replace(btrim(pe.last_name),'[[:space:]]+',' ','g'))=lower(regexp_replace(btrim(candidate.last_name),'[[:space:]]+',' ','g')) LIMIT 1`,
   [tenantId,changed.map(row=>row.displayName),changed.map(row=>row.firstName),changed.map(row=>row.lastName),changed.map(row=>byKey.get(row.externalKey)?.target_subject_id??null)]
  );
  if(rows.length)persistenceFail(PERSISTENCE_CODES.CONFLICT,'A potential duplicate person requires review or an explicit matching existing party ID.');
 }
 return facts;
}

async function applyPeople(session,{tenantId,row,mapping,now,targetId}){
 if(mapping){
  const {rows:[party]}=await session.query(
   '/*import-party:update*/ UPDATE parties SET display_name=$3,version=version+1,updated_at=$4 WHERE tenant_id=$1 AND party_id=$2 AND version=$5 RETURNING version',
   [tenantId,mapping.target_subject_id,row.displayName,now,mapping.target_version]
  );
  if(!party)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Import target is stale.');
  const person=await session.query(
   '/*import-person:update*/ UPDATE people SET first_name=$3,last_name=$4,updated_at=$5 WHERE tenant_id=$1 AND party_id=$2',
   [tenantId,mapping.target_subject_id,row.firstName,row.lastName,now]
  );
  if(person.rowCount!==1)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Import target person subtype is missing or stale.');
  return {targetId:mapping.target_subject_id,targetVersion:Number(party.version),targetType:'party',action:'party.updated'};
 }
 await session.query("/*import-party:insert*/ INSERT INTO parties(tenant_id,party_id,party_type,display_name,status,created_at,updated_at) VALUES($1,$2,'person',$3,'active',$4,$4)",[tenantId,targetId,row.displayName,now]);
 await session.query('/*import-person:insert*/ INSERT INTO people(tenant_id,party_id,first_name,last_name,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$5)',[tenantId,targetId,row.firstName,row.lastName,now]);
 await session.query("/*import-subject:insert*/ INSERT INTO crm_subjects(tenant_id,subject_id,subject_type,party_id,created_at,updated_at) VALUES($1,$2,'party',$2,$3,$3)",[tenantId,targetId,now]);
 return {targetId,targetVersion:1,targetType:'party',action:'party.created'};
}
const PEOPLE_ADAPTER=Object.freeze({snapshotJoin:peopleJoin,resolve:resolvePeople,apply:applyPeople});

async function readSnapshot(session,{tenantId,sourceSystem,entityType,parsed,adapter,lock=false}){
 const keys=parsed.rows.map(row=>row.externalKey).sort(compareKeys);
 const {rows}=await session.query(
  `/*import-map:${lock?'commit-snapshot':'snapshot'}*/ SELECT m.external_key,m.target_subject_id,m.source_row_hash,m.target_version,p.version AS current_target_version,p.status AS current_target_status FROM crm_import_source_mappings m ${adapter.snapshotJoin} WHERE m.tenant_id=$1 AND m.source_system=$2 AND m.entity_type='${entityType}' AND m.external_key=ANY($3::text[]) ORDER BY m.external_key${lock?' FOR UPDATE OF m,p':''}`,
  [tenantId,sourceSystem,keys]
 );
 const byKey=new Map(rows.map(row=>[row.external_key,row]));
 const parsedByKey=new Map(parsed.rows.map(row=>[row.externalKey,row]));
 if(new Set(rows.map(row=>row.target_subject_id)).size!==rows.length)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Multiple source rows map to the same target; review the source mappings.');
 for(const mapping of rows){
  if(Number(mapping.current_target_version)!==Number(mapping.target_version)||mapping.current_target_status!=='active')
   persistenceFail(PERSISTENCE_CODES.CONFLICT,'Import target changed after its source mapping or is not active.');
 }
 const facts=await adapter.resolve(session,{tenantId,sourceSystem,parsed,byKey,lock});
 let inserted=0,updated=0,unchanged=0;
 const entries=keys.map(externalKey=>{
  const sourceRow=parsedByKey.get(externalKey),mapping=byKey.get(externalKey),resolved=facts.get(externalKey);
  if(!mapping){
   if(resolved?.linkedTargetId)unchanged++;else inserted++;
   return {sourceSystem,entityType,externalKey,sourceRowHash:null,targetSubjectId:null,targetVersion:null,...(resolved!==undefined?{resolved}:{})};
  }
  if(mapping.source_row_hash===sourceRow.rowHash)unchanged++;else updated++;
  return {sourceSystem,entityType,externalKey,sourceRowHash:mapping.source_row_hash,targetSubjectId:mapping.target_subject_id,targetVersion:Number(mapping.current_target_version),...(resolved!==undefined?{resolved}:{})};
 });
 return {digest:digest(JSON.stringify(entries)),byKey,facts,inserted,updated,unchanged};
}

export function createCrmImportService({tenantPool,moduleService,reconciliationSecret=null,clock=()=>new Date()}={}){
 if(!tenantPool||typeof tenantPool.withTransaction!=='function'||!moduleService||typeof moduleService.authorize!=='function')fail('Import dependencies are required.');
 const reviewSecret=typeof reconciliationSecret==='string'&&reconciliationSecret.length>=32?Buffer.from(reconciliationSecret):null;

 function issueReviewedToken(facts){
  if(!reviewSecret)persistenceFail(PERSISTENCE_CODES.INVALID,'Import reconciliation review is unavailable.');
  const payload=Buffer.from(JSON.stringify(facts)).toString('base64url'),signature=createHmac('sha256',reviewSecret).update(payload).digest('base64url');return `${payload}.${signature}`;
 }

 function readReviewedToken(value){
  if(!reviewSecret||typeof value!=='string'||value.length>3000)throw new Error();
  const [payload,signature,...rest]=value.split('.');if(rest.length||!payload||!signature)throw new Error();
  const expected=createHmac('sha256',reviewSecret).update(payload).digest(),actual=Buffer.from(signature,'base64url');
  if(actual.length!==expected.length||!timingSafeEqual(actual,expected)||actual.toString('base64url')!==signature)throw new Error();
  return JSON.parse(Buffer.from(payload,'base64url').toString('utf8'));
 }
 function verifyReviewedToken(value,tenantId,actorIdentityId,entityType){
  try{
   const parsed=readReviewedToken(value);if(parsed.kind!==`${entityType}-mapping-review`||parsed.tenantId!==tenantId||parsed.actorIdentityId!==actorIdentityId||!UUID.test(parsed.targetSubjectId)||!UUID.test(parsed.actorIdentityId)||typeof parsed.sourceSystem!=='string'||!parsed.sourceSystem||typeof parsed.externalKey!=='string'||!parsed.externalKey||!/^[a-f0-9]{64}$/.test(parsed.sourceRowHash)||!Number.isSafeInteger(parsed.mappingTargetVersion)||!Number.isSafeInteger(parsed.currentTargetVersion)||parsed.mappingTargetVersion<1||parsed.currentTargetVersion<1||parsed.mappingTargetVersion===parsed.currentTargetVersion||typeof parsed.expiresAt!=='string'||new Date(parsed.expiresAt)<=new Date(clock()))throw new Error();
   return parsed;
  }catch{persistenceFail(PERSISTENCE_CODES.CONFLICT,'Import reconciliation review token is invalid, stale, or belongs to another user.');}
 }

 function reversalIdentity(input){
  const tenantId=typeof input.tenantId==='string'?input.tenantId.toLowerCase():'',batchId=typeof input.batchId==='string'?input.batchId.toLowerCase():'',actor=typeof input.actorIdentityId==='string'?input.actorIdentityId.toLowerCase():'';
  if(!reviewSecret)fail('Import reversal review is unavailable.');
  if(!UUID.test(tenantId)||!UUID.test(batchId)||!UUID.test(actor))fail('Import reversal identity is invalid.');
  return {tenantId,batchId,actor};
 }
 function reversalConflict(){persistenceFail(PERSISTENCE_CODES.CONFLICT,'This import batch is not eligible for reversal, has changed, or has already been reversed.');}
 async function assertReversalActor(session,tenantId,actor){
  const {rows:[member]}=await session.query('/*import-reversal:actor*/ SELECT wimblo_platform.can_reverse_import($1,$2) AS allowed',[tenantId,actor]);
  if(member?.allowed!==true)persistenceFail(PERSISTENCE_CODES.ISOLATION,'An active owner or admin membership is required for import reversal.');
  const {rows:[core]}=await session.query("/*import-reversal:module*/ SELECT state FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key='core' FOR SHARE",[tenantId]);
  if(core?.state!=='enabled')persistenceFail(PERSISTENCE_CODES.ISOLATION,'The core capability is unavailable for import reversal.');
 }
 async function lockReversalBatch(session,tenantId,batchId){
  const {rows:[batch]}=await session.query(
   '/*import-reversal:batch*/ SELECT * FROM crm_import_batches WHERE tenant_id=$1 AND batch_id=$2 FOR UPDATE',[tenantId,batchId]);
  if(!batch)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Import batch was not found.');
  return batch;
 }
 async function readReversal(session,tenantId,batchId,key=null){
  const {rows}=await session.query(
   '/*import-reversal:receipt*/ SELECT * FROM crm_import_reversals WHERE tenant_id=$1 AND (batch_id=$2 OR idempotency_key=$3) ORDER BY batch_id',[tenantId,batchId,key]);
  if(rows.length>1)reversalConflict();
  return rows[0]??null;
 }

 // All targets are locked in a single transaction, in canonical ID order.
 // The immutable batch, exact creation event and only its original mapping must
 // all agree. Nothing except unmodified records this import demonstrably created
 // may be retired; even an unchanged extra mapping is a dependency.
 async function reversibleTargets(session,tenantId,batch){
  const adapter=reversalKinds[batch.entity_type],count=Number(batch.inserted_count);
  if(!adapter||batch.status!=='committed'||Number(batch.row_count)!==count||Number(batch.valid_count)!==count||
     Number(batch.invalid_count)!==0||Number(batch.updated_count)!==0||Number(batch.unchanged_count)!==0||
     !Number.isSafeInteger(count)||count<1||count>IMPORT_LIMITS.maxRows)reversalConflict();
  const {rows:targets}=await session.query(
   `/*import-reversal:targets*/ SELECT m.external_key,m.target_subject_id,m.source_row_hash,m.target_version,
     p.version,p.status,p.created_at,p.updated_at,m.created_at AS mapped_at,
     p.import_retired_at,(${adapter.extra}) AS eligible,${targetFingerprint(adapter)} AS target_sha256
     FROM crm_import_source_mappings m ${adapter.join}
     WHERE m.tenant_id=$1 AND m.last_batch_id=$2 AND m.source_system=$3 AND m.entity_type=$4
     ORDER BY m.target_subject_id FOR UPDATE OF ${adapter.lock}`,
   [tenantId,batch.batch_id,batch.source_system,batch.entity_type]);
  if(targets.length!==count||new Set(targets.map(row=>row.target_subject_id)).size!==count||
     targets.some(row=>Number(row.target_version)!==1||Number(row.version)!==1||row.status!=='active'||row.import_retired_at!==null||row.eligible!==true||
       +new Date(row.created_at)!==+new Date(row.updated_at)||+new Date(row.created_at)!==+new Date(row.mapped_at)))reversalConflict();

  const ids=targets.map(row=>row.target_subject_id);
  const {rows:links}=await session.query(
   "/*import-reversal:aliases*/ SELECT target_subject_id,external_key,last_batch_id,source_system FROM crm_import_source_mappings WHERE tenant_id=$1 AND (entity_type=$2 OR ($2 IN ('people','organizations') AND entity_type IN ('people','organizations'))) AND target_subject_id=ANY($3::uuid[]) ORDER BY target_subject_id,source_system,external_key LIMIT 1001",
   [tenantId,batch.entity_type,ids]);
  if(links.length!==count||links.some(link=>link.last_batch_id!==batch.batch_id||link.source_system!==batch.source_system))reversalConflict();

  const {rows:events}=await session.query(
   "/*import-reversal:creation-events*/ SELECT event_id,target_type,target_id,action,actor_identity_id,details,at FROM party_events WHERE tenant_id=$1 AND details ? 'batchId' AND details->>'batchId'=$2 ORDER BY target_id,event_id LIMIT 1001",
   [tenantId,batch.batch_id]);
  if(events.length!==count)reversalConflict();
  const eventByTarget=new Map(events.map(event=>[event.target_id,event]));
  if(eventByTarget.size!==count)reversalConflict();
  for(const target of targets){
   const event=eventByTarget.get(target.target_subject_id);
   if(!event||event.target_type!==adapter.targetType||event.action!==`${adapter.targetType}.created`||
     event.actor_identity_id!==batch.actor_identity_id||event.details?.batchId!==batch.batch_id||
     event.details?.sourceSystem!==batch.source_system||event.details?.externalKey!==target.external_key||
     event.details?.targetSha256!==target.target_sha256||event.details?.sourceRowHash!==target.source_row_hash||
     +new Date(event.at)!==+new Date(target.created_at))reversalConflict();
  }
  const {rows:[history]}=await session.query(
   '/*import-reversal:history*/ SELECT count(*)::integer AS n FROM party_events WHERE tenant_id=$1 AND target_type=$2 AND target_id=ANY($3::uuid[])',
   [tenantId,adapter.targetType,ids]);
  if(Number(history?.n)!==count)reversalConflict();
  if(adapter.targetType==='party'){
   for(const id of ids){
    // The schema helper takes the same row lock as dependent insert guards.
    // Historical dependencies cannot be deleted merely to pass this gate.
    try{await session.query('/*import-reversal:dependency*/ SELECT wimblo_crm_import_assert_party_reversible($1,$2)',[tenantId,id]);}
    catch(error){if(error.code==='23514'||error.code==='23503'||['23514','23503'].includes(error.detail?.pgCode))reversalConflict();throw error;}
   }
  }
  return {adapter,targets,snapshot:digest(JSON.stringify(targets.map(row=>({targetId:row.target_subject_id,externalKey:row.external_key,sourceRowHash:row.source_row_hash,targetSha256:row.target_sha256,creationEventId:eventByTarget.get(row.target_subject_id).event_id}))))};
 }

 async function reviewReversal(input){
  await authorize(moduleService,input);
  const {tenantId,batchId,actor}=reversalIdentity(input);
  return tenantPool.withTransaction(tenantId,async session=>{
   await assertReversalActor(session,tenantId,actor);await lockImport(session,tenantId);
   const batch=await lockReversalBatch(session,tenantId,batchId),existing=await readReversal(session,tenantId,batchId);
   if(existing){const reversal=publicReversal(existing.receipt);return {batchId,entityType:reversal.entityType,reversedCount:reversal.reversedCount,reversal};}
   const {targets,snapshot}=await reversibleTargets(session,tenantId,batch);
   const expiresAt=new Date(+new Date(clock())+15*60*1000).toISOString();
   const facts={kind:'import-reversal-review',tenantId,batchId,actorIdentityId:actor,entityType:batch.entity_type,reversedCount:targets.length,snapshot,expiresAt};
   return {batchId,entityType:batch.entity_type,reversedCount:targets.length,reviewedToken:issueReviewedToken(facts),expiresAt};
  });
 }

 async function reverseImport(input){
  await authorize(moduleService,input);
  const {tenantId,batchId,actor}=reversalIdentity(input),key=typeof input.idempotencyKey==='string'?input.idempotencyKey.trim():'',reason=typeof input.reason==='string'?input.reason.trim():'';
  if(!key||key.length>200||reason.length<10||reason.length>300)fail('Import reversal request is invalid.');
  let reviewed;
  try{
   reviewed=readReviewedToken(input.reviewedToken);
   if(reviewed.kind!=='import-reversal-review'||reviewed.tenantId!==tenantId||reviewed.batchId!==batchId||reviewed.actorIdentityId!==actor||
      !Object.hasOwn(reversalKinds,reviewed.entityType)||!Number.isSafeInteger(reviewed.reversedCount)||reviewed.reversedCount<1||reviewed.reversedCount>IMPORT_LIMITS.maxRows||
      !/^[a-f0-9]{64}$/.test(reviewed.snapshot)||typeof reviewed.expiresAt!=='string'||!Number.isFinite(Date.parse(reviewed.expiresAt)))throw new Error();
  }catch{reversalConflict();}
  const requestSha256=digest(JSON.stringify({reviewedToken:input.reviewedToken,key,reason}));
  return tenantPool.withTransaction(tenantId,async session=>{
   await assertReversalActor(session,tenantId,actor);await lockImport(session,tenantId);
   const batch=await lockReversalBatch(session,tenantId,batchId),existing=await readReversal(session,tenantId,batchId,key);
   if(existing){
    // A successful exact replay still returns its durable receipt after expiry,
    // but only to the same current authorized actor and same request.
    if(existing.batch_id!==batchId||existing.idempotency_key!==key||existing.actor_identity_id!==actor||
      existing.reason!==reason||existing.receipt?.requestSha256!==requestSha256)reversalConflict();
    return publicReversal(existing.receipt);
   }
   if(Date.parse(reviewed.expiresAt)<=+new Date(clock())||reviewed.entityType!==batch.entity_type)reversalConflict();
   const {targets,adapter,snapshot}=await reversibleTargets(session,tenantId,batch);
   if(reviewed.snapshot!==snapshot||reviewed.reversedCount!==targets.length)reversalConflict();
   const reversedAt=new Date(clock()).toISOString();
   for(const target of targets){
    // Preserve all source mappings, subtype data, relationship dates and the
    // original immutable batch. Never delete or reassign a target.
    const changed=await session.query(
     `/*import-reversal:retire*/ UPDATE ${adapter.table} SET status=$3,version=version+1,updated_at=$4::timestamptz,import_retired_at=$4::timestamptz
       WHERE tenant_id=$1 AND ${adapter.id}=$2 AND version=1 AND status='active' AND import_retired_at IS NULL`,
     [tenantId,target.target_subject_id,adapter.status,reversedAt]);
    if(changed.rowCount!==1)reversalConflict();
    await appendImportEvent(session,{tenantId,targetId:target.target_subject_id,targetType:adapter.targetType,action:'import.reversed',
     batch:{...batch,actor_identity_id:actor},externalKey:target.external_key,at:reversedAt});
   }
   const receipt={batchId,entityType:batch.entity_type,reversedCount:targets.length,reversedAt,requestSha256};
   const inserted=await session.query(
    '/*import-reversal:save*/ INSERT INTO crm_import_reversals(tenant_id,batch_id,idempotency_key,actor_identity_id,reason,reversed_count,receipt,created_at) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::timestamptz)',
    [tenantId,batchId,key,actor,reason,targets.length,JSON.stringify(receipt),reversedAt]);
   if(inserted.rowCount!==1)reversalConflict();
   return publicReversal(receipt);
  });
 }

 // Only people and organizations have editable mapped name fields. Contacts and
 // relationships deliberately require separate manual correction, never silent overwrite.
 function reconciliationEntity(input){
  const entityType=entityTypeOf(input);
  if(!['people','organizations'].includes(entityType))fail('Mapping reconciliation is available for people and organizations only.');
  return {entityType,join:entityType==='people'?peopleJoin:getExtendedImportAdapter(entityType).snapshotJoin};
 }
 async function reviewEntityMappingConflicts(input){
  await authorize(moduleService,input);if(!reviewSecret)persistenceFail(PERSISTENCE_CODES.INVALID,'Import reconciliation review is unavailable.');
  const {entityType,join}=reconciliationEntity(input),parsed=parseEntity(input.csv,entityType),source=typeof input.sourceSystem==='string'?input.sourceSystem.trim():'',actorIdentityId=typeof input.actorIdentityId==='string'?input.actorIdentityId.toLowerCase():'';
  if(!source||source.length>120||!UUID.test(actorIdentityId))fail('Import reconciliation review is invalid.');
  const keys=parsed.rows.map(row=>row.externalKey).sort(compareKeys),reviewedAt=new Date(clock()),expiresAt=new Date(reviewedAt.getTime()+15*60*1000).toISOString();
  const rows=await tenantPool.withTransaction(input.tenantId,async session=>{
   await assertActiveActor(session,input.tenantId,actorIdentityId);
   return (await session.query(`/*import-map:review-conflicts*/ SELECT m.external_key,m.target_subject_id,m.source_row_hash,m.target_version,p.version AS current_target_version FROM crm_import_source_mappings m ${join} WHERE m.tenant_id=$1 AND m.source_system=$2 AND m.entity_type='${entityType}' AND m.external_key=ANY($3::text[]) AND m.target_version<>p.version AND p.status='active' ORDER BY m.external_key LIMIT 101`,[input.tenantId,source,keys])).rows;
  });
  const conflicts=rows.slice(0,100).map(row=>{const facts={kind:`${entityType}-mapping-review`,tenantId:input.tenantId,actorIdentityId,sourceSystem:source,externalKey:row.external_key,targetSubjectId:row.target_subject_id,sourceRowHash:row.source_row_hash,mappingTargetVersion:Number(row.target_version),currentTargetVersion:Number(row.current_target_version),expiresAt};return {externalKey:facts.externalKey,targetSubjectId:facts.targetSubjectId,mappingTargetVersion:facts.mappingTargetVersion,currentTargetVersion:facts.currentTargetVersion,reviewedToken:issueReviewedToken(facts)};});
  return {conflicts,truncated:rows.length>100,reviewedAt:reviewedAt.toISOString(),expiresAt};
 }

 async function reconcileEntityMapping(input){
  await authorize(moduleService,input);
  const {entityType,join}=reconciliationEntity(input),reason=typeof input.reason==='string'?input.reason.trim():'',actorIdentityId=typeof input.actorIdentityId==='string'?input.actorIdentityId.toLowerCase():'';
  if(!UUID.test(actorIdentityId)||reason.length<10||reason.length>500)fail('Import reconciliation review is invalid.');
  const reviewed=verifyReviewedToken(input.reviewedToken,input.tenantId,actorIdentityId,entityType),{sourceSystem:source,externalKey,targetSubjectId,sourceRowHash,mappingTargetVersion:expectedMapping,currentTargetVersion:expectedCurrent}=reviewed;
  return tenantPool.withTransaction(input.tenantId,async session=>{
   await assertActiveActor(session,input.tenantId,actorIdentityId);
   await lockImport(session,input.tenantId);
   const {rows:[mapping]}=await session.query(
    `/*import-map:reconcile-lock*/ SELECT m.external_key,m.target_subject_id,m.source_row_hash,m.target_version,p.version AS current_target_version FROM crm_import_source_mappings m ${join} WHERE m.tenant_id=$1 AND m.source_system=$2 AND m.entity_type='${entityType}' AND m.external_key=$3 AND p.status='active' FOR UPDATE OF m,p`,
    [input.tenantId,source,externalKey]
   );
   if(!mapping)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Active import mapping was not found.');
   if(mapping.target_subject_id!==targetSubjectId||mapping.source_row_hash!==sourceRowHash||Number(mapping.target_version)!==expectedMapping||Number(mapping.current_target_version)!==expectedCurrent||expectedMapping===expectedCurrent)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Import reconciliation review is stale or no longer matches the saved mapping.');
   const reconciledAt=new Date(clock()).toISOString();
   const {rows:[updated]}=await session.query(
    `/*import-map:reconcile-update*/ UPDATE crm_import_source_mappings SET target_version=$7,updated_at=$8::timestamptz WHERE tenant_id=$1 AND source_system=$2 AND entity_type='${entityType}' AND external_key=$3 AND target_subject_id=$4 AND target_version=$5 AND source_row_hash=$6 RETURNING target_version,updated_at`,
    [input.tenantId,source,externalKey,targetSubjectId,expectedMapping,sourceRowHash,expectedCurrent,reconciledAt]
   );
   if(!updated)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Import reconciliation lost its concurrency race.');
   await session.query(
    `/*import-map:reconcile-audit*/ INSERT INTO party_events(tenant_id,event_id,target_type,target_id,action,actor_identity_id,details,at) VALUES($1,$2,'party',$3,'import_mapping_reconciled',$4,$5::jsonb,$6::timestamptz)`,
    [input.tenantId,randomUUID(),targetSubjectId,actorIdentityId,JSON.stringify({sourceSystem:source,externalKey,sourceRowHash,priorTargetVersion:expectedMapping,targetVersion:expectedCurrent,reason}),reconciledAt]
   );
   return {sourceSystem:source,entityType,externalKey,targetSubjectId,targetVersion:Number(updated.target_version),reconciledAt:updated.updated_at};
  });
 }
 const reviewPeopleMappingConflicts=input=>reviewEntityMappingConflicts({...input,entityType:'people'});
 const reconcilePeopleMapping=input=>reconcileEntityMapping({...input,entityType:'people'});

 async function previewEntity(input){
  await authorize(moduleService,input);
  const entityType=entityTypeOf(input),parsed=parseEntity(input.csv,entityType),batchId=input.batchId??randomUUID();
  const {key,source,actor}=importIdentity(input);
  if(!UUID.test(batchId))fail('Import batch identity is invalid.');
  const adapter=entityType==='people'?PEOPLE_ADAPTER:getExtendedImportAdapter(entityType);
  const now=new Date(clock()),expires=new Date(now.getTime()+60*60*1000).toISOString();
  const batch=await tenantPool.withTransaction(input.tenantId,async session=>{
   await assertActiveActor(session,input.tenantId,actor);
   // Both preview and commit acquire locks in the same order (tenant, then batch).
   await lockImport(session,input.tenantId);
   const {rows:[existing]}=await session.query(
    '/*import-batch:by-key*/ SELECT b.*,r.receipt AS reversal_receipt FROM crm_import_batches b LEFT JOIN crm_import_reversals r USING(tenant_id,batch_id) WHERE b.tenant_id=$1 AND b.idempotency_key=$2 FOR UPDATE OF b',
    [input.tenantId,key]
   );
   if(existing){
    if(existing.source_sha256!==parsed.sourceSha256||existing.mapping_sha256!==parsed.mappingSha256||existing.source_system!==source||existing.entity_type!==entityType||existing.actor_identity_id!==actor)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Import idempotency key conflicts with different content or actor.');
    return existing;
   }
   const snapshot=await readSnapshot(session,{tenantId:input.tenantId,sourceSystem:source,entityType,parsed,adapter});
   const {rows:[created]}=await session.query(
    `/*import-batch:insert*/ INSERT INTO crm_import_batches(tenant_id,batch_id,idempotency_key,source_system,entity_type,source_sha256,mapping_sha256,preview_sha256,byte_count,row_count,valid_count,invalid_count,inserted_count,updated_count,unchanged_count,actor_identity_id,expires_at,created_at,updated_at) VALUES($1,$2,$3,$4,'${entityType}',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$17) RETURNING *`,
    [input.tenantId,batchId,key,source,parsed.sourceSha256,parsed.mappingSha256,snapshot.digest,parsed.byteCount,parsed.rowCount,parsed.validCount,parsed.invalidCount,snapshot.inserted,snapshot.updated,snapshot.unchanged,actor,expires,now.toISOString()]
   );
   return created;
  });
  return {...mapBatch(batch),errors:parsed.errors,ignoredColumnCount:parsed.ignoredColumnCount};
 }

 async function commitEntity(input){
  await authorize(moduleService,input);
  const entityType=entityTypeOf(input),parsed=parseEntity(input.csv,entityType);
  const {key,source,actor}=importIdentity(input);
  if(input.expectedSourceSha256!==parsed.sourceSha256)fail('Import source does not match its preview.');
  if(!UUID.test(input.batchId)||!Number.isSafeInteger(input.expectedVersion)||input.expectedVersion<1)fail('Import commit identity is invalid.');
  const adapter=entityType==='people'?PEOPLE_ADAPTER:getExtendedImportAdapter(entityType);
  return tenantPool.withTransaction(input.tenantId,async session=>{
   await assertActiveActor(session,input.tenantId,actor);
   await lockImport(session,input.tenantId);
   const {rows:[batch]}=await session.query(
    '/*import-batch:lock*/ SELECT b.*,r.receipt AS reversal_receipt FROM crm_import_batches b LEFT JOIN crm_import_reversals r USING(tenant_id,batch_id) WHERE b.tenant_id=$1 AND b.batch_id=$2 FOR UPDATE OF b',
    [input.tenantId,input.batchId]
   );
   if(!batch)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Import preview was not found.');
   if(batch.source_sha256!==parsed.sourceSha256||batch.mapping_sha256!==parsed.mappingSha256||batch.source_system!==source||batch.idempotency_key!==key||batch.entity_type!==entityType||batch.actor_identity_id!==actor)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Import source, mapping, entity or actor changed after preview.');
   // Retry an exact reviewed commit after an ambiguous response, never a different revision.
   if(batch.status==='committed'){
    if(input.expectedVersion!==Number(batch.version)-1&&input.expectedVersion!==Number(batch.version))persistenceFail(PERSISTENCE_CODES.CONFLICT,'Import commit version does not match the completed batch.');
    return mapBatch(batch);
   }
   if(batch.status!=='previewed'||Number(batch.version)!==input.expectedVersion||new Date(batch.expires_at)<=new Date(clock())||parsed.invalidCount)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Import preview is stale or cannot be committed.');
   const snapshot=await readSnapshot(session,{tenantId:input.tenantId,sourceSystem:source,entityType,parsed,adapter,lock:true});
   if(snapshot.digest!==batch.preview_sha256||snapshot.inserted!==Number(batch.inserted_count)||snapshot.updated!==Number(batch.updated_count)||snapshot.unchanged!==Number(batch.unchanged_count))persistenceFail(PERSISTENCE_CODES.CONFLICT,'Import mappings or targets changed after preview.');
   let inserted=0,updated=0,unchanged=0;
   for(const row of [...parsed.rows].sort((a,b)=>compareKeys(a.externalKey,b.externalKey))){
    const mapping=snapshot.byKey.get(row.externalKey),facts=snapshot.facts.get(row.externalKey),now=new Date(clock()).toISOString();
    if(mapping?.source_row_hash===row.rowHash){unchanged++;continue;}
    // Explicit links create a new reviewed source mapping only. They are counted as
    // unchanged records and cannot overwrite the selected existing party.
    const linked=!mapping&&facts?.linkedTargetId;
    const result=linked
      ?{targetId:facts.linkedTargetId,targetVersion:facts.linkedTargetVersion,targetType:'party',action:'import_mapping_linked'}
      :await adapter.apply(session,{tenantId:input.tenantId,sourceSystem:source,row,mapping,facts,now,targetId:mapping?.target_subject_id??randomUUID()});
    const {targetId,targetVersion,targetType,action}=result;
    if(!UUID.test(targetId)||!Number.isSafeInteger(targetVersion)||targetVersion<1||mapping&&targetId!==mapping.target_subject_id)fail('Import target result is invalid.');
    if(mapping){
     const map=await session.query(
      `/*import-map:update*/ UPDATE crm_import_source_mappings SET source_row_hash=$4,target_version=$5,last_batch_id=$6,updated_at=$7 WHERE tenant_id=$1 AND source_system=$2 AND entity_type='${entityType}' AND external_key=$3`,
      [input.tenantId,source,row.externalKey,row.rowHash,targetVersion,input.batchId,now]
     );
     if(map.rowCount!==1)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Import source mapping is missing or stale.');
     updated++;
    }else{
     const map=await session.query(
      `/*import-map:insert*/ INSERT INTO crm_import_source_mappings(tenant_id,source_system,entity_type,external_key,target_subject_id,source_row_hash,target_version,last_batch_id,created_at,updated_at) VALUES($1,$2,'${entityType}',$3,$4,$5,$8,$6,$7,$7)`,
      [input.tenantId,source,row.externalKey,targetId,row.rowHash,input.batchId,now,targetVersion]
     );
     if(map.rowCount!==1)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Import source mapping could not be saved.');
     if(linked)unchanged++;else inserted++;
    }
    await appendImportEvent(session,{tenantId:input.tenantId,targetId,targetType,action,batch,externalKey:row.externalKey,at:now});
   }
   if(inserted+updated+unchanged!==parsed.validCount||inserted!==Number(batch.inserted_count)||updated!==Number(batch.updated_count)||unchanged!==Number(batch.unchanged_count))persistenceFail(PERSISTENCE_CODES.CONFLICT,'Import reconciliation failed.');
   const committedAt=new Date(clock()).toISOString();
   const {rows:[committed]}=await session.query(
    "/*import-batch:commit*/ UPDATE crm_import_batches SET status='committed',inserted_count=$3,updated_count=$4,unchanged_count=$5,committed_at=$6,version=version+1,updated_at=$6 WHERE tenant_id=$1 AND batch_id=$2 AND status='previewed' RETURNING *",
    [input.tenantId,input.batchId,inserted,updated,unchanged,committedAt]
   );
   if(!committed)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Import commit lost its concurrency race.');
   return mapBatch(committed);
  });
 }

 const previewPeople=input=>previewEntity({...input,entityType:'people'});
 const commitPeople=input=>commitEntity({...input,entityType:'people'});

 return Object.freeze({previewEntity,commitEntity,previewPeople,commitPeople,reviewEntityMappingConflicts,reconcileEntityMapping,reviewPeopleMappingConflicts,reconcilePeopleMapping,reviewReversal,reverseImport});
}
