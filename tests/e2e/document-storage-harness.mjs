import assert from 'node:assert/strict';
import {randomBytes,createHash} from 'node:crypto';
import {S3Client,CreateBucketCommand,DeleteBucketCommand,PutBucketVersioningCommand,GetBucketVersioningCommand,GetBucketLocationCommand,GetBucketAclCommand,GetBucketPolicyCommand,PutObjectCommand,GetObjectCommand,DeleteObjectCommand,ListObjectVersionsCommand,DeleteObjectsCommand} from '@aws-sdk/client-s3';
import {createCrmDocumentStoreFactory} from '../../server/production/crmDocumentStorage.js';

export const EICAR=String.raw`X5O!P%@AP[4\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*`;
export const SCAN_ENGINE='synthetic-browser-contract-only';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
export function localDocumentEndpoint(value=process.env.WIMBLO_VERIFY_S3_ENDPOINT||'http://127.0.0.1:57734'){
 const url=new URL(value);
 assert.equal(url.protocol,'http:');assert.equal(url.hostname,'127.0.0.1');assert.equal(url.port,'57734');
 assert.equal(url.username,'');assert.equal(url.password,'');assert.equal(url.pathname,'/');assert.equal(url.search,'');assert.equal(url.hash,'');
 return url.origin;
}

// Real versioned MinIO, real encryption/catalogue, synthetic scan verdicts ONLY.
// This fixture proves browser publication/quarantine behavior, never malware detection or hosted residency.
export async function configureDocumentStorage({tenantPool,registerCleanup}){
 const endpoint=localDocumentEndpoint(),region='us-east-1',namespace='browser-documents';
 const bucket=`wimblo-browser-docs-${process.pid}-${randomBytes(8).toString('hex')}`;
 const credentials={accessKeyId:process.env.WIMBLO_VERIFY_S3_ACCESS_KEY||'wimbloverify',secretAccessKey:process.env.WIMBLO_VERIFY_S3_SECRET_KEY||'wimblo-verify-secret'};
 const client=new S3Client({endpoint,region,credentials,forcePathStyle:true,maxAttempts:2,ignoreConfiguredEndpointUrls:true});
 const send=command=>client.send(command,{abortSignal:AbortSignal.timeout(15000)});
 let created=false,cleaned=false,cleanupPromise;
 const cleanup=()=>cleanupPromise??=(async()=>{
  try{
   if(created){
    for(;;){
     const page=await send(new ListObjectVersionsCommand({Bucket:bucket,MaxKeys:1000}));
     const objects=[...(page.Versions||[]),...(page.DeleteMarkers||[])].map(item=>({Key:item.Key,VersionId:item.VersionId}));
     if(!objects.length)break;
     const deleted=await send(new DeleteObjectsCommand({Bucket:bucket,Delete:{Objects:objects,Quiet:true}}));
     assert.deepEqual(deleted.Errors||[],[],'Isolated document bucket versions must be removed');
    }
    await send(new DeleteBucketCommand({Bucket:bucket}));
   }
   cleaned=true;
  }finally{client.destroy();}
 })();
 registerCleanup(cleanup);
 try{
  await send(new CreateBucketCommand({Bucket:bucket}));created=true;
  await send(new PutBucketVersioningCommand({Bucket:bucket,VersioningConfiguration:{Status:'Enabled'}}));
  const [versioning,location,acl]=await Promise.all([
   send(new GetBucketVersioningCommand({Bucket:bucket})),send(new GetBucketLocationCommand({Bucket:bucket})),send(new GetBucketAclCommand({Bucket:bucket}))
  ]);
  assert.equal(versioning.Status,'Enabled');assert.equal(location.LocationConstraint||'us-east-1',region);
  assert.ok(Array.isArray(acl.Grants)&&acl.Grants.length);assert.ok(acl.Grants.every(grant=>grant.Grantee?.Type==='CanonicalUser'&&!grant.Grantee.URI),'No public or group ACL grants');
  await assert.rejects(()=>send(new GetBucketPolicyCommand({Bucket:bucket})),error=>['NoSuchBucketPolicy','NoSuchBucketPolicyException'].includes(error.name),'An isolated fixture bucket has no public policy');
  const key='readiness/roundtrip',bytes=Buffer.from('Disposable document browser readiness probe');
  const put=await send(new PutObjectCommand({Bucket:bucket,Key:key,Body:bytes,ContentType:'text/plain'}));assert.ok(put.VersionId&&put.VersionId!=='null');
  const read=await send(new GetObjectCommand({Bucket:bucket,Key:key,VersionId:put.VersionId}));assert.equal(read.VersionId,put.VersionId);assert.deepEqual(Buffer.from(await read.Body.transformToByteArray()),bytes);
  for(const path of [`/${bucket}/${key}?versionId=${encodeURIComponent(put.VersionId)}`,`/${bucket}?list-type=2`]){
   const response=await fetch(`${endpoint}${path}`,{redirect:'manual',signal:AbortSignal.timeout(10000)});try{assert.equal(response.status,403,'Anonymous object read and bucket listing must be denied');}finally{await response.body?.cancel();}
  }
  await send(new DeleteObjectCommand({Bucket:bucket,Key:key,VersionId:put.VersionId}));
  const readiness={verified:true,private:true,versioned:true,provider:'s3',bucket,namespace,region,checkedAt:new Date().toISOString(),evidence:'local MinIO ACL/policy/version/readback/anonymous denial'};
  const objectStoreForTenant=createCrmDocumentStoreFactory({tenantPool,client,production:false,config:{documentEncryptionKey:randomBytes(32).toString('hex'),documentResidencyConfirmed:true,objectStorage:{provider:'s3',endpoint,bucket,namespace,region,credentials}},documentStorage:{async verifyReadiness(){return readiness;}}});
  assert.equal(typeof objectStoreForTenant,'function');
  const scanDocument=async({bytes,sha256})=>{assert.equal(hash(bytes),sha256);return {status:bytes.includes(Buffer.from(EICAR))?'quarantined':'clean',sha256,engine:SCAN_ENGINE};};
  scanDocument.probe=async()=>({status:'ready'});
  return {
   objectStoreForTenant,
   scanDocument,
   readiness,
   get cleaned(){return cleaned;},
   async verifyCiphertext(metadata,plaintext){
    assert.equal(metadata.bucket,bucket);assert.ok(metadata.provider_version&&metadata.provider_version!=='null');
    const result=await send(new GetObjectCommand({Bucket:bucket,Key:metadata.object_key,VersionId:metadata.provider_version}));
    assert.equal(result.VersionId,metadata.provider_version);const ciphertext=Buffer.from(await result.Body.transformToByteArray());
    assert.equal(hash(ciphertext),metadata.ciphertext_sha256.trim());assert.equal(hash(plaintext),metadata.sha256.trim());assert.equal(ciphertext.includes(plaintext),false);assert.equal(ciphertext.length,plaintext.length+28);
   }
  };
 }catch(error){try{await cleanup();}catch(cleanupError){throw new AggregateError([error,cleanupError],'Document fixture setup and cleanup failed');}throw error;}
}
