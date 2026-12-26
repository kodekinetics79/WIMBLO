import {randomUUID,createHash} from 'node:crypto';
import {createS3DocumentStorage,APPROVED_STORAGE_REGIONS,BACKBLAZE_STORAGE_REGIONS} from './objectStorage.js';
const MAX_ARCHIVE_BYTES=128*1024*1024;
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const fail=message=>{throw Object.assign(new Error(message),{status:503});};
const uuid=value=>{if(typeof value!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value))fail('Off-host recovery requires an explicit UUID.');return value.toLowerCase();};
export function createS3BackupStorage(config={}){
 const provider=config.provider||'s3';
 const stores=Object.fromEntries(['backups','platform-backups'].map(purpose=>[purpose,createS3DocumentStorage({...config,provider,requireVersionId:provider!=='neon',maxBytes:MAX_ARCHIVE_BYTES,objectPurpose:purpose})]));
 function identity({tenantId,recoveryId}){if(Boolean(tenantId)===Boolean(recoveryId))fail('Recovery storage requires exactly one tenant or platform recovery identity.');const platform=Boolean(recoveryId);return {owner:uuid(platform?recoveryId:tenantId),platform,store:stores[platform?'platform-backups':'backups'],magics:(platform?['WIMBLO-PLATFORM-RECOVERY\n']:['WIMBLO-BACKUP\n','WIMBLO-PERSISTENCE-BACKUP\n']).map(value=>Buffer.from(value))};}
 const expected=(bytes,magics)=>magics.some(magic=>bytes.subarray(0,magic.length).equals(magic));
 async function putImmutable(input){const {owner,platform,store,magics}=identity(input),content=Buffer.from(input.bytes);if(!content.length||content.length>MAX_ARCHIVE_BYTES||hash(content)!==input.sha256||!expected(content,magics))fail('Only bounded, checksum-verified Wimblo encrypted archives can use the recovery store.');const pending=store.stage({tenantId:owner,documentId:randomUUID(),revision:1,attemptId:randomUUID(),sha256:input.sha256,size:content.length}),reference=await store.put(pending,content,'application/octet-stream');return {key:reference.key,versionId:reference.version,sha256:input.sha256,size:content.length,...(platform?{recoveryId:owner}:{tenantId:owner})};}
 async function readVersion(input){const {owner,store,magics}=identity(input),maxBytes=input.maxBytes??MAX_ARCHIVE_BYTES;if(!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>MAX_ARCHIVE_BYTES)fail('Recovery archive byte limit is invalid.');const reference=await store.describeExact({tenantId:owner,key:input.key,version:input.versionId});if(reference.size>maxBytes)fail('Exact recovery archive exceeds its allowed byte limit.');const bytes=await store.get(reference);if(!expected(bytes,magics))fail('Exact recovery object is not the expected Wimblo encrypted archive.');return bytes;}
 return {offHost:true,private:true,versioned:provider!=='neon',putImmutable,readVersion,verifyReadiness:stores.backups.verifyReadiness};
}
// One complete pair from one source: the backup's own, else the general one, each with only its own session token.
export function backupCredentials(env){
 const own=env.BACKUP_AWS_ACCESS_KEY_ID||env.BACKUP_AWS_SECRET_ACCESS_KEY,prefix=own?'BACKUP_AWS_':'AWS_';
 const accessKeyId=env[`${prefix}ACCESS_KEY_ID`],secretAccessKey=env[`${prefix}SECRET_ACCESS_KEY`],sessionToken=env[`${prefix}SESSION_TOKEN`];
 if(own&&(!accessKeyId||!secretAccessKey))fail('Off-host recovery credentials need BACKUP_AWS_ACCESS_KEY_ID and BACKUP_AWS_SECRET_ACCESS_KEY together, or neither.');
 if(!accessKeyId||!secretAccessKey)fail('Off-host recovery needs server-only storage credentials.');
 return {accessKeyId,secretAccessKey,...(sessionToken?{sessionToken}:{})};
}
export function createBackupStorageFromEnv(env=process.env){if(!env.BACKUP_STORAGE_BUCKET)return null;const production=env.NODE_ENV==='production',provider=env.BACKUP_STORAGE_PROVIDER||env.DOCUMENT_STORAGE_PROVIDER||'s3',endpoint=env.BACKUP_AWS_ENDPOINT_URL_S3||env.AWS_ENDPOINT_URL_S3;if(production&&(env.BACKUP_AWS_ENDPOINT_URL||env.AWS_ENDPOINT_URL||provider!=='neon'&&endpoint))fail('Production recovery cannot use a custom AWS endpoint.');// An AWS key must never be sent to another provider.
 if(provider==='b2'&&!env.BACKUP_AWS_ACCESS_KEY_ID)fail('Backblaze recovery needs its own BACKUP_AWS_ACCESS_KEY_ID and BACKUP_AWS_SECRET_ACCESS_KEY.');
 const credentials=backupCredentials(env);return createS3BackupStorage({provider,...(production?{approvedRegions:provider==='b2'?BACKBLAZE_STORAGE_REGIONS:APPROVED_STORAGE_REGIONS,nativeAwsOnly:provider==='s3'}:{}),bucket:env.BACKUP_STORAGE_BUCKET,namespace:env.BACKUP_STORAGE_NAMESPACE||env.DOCUMENT_STORAGE_NAMESPACE,region:env.BACKUP_AWS_REGION||env.AWS_REGION,endpoint,privateConfirmed:env.BACKUP_STORAGE_PRIVATE_CONFIRMED==='true',credentials});}
