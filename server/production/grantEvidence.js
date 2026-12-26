import {randomUUID} from 'node:crypto';
import {PERSISTENCE_CODES as C,persistenceFail,recordChecksum,sha256} from '../persistence/contract.js';
import {ENCRYPTION_ALGORITHM} from '../persistence/objectStore.js';
import {UPLOADS_UNAVAILABLE} from './crmDocumentService.js';
import {createScannerHealth} from './scannerHealth.js';
import {assertCanRegisterDocument,canSeeAdmin,canWrite} from './grantsRules.js';
import {loadEvidenceObject,saveEvidenceObject} from './grantEvidenceStorage.js';

const denied=()=>persistenceFail(C.ISOLATION,'Current grants write access is required.');
const missing=()=>persistenceFail(C.NOT_FOUND,'Grant or evidence was not found.');
const unavailable=()=>persistenceFail(C.UNAVAILABLE,'Private grant evidence could not be verified.');
const conflict=()=>persistenceFail(C.CONFLICT,'The evidence request ID was already used.');

function actor(auth){
 const role=auth?.membership?.role;
 if(!auth?.identityId||!auth.tenantId||auth.tenant?.status!=='active'||auth.membership?.status!=='active'||!canWrite(role))denied();
 return {identityId:auth.identityId,tenantId:auth.tenantId,role};
}

// Only the immutable scan record can confer access. A manually registered
// catalog reference is insufficient, even for an administrator.
const evidence=`SELECT f.grant_id,f.document_id,f.actor_identity_id,f.request_sha256,f.sha256,f.object_id,f.object_revision,
 d.visibility,d.archived_at,d.file_name,d.content_type,d.size_bytes
 FROM grant_evidence_files f JOIN grant_documents d
 ON d.tenant_id=f.tenant_id AND d.grant_id=f.grant_id AND d.document_id=f.document_id
 AND d.source='object' AND d.object_id=f.object_id AND d.object_revision=f.object_revision
 AND d.sha256=f.sha256 AND d.added_by_identity_id=f.actor_identity_id`;

async function lockObject(db,tenantId,file){
 const {rows:[object]}=await db.query(`/*grant-file:object*/ SELECT provider_version FROM object_metadata
  WHERE tenant_id=$1 AND object_id=$2 AND revision=$3 AND sha256=$4 AND size_bytes=$5 AND content_type=$6
  AND state='active' AND custody='application-managed-key' AND encryption_algorithm=$7
  AND btrim(provider_version)<>'' AND lower(provider_version) NOT IN ('null','undefined') FOR SHARE`,
 [tenantId,file.objectId,file.objectRevision,file.sha256,file.sizeBytes,file.contentType,ENCRYPTION_ALGORITHM]);
 return object?.provider_version;
}

// Never remove bytes or clear retention. A failed publication may actually
// have committed, so check all bindings in a fresh snapshot after the lock.
async function retireUnused(tenantPool,tenantId,allocated){
 const {objectId,objectRevision,sha256:digest,sizeBytes}=allocated;
 const ref=[tenantId,objectId,objectRevision];
 await tenantPool.withTransaction(tenantId,async db=>{
  const {rows:[locked]}=await db.query(`/*grant-file:retire-lock*/ SELECT object_id FROM object_metadata
   WHERE tenant_id=$1 AND object_id=$2 AND revision=$3 AND sha256=$4 AND size_bytes=$5
   AND state='active' AND legal_hold=false AND (retain_until IS NULL OR retain_until<=(now() AT TIME ZONE 'UTC')::date)
   AND current_setting('transaction_isolation')='read committed' FOR UPDATE`,[...ref,digest,sizeBytes]);
  if(locked?.object_id!==objectId)return;
  const {rows:[references]}=await db.query(`/*grant-file:references*/ SELECT EXISTS(
   SELECT 1 FROM grant_documents WHERE tenant_id=$1 AND object_id=$2 AND object_revision=$3
   UNION ALL SELECT 1 FROM grant_evidence_files WHERE tenant_id=$1 AND object_id=$2 AND object_revision=$3
   UNION ALL SELECT 1 FROM crm_attachment_links WHERE tenant_id=$1 AND object_id=$2 AND object_revision=$3
   UNION ALL SELECT 1 FROM crm_document_revisions WHERE tenant_id=$1 AND object_id=$2 AND object_revision=$3
  ) AS bound`,ref);
  if(references?.bound!==false)return;
  await db.query(`/*grant-file:retire*/ SELECT state FROM wimblo_platform.object_lifecycle_update(
   $1,$2,$3,'deletion_requested',NULL,NULL,NULL,NULL)`,ref);
 });
}

