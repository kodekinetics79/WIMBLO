import test from 'node:test';
import assert from 'node:assert/strict';
import {documentsOffNotice} from '../server/production/web.js';

const complete={documentEncryptionKey:'c'.repeat(64),documentResidencyConfirmed:true,documentScanner:{socketPath:'/run/clamd.sock'}};

test('the start-up notice is silent only when documents can be uploaded',()=>{
 assert.equal(documentsOffNotice(complete),null);
 assert.equal(documentsOffNotice({...complete,documentEncryptionKey:null}),'Wimblo documents: uploads and downloads are off. Missing: DOCUMENT_ENCRYPTION_KEY.\n');
 assert.equal(documentsOffNotice({...complete,documentResidencyConfirmed:false}),'Wimblo documents: uploads and downloads are off. Missing: DATA_RESIDENCY_CONFIRMED=true.\n');
 assert.equal(documentsOffNotice({...complete,documentScanner:null}),'Wimblo documents: uploads are off. Missing: a file scanner (CLAMAV_SOCKET_PATH, or CLAMAV_HOST with CLAMAV_PORT).\n');
});
