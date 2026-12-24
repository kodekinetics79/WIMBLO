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
const campaignId=randomUUID(),otherCampaignId=randomUUID();
const campaignGifts=gifts.map((gift,i)=>({...gift,campaignId:i?null:campaignId}));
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
   case 'designations':
    assert.match(sql,/WHERE tenant_id=\$1 AND designation_id=ANY\(\$2::uuid\[\]\) AND status='active'/);
    db.queriedDesignationIds=args[1];
    return {rows:db.designations??[{designation_id:designationId,name:'Learning'}]};
   case 'campaigns':
    assert.match(sql,/WHERE tenant_id=\$1 AND campaign_id=ANY\(\$2::uuid\[\]\)/);
    assert.match(sql,/ORDER BY campaign_id FOR SHARE/);
    assert.doesNotMatch(sql,/status\s*=/);
    assert.deepEqual(args[1],db.campaignIds??[campaignId]);
    return {rows:db.campaigns??[{campaign_id:campaignId,name:'Annual appeal'}]};
   case 'pledges':
    assert.match(sql,/ORDER BY pledge_id FOR UPDATE/);
    return {rows:[{pledge_id:pledgeId,name:'Annual',party_id:partyId,amount_cents:'300',currency:'USD',designation_id:designationId}]};
   case 'received':return {rows:[{pledge_id:pledgeId,received:String(db.received)}]};
   case 'insert':
    assert.match(sql,/ON CONFLICT DO NOTHING/);
    if(db.requireCampaign)assert.match(sql,/campaign_id[\s\S]+campaign_id uuid/);
    db.entries=JSON.parse(args[1]);
    return {rowCount:db.race?1:2};
   case 'allocations':
    db.allocations=JSON.parse(args[1]);
    return {rowCount:db.insertedAllocationCount??db.allocations.length};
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
    if(db.requireCampaign)assert.match(sql,/g\.campaign_id/);
    const saved=db.entries.flatMap((row,i)=>db.allocations.filter(a=>a.gift_id===row.gift_id).map(a=>({
     ...row,designation_id:a.designation_id,...(i===0&&'savedCampaignId' in db?{campaign_id:db.savedCampaignId}:{}),
     allocated:a.amount_cents,receipt_count:db.issued})));
    return {rows:db.modifyReadback?db.modifyReadback(saved):saved};
   default:assert.fail(sql);
  }
 }};
 db.post=(selected=gifts)=>postGiftImport(db,{tenantId,identityId,gifts:selected,batchId,stamp:new Date().toISOString(),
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

test('preview binds a tenant campaign by canonical ID, rejects unavailable or ambiguous records and leaves legacy rows alone',async()=>{
 const db=fixture();
 const legacy=await inspectGiftImport(db,{tenantId,gifts});
 assert.equal(db.calls.includes('campaigns'),false);
 assert.equal('campaignId' in legacy.rows[0],false);
 const review=await inspectGiftImport(db,{tenantId,gifts:campaignGifts});
 assert.deepEqual(review.rows,[{...legacy.rows[0],campaignId,campaignName:'Annual appeal'},legacy.rows[1]]);
 assert.deepEqual(review.designations,legacy.designations);
 assert.deepEqual(review.pledges,legacy.pledges);
 db.campaigns=[];
 await assert.rejects(inspectGiftImport(db,{tenantId,gifts:campaignGifts}),{status:409});
 db.campaigns=[{campaign_id:otherCampaignId,name:'Foreign'}];
 await assert.rejects(inspectGiftImport(db,{tenantId,gifts:campaignGifts}),{status:409});
 db.campaignIds=[campaignId,otherCampaignId];
 db.campaigns=[{campaign_id:campaignId,name:'First'},{campaign_id:campaignId,name:'Ambiguous'}];
 await assert.rejects(inspectGiftImport(db,{tenantId,gifts:[campaignGifts[0],{...campaignGifts[1],campaignId:otherCampaignId}]}),{status:409});
 assert.equal(db.calls.includes('insert'),false);
});

test('campaign attribution is stored exactly, included in request hash and checked against ledger readback',async()=>{
 const db=fixture();
 db.requireCampaign=true;
 const ids=await db.post(campaignGifts);
 assert.deepEqual(ids,db.entries.map(row=>row.gift_id));
 assert.deepEqual(db.entries.map(row=>row.campaign_id),[campaignId,null]);
 assert.equal(db.entries[0].request_sha256,sha256('fundraising.gift.import:'+giftRequestHash(campaignGifts[0])));
 db.savedCampaignId=null;
 await assert.rejects(db.post(campaignGifts),{status:409});
 db.savedCampaignId=otherCampaignId;
 await assert.rejects(db.post(campaignGifts),{status:409});
});

test('split batch reviews every active designation, conserves fund totals and reads each allocation back exactly',async()=>{
 const db=fixture(),second=randomUUID();
 const selected=[normalizeGiftInput({...gifts[0],pledgeId:null,allocations:[
  {designationId,amountCents:60},{designationId:second,amountCents:45}]}),gifts[1]];
 db.designations=[{designation_id:designationId,name:'Learning'},{designation_id:second,name:'Meals'}];
 const review=await inspectGiftImport(db,{tenantId,gifts:selected});
 assert.deepEqual(new Set(db.queriedDesignationIds),new Set([designationId,second]));
 assert.deepEqual(review.rows[0].allocations,selected[0].allocations.map(a=>({...a,name:a.designationId===second?'Meals':'Learning'})));
 assert.equal('designationId' in review.rows[0],false);
 assert.equal('designationName' in review.rows[0],false);
 assert.equal(review.rows[1].designationId,designationId);
 assert.equal(review.designations.find(d=>d.designationId===designationId).amountCents,165);
 assert.equal(review.designations.find(d=>d.designationId===second).amountCents,45);
 assert.deepEqual(review.pledges,[{pledgeId,name:'Annual',beforeCents:210,afterCents:105}]);
 db.designations.pop();
 await assert.rejects(inspectGiftImport(db,{tenantId,gifts:selected}),{status:409});
 db.designations.push({designation_id:second,name:'Meals'});
 const ids=await db.post(selected);
 assert.equal(ids.length,2);assert.equal(db.allocations.length,3);
 assert.deepEqual(db.allocations.filter(a=>a.gift_id===ids[0]).map(a=>({designationId:a.designation_id,amountCents:a.amount_cents})),selected[0].allocations);
 assert.equal(db.entries[0].request_sha256,sha256('fundraising.gift.import:'+giftRequestHash(selected[0])));
 for(const change of [rows=>rows.slice(1),rows=>[rows[0],...rows],rows=>rows.map((r,i)=>i? r:{...r,allocated:r.allocated+1}),
  rows=>rows.map((r,i)=>i? r:{...r,designation_id:randomUUID()})]){
  db.modifyReadback=change;
  await assert.rejects(db.post(selected),{status:409});
 }
 delete db.modifyReadback;db.insertedAllocationCount=2;
 await assert.rejects(db.post(selected),{status:409});
});
