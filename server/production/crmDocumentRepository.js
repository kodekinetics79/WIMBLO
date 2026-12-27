import {randomUUID} from 'node:crypto';
import {personColumn} from './partyGroup.js';
import {PERSISTENCE_CODES as C,persistenceFail as fail} from '../persistence/contract.js';

const admin=role=>role==='owner'||role==='admin';
const iso=value=>value instanceof Date?value.toISOString():value;
const day=value=>value?iso(value).slice(0,10):null;
const map=row=>row&&({documentId:row.document_id,subjectId:row.subject_id,accessScope:row.access_scope,currentRevision:Number(row.current_revision),version:Number(row.version),legalHold:row.legal_hold,retainUntil:day(row.retain_until),createdAt:iso(row.created_at),updatedAt:iso(row.updated_at),revision:Number(row.revision),revisionAccessScope:row.revision_access_scope,revisionCreatedAt:iso(row.revision_created_at),fileName:row.file_name,objectId:row.object_id,objectRevision:Number(row.object_revision),contentType:row.content_type,sizeBytes:Number(row.size_bytes),objectLegalHold:row.object_legal_hold,objectRetainUntil:day(row.object_retain_until)});
const columns=`d.*,d.retain_until::text AS retain_until,r.revision,r.access_scope AS revision_access_scope,r.created_at AS revision_created_at,r.file_name,r.object_id,r.object_revision,o.content_type,o.size_bytes,o.legal_hold AS object_legal_hold,o.retain_until::text AS object_retain_until`;
const joins=`FROM crm_documents d JOIN crm_document_revisions r ON r.tenant_id=d.tenant_id AND r.document_id=d.document_id JOIN object_metadata o ON o.tenant_id=r.tenant_id AND o.object_id=r.object_id AND o.revision=r.object_revision`;
const visible=`($4::boolean OR (d.access_scope='tenant' AND r.access_scope='tenant'))`;

