import {createHash,randomUUID} from 'node:crypto';
import {S3Client,PutObjectCommand,GetObjectCommand,DeleteObjectCommand,GetBucketAclCommand,GetBucketPolicyStatusCommand,GetPublicAccessBlockCommand,GetBucketVersioningCommand,GetBucketEncryptionCommand,GetBucketLocationCommand,HeadObjectCommand} from '@aws-sdk/client-s3';

const fail=message=>{throw Object.assign(new Error(message),{status:503,code:'DOCUMENT_STORAGE_UNAVAILABLE'});};
const writeFailure=(message,reference,errorCode)=>{throw Object.assign(new Error(message),{status:503,code:'DOCUMENT_STORAGE_UNVERIFIED_WRITE',stagedReference:reference,storageErrorCode:errorCode});};
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const safePart=value=>typeof value==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(value);
export const OBJECT_STORAGE_MAX_BYTES=1024*1024;
export const APPROVED_STORAGE_REGIONS=Object.freeze(['us-east-1','us-east-2','us-west-1','us-west-2','ca-central-1','ca-west-1']);
// Backblaze B2 regions in the United States and Canada. Each has one fixed address, so no endpoint setting is accepted.
export const BACKBLAZE_STORAGE_REGIONS=Object.freeze(['us-west-000','us-west-001','us-west-002','us-west-004','us-east-005','ca-east-006']);
export const backblazeEndpoint=region=>`https://s3.${region}.backblazeb2.com`;
const NEON_STORAGE_REGIONS=Object.freeze(['us-east-1','us-east-2','eu-central-1','ap-southeast-1']);

async function boundedBody(body,size,maxBytes=OBJECT_STORAGE_MAX_BYTES){
 if(!body)fail('Private document content is unavailable.');
 if(body instanceof Uint8Array){if(body.length!==size||body.length>maxBytes)fail('Private document size verification failed.');return Buffer.from(body);}
 const chunks=[];let length=0;
 try{for await(const part of body){const chunk=Buffer.from(part);length+=chunk.length;if(length>size||length>maxBytes)fail('Private document size verification failed.');chunks.push(chunk);}}catch(e){body.destroy?.();throw e;}
 if(length!==size)fail('Private document size verification failed.');return Buffer.concat(chunks,length);
}

