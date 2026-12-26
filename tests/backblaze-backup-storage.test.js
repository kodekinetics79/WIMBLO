import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {Readable} from 'node:stream';
import {createS3BackupStorage,createBackupStorageFromEnv} from '../server/backupStorage.js';
import {createS3DocumentStorage,createObjectStorageFromEnv} from '../server/objectStorage.js';
import {resolveSaasRuntimeConfig} from '../server/production/runtimeConfig.js';
import {objectStorageEvidence} from '../scripts/production-foundation-check.mjs';

const OWNER='ba32533b-5f2d-41e8-9765-5ee2ed5bca95';
const BUCKET={bucket:'synthetic-private-backups',namespace:'release-a',region:'us-east-005',privateConfirmed:true};
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const archive=Buffer.from('WIMBLO-BACKUP\nsynthetic ciphertext'),input={tenantId:OWNER,bytes:archive,sha256:hash(archive)};
const refuses=name=>Object.assign(new Error('not implemented'),{name});

// Answers as Backblaze B2 did when a real private bucket was checked on 2026-12-25: no bucket policy status, an empty
// public access block, and a 501 for any conditional write.
function backblaze(overrides={}){
 const objects=new Map(),calls=[],fetched=[];
 const answers={
  GetBucketLocationCommand:()=>({LocationConstraint:'us-east-005'}),
  GetBucketAclCommand:()=>({Owner:{ID:'synthetic-owner'},Grants:[{Grantee:{Type:'CanonicalUser',ID:'synthetic-owner'},Permission:'FULL_CONTROL'}]}),
  GetBucketVersioningCommand:()=>({Status:'Enabled'}),
  GetBucketEncryptionCommand:()=>({ServerSideEncryptionConfiguration:{Rules:[{ApplyServerSideEncryptionByDefault:{SSEAlgorithm:'AES256'}}]}}),
  GetPublicAccessBlockCommand:()=>({PublicAccessBlockConfiguration:{}}),
  GetBucketPolicyStatusCommand:()=>{throw refuses('NotImplemented');},
  PutObjectCommand:i=>{if(i.IfNoneMatch!==undefined)throw refuses('NotImplemented');const VersionId=`v${objects.size+1}`;objects.set(i.Key,{bytes:Buffer.from(i.Body),metadata:i.Metadata,VersionId});return {VersionId,ServerSideEncryption:'AES256'};},
  DeleteObjectCommand:i=>{objects.delete(i.Key);return {};},
  HeadObjectCommand:i=>read(i),GetObjectCommand:i=>({...read(i),Body:Readable.from([objects.get(i.Key).bytes])}),
  ...overrides
 };
 if(answers.GetObjectCommand===null)answers.GetObjectCommand=i=>({...read(i),ServerSideEncryption:undefined,Body:Readable.from([objects.get(i.Key).bytes])});
 function read(i){const o=objects.get(i.Key);if(!o)throw refuses('NoSuchKey');return {ServerSideEncryption:'AES256',ContentLength:o.bytes.length,VersionId:o.VersionId,Metadata:o.metadata};}
 const client={async send(command){const type=command.constructor.name;calls.push({type,input:command.input});return answers[type](command.input);}};
 const publicFetch=async url=>{fetched.push(String(url));return {status:overrides.anonymousStatus??401,body:{cancel:async()=>{}}};};
 return {client,objects,calls,fetched,store:createS3BackupStorage({provider:'b2',...BUCKET,client,publicFetch})};
}

