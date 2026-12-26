import {randomUUID,createHash} from 'node:crypto';
import {MERGED_MESSAGE} from './partyGroup.js';
import {z} from 'zod';
import {OBJECT_CONTENT_TYPES,OBJECT_MAX_BYTES,ENCRYPTION_ALGORITHM} from '../persistence/objectStore.js';
import {PERSISTENCE_CODES as C,persistenceFail as fail} from '../persistence/contract.js';
import {createScannerHealth} from './scannerHealth.js';

export const UPLOADS_UNAVAILABLE='File uploads are not available yet.';

const uuid=z.string().uuid();
const scope=z.enum(['tenant','administrators']);
const version=z.number().int().min(1).max(2147483646);
const fileName=z.string().min(1).max(180).refine(value=>value===value.trim()&&!/[\x00-\x1f\x7f-\x9f/\\\u202a-\u202e\u2066-\u2069]/u.test(value)&&value!=='.'&&value!=='..','Use a plain filename without paths or control characters.');
const date=z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value=>{const parsed=new Date(value);return !Number.isNaN(parsed.getTime())&&parsed.toISOString().slice(0,10)===value;});
export const documentUploadSchema=z.object({fileName,contentType:z.enum(OBJECT_CONTENT_TYPES),accessScope:scope.optional()}).strict();
export const documentRevisionSchema=z.object({fileName,contentType:z.enum(OBJECT_CONTENT_TYPES),expectedVersion:version}).strict();
export const documentPolicySchema=z.object({expectedVersion:version,accessScope:scope,legalHold:z.boolean(),retainUntil:date.nullable(),reason:z.string().trim().min(10).max(500)}).strict();
export const documentPageSchema=z.object({limit:z.coerce.number().int().min(1).max(100).default(25),offset:z.coerce.number().int().min(0).max(1000000).default(0)}).strict();
export function parseDocumentInput(schema,input){const parsed=schema.safeParse(input);if(!parsed.success)fail(C.INVALID,'Document input is invalid.');return parsed.data;}
export function validateDocumentUpload(input){
 parseDocumentInput(uuid,input.tenantId);parseDocumentInput(uuid,input.subjectId);
 const metadata=input.documentId?parseDocumentInput(documentRevisionSchema,{fileName:input.fileName,contentType:input.contentType,expectedVersion:input.expectedVersion}):parseDocumentInput(documentUploadSchema,{fileName:input.fileName,contentType:input.contentType,...(input.accessScope!==undefined?{accessScope:input.accessScope}:{})});
 if(!Buffer.isBuffer(input.bytes)||input.bytes.length<1||input.bytes.length>OBJECT_MAX_BYTES)fail(C.INVALID,`Choose a nonempty file of at most ${OBJECT_MAX_BYTES} bytes.`);
 const bytes=input.bytes;
 const signatures={'application/pdf':Buffer.from('%PDF-'),'image/png':Buffer.from([137,80,78,71,13,10,26,10]),'image/jpeg':Buffer.from([255,216,255])};
 if(signatures[metadata.contentType]&&!bytes.subarray(0,signatures[metadata.contentType].length).equals(signatures[metadata.contentType]))fail(C.INVALID,'File bytes do not match the declared media type.');
 if(metadata.contentType.startsWith('text/')){try{new TextDecoder('utf-8',{fatal:true}).decode(bytes);if(bytes.includes(0))throw new Error();}catch{fail(C.INVALID,'Text documents must contain valid UTF-8 without null bytes.');}}
 return metadata;
}
const administrator=role=>role==='owner'||role==='admin';
const unmerged=subject=>{if(subject.survivorPartyId)fail(C.CONFLICT,MERGED_MESSAGE,{survivorPartyId:subject.survivorPartyId});return subject;};
const publicDocument=row=>({documentId:row.documentId,subjectId:row.subjectId,accessScope:row.accessScope,version:row.version,currentRevision:row.currentRevision,legalHold:row.legalHold,retainUntil:row.retainUntil,createdAt:row.createdAt,updatedAt:row.updatedAt,...(row.fileName?{fileName:row.fileName,contentType:row.contentType,sizeBytes:row.sizeBytes}:{})});
const publicRevision=row=>({revision:row.revision,fileName:row.fileName,contentType:row.contentType,sizeBytes:row.sizeBytes,createdAt:row.revisionCreatedAt??row.createdAt,accessScope:row.revisionAccessScope??row.accessScope,legalHold:row.objectLegalHold,retainUntil:row.objectRetainUntil});

