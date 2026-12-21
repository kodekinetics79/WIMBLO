import {hasManagerGrant,requireCurrentGrant} from './crmManagerGrants.js';
import {createHmac,randomUUID,timingSafeEqual} from 'node:crypto';
import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {authorizeCustomization,normalizeLabels} from './crmCustomizationService.js';

const uuid=z.string().uuid().toLowerCase();
const version=z.number().int().min(1).max(2147483647);
const clean=max=>z.string().refine(s=>s.isWellFormed()&&!/[\u0000-\u001f\u007f]/u.test(s))
 .transform(s=>s.trim()).pipe(z.string().min(1).max(max));
const label=z.string().transform(value=>normalizeLabels([value])[0]);
const key=value=>value.toLowerCase().normalize('NFC');
const filters=z.object({
 type:z.enum(['person','organization']).optional(),search:clean(200).optional(),
 tag:label.optional(),list:label.optional()
}).strict();
const integer=z.union([z.number(),z.string().regex(/^\d{1,10}$/).transform(Number)]);
const page=filters.extend({
 limit:integer.pipe(z.number().int().min(1).max(100)).default(50),
 offset:integer.pipe(z.number().int().min(0).max(2147483647)).default(0)
});
const saved=z.object({name:clean(80),filters}).strict();
const removal=z.object({viewId:uuid,expectedVersion:version}).strict();
const selected=z.object({partyId:uuid,version,profileVersion:z.number().int().min(0).max(2147483647)}).strict();
const bulk=z.object({
 operation:z.enum(['add','remove']),field:z.enum(['tags','lists']),value:label,
 selection:z.array(selected).min(1).max(100).refine(items=>new Set(items.map(item=>item.partyId)).size===items.length)
}).strict();
const confirmation=bulk.extend({token:z.string().min(1).max(256)});
const readers=['owner','admin','staff','viewer'],bulkEditors=['owner','admin','staff'];
const reviewLifetime=10*60*1000;
const conflict=()=>persistenceFail(C.CONFLICT,'The selection or review has changed. Refresh the directory and review again.');
const missing=()=>persistenceFail(C.NOT_FOUND,'Directory record not found.');
function parse(schema,input){
 const result=schema.safeParse(input);
 if(!result.success)persistenceFail(C.INVALID,'Invalid directory request.');
 return result.data;
}
function context(auditSession,roles){
 const {tenantId,identityId,tenant,membership}=auditSession??{};
 if(!uuid.safeParse(tenantId).success||!uuid.safeParse(identityId).success||
    tenant?.tenantId!==tenantId||tenant.status!=='active'||membership?.tenantId!==tenantId||
    membership.identityId!==identityId||membership.status!=='active'||!roles.includes(membership.role)){
  persistenceFail(C.ISOLATION,'Directory operation is unavailable.');
 }
 return {tenantId,actorIdentityId:identityId,actorRole:membership.role,auditSession};
}
const view=row=>({viewId:row.view_id,name:row.name,filters:parse(filters,row.definition),version:Number(row.version)});
const party=row=>({
 partyId:row.party_id,partyType:row.party_type,displayName:row.display_name,status:row.status,
 version:Number(row.version),profileVersion:Number(row.profile_version),tags:row.tags??[],lists:row.lists??[]
});
const source=`SELECT p.party_id,p.party_type,p.display_name,p.status,p.version,
 COALESCE(pr.version,0) AS profile_version,pr.tags,pr.lists
 FROM parties p LEFT JOIN crm_party_profiles pr ON pr.tenant_id=p.tenant_id AND pr.party_id=p.party_id
 WHERE p.tenant_id=$1`;