export function createS3DocumentStorage({provider='s3',bucket,namespace,region,endpoint,credentials,privateConfirmed=false,requireVersionId=provider!=='neon',timeoutMs=15000,client,verifyBucketAccess,publicFetch=globalThis.fetch,maxBytes=OBJECT_STORAGE_MAX_BYTES,objectPurpose='documents',approvedRegions=null,nativeAwsOnly=false}={}){
 if(!['s3','neon','b2'].includes(provider)||typeof bucket!=='string'||!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)||!safePart(namespace)||typeof region!=='string'||!region.trim()||privateConfirmed!==true)fail('Private document storage requires a verified private bucket, region and explicit namespace.');
 if(provider==='b2'){
  if(objectPurpose==='documents')fail('Backblaze storage holds backups only; documents cannot be stored there.');
  if(!BACKBLAZE_STORAGE_REGIONS.includes(region))fail('Backblaze storage requires a supported United States or Canada Backblaze region.');
  if(endpoint)fail('Backblaze storage cannot use a custom endpoint.');
  endpoint=backblazeEndpoint(region);
 }
 if(nativeAwsOnly&&(provider!=='s3'||endpoint))fail('Production storage requires native AWS with no custom endpoint; Neon storage has not been verified for this offer.');
 if(approvedRegions&&(!Array.isArray(approvedRegions)||!approvedRegions.includes(region)))fail('Production storage region must be in the approved US or Canada profile.');
 if(provider==='neon'&&!NEON_STORAGE_REGIONS.includes(region))fail('Neon object storage requires a supported Neon region.');
 if(provider==='neon'&&!endpoint)fail('Neon object storage requires a credential-free HTTPS endpoint.');
 if(endpoint){let url;try{url=new URL(endpoint);}catch{fail('Private storage endpoint is invalid.');}if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash)fail('Private storage requires a credential-free HTTPS endpoint.');}
 if(!Number.isSafeInteger(timeoutMs)||timeoutMs<100||timeoutMs>60000)fail('Private storage timeout must be between 100 and 60000 milliseconds.');
 if(!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>128*1024*1024||!['documents','backups','platform-backups'].includes(objectPurpose))fail('Private storage purpose or size limit is invalid.');
 const s3=client||new S3Client({region,endpoint,credentials,forcePathStyle:true,maxAttempts:2,ignoreConfiguredEndpointUrls:true,...(provider==='b2'?{requestChecksumCalculation:'WHEN_REQUIRED',responseChecksumValidation:'WHEN_REQUIRED'}:{})});
 // S3 and Backblaze report bucket location, encryption and exact versions; Neon does not.
 const reportsControls=provider!=='neon';
 const scope={provider,bucket,namespace,region,privateConfirmed:true,requireVersionId};let readiness=null,readinessPromise=null,encryption=null,bucketRegion=null;
 function validate(ref){if(!ref||ref.provider!==provider||ref.bucket!==bucket||ref.namespace!==namespace||!safePart(ref.tenantId)||!safePart(ref.documentId)||!Number.isSafeInteger(ref.revision)||ref.revision<1||typeof ref.key!=='string'||!ref.key.startsWith(objectPurpose==='documents'?`namespaces/${namespace}/tenants/${ref.tenantId}/documents/${ref.documentId}/revisions/${ref.revision}/`:`namespaces/${namespace}/${objectPurpose}/${ref.tenantId}/${ref.documentId}/`)||ref.key.includes('..')||ref.key.includes('?')||ref.key.includes('#')||!/^[a-f0-9]{64}$/.test(ref.sha256)||!Number.isSafeInteger(ref.size)||ref.size<1||ref.size>maxBytes)fail('Private document reference is outside the configured tenant storage.');if(ref.version!==null&&ref.version!==undefined&&(typeof ref.version!=='string'||!ref.version||ref.version.length>1000))fail('Private document version reference is invalid.');if(requireVersionId&&!ref.version)fail('Private document storage requires an exact provider version.');}
 const send=(command)=>s3.send(command,{abortSignal:AbortSignal.timeout(timeoutMs)});
 function stage({tenantId,documentId,revision,sha256,size,attemptId=randomUUID()}){if(!safePart(tenantId)||!safePart(documentId)||!safePart(attemptId)||!Number.isSafeInteger(revision)||revision<1)fail('Private uploads require an explicit tenant and document revision.');return {...scope,tenantId,documentId,revision,key:objectPurpose==='documents'?`namespaces/${namespace}/tenants/${tenantId}/documents/${documentId}/revisions/${revision}/${attemptId}`:`namespaces/${namespace}/${objectPurpose}/${tenantId}/${documentId}/${attemptId}`,version:null,sha256,size};}
 async function putInternal(ref,bytes,mime){const input=Buffer.from(bytes);if(input.length!==ref.size||hash(input)!==ref.sha256)fail('Private upload checksum verification failed.');validate({...ref,version:requireVersionId?'upload-pending':null});let result;try{result=await send(new PutObjectCommand({Bucket:bucket,Key:ref.key,Body:input,ContentType:mime,CacheControl:'private, no-store',...(provider==='b2'?{}:{IfNoneMatch:'*'}),...(reportsControls&&encryption?{ServerSideEncryption:encryption.algorithm,...(encryption.keyId?{SSEKMSKeyId:encryption.keyId}:{})}:{}),ChecksumSHA256:Buffer.from(ref.sha256,'hex').toString('base64'),Metadata:{'wimblo-tenant-id':ref.tenantId,'wimblo-document-id':ref.documentId,'wimblo-revision':String(ref.revision),'wimblo-sha256':ref.sha256}}));}catch{writeFailure('Private document upload outcome is ambiguous; no revision has been committed.',{...ref,version:null},'PUT_OUTCOME_AMBIGUOUS');}const providerVersion=provider==='neon'&&result.VersionId==='null'?null:result.VersionId,stored={...ref,version:typeof providerVersion==='string'&&providerVersion.length<=1000?providerVersion:null,encryption:result.ServerSideEncryption||null};if(reportsControls&&!['AES256','aws:kms','aws:kms:dsse'].includes(result.ServerSideEncryption))writeFailure('Private upload encryption was not verified.',stored,'PUT_ENCRYPTION_UNVERIFIED');try{validate(stored);}catch{writeFailure('Private upload exact version was not verified.',stored,'PUT_VERSION_UNVERIFIED');}return stored;}
 async function getInternal(ref){validate(ref);let result;try{result=await send(new GetObjectCommand({Bucket:bucket,Key:ref.key,...(ref.version?{VersionId:ref.version}:{}),ChecksumMode:'ENABLED'}));}catch{fail('The exact private document version is unavailable.');}
 if(reportsControls&&!['AES256','aws:kms','aws:kms:dsse'].includes(result.ServerSideEncryption))fail('Private document encryption is not verified.');if(ref.version&&result.VersionId!==ref.version||result.ContentLength!==undefined&&Number(result.ContentLength)!==ref.size||result.Metadata?.['wimblo-tenant-id']!==ref.tenantId||result.Metadata?.['wimblo-sha256']!==ref.sha256||result.Metadata?.['wimblo-document-id']!==ref.documentId||result.Metadata?.['wimblo-revision']!==String(ref.revision))fail('Private document tenant, version or size verification failed.');const bytes=await boundedBody(result.Body,ref.size,maxBytes);if(hash(bytes)!==ref.sha256)fail('Private document checksum verification failed.');return bytes;}
 async function deleteStaged(ref){validate(ref);try{await send(new DeleteObjectCommand({Bucket:bucket,Key:ref.key,...(ref.version?{VersionId:ref.version}:{})}));}catch{fail('Uncommitted private upload cleanup failed; administrator reconciliation is required.');}}
 async function verifyReadiness({force=false}={}){
  if(!force&&readiness&&Date.now()-Date.parse(readiness.checkedAt)<60000)return readiness;
  if(readinessPromise)return readinessPromise;
  readinessPromise=(async()=>{try{
   if(reportsControls){
    const location=await send(new GetBucketLocationCommand({Bucket:bucket}));bucketRegion=location.LocationConstraint===null||location.LocationConstraint===undefined?'us-east-1':location.LocationConstraint==='EU'?'eu-west-1':location.LocationConstraint;
    if(bucketRegion!==region||approvedRegions&&!approvedRegions.includes(bucketRegion))fail('Actual private bucket location does not match the approved configured region.');
   }
   if(verifyBucketAccess){
    const access=await verifyBucketAccess(scope);
    if(access?.private!==true||access.bucket!==bucket||access.namespace!==namespace||reportsControls&&(!access.versioned||!['AES256','aws:kms','aws:kms:dsse'].includes(access.encryptionAlgorithm)))fail('Private bucket verification failed.');
    encryption=access.encryptionAlgorithm?{algorithm:access.encryptionAlgorithm,keyId:access.kmsKeyId}:null;
   }else if(reportsControls){
    const acl=await send(new GetBucketAclCommand({Bucket:bucket}));
    if(!Array.isArray(acl.Grants)||!acl.Owner?.ID||acl.Grants.some(g=>g.Grantee?.URI?.includes('AllUsers')||g.Grantee?.URI?.includes('AuthenticatedUsers')))fail('Private bucket access controls are not verified.');
    if(provider==='b2'){
     // Backblaze has no bucket policy and no public access block. A private bucket lists exactly one account grant.
     // The grant's ID is not compared with the owner's: the live check did not establish that B2 reports both alike. B2 offers only private or public-read,
     // and the probe below is also read anonymously.
     if(acl.Grants.length!==1||acl.Grants[0].Grantee?.Type!=='CanonicalUser'||acl.Grants[0].Grantee.URI)fail('Backblaze bucket access list is not a single account grant.');
    }else{
     const block=await send(new GetPublicAccessBlockCommand({Bucket:bucket}));
     if(!['BlockPublicAcls','IgnorePublicAcls','BlockPublicPolicy','RestrictPublicBuckets'].every(k=>block.PublicAccessBlockConfiguration?.[k]===true))fail('Private bucket access controls are not verified.');
     try{const policy=await send(new GetBucketPolicyStatusCommand({Bucket:bucket}));if(policy.PolicyStatus?.IsPublic!==false)fail('Private bucket policy is not verified.');}catch(e){if(!['NoSuchBucketPolicy','NoSuchBucketPolicyException'].includes(e.name))throw e;}
    }
    const encrypted=await send(new GetBucketEncryptionCommand({Bucket:bucket})),rules=encrypted.ServerSideEncryptionConfiguration?.Rules;
    if(!Array.isArray(rules)||rules.length!==1||!['AES256','aws:kms','aws:kms:dsse'].includes(rules[0].ApplyServerSideEncryptionByDefault?.SSEAlgorithm))fail('Private bucket encryption is not verified.');
    encryption={algorithm:rules[0].ApplyServerSideEncryptionByDefault.SSEAlgorithm,keyId:rules[0].ApplyServerSideEncryptionByDefault.KMSMasterKeyID};
    if(requireVersionId){const versioning=await send(new GetBucketVersioningCommand({Bucket:bucket}));if(versioning.Status!=='Enabled')fail('Exact private document versioning is not enabled.');}
   }
   const bytes=Buffer.from('Wimblo private object storage synthetic readiness probe\n'),pending=stage({tenantId:'readiness',documentId:'probe',revision:1,sha256:hash(bytes),size:bytes.length}),stored=await putInternal(pending,bytes,'text/plain;charset=utf-8');
   try{
    await getInternal(stored);
    if(provider!=='s3'&&!verifyBucketAccess){
     if(typeof publicFetch!=='function')fail('Anonymous private-bucket verification is unavailable.');
     const publicUrl=new URL(endpoint);publicUrl.pathname=`/${bucket}/${stored.key.split('/').map(encodeURIComponent).join('/')}`;
     const response=await publicFetch(publicUrl,{redirect:'manual',signal:AbortSignal.timeout(timeoutMs)});try{if(![401,403].includes(response.status))fail('Synthetic object was anonymously readable.');}finally{await response.body?.cancel?.();}
    }
   }finally{await deleteStaged(stored);}
   readiness={verified:true,private:true,provider,bucket,namespace,region,versioned:requireVersionId,bucketRegion,locationVerified:reportsControls&&bucketRegion===region,encryptionAlgorithm:encryption?.algorithm||null,checkedAt:new Date().toISOString()};return readiness;
  }catch{readiness=null;fail('Private document provider verification failed. No production readiness is asserted.');}})();
  try{return await readinessPromise;}finally{readinessPromise=null;}
 }
 async function get(ref){await verifyReadiness();return getInternal(ref);}
 async function describeExact({tenantId,key,version=null}){await verifyReadiness();if(!safePart(tenantId)||typeof key!=='string'||requireVersionId&&(typeof version!=='string'||!version)||!requireVersionId&&version!==null&&version!==undefined&&(typeof version!=='string'||!version)||!key.startsWith(objectPurpose!=='documents'?`namespaces/${namespace}/${objectPurpose}/${tenantId}/`:`namespaces/${namespace}/tenants/${tenantId}/documents/`))fail('Exact private reference is outside its tenant scope.');let result;try{result=await send(new HeadObjectCommand({Bucket:bucket,Key:key,...(version?{VersionId:version}:{})}));}catch{fail('Exact private object metadata is unavailable.');}const ref={provider,bucket,namespace,tenantId,key,version:version||null,documentId:result.Metadata?.['wimblo-document-id'],revision:Number(result.Metadata?.['wimblo-revision']),sha256:result.Metadata?.['wimblo-sha256'],size:Number(result.ContentLength)};validate(ref);if(requireVersionId&&result.VersionId!==version||result.Metadata?.['wimblo-tenant-id']!==tenantId||reportsControls&&!['AES256','aws:kms','aws:kms:dsse'].includes(result.ServerSideEncryption))fail('Exact private object metadata verification failed.');return ref;}
 async function put(ref,bytes,mime){await verifyReadiness();return putInternal(ref,bytes,mime);}
 return {kind:'object',scope,stage,put,get,deleteStaged,verifyReadiness,describeExact};
}

