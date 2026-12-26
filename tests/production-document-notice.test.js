import test from 'node:test';
import assert from 'node:assert/strict';
import {documentsOffNotice,certifyWebDependencies} from '../server/production/web.js';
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