async function currentFile(db,{tenantId,role},row){
 if(!row||row.archived_at||(row.visibility!=='staff'&&!canSeeAdmin(role)))missing();
 const file={objectId:row.object_id,objectRevision:row.object_revision,sha256:row.sha256,
  sizeBytes:Number(row.size_bytes),fileName:row.file_name,contentType:row.content_type};
 const providerVersion=await lockObject(db,tenantId,file);
 if(!providerVersion)missing();
 return {...file,providerVersion};
}

async function priorUpload(db,context,request){
 const {tenantId,identityId}=context;
 const {requestId,grantId,requestHash,digest}=request;
 const {rows:[row]}=await db.query(`/*grant-file:request*/ ${evidence}
  WHERE f.tenant_id=$1 AND f.request_id=$2 FOR SHARE OF d`,[tenantId,requestId]);
 if(!row)return null;
 await currentFile(db,context,row);
 if(row.actor_identity_id!==identityId||row.grant_id!==grantId||row.request_sha256!==requestHash||row.sha256!==digest)conflict();
 return {requestId,grantId,documentId:row.document_id,sha256:digest,replayed:true};
}

async function appendEvent(db,{tenantId,identityId},{grantId,requestId,metadata},documentId,stamp){
 const {visibility,category,docStatus}=metadata;
 // The grant event trigger emits the single sensitive audit record.
 await db.query("SELECT set_config('wimblo.audit_transaction_key',$1,true)",[requestId]);
 const event=await db.query(`/*grant-file:event*/ INSERT INTO grant_events
  (tenant_id,event_id,grant_id,target_type,target_id,action,actor_identity_id,details,at)
  VALUES ($1,$2,$3,'document',$4,'document.uploaded',$5,$6::jsonb,$7::timestamptz)`,
 [tenantId,randomUUID(),grantId,documentId,identityId,JSON.stringify({visibility,category,docStatus}),stamp]);
 if(event.rowCount!==1)unavailable();
}

async function publish(db,context,request,object,stamp){
 const {tenantId,identityId}=context;
 const {grantId,metadata,requestId,digest,requestHash}=request;
 const {title,category,docStatus,evidenceDate,visibility,fileName,contentType}=metadata;
 const {objectId,objectRevision,sizeBytes,scanEngine}=object;
 if(object.sha256!==digest||objectRevision!==1||!object.providerVersion)unavailable();
 if(await lockObject(db,tenantId,{...object,contentType})!==object.providerVersion)unavailable();
 const documentId=randomUUID();
 const doc=await db.query(`/*grant-file:publish*/ INSERT INTO grant_documents
  (tenant_id,document_id,grant_id,title,category,doc_status,evidence_date,visibility,source,object_id,object_revision,
   file_name,content_type,size_bytes,sha256,integrity_basis,added_by_identity_id,created_at)
  VALUES ($1,$2,$3,$4,$5,$6,$7::date,$8,'object',$9,$10,$11,$12,$13,$14,'object_catalog',$15,$16::timestamptz)`,
 [tenantId,documentId,grantId,title,category,docStatus,evidenceDate,visibility,objectId,objectRevision,
  fileName,contentType,sizeBytes,digest,identityId,stamp]);
 if(doc.rowCount!==1)unavailable();
 const binding=await db.query(`/*grant-file:bind*/ INSERT INTO grant_evidence_files
  (tenant_id,grant_id,document_id,request_id,actor_identity_id,object_id,object_revision,request_sha256,sha256,scan_engine,created_at)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::timestamptz)`,
 [tenantId,grantId,documentId,requestId,identityId,objectId,objectRevision,requestHash,digest,scanEngine,stamp]);
 if(binding.rowCount!==1)unavailable();
 await appendEvent(db,context,request,documentId,stamp);
 return {documentId,grantId,requestId,sha256:digest,replayed:false};
}