export function createObjectStorageFromEnv(env=process.env){
 const provider=env.DOCUMENT_STORAGE_PROVIDER||'sqlite';if(provider==='sqlite')return null;const production=env.NODE_ENV==='production';if(production&&env.AWS_ENDPOINT_URL)fail('Production storage cannot use a custom AWS endpoint.');
 if(!env.AWS_ACCESS_KEY_ID||!env.AWS_SECRET_ACCESS_KEY)fail('Private object storage requires server-only provider credentials.');
 return createS3DocumentStorage({provider,...(production?{approvedRegions:APPROVED_STORAGE_REGIONS,nativeAwsOnly:provider==='s3'}:{}),bucket:env.DOCUMENT_STORAGE_BUCKET,namespace:env.DOCUMENT_STORAGE_NAMESPACE,region:env.AWS_REGION,endpoint:env.AWS_ENDPOINT_URL_S3,privateConfirmed:env.DOCUMENT_STORAGE_PRIVATE_CONFIRMED==='true',credentials:{accessKeyId:env.AWS_ACCESS_KEY_ID,secretAccessKey:env.AWS_SECRET_ACCESS_KEY,...(env.AWS_SESSION_TOKEN?{sessionToken:env.AWS_SESSION_TOKEN}:{})},requireVersionId:provider==='s3'});
}