async function directory(db,{tenantId},{type,search,tag,list,limit,offset}){
 const {rows}=await db.query(`/*directory:list*/ ${source} AND p.status<>'merged'
   AND ($2::text IS NULL OR p.party_type=$2)
   AND ($3::text IS NULL OR strpos(normalize(lower(p.display_name)),normalize(lower($3)))>0)
   AND ($4::text IS NULL OR EXISTS (SELECT 1 FROM unnest(pr.tags) t WHERE normalize(lower(t))=normalize(lower($4))))
   AND ($5::text IS NULL OR EXISTS (SELECT 1 FROM unnest(pr.lists) l WHERE normalize(lower(l))=normalize(lower($5))))
   ORDER BY lower(p.display_name),p.party_id LIMIT $6 OFFSET $7`,
  [tenantId,type??null,search??null,tag??null,list??null,limit+1,offset]);
 return {parties:rows.slice(0,limit).map(party),hasMore:rows.length>limit};
}

async function ownViews(db,{tenantId,actorIdentityId}){
 return (await db.query(`/*directory:views*/ SELECT view_id,name,definition,version FROM crm_directory_views
   WHERE tenant_id=$1 AND owner_identity_id=$2 AND state='active'
   ORDER BY updated_at DESC,view_id LIMIT 50`,[tenantId,actorIdentityId])).rows;
}

async function planChange(db,{tenantId},{selection,operation,field,value}){
 const targets=new Map(selection.map(item=>[item.partyId,item]));
 // The tenant transaction already owns the CRM write gate. Take party locks in a
 // fixed order, matching individual profile writes, and validate the entire batch.
 const {rows}=await db.query(`/*directory:selection*/ ${source}
   AND p.party_id=ANY($2::uuid[]) ORDER BY p.party_id FOR UPDATE OF p`,[tenantId,[...targets.keys()]]);
 if(rows.length!==selection.length)missing();
 const records=rows.map(party),changes=[];
 for(const record of records){
  const target=targets.get(record.partyId);
  if(!target||record.status!=='active'||record.version!==target.version||record.profileVersion!==target.profileVersion)conflict();
  const labels=record[field],matches=item=>key(item)===key(value);
  if(labels.some(matches)===(operation==='add'))continue;
  if(operation==='add'&&labels.length>=50)persistenceFail(C.CONFLICT,'A selected record already has 50 labels in this field.');
  const next=operation==='add'?[...labels,value]:labels.filter(item=>!matches(item));
  changes.push({partyId:record.partyId,version:record.profileVersion,labels:next});
 }
 const counts={selectedCount:records.length,changedCount:changes.length,unchangedCount:records.length-changes.length};
 return {records,changes,counts};
}

async function applyChange(db,{tenantId,actorIdentityId},field,{partyId,version,labels}){
 const column=field==='tags'?'tags':'lists';
 const params=[tenantId,partyId,labels,actorIdentityId];
 const result=version===0?
  await db.query(`/*directory:insert*/ INSERT INTO crm_party_profiles(tenant_id,party_id,${column},updated_by_identity_id)
   VALUES($1,$2,$3::text[],$4) ON CONFLICT DO NOTHING RETURNING party_id`,params):
  await db.query(`/*directory:update*/ UPDATE crm_party_profiles SET ${column}=$3::text[],updated_by_identity_id=$4,
   version=version+1,updated_at=now() WHERE tenant_id=$1 AND party_id=$2 AND version=$5 RETURNING party_id`,[...params,version]);
 if(!result.rows.length)conflict();
}