export function createGrantEvidenceService({tenantPool,moduleService,auditService,objectStoreForTenant,scanDocument,scanner=createScannerHealth(scanDocument),clock=()=>new Date()}){
 // Keep scanner and storage I/O outside database transactions. Each check
 // independently locks the current membership, modules and parent grant.
 async function checked(context,auth,grantId,work){
  const {tenantId,identityId,role}=context,current=actor(auth);
  if(current.tenantId!==tenantId||current.identityId!==identityId||current.role!==role)denied();
  return tenantPool.withTransaction(tenantId,async db=>{
   for(const namespace of ['membership','module']){
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('wimblo:' || $2::text || ':' || $1::text,0))",[tenantId,namespace]);
   }
   await auditService.assertActor(db,tenantId,identityId,auth);
   const {rows:[access]}=await db.query(`/*grant-file:access*/ SELECT public.wimblo_crm_customization_role($2::uuid) AS role,
    wimblo_platform.active_membership(tenant_id,$2::uuid) AS active FROM wimblo_platform.tenant_modules
    WHERE tenant_id=$1 AND module_key='grants' AND state='enabled' FOR SHARE`,[tenantId,identityId]);
   if(!access?.active||access.role!==role)denied();
   for(const code of ['core','grants']){
    if(!(await moduleService.authorize({tenantId,code,action:'write'},db))?.allowed)denied();
   }
   const {rows:[grant]}=await db.query(`/*grant-file:grant*/ SELECT grant_id FROM grant_applications
    WHERE tenant_id=$1 AND grant_id=$2 FOR SHARE`,[tenantId,grantId]);
   if(!grant)missing();
   return work(db);
  });
 }

 async function upload({auth,grantId,metadata:values,bytes,refresh}){
  const context=actor(auth),metadata={...values};
  assertCanRegisterDocument(metadata,context.role);
  if(!Buffer.isBuffer(bytes)||!bytes.length)persistenceFail(C.INVALID,'Choose a nonempty file.');
  const digest=sha256(bytes),requestHash=recordChecksum({grantId,metadata,sha256:digest});
  const request={grantId,metadata,requestId:metadata.requestId,digest,requestHash};
  const prior=await checked(context,auth,grantId,db=>priorUpload(db,context,request));
  if(prior)return prior;
  if(!await scanner.available())persistenceFail(C.UNAVAILABLE,UPLOADS_UNAVAILABLE);
  const reauthorize=async()=>checked(context,await refresh(),grantId,()=>undefined);
  let allocated=null,committed=false;
  function onAllocated({objectId,objectRevision,sha256:hash,sizeBytes}){
   if(allocated||!/^grantfile_[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(objectId)||
      objectRevision!==1||hash!==digest||sizeBytes!==bytes.length)unavailable();
   allocated={objectId,objectRevision,sha256:hash,sizeBytes};
  }
  try{
   const object=await saveEvidenceObject({tenantId:context.tenantId,grantId,bytes,metadata,
    objectStoreForTenant,scanDocument:scanner.scan,reauthorize,onAllocated});
   if(!allocated||object.objectId!==allocated.objectId||object.sizeBytes!==allocated.sizeBytes)unavailable();
   // Recheck after storage. A concurrent retry may have committed first.
   const result=await checked(context,await refresh(),grantId,async db=>{
    const replay=await priorUpload(db,context,request);
    if(replay)return replay;
    return publish(db,context,request,object,new Date(clock()).toISOString());
   });
   committed=!result.replayed;
   return result;
  }finally{
   if(allocated&&!committed){
    try{await retireUnused(tenantPool,context.tenantId,allocated);}
    catch{
     // Preserve the original error or replay result. An unbound allocation
     // stays in the catalog inventory for reconciliation if cleanup fails.
    }
   }
  }
 }

 async function download({auth,grantId,documentId,refresh}){
  const context=actor(auth),{tenantId}=context;
  async function lookup(db){
   const {rows:[row]}=await db.query(`/*grant-file:document*/ ${evidence}
    WHERE f.tenant_id=$1 AND f.grant_id=$2 AND f.document_id=$3 FOR SHARE OF d`,[tenantId,grantId,documentId]);
   return currentFile(db,context,row);
  }
  const before=await checked(context,auth,grantId,lookup);
  const bytes=await loadEvidenceObject({tenantId,...before,objectStoreForTenant});
  const after=await checked(context,await refresh(),grantId,lookup);
  if(recordChecksum(before)!==recordChecksum(after))unavailable();
  return {bytes,fileName:after.fileName,contentType:after.contentType};
 }

 // Says only whether the upload control should be offered; upload() checks again,
 // so this reads without the locks that would queue behind writers.
 async function availability({auth,grantId}){
  const {tenantId,identityId,role}=actor(auth);
  await auditService.trustedActor(tenantId,identityId,auth);
  await tenantPool.withTenantSession(tenantId,async db=>{
   const {rows:[access]}=await db.query(`/*grant-file:offer-role*/ SELECT wimblo_platform.membership_role($1,$2::uuid) AS role
    FROM tenants WHERE tenant_id=$1 AND status='active'`,[tenantId,identityId]);
   if(access?.role!==role)denied();
   for(const code of ['core','grants']){
    if(!(await moduleService.authorize({tenantId,code,action:'write'},db))?.allowed)denied();
   }
   const {rows:[grant]}=await db.query(`/*grant-file:grant*/ SELECT grant_id FROM grant_applications
    WHERE tenant_id=$1 AND grant_id=$2`,[tenantId,grantId]);
   if(!grant)missing();
  });
  const uploadAvailable=Boolean(objectStoreForTenant)&&await scanner.available();
  return {uploadAvailable,unavailableReason:uploadAvailable?null:UPLOADS_UNAVAILABLE};
 }

 return Object.freeze({upload,download,availability});
}