export function createCrmDocumentRepository({tenantPool,auditService}={}){
 if(!tenantPool?.withTransaction||!auditService?.recordInTransaction)throw new TypeError('Documents require a tenant pool and transactional sensitive audit service.');
 async function subjectWith(session,input,lock=false){
  // A person's own page has the person's ID, so a match means this page belongs to a record merged away.
  const {rows:[row]}=await session.query(`SELECT subject_type,version,(SELECT ${personColumn('party_id','survivor_party_id')} FROM parties WHERE tenant_id=$1 AND party_id=$2 AND status='merged') FROM crm_subjects WHERE tenant_id=$1 AND subject_id=$2${lock?' FOR SHARE':''}`,[input.tenantId,input.subjectId]);
  if(!row)fail(C.NOT_FOUND,'Document subject was not found.');return {subjectType:row.subject_type,version:Number(row.version),...(row.survivor_party_id?{survivorPartyId:row.survivor_party_id}:{})};
 }
 async function getWith(session,input){
  const {rows:[row]}=await session.query(`SELECT ${columns} ${joins} WHERE d.tenant_id=$1 AND d.subject_id=$2 AND d.document_id=$3 AND ${visible} AND r.revision=COALESCE($5::integer,d.current_revision) AND o.state='active'`,[input.tenantId,input.subjectId,input.documentId,admin(input.actorRole),input.revision??null]);
  if(!row)fail(C.NOT_FOUND,'Document was not found.');return map(row);
 }
 async function lockDocument(session,input){
  const {rows:[row]}=await session.query('SELECT *,retain_until::text AS retain_until FROM crm_documents WHERE tenant_id=$1 AND subject_id=$2 AND document_id=$3 FOR UPDATE',[input.tenantId,input.subjectId,input.documentId]);
  if(!row||(!admin(input.actorRole)&&row.access_scope!=='tenant'))fail(C.NOT_FOUND,'Document was not found.');
  if(Number(row.version)!==input.expectedVersion)fail(C.CONFLICT,'The document changed. Reload and review the current version.');
  return row;
 }
 async function currentWriter(session,input,subjectType,adminOnly=false){
  const {rows:[member]}=await session.query('SELECT wimblo_platform.membership_role(requested.tenant_id,$2::uuid) AS role FROM (SELECT $1::uuid AS tenant_id) requested',[input.tenantId,input.actorIdentityId]);
  if(!member?.role||member.role!==input.actorRole||!(adminOnly?['owner','admin']:['owner','admin','staff']).includes(member.role))fail(C.ISOLATION,'Current membership no longer permits this document action.');
  const required=subjectType==='party'?['core']:['core','sales'];
  const {rows}=await session.query('SELECT module_key,state FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key=ANY($2::text[]) FOR SHARE',[input.tenantId,required]);
  if(required.some(code=>!rows.some(row=>row.module_key===code&&row.state==='enabled')))fail(C.ISOLATION,'The subject module no longer permits writes.');
 }
 const audit=(session,input,action,details)=>auditService.recordInTransaction(session,{tenantId:input.tenantId,actorIdentityId:input.actorIdentityId,auditSession:input.auditSession,action,targetType:'crm_document',targetId:input.documentId,details});
 return {
  subject:input=>tenantPool.withTenantSession(input.tenantId,session=>subjectWith(session,input)),
  get:input=>tenantPool.withTenantSession(input.tenantId,session=>getWith(session,input)),
  list:input=>tenantPool.withTenantSession(input.tenantId,async session=>{
   const {rows}=await session.query(`SELECT ${columns} ${joins} WHERE d.tenant_id=$1 AND d.subject_id=$2 AND r.revision=d.current_revision AND o.state='active' AND ($3::boolean OR (d.access_scope='tenant' AND r.access_scope='tenant')) ORDER BY d.created_at DESC,d.document_id LIMIT $4 OFFSET $5`,[input.tenantId,input.subjectId,admin(input.actorRole),input.limit+1,input.offset]);
   return {documents:rows.slice(0,input.limit).map(map),hasMore:rows.length>input.limit};
  }),
  revisions:input=>tenantPool.withTenantSession(input.tenantId,async session=>{
   const {rows}=await session.query(`SELECT ${columns} ${joins} WHERE d.tenant_id=$1 AND d.subject_id=$2 AND d.document_id=$3 AND ${visible} AND o.state='active' ORDER BY r.revision DESC LIMIT $5 OFFSET $6`,[input.tenantId,input.subjectId,input.documentId,admin(input.actorRole),input.limit+1,input.offset]);
   return {revisions:rows.slice(0,input.limit).map(map),hasMore:rows.length>input.limit};
  }),
  quarantine:input=>tenantPool.withTenantSession(input.tenantId,async session=>{
   const {rows}=await session.query(`SELECT file_name,CASE WHEN status='clean' THEN 'unpublished' ELSE status END AS status,engine,created_at FROM (SELECT DISTINCT ON (object_id,object_revision) * FROM crm_document_scans WHERE tenant_id=$1 AND subject_id=$2 ORDER BY object_id,object_revision,created_at DESC,CASE WHEN status='pending' THEN 0 ELSE 1 END DESC) latest WHERE status<>'clean' OR NOT EXISTS (SELECT 1 FROM crm_document_revisions r WHERE r.tenant_id=$1 AND r.object_id=latest.object_id AND r.object_revision=latest.object_revision) ORDER BY created_at DESC LIMIT $3 OFFSET $4`,[input.tenantId,input.subjectId,input.limit+1,input.offset]);
   return {uploads:rows.slice(0,input.limit).map(row=>({fileName:row.file_name,status:row.status,engine:row.engine,createdAt:iso(row.created_at)})),hasMore:rows.length>input.limit};
  }),
  recordScan:input=>tenantPool.withTransaction(input.tenantId,async session=>{
   const subject=await subjectWith(session,input,true);await currentWriter(session,input,subject.subjectType);
   const write=async(status,engine)=>{
    const scanId=randomUUID();
    await session.query(`INSERT INTO crm_document_scans(tenant_id,scan_id,subject_id,object_id,object_revision,file_name,status,sha256,engine,actor_identity_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,[input.tenantId,scanId,input.subjectId,input.object.objectId,input.object.revision,input.fileName,status,input.object.sha256,engine,input.actorIdentityId]);
    await audit(session,{...input,documentId:scanId},'crm_document_scan_recorded',{subjectId:input.subjectId,status,sha256:input.object.sha256,engine});
    return {scanId};
   };
   // Both rows commit together: a merge between them would refuse the second and leave the object "pending" for good.
   if(input.withPending)await write('pending',null);
   return write(input.status,input.engine);
  }),
  publish:input=>tenantPool.withTransaction(input.tenantId,async session=>{
   const subject=await subjectWith(session,input,true);
   if(subject.version!==input.subjectVersion)fail(C.CONFLICT,'The subject changed during upload. Reload before retrying.');
   await currentWriter(session,input,subject.subjectType);
   let current=null;
   if(input.revision>1){current=await lockDocument(session,input);if(Number(current.current_revision)+1!==input.revision)fail(C.CONFLICT,'Another document revision was published.');}
   const {rows:[object]}=await session.query(`SELECT *,retain_until::text AS retain_until FROM object_metadata WHERE tenant_id=$1 AND object_id=$2 AND revision=$3 FOR UPDATE`,[input.tenantId,input.object.objectId,input.object.revision]);
   if(!object||object.state!=='active'||!object.provider_version||object.provider_version==='null'||object.provider_version!==input.object.providerVersion||object.sha256.trim()!==input.object.sha256||object.ciphertext_sha256.trim()!==input.object.ciphertextSha256||object.encryption_algorithm!=='AES-256-GCM'||object.custody!=='application-managed-key'||object.encryption_key_id!==input.object.encryptionKeyId)fail(C.UNAVAILABLE,'Verified private object metadata is unavailable.');
   const {rows:legacy}=await session.query('SELECT link_id FROM crm_attachment_links WHERE tenant_id=$1 AND object_id=$2 AND object_revision=$3 LIMIT 1',[input.tenantId,input.object.objectId,input.object.revision]);
   if(legacy.length)fail(C.CONFLICT,'This object is already linked through legacy metadata; private publication was refused.');
   const {rows:[scan]}=await session.query(`SELECT scan_id FROM crm_document_scans WHERE tenant_id=$1 AND subject_id=$2 AND scan_id=$3 AND object_id=$4 AND object_revision=$5 AND status='clean' AND sha256=$6`,[input.tenantId,input.subjectId,input.scanId,input.object.objectId,input.object.revision,object.sha256]);
   if(!scan)fail(C.UNAVAILABLE,'A clean checksum-bound scan is required.');
   const accessScope=current?.access_scope??input.accessScope;
   if(!admin(input.actorRole)&&accessScope!=='tenant')fail(C.ISOLATION,'Only administrators may publish restricted documents.');
   if(current&&(object.legal_hold!==current.legal_hold||day(object.retain_until)!==day(current.retain_until)))fail(C.CONFLICT,'Document retention changed during upload.');
   if(!current)await session.query(`INSERT INTO crm_documents(tenant_id,document_id,subject_id,access_scope,current_revision) VALUES($1,$2,$3,$4,1)`,[input.tenantId,input.documentId,input.subjectId,accessScope]);
   await session.query(`INSERT INTO crm_document_revisions(tenant_id,document_id,revision,object_id,object_revision,file_name,access_scope,actor_identity_id,scan_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[input.tenantId,input.documentId,input.revision,input.object.objectId,input.object.revision,input.fileName,accessScope,input.actorIdentityId,input.scanId]);
   if(current)await session.query(`UPDATE crm_documents SET current_revision=$4,version=version+1,updated_at=now() WHERE tenant_id=$1 AND subject_id=$2 AND document_id=$3`,[input.tenantId,input.subjectId,input.documentId,input.revision]);
   await audit(session,input,'crm_document_revision_published',{revision:input.revision,subjectId:input.subjectId,fileName:input.fileName,accessScope,sizeBytes:Number(object.size_bytes),sha256:object.sha256.trim()});
   return getWith(session,{...input,revision:input.revision});
  }),
  updatePolicy:input=>tenantPool.withTransaction(input.tenantId,async session=>{
   const subject=await subjectWith(session,input,true);await currentWriter(session,input,subject.subjectType,true);
   if(!admin(input.actorRole))fail(C.ISOLATION,'Only administrators may change document policy.');
   const before=await lockDocument(session,input);
   if(before.retain_until&&(!input.retainUntil||input.retainUntil<day(before.retain_until)))fail(C.CONFLICT,'Retention cannot be shortened or removed.');
   const {rows}=await session.query(`SELECT object_id,object_revision FROM crm_document_revisions WHERE tenant_id=$1 AND document_id=$2 ORDER BY revision`,[input.tenantId,input.documentId]);
   for(const row of rows)await session.query(`SELECT object_id FROM wimblo_platform.object_lifecycle_update($1,$2,$3,NULL,NULL,$4,$5::date,NULL)`,[input.tenantId,row.object_id,row.object_revision,input.legalHold,input.retainUntil]);
   await session.query(`UPDATE crm_documents SET access_scope=$4,legal_hold=$5,retain_until=$6::date,version=version+1,updated_at=now() WHERE tenant_id=$1 AND subject_id=$2 AND document_id=$3`,[input.tenantId,input.subjectId,input.documentId,input.accessScope,input.legalHold,input.retainUntil]);
   await audit(session,input,'crm_document_policy_changed',{reason:input.reason,previous:{accessScope:before.access_scope,legalHold:before.legal_hold,retainUntil:day(before.retain_until),version:Number(before.version)},next:{accessScope:input.accessScope,legalHold:input.legalHold,retainUntil:input.retainUntil,version:input.expectedVersion+1}});
   return getWith(session,input);
  })
 };
}