export function createCrmDirectoryService({tenantPool,moduleService,auditService,reviewSecret,clock=()=>new Date()}={}){
 if(!tenantPool?.withTransaction||!moduleService?.authorize||!auditService?.assertActor||!auditService?.recordInTransaction||
    typeof reviewSecret!=='string'||reviewSecret.length<32)throw new TypeError('Directory transactions, module access, audit and a review secret are required.');
 const operation=(schema,action,roles,run)=>async({auditSession,...input})=>{
  const actor=context(auditSession,roles);
  const delegated=roles===bulkEditors&&actor.actorRole==='staff';
  if(delegated&&!hasManagerGrant(auditSession,'bulk'))persistenceFail(C.ISOLATION,'Directory operation is unavailable.');
  const parsed=parse(schema,input);
  return tenantPool.withTransaction(actor.tenantId,async db=>{
   await authorizeCustomization(db,actor,{moduleService,auditService,action,roles});
   if(delegated)await requireCurrentGrant(db,auditSession,'bulk');
   return run(db,actor,parsed);
  });
 };
 const audit=(db,actor,action,targetType,targetId,details={})=>auditService.recordInTransaction(db,{
  tenantId:actor.tenantId,actorIdentityId:actor.actorIdentityId,auditSession:actor.auditSession,
  action,targetType,targetId,details
 });
 const list=operation(page,'read',readers,directory);
 const listViews=operation(z.object({}).strict(),'read',readers,async(db,actor)=>({views:(await ownViews(db,actor)).map(view)}));
 const saveView=operation(saved,'write',readers,async(db,actor,{name,filters})=>{
  const existing=await ownViews(db,actor);
  if(existing.length>=50)persistenceFail(C.CONFLICT,'You already have 50 personal views.');
  const duplicate=()=>persistenceFail(C.CONFLICT,'You already have a view with this name.');
  if(existing.some(row=>key(row.name)===key(name)))duplicate();
  const {rows:[row]}=await db.query(`/*directory:save*/ INSERT INTO crm_directory_views(tenant_id,view_id,owner_identity_id,name,definition)
   VALUES($1,$2,$3,$4,$5::jsonb) ON CONFLICT DO NOTHING RETURNING view_id,name,definition,version`,
   [actor.tenantId,randomUUID(),actor.actorIdentityId,name,JSON.stringify(filters)]);
  if(!row)duplicate();
  await audit(db,actor,'crm.directory.view_saved','directory_view',row.view_id);
  return {view:view(row)};
 });
 const removeView=operation(removal,'write',readers,async(db,actor,{viewId,expectedVersion})=>{
  const params=[actor.tenantId,actor.actorIdentityId,viewId];
  const scope="tenant_id=$1 AND owner_identity_id=$2 AND view_id=$3 AND state='active'";
  const {rows:[row]}=await db.query(`/*directory:remove*/ UPDATE crm_directory_views
    SET state='archived',version=version+1,updated_at=now()
    WHERE ${scope} AND version=$4 RETURNING view_id`,[...params,expectedVersion]);
  if(!row){
   if(!(await db.query(`SELECT 1 FROM crm_directory_views WHERE ${scope}`,params)).rows.length)missing();
   persistenceFail(C.CONFLICT,'This view changed. Refresh your views and try again.');
  }
  await audit(db,actor,'crm.directory.view_removed','directory_view',viewId);
  return {removed:true};
 });
 // Only the expiry and authenticator travel to the client. Both reviews use
 // the same sorted, tenant-scoped projection of every selected record.
 const tokenFor=(actor,input,records,deadline)=>{
  const payload=['directory/v1',actor.tenantId,actor.actorIdentityId,actor.actorRole,actor.auditSession.membership.version,
   input.operation,input.field,input.value,records,deadline];
  return deadline+'.'+createHmac('sha256',reviewSecret).update(JSON.stringify(payload)).digest('base64url');
 };
 const preview=operation(bulk,'write',bulkEditors,async(db,actor,input)=>{
  const {records,counts}=await planChange(db,actor,input);
  const deadline=new Date(clock()).getTime()+reviewLifetime;
  return {preview:{...counts,token:tokenFor(actor,input,records,deadline),expiresAt:new Date(deadline).toISOString()}};
 });
 const confirm=operation(confirmation,'write',bulkEditors,async(db,actor,input)=>{
  const {records,changes,counts}=await planChange(db,actor,input);
  const deadline=Number(input.token.split('.')[0]),now=new Date(clock()).getTime();
  if(!changes.length||!Number.isFinite(now)||!Number.isSafeInteger(deadline)||deadline<=now||deadline>now+reviewLifetime)conflict();
  const expected=Buffer.from(tokenFor(actor,input,records,deadline)),actual=Buffer.from(input.token);
  if(expected.length!==actual.length||!timingSafeEqual(expected,actual))conflict();
  for(const change of changes)await applyChange(db,actor,input.field,change);
  await audit(db,actor,'crm.directory.bulk_applied','directory_bulk',randomUUID(),{operation:input.operation,field:input.field,...counts});
  return counts;
 });
 return Object.freeze({list,listViews,saveView,removeView,preview,confirm});
}
