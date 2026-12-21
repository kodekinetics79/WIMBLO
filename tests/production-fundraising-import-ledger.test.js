import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {inspectGiftImport,postGiftImport} from '../server/production/fundraisingImportLedger.js';
import {normalizeGiftInput,giftRequestHash} from '../server/production/fundraisingRules.js';
import {sha256} from '../server/persistence/contract.js';

const tenantId=randomUUID(),partyId=randomUUID(),designationId=randomUUID(),pledgeId=randomUUID(),identityId=randomUUID();
const gifts=['Ref-A','Ref-B'].map(externalRef=>normalizeGiftInput({
 externalRef,partyId,pledgeId,giftDate:'2025-12-01',currency:'USD',amountCents:105,giftType:'cash',paymentMethod:'check',
 allocations:[{designationId,amountCents:105}]
}));
function fixture(){
 const calls=[],batchId=randomUUID();
 const db={calls,issued:0,received:90,query:async(sql,args)=>{
  const op=sql.match(/\/\*gift-import:([a-z-]+)\*\//)?.[1];
  calls.push(op);
  if(op!=='settle'&&op!=='link')assert.equal(args[0],tenantId);
  switch(op){
   case 'settings':return {rows:[{base_currency:'USD'}]};
   case 'duplicates':
    assert.deepEqual(args[2],gifts.map(g=>'gift-import:'+sha256(g.externalRef)));
    return {rows:[]};
   case 'donors':
    assert.match(sql,/FOR SHARE/);
    return {rows:[{party_id:partyId,display_name:'Anonymous'}]};
   case 'designations':return {rows:[{designation_id:designationId,name:'Learning'}]};
   case 'pledges':
    assert.match(sql,/ORDER BY pledge_id FOR UPDATE/);
    return {rows:[{pledge_id:pledgeId,name:'Annual',party_id:partyId,amount_cents:'300',currency:'USD',designation_id:designationId}]};
   case 'received':return {rows:[{pledge_id:pledgeId,received:String(db.received)}]};
   case 'insert':
    assert.match(sql,/ON CONFLICT DO NOTHING/);
    db.entries=JSON.parse(args[1]);
    return {rowCount:db.race?1:2};
   case 'allocations':return {rowCount:2};
   case 'settle':return {rows:[]};
   case 'link':
    assert.match(sql,/set_config\('wimblo.audit_transaction_key',\$1,true\)/);
    assert.deepEqual(args,[batchId]);
    return {rows:[]};
   case 'events':
    assert.equal(calls.at(-2),'link');
    assert.deepEqual(args.slice(2,4),[identityId,batchId]);
    return {rowCount:2};
   case 'verify':
    assert.match(sql,/sensitive_audit.*transaction_key.*actor_identity_id.*financial.gift.imported/s);
    assert.deepEqual(args.slice(2),[batchId,identityId]);
    return {rows:db.entries.map(row=>({...row,allocated:row.amount_cents,receipt_count:db.issued}))};
   default:assert.fail(sql);
  }
 }};
 db.post=()=>postGiftImport(db,{tenantId,identityId,gifts,batchId,stamp:new Date().toISOString(),
  auditService:{recordInTransaction:async()=>assert.fail('Duplicate gift audit')}});
 return db;
}

test('preview locks pledges before summing posted gifts and checks the combined import',async()=>{
 const db=fixture();
 const review=await inspectGiftImport(db,{tenantId,gifts});
 assert.deepEqual(review.designations,[{designationId,name:'Learning',amountCents:210}]);
 assert.deepEqual(review.pledges,[{pledgeId,name:'Annual',beforeCents:210,afterCents:0}]);
 assert.deepEqual(review.rows.map(row=>row.externalRef),['Ref-A','Ref-B']);
 assert.ok(db.calls.indexOf('pledges')<db.calls.indexOf('received'));
 db.received++;
 await assert.rejects(inspectGiftImport(db,{tenantId,gifts}),{status:409});
 assert.equal(db.calls.includes('insert'),false);
});

test('historical gift writes use a separate request namespace and verify all allocations before settlement',async()=>{
 const db=fixture();
 const ids=await db.post();
 assert.deepEqual(ids,db.entries.map(row=>row.gift_id));
 assert.equal(db.calls.filter(op=>op==='events').length,1);
 assert.notEqual(db.entries[0].request_sha256,giftRequestHash(gifts[0]));
 assert.ok(db.calls.indexOf('settle')>db.calls.indexOf('allocations'));
});

test('a conflicting insert or any receipt discovered at reconciliation rejects the batch',async()=>{
 const db=fixture();
 db.race=true;
 await assert.rejects(db.post(),{status:409});
 assert.equal(db.calls.includes('allocations'),false);
 db.race=false;db.issued=1;
 await assert.rejects(db.post(),{status:409});
});
