import test from 'node:test';
import assert from 'node:assert/strict';
import {installGiftImportRoutes} from '../server/production/fundraisingImport.js';
import {PERSISTENCE_CODES} from '../server/persistence/contract.js';

const path='/api/fundraising/gift-imports';
function fixture(role='owner'){
 const routes=new Map(),middleware=()=>{},recent=()=>{};
 let transactions=0;
 installGiftImportRoutes({post(){},get(route,...chain){routes.set(route,chain);}},{
  tenantPool:{withTransaction:async()=>{transactions++;throw new Error('Unexpected query');}},
  moduleService:{authorize(){}},auditService:{assertActor(){},recordInTransaction(){}},
  reviewSecret:'x'.repeat(32),requireTenantSession:middleware,requireRecentAuthentication:recent,requireCsrf:()=>{}
 });
 const request=(suffix,query={},params={})=>{
  const chain=routes.get(path+suffix);
  assert.ok(chain,'Missing history endpoint '+suffix);
  assert.deepEqual(chain.slice(0,2),[middleware,recent]);
  return chain.at(-1)({query,params,productionSession:{membership:{role}}},{});
 };
 return {request,transactions:()=>transactions};
}
test('gift history refuses staff and viewers before exposing any filter or tenant detail',async()=>{
 for(const role of ['staff','viewer','unknown']){
  const f=fixture(role);
  for(const suffix of ['', '/:batchId'])await assert.rejects(f.request(suffix),{code:PERSISTENCE_CODES.ISOLATION});
  assert.equal(f.transactions(),0);
 }
});
test('gift history refuses malformed or oversized requests without reading the batch table',async()=>{
 const f=fixture('admin');
 const bad={code:PERSISTENCE_CODES.INVALID};
 for(const query of [{limit:'0'},{limit:'26'},{limit:['3']},{offset:'-1'},{offset:'2e3'},{offset:'100001'},{limit:'1.5'},
  {batchId:'wrong'},{source:'hidden'},{tenantId:'foreign'},{offset:' 2'}])await assert.rejects(f.request('',query),bad);
 await assert.rejects(f.request('/:batchId',{}, {batchId:'123'}),bad);
 await assert.rejects(f.request('/:batchId',{raw:'true'},{batchId:'a0000000-0000-4000-8000-000000000000'}),bad);
 assert.equal(f.transactions(),0);
});
