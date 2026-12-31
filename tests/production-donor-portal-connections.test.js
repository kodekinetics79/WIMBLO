// What the donor's pages hold in the database: reads take no write gate, and no connection is kept while a PDF is drawn.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {canonicalJson,sha256} from '../server/persistence/contract.js';
import {createDonorPortalService} from '../server/production/donorPortal/donorPortalService.js';

const found={tenantId:randomUUID()},session='S'.repeat(43),receiptId=randomUUID();
const snapshot={any:'thing'},file=Buffer.from('%PDF-1.7 saved');

function setup(){
 const transactions=[],recorded=[];
 const tenantPool={withTransaction:async(tenant,work,options={})=>{
  transactions.push(options.readOnlySnapshot?'read':'write');
  return work({query:async text=>{
   if(text.includes('donor:session'))return {rows:[{session_id:randomUUID(),email:'dana@example.test',live:'dana@example.test'}]};
   if(text.includes('donor:party'))return {rows:[{party_id:randomUUID()}]};
   if(text.includes('donor:receipt*'))return {rows:[{receipt_number:'R-1',snapshot,snapshot_sha256:sha256(canonicalJson(snapshot)),issued_on:'2026-01-20'}]};
   if(text.includes('donor:file'))return {rows:[{content:file.toString('base64'),content_sha256:sha256(file),snapshot_sha256:sha256(canonicalJson(snapshot))}]};
   if(text.includes('donor:event'))recorded.push(transactions.at(-1));
   return {rows:[]};
  }});
 }};
 const service=createDonorPortalService({tenantPool,moduleService:{},auditService:{},appOrigin:'https://crm.example.test'});
 return {service,transactions,recorded};
}

test('the dashboard only reads',async()=>{
 const {service,transactions}=setup();
 assert.equal((await service.dashboard(found,session)).email,'dana@example.test');
 assert.deepEqual(transactions,['read']);
});

test('a receipt download reads, then records the download in its own short write',async()=>{
 const {service,transactions,recorded}=setup();
 assert.deepEqual((await service.receipt(found,session,'receipt',receiptId)).content,file);
 assert.deepEqual(transactions,['read','write']);
 assert.deepEqual(recorded,['write']);
});
