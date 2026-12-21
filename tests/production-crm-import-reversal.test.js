import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {createCrmImportService} from '../server/production/crmImportService.js';

const base=()=>({tenantId:randomUUID(),batchId:randomUUID(),actorIdentityId:randomUUID(),actorRole:'admin'});
const fixtureSecret=randomBytes(32).toString('hex');
const service=({active=true,manager=true,coreState='enabled',allowed=true,secret=fixtureSecret,query=()=>{throw new Error('Unexpected query');}}={})=>createCrmImportService({
 tenantPool:{withTransaction:async(_tenant,fn)=>fn({query:async(sql,values)=>{
  if(sql.includes('/*import-reversal:module*/'))return {rows:[{state:coreState}],rowCount:1};
  if(sql.includes('/*import-reversal:actor*/'))return {rows:[{allowed:active&&manager}],rowCount:1};
  if(sql.includes('/*import-actor:active*/'))return {rows:[{active}],rowCount:1};
  if(sql.includes('/*import-tenant:lock*/'))return {rows:[],rowCount:1};
  return query(sql,values);
 }})},
 moduleService:{authorize:async()=>({allowed})},reconciliationSecret:secret,clock:()=>new Date('2026-12-17T22:30:00.000Z')
});

test('reversal review is restricted to authorized active administrators before reading a batch',async()=>{
 const input=base();
 for(const actorRole of ['staff','viewer'])await assert.rejects(()=>service().reviewReversal({...input,actorRole}),{status:403});
 await assert.rejects(()=>service({allowed:false}).reviewReversal(input),{status:403});
 await assert.rejects(()=>service({active:false}).reviewReversal(input),{status:403});
 await assert.rejects(()=>service({manager:false}).reviewReversal(input),{status:403});
 await assert.rejects(()=>service({coreState:'suspended'}).reviewReversal(input),{status:403});
 await assert.rejects(()=>service({secret:null}).reviewReversal(input),{status:400});
 await assert.rejects(()=>service().reviewReversal({...input,batchId:'not-a-uuid'}),{status:400});
});

test('reversal apply refuses malformed review proof and reason before reading a batch',async()=>{
 const input={...base(),idempotencyKey:'reverse-one',reason:'Reverse test import',reviewedToken:'bad.signature'};
 await assert.rejects(()=>service().reverseImport(input),{status:409});
 await assert.rejects(()=>service().reverseImport({...input,reason:'short'}),{status:400});
 await assert.rejects(()=>service().reverseImport({...input,idempotencyKey:''}),{status:400});
});