export function createCrmDocumentService({repository,moduleService,objectStoreForTenant=null,scanDocument=null,scanner=createScannerHealth(scanDocument)}={}){
 if(!repository||!moduleService?.authorize)throw new TypeError('Document repository and module service are required.');
 async function authorize(input,action='read'){
  const {tenantId,actorIdentityId,actorRole,auditSession}=input;
  parseDocumentInput(uuid,tenantId);parseDocumentInput(uuid,input.subjectId);
  if(!auditSession||auditSession.tenantId!==tenantId||auditSession.identityId!==actorIdentityId||auditSession.membership?.role!==actorRole||auditSession.membership?.status!=='active'||auditSession.tenant?.status!=='active')fail(C.ISOLATION,'An active trusted tenant session is required.');
  if(!(action==='write'?['owner','admin','staff']:['owner','admin','staff','viewer']).includes(actorRole))fail(C.ISOLATION,'Document action is not permitted.');
  const subject=await repository.subject(input);
  for(const code of subject.subjectType==='party'?['core']:['core','sales'])if(!(await moduleService.authorize({tenantId,code,action})).allowed)fail(C.ISOLATION,'The document subject module is unavailable.');
  return subject;
 }
 async function refresh(input,action){
  const fresh=input.refreshContext?await input.refreshContext():input;
  if(fresh.tenantId!==input.tenantId||fresh.actorIdentityId!==input.actorIdentityId)fail(C.ISOLATION,'The active tenant or identity changed.');
  const next={...input,...fresh};await authorize(next,action);return next;
 }
 function visible(row,role){if(!administrator(role)&&(row.accessScope==='administrators'||row.revisionAccessScope==='administrators'))fail(C.NOT_FOUND,'Document was not found.');return row;}
 async function get(input){parseDocumentInput(uuid,input.documentId);return visible(await repository.get(input),input.actorRole);}
 async function storage(tenantId){
  if(!objectStoreForTenant)fail(C.UNAVAILABLE,'Private document storage is not configured.');
  const store=await objectStoreForTenant(tenantId);
  if(store?.kind!=='private-object-store'||store.encryption?.algorithm!==ENCRYPTION_ALGORITHM||store.encryption?.custody!=='application-managed-key')fail(C.UNAVAILABLE,'Private document encryption and custody are unavailable.');
  return store;
 }
 async function objectWork(work){try{return await work();}catch{fail(C.UNAVAILABLE,'Private document bytes could not be verified. The upload catalogue is retained for reconciliation.');}}
 return {
  async list(input){await authorize(input);const page=await repository.list({...input,...parseDocumentInput(documentPageSchema,{limit:input.limit,offset:input.offset})});const uploadAvailable=Boolean(objectStoreForTenant)&&await scanner.available();return {...page,documents:page.documents.map(publicDocument),uploadAvailable,unavailableReason:uploadAvailable?null:UPLOADS_UNAVAILABLE};},
  async quarantine(input){await authorize(input);if(!administrator(input.actorRole))fail(C.ISOLATION,'Only administrators may review quarantine.');return repository.quarantine({...input,...parseDocumentInput(documentPageSchema,{limit:input.limit,offset:input.offset})});},
  async revisions(input){await authorize(input);await get(input);const page=await repository.revisions({...input,...parseDocumentInput(documentPageSchema,{limit:input.limit,offset:input.offset})});return {...page,revisions:page.revisions.map(publicRevision)};},
  async upload(input){
   const metadata=validateDocumentUpload(input),subject=await authorize(input,'write');
   // Refused before anything is scanned or stored: a merged person's page takes no new files.
   unmerged(subject);
   if(input.documentId&&input.accessScope!==undefined)fail(C.INVALID,'Revision uploads cannot change access scope.');
   if(!administrator(input.actorRole)&&metadata.accessScope&&metadata.accessScope!=='tenant')fail(C.ISOLATION,'Only administrators can choose restricted access.');
   if(!await scanner.available())fail(C.UNAVAILABLE,UPLOADS_UNAVAILABLE);
   const current=async context=>{
    const row=input.documentId?await get(context):null;
    if(row&&row.version!==metadata.expectedVersion)fail(C.CONFLICT,'The document changed. Reload before uploading a revision.');
    return row;
   };
   await current(input);
   const store=await storage(input.tenantId),objectId=randomUUID();
   // Scanning finishes before anything is stored. A scanner must not change the bytes it is given.
   const {bytes}=input,sha256=createHash('sha256').update(bytes).digest('hex');
   let receipt;
   try{
    const signal=AbortSignal.timeout(30000);
    receipt=await Promise.race([scanner.scan({bytes,contentType:metadata.contentType,sha256,signal}),new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(new Error('Scan timed out')),{once:true}))]);
    if(!receipt||!['clean','quarantined'].includes(receipt.status)||receipt.sha256!==sha256||typeof receipt.engine!=='string'||!receipt.engine.trim()||receipt.engine.length>120||/[\x00-\x1f\x7f]/.test(receipt.engine))throw new Error('Unverified scan');
   }catch{fail(C.UNAVAILABLE,'The file could not be checked, so nothing was saved.');}
   // Access, the document version and any new legal hold are read again after the scan.
   const allowed=async()=>{
    const context=await refresh(input,'write');
    if(!administrator(context.actorRole)&&metadata.accessScope==='administrators')fail(C.ISOLATION,'Only administrators can choose restricted access.');
    return context;
   };
   const scanned=await allowed();
   const previous=await current(scanned);
   const latest=unmerged(await repository.subject(scanned));
   if(latest.version!==subject.version)fail(C.CONFLICT,'The subject changed during upload. Reload before retrying.');
   const documentId=previous?.documentId??randomUUID(),revision=(previous?.currentRevision??0)+1;
   const object=await objectWork(async()=>{
    const meta=await store.put({tenantId:input.tenantId,objectId,revision:1,bytes,contentType:metadata.contentType,legalHold:previous?.legalHold??false,retainUntil:previous?.retainUntil??null});
    const verified=await store.get({tenantId:input.tenantId,objectId,revision:1});
    if(meta.tenantId!==input.tenantId||meta.objectId!==objectId||meta.revision!==1||meta.state!=='active'||!meta.providerVersion||meta.providerVersion==='null'||meta.encryptionAlgorithm!==ENCRYPTION_ALGORITHM||meta.custody!=='application-managed-key'||meta.encryptionKeyId!==store.encryption.keyId||meta.contentType!==metadata.contentType||meta.sha256!==sha256||!verified.bytes.equals(bytes))throw new Error('Object verification failed.');
    return meta;
   });
   const fresh=await allowed();
   if(previous)await get(fresh);
   // Access lost between these two checks leaves the stored object with no scan row: accepted; the object catalogue still records it.
   const finalContext=await refresh(fresh,'write');
   const scan=await repository.recordScan({...finalContext,object,fileName:metadata.fileName,status:receipt.status,engine:receipt.engine,withPending:true});
   if(receipt.status!=='clean')throw Object.assign(new Error('The file was quarantined by the document scanner.'),{status:422,code:'DOCUMENT_QUARANTINED'});
   // Do not delete on a failed/ambiguous commit: the retained exact object catalogue is the reconciliation authority.
   const saved=await repository.publish({...finalContext,...metadata,scanId:scan.scanId,documentId,revision,subjectVersion:subject.version,object,accessScope:previous?.accessScope??metadata.accessScope??'tenant'});
   return publicDocument(saved);
  },
  async download(input){
   await authorize(input);parseDocumentInput(version,input.revision);
   const before=await get(input),store=await storage(input.tenantId);
   const result=await objectWork(()=>store.get({tenantId:input.tenantId,objectId:before.objectId,revision:before.objectRevision}));
   const fresh=await refresh(input,'read'),after=await get(fresh);
   if(after.version!==before.version||after.objectId!==before.objectId)fail(C.CONFLICT,'Document policy changed while downloading. Retry after reviewing current access.');
   if(result.metadata.state!=='active'||result.metadata.tenantId!==input.tenantId||result.metadata.objectId!==before.objectId||result.metadata.revision!==before.objectRevision||!result.metadata.providerVersion||result.metadata.encryptionAlgorithm!==ENCRYPTION_ALGORITHM||result.metadata.custody!=='application-managed-key')fail(C.UNAVAILABLE,'Private document custody could not be verified.');
   return {bytes:result.bytes,fileName:after.fileName,contentType:after.contentType};
  },
  async updatePolicy(input){
   const policy=parseDocumentInput(documentPolicySchema,input.policy);await authorize(input,'write');
   if(!administrator(input.actorRole))fail(C.ISOLATION,'Only administrators can change document access, retention or legal hold.');
   await get(input);
   return publicDocument(await repository.updatePolicy({...input,...policy}));
  }
 };
}
