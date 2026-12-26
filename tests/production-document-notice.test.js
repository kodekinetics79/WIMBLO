import test from 'node:test';
import assert from 'node:assert/strict';
import {documentsOffNotice,certifyWebDependencies,main} from '../server/production/web.js';
import {createCrmDocumentStoreFactory} from '../server/production/crmDocumentStorage.js';

const complete={documentEncryptionKey:'c'.repeat(64),documentResidencyConfirmed:true,documentScanner:{socketPath:'/run/clamd.sock'}};

test('the start-up notice is silent only when documents can be uploaded',()=>{
 assert.equal(documentsOffNotice(complete),null);
 assert.equal(documentsOffNotice({...complete,documentEncryptionKey:null}),'Wimblo documents: uploads and downloads are off. Missing: DOCUMENT_ENCRYPTION_KEY.\n');
 assert.equal(documentsOffNotice({...complete,documentResidencyConfirmed:false}),'Wimblo documents: uploads and downloads are off. Missing: DATA_RESIDENCY_CONFIRMED=true.\n');
 assert.equal(documentsOffNotice({...complete,documentScanner:null}),'Wimblo documents: uploads are off. Missing: a file scanner (CLAMAV_SOCKET_PATH, or CLAMAV_HOST with CLAMAV_PORT).\n');
});

test('documents turned off by name say only that, with no advice to set a key',()=>{
 assert.equal(documentsOffNotice({objectStorage:{provider:'none'},documentEncryptionKey:null,documentResidencyConfirmed:false,documentScanner:null}),
  'Wimblo documents: uploads and downloads are off because DOCUMENT_STORAGE_PROVIDER=none.\n');
});

test('a web with documents off composes no document store and still certifies database and backups',async()=>{
 assert.equal(createCrmDocumentStoreFactory({config:{...complete,objectStorage:{provider:'none'}},documentStorage:null}),null);
 const calls=[],backupStorage={verifyReadiness:async()=>{calls.push('backups');return 'b';}},certifyPools=async()=>{calls.push('database');return 'd';};
 assert.deepEqual(await certifyWebDependencies({documentsOff:true,documentStorage:null,backupStorage,certifyPools}),{database:'d',documents:null,backups:'b'});
 assert.deepEqual(calls,['database','backups']);
 await assert.rejects(certifyWebDependencies({documentStorage:null,backupStorage,certifyPools}),/configured document and backup storage/);
 await assert.rejects(certifyWebDependencies({documentsOff:true,certifyPools}),/configured document and backup storage/);
});

// main() wiring, with the database and both buckets stood in. Backups refuse, so nothing ever listens.
const webEnv={NODE_ENV:'production',WIMBLO_RUNTIME:'saas',PROCESS_ROLE:'web',APP_ORIGIN:'https://wimblo.example.test',
 DATABASE_URL:'postgresql://tenant:pw@127.0.0.1:1/wimblo?sslmode=verify-full',CONTROL_DATABASE_URL:'postgresql://control:pw@127.0.0.1:1/wimblo?sslmode=verify-full',
 MFA_ENCRYPTION_KEY:'a'.repeat(64),BACKUP_ENCRYPTION_KEY:'b'.repeat(64),SESSION_SECRET:'synthetic-session-secret-of-32-bytes!',TRUSTED_PROXY_CIDRS:'10.0.0.0/8',
 AWS_REGION:'us-east-1',AWS_ACCESS_KEY_ID:'SYNTHETIC',AWS_SECRET_ACCESS_KEY:'SYNTHETIC',
 BACKUP_STORAGE_PROVIDER:'s3',BACKUP_STORAGE_BUCKET:'wimblo-backups',BACKUP_STORAGE_NAMESPACE:'backups',BACKUP_STORAGE_PRIVATE_CONFIRMED:'true'};
const documentsOn={DOCUMENT_STORAGE_PROVIDER:'s3',DOCUMENT_STORAGE_BUCKET:'wimblo-docs',DOCUMENT_STORAGE_NAMESPACE:'docs',DOCUMENT_STORAGE_PRIVATE_CONFIRMED:'true'};
for(const [name,settings,expected] of [['s3 documents',documentsOn,['database','documents','backups']],['documents off',{DOCUMENT_STORAGE_PROVIDER:'none'},['database','backups']]]){
 test(`the web start-up verifies ${expected.join(', ')} before listening, with ${name}`,async()=>{
  const calls=[],refusal=new Error('backups refused');
  const step=(label,result)=>async()=>{calls.push(label);if(result instanceof Error)throw result;return result;};
  const outcome=await main({...webEnv,...settings},{certifyPools:step('database'),
   createDocumentStorage:()=>({verifyReadiness:step('documents')}),createBackupStorage:()=>({verifyReadiness:step('backups',refusal)})
  }).then(async runtime=>{await runtime.close();return 'listening';},error=>error);
  assert.equal(outcome,refusal);
  assert.deepEqual(calls,expected);
 });
}