test('Backblaze recovery stores exact versions and reads them back, using only calls B2 supports',async()=>{
 const f=backblaze(),reference=await f.store.putImmutable(input);
 assert.equal(f.store.versioned,true);assert.ok(reference.versionId);
 assert.deepEqual(await f.store.readVersion({...reference,tenantId:OWNER}),archive);
 await assert.rejects(f.store.readVersion({...reference,tenantId:OWNER,versionId:'other-version'}),/verification failed/);
 assert.equal(f.objects.size,1,'the start-up probe is removed');
 assert.ok(!f.calls.some(call=>['GetPublicAccessBlockCommand','GetBucketPolicyStatusCommand'].includes(call.type)));
 for(const {input:put} of f.calls.filter(call=>call.type==='PutObjectCommand')){assert.equal(put.ServerSideEncryption,'AES256');assert.ok(put.ChecksumSHA256);}
 assert.match(f.fetched[0],/^https:\/\/s3\.us-east-005\.backblazeb2\.com\/synthetic-private-backups\/namespaces\/release-a\/backups\//);
});

test('Backblaze readiness fails closed on every control it can observe',async()=>{
 const grant=grantee=>()=>({Owner:{ID:'synthetic-owner'},Grants:[{Grantee:{Type:'CanonicalUser',ID:'synthetic-owner'},Permission:'FULL_CONTROL'},{Grantee:grantee,Permission:'READ'}]});
 for(const [name,overrides] of Object.entries({
  'other region':{GetBucketLocationCommand:()=>({LocationConstraint:'us-west-004'})},
  'no region':{GetBucketLocationCommand:()=>({})},
  'public to everyone':{GetBucketAclCommand:grant({Type:'Group',URI:'http://acs.amazonaws.com/groups/global/AllUsers'})},
  'public to any account':{GetBucketAclCommand:grant({Type:'Group',URI:'http://acs.amazonaws.com/groups/global/AuthenticatedUsers'})},
  'shared with another account':{GetBucketAclCommand:grant({Type:'CanonicalUser',ID:'someone-else'})},
  'one grant that is not an account':{GetBucketAclCommand:()=>({Owner:{ID:'synthetic-owner'},Grants:[{Grantee:{Type:'Group'},Permission:'READ'}]})},
  'no access list':{GetBucketAclCommand:()=>({Owner:{ID:'synthetic-owner'}})},
  'versions off':{GetBucketVersioningCommand:()=>({})},
  'encryption off':{GetBucketEncryptionCommand:()=>({ServerSideEncryptionConfiguration:{Rules:[]}})},
  'write without encryption':{PutObjectCommand:()=>({VersionId:'v1'})},
  'read without encryption':{GetObjectCommand:null},
  'write without a version':{PutObjectCommand:()=>({ServerSideEncryption:'AES256'})},
  'anonymous read works':{anonymousStatus:200}
 })){
  const f=backblaze(overrides);
  await assert.rejects(f.store.verifyReadiness(),{status:503,code:'DOCUMENT_STORAGE_UNAVAILABLE'},name);
  await assert.rejects(f.store.putImmutable(input),{status:503},name);
 }
 const ready=await backblaze().store.verifyReadiness();
 assert.deepEqual([ready.private,ready.versioned,ready.locationVerified,ready.encryptionAlgorithm],[true,true,true,'AES256']);
});

test('S3 readiness still refuses a bucket whose public access block is incomplete',async()=>{
 for(const flags of [{},{BlockPublicAcls:true,IgnorePublicAcls:true,BlockPublicPolicy:true,RestrictPublicBuckets:false}]){
  const f=backblaze({GetBucketLocationCommand:()=>({}),GetPublicAccessBlockCommand:()=>({PublicAccessBlockConfiguration:flags}),GetBucketPolicyStatusCommand:()=>({PolicyStatus:{IsPublic:false}})});
  const client={send:command=>{if(command.constructor.name==='PutObjectCommand')delete command.input.IfNoneMatch;return f.client.send(command);}};
  const store=createS3BackupStorage({...BUCKET,region:'us-east-1',client});
  await assert.rejects(store.verifyReadiness(),{status:503});
  assert.ok(!f.calls.some(call=>call.type==='PutObjectCommand'),'refused before anything is written');
 }
});

test('Backblaze holds backups only, in United States or Canada regions, at its own address',()=>{
 assert.throws(()=>createS3DocumentStorage({provider:'b2',...BUCKET}),/backups only/);
 assert.throws(()=>createObjectStorageFromEnv({DOCUMENT_STORAGE_PROVIDER:'b2',DOCUMENT_STORAGE_BUCKET:BUCKET.bucket,DOCUMENT_STORAGE_NAMESPACE:'a',DOCUMENT_STORAGE_PRIVATE_CONFIRMED:'true',AWS_REGION:BUCKET.region,AWS_ACCESS_KEY_ID:'x',AWS_SECRET_ACCESS_KEY:'y'}),/backups only/);
 for(const region of ['eu-central-003','us-east-1','us-east-005.evil.example'])assert.throws(()=>createS3BackupStorage({provider:'b2',...BUCKET,region}),/Backblaze region/,region);
 assert.throws(()=>createS3BackupStorage({provider:'b2',...BUCKET,endpoint:'https://foreign-storage.example'}),/custom endpoint/);
});

const env=()=>({
 NODE_ENV:'production',WIMBLO_RUNTIME:'saas',PROCESS_ROLE:'web',APP_ORIGIN:'https://app.wimblo.example',
 DATABASE_URL:'postgresql://wimblo_tenant_app:synthetic@db.example.test/wimblo?sslmode=verify-full',
 CONTROL_DATABASE_URL:'postgresql://wimblo_control_app:synthetic@db.example.test/wimblo?sslmode=verify-full',
 MFA_ENCRYPTION_KEY:'a'.repeat(64),SESSION_SECRET:'session-secret-with-at-least-thirty-two-characters',BACKUP_ENCRYPTION_KEY:'b'.repeat(64),TRUSTED_PROXY_CIDRS:'10.0.0.0/8',
 DOCUMENT_STORAGE_PROVIDER:'none',BACKUP_STORAGE_PROVIDER:'b2',BACKUP_STORAGE_BUCKET:BUCKET.bucket,BACKUP_STORAGE_NAMESPACE:'backups',BACKUP_STORAGE_PRIVATE_CONFIRMED:'true',
 BACKUP_AWS_REGION:BUCKET.region,BACKUP_AWS_ACCESS_KEY_ID:'synthetic-id',BACKUP_AWS_SECRET_ACCESS_KEY:'synthetic-secret'
});

test('production starts with Backblaze backups and no documents, and with S3 documents beside them',()=>{
 const config=resolveSaasRuntimeConfig(env(),'/srv/wimblo');
 assert.deepEqual([config.backupStorage.provider,config.backupStorage.region,config.backupStorage.endpoint],['b2','us-east-005','https://s3.us-east-005.backblazeb2.com']);
 assert.equal(createBackupStorageFromEnv(env()).versioned,true);
 const both={...env(),DOCUMENT_STORAGE_PROVIDER:'s3',DOCUMENT_STORAGE_BUCKET:'private-documents',DOCUMENT_STORAGE_NAMESPACE:'documents',DOCUMENT_STORAGE_PRIVATE_CONFIRMED:'true',AWS_REGION:'us-east-1',AWS_ACCESS_KEY_ID:'general-id',AWS_SECRET_ACCESS_KEY:'general-secret'};
 assert.equal(resolveSaasRuntimeConfig(both,'/srv/wimblo').objectStorage.provider,'s3');
 // The AWS key must never be sent to Backblaze.
 const borrowed={...both};delete borrowed.BACKUP_AWS_ACCESS_KEY_ID;delete borrowed.BACKUP_AWS_SECRET_ACCESS_KEY;
 assert.throws(()=>resolveSaasRuntimeConfig(borrowed,'/srv/wimblo'),/BACKUP_AWS_ACCESS_KEY_ID/);
 assert.throws(()=>createBackupStorageFromEnv(borrowed),/BACKUP_AWS_ACCESS_KEY_ID/);
});

test('production refuses Backblaze settings outside the approved shape',()=>{
 for(const [change,reason] of [
  [{BACKUP_AWS_REGION:'eu-central-003'},/approved region/],[{BACKUP_AWS_REGION:'us-east-1'},/approved region/],
  [{BACKUP_AWS_REGION:undefined,AWS_REGION:'us-east-005'},/approved region/],[{BACKUP_STORAGE_PROVIDER:'s3'},/approved region/],
  [{BACKUP_STORAGE_PRIVATE_CONFIRMED:'false'},/approved region/],[{DOCUMENT_STORAGE_PROVIDER:'b2'},/DOCUMENT_STORAGE_PROVIDER=s3, or none/],
  ...['BACKUP_AWS_ENDPOINT_URL_S3','AWS_ENDPOINT_URL_S3','BACKUP_AWS_ENDPOINT_URL','AWS_ENDPOINT_URL'].map(name=>[{[name]:'https://foreign-storage.example'},/custom endpoint/])
 ])assert.throws(()=>resolveSaasRuntimeConfig({...env(),...change},'/srv/wimblo'),reason,JSON.stringify(change));
 for(const name of ['BACKUP_AWS_ENDPOINT_URL_S3','AWS_ENDPOINT_URL_S3','BACKUP_AWS_ENDPOINT_URL','AWS_ENDPOINT_URL'])assert.throws(()=>createBackupStorageFromEnv({...env(),[name]:'https://foreign-storage.example'}),/custom (?:AWS )?endpoint/,name);
});

test('the readiness report accepts Backblaze for backups and not for documents',()=>{
 const b2={provider:'b2',privateConfirmed:true},s3={provider:'s3',privateConfirmed:true};
 assert.equal(objectStorageEvidence({objectStorage:{provider:'none'},backupStorage:b2}).valid,true);
 assert.equal(objectStorageEvidence({objectStorage:s3,backupStorage:b2}).valid,true);
 assert.equal(objectStorageEvidence({objectStorage:b2,backupStorage:s3}).valid,false);
});
