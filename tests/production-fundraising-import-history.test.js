import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {listGiftImports,reconcileGiftImport} from '../server/production/fundraisingImportHistory.js';

const tenantId=randomUUID(),batchId=randomUUID(),partyId=randomUUID(),designationId=randomUUID(),pledgeId=randomUUID();
const giftIds=[randomUUID(),randomUUID()],stamp='2026-12-20T15:30:00.000Z';
const allocation={designationId,name:'Youth',amountCents:101};
const rows=giftIds.map((id,i)=>({
 partyId,donorName:'Original',externalRef:'Hist-'+i,amountCents:101,paymentMethod:'cash',
 giftDate:'2026-02-01',designationId,designationName:'Youth',pledgeId:i?null:pledgeId,privateNotes:'PRIVATE'
}));
const batch={batch_id:batchId,created_at:new Date(stamp),summary:{count:2,totalCents:202,currency:'USD',receiptCount:0,
 reviewToken:'PRIVATE',rows,giftIds,designations:[{...allocation,amountCents:202}],pledges:[{pledgeId,name:'Giving',beforeCents:120,afterCents:19}]}};
const live=rows.map((row,i)=>({gift_id:giftIds[i],party_id:partyId,donor_name:'New name',amount_cents:101,external_ref:row.externalRef,
 gift_date:row.giftDate,payment_method:'cash',status:'posted',pledge_id:row.pledgeId,currency:'USD',gift_type:'cash',
 gift_kind:i?'one_time':'pledge_payment',campaign_id:null,allocations:[allocation]}));
const receipt={giftId:giftIds[0],kind:'annual',receiptId:randomUUID(),receiptNumber:'A-23',status:'voided',issueDate:'2026-02-03'};
const balances=[{pledgeId,name:'Giving',outstandingCents:19}];
const reconcile=(snapshot,record=batch)=>{
 let count=0;
 return reconcileGiftImport({query:async(sql,args)=>{
  assert.equal(args[0],tenantId);
  assert.match(sql,/tenant_id=\$1/);
  if(++count===1){assert.equal(args[1],batchId);return {rows:record?[record]:[]};}
  assert.equal(count,2);
  assert.deepEqual(args[1],giftIds);
  assert.deepEqual(args[2],[pledgeId]);
  assert.match(sql,/fundraising_annual_receipt_gifts/);
  assert.match(sql,/fundraising_receipts/);
  return {rows:[{gifts:live,receipts:[receipt],balances,...snapshot}]};
 }},{tenantId,batchId});
};

test('history lists only summary facts, with an extra row to signal the next page',async()=>{
 const rows=[batch,{...batch,batch_id:randomUUID()}].map(row=>({...row,count:2,currency:'USD',total_cents:'202'}));
 const result=await listGiftImports({query:async(sql,args)=>{
  assert.match(sql,/ORDER BY created_at DESC,batch_id DESC/);
  assert.deepEqual(args,[tenantId,null,2,10]);
  return {rows};
 }},{tenantId,limit:1,offset:10});
 assert.deepEqual(result,{batches:[{batchId,createdAt:stamp,count:2,currency:'USD',totalCents:202}],hasMore:true});
});

test('receipt changes and donor renames remain separate from changes to gift terms',async()=>{
 const result=await reconcile({gifts:[...live].reverse()});
 assert.equal(JSON.stringify(result).includes('PRIVATE'),false);
 assert.deepEqual(result.current.rows.map(row=>row.giftId),giftIds);
 assert.deepEqual(result.current.rows.map(row=>row.changed),[false,false]);
 assert.deepEqual(result.current.rows[0].receipts,[{kind:'annual',receiptId:receipt.receiptId,receiptNumber:'A-23',status:'voided',issueDate:receipt.issueDate}]);
 assert.equal(result.current.postedCount,2);
 assert.equal(result.current.postedCents,202);
 assert.deepEqual(result.current.pledges,balances);
});

test('split corrections and refunds reconcile to posted gifts and all linked pledges',async()=>{
 const more={designationId:randomUUID(),name:'Other',amountCents:2};
 const next={pledgeId:randomUUID(),name:'New pledge',outstandingCents:45};
 const changed={...live[0],pledge_id:next.pledgeId,amount_cents:103,allocations:[allocation,more]};
 const result=await reconcile({gifts:[changed,{...live[1],status:'refunded'}],balances:[...balances,next]});
 assert.equal(result.current.postedCount,1);
 assert.equal(result.current.postedCents,103);
 assert.deepEqual(result.current.rows.map(row=>row.changed),[true,true]);
 assert.deepEqual(result.current.pledges,[...balances,next]);
 assert.equal(result.current.designations.length,2);
 assert.ok(result.current.designations.some(row=>row.designationId===more.designationId&&row.amountCents===2));
 assert.equal(result.original.rows[0].amountCents,101);
});

test('missing batches, partial data and excessively long receipt histories never return partial totals',async()=>{
 await assert.rejects(reconcile({},null),{status:404});
 for(const input of [{gifts:[live[0]]},{gifts:[live[0],live[0]]},{balances:[]},{receipts:Array(10001).fill(receipt)},
  {gifts:[live[0],{...live[1],amount_cents:105}]}])await assert.rejects(reconcile(input),{status:409});
});

test('campaign-only corrections show the current campaign, gift type and gift kind',async()=>{
 const campaignId=randomUUID();
 const changed={...live[0],campaign_id:campaignId,campaign_name:'Annual appeal'};
 const {current}=await reconcile({gifts:[changed,live[1]]});
 assert.equal(current.rows[0].changed,true);
 assert.equal(current.rows[0].campaignId,campaignId);
 assert.equal(current.rows[0].campaignName,'Annual appeal');
 assert.equal(current.rows[0].giftType,'cash');
 assert.equal(current.rows[0].giftKind,'pledge_payment');
 assert.equal(current.rows[1].changed,false);
 assert.equal(current.rows[1].campaignId,null);
 assert.equal(current.rows[1].campaignName,null);
});

test('history preserves original reviewed campaign and marks only actual campaign ID corrections',async()=>{
 const campaignId=randomUUID(),campaignName='Original appeal';
 const record={...batch,summary:{...batch.summary,rows:[{...rows[0],campaignId,campaignName},rows[1]]}};
 const attributed={...live[0],campaign_id:campaignId,campaign_name:'Renamed appeal'};
 const unchanged=await reconcile({gifts:[attributed,live[1]]},record);
 assert.equal(unchanged.original.rows[0].campaignId,campaignId);
 assert.equal(unchanged.original.rows[0].campaignName,campaignName);
 assert.equal('campaignId' in unchanged.original.rows[1],false);
 assert.equal('campaignName' in unchanged.original.rows[1],false);
 assert.deepEqual(unchanged.current.rows.map(row=>row.changed),[false,false]);
 assert.equal(unchanged.current.rows[0].campaignName,'Renamed appeal');
 for(const next of [null,randomUUID()]){
  const corrected=await reconcile({gifts:[{...attributed,campaign_id:next,campaign_name:next?'Other appeal':null},live[1]]},record);
  assert.equal(corrected.current.rows[0].campaignId,next);
  assert.equal(corrected.current.rows[0].changed,true);
  assert.equal(corrected.original.rows[0].campaignId,campaignId);
  assert.equal(corrected.current.postedCents,202);
 }
 for(const malformed of [{campaignId},{campaignName},{campaignId:null,campaignName},{campaignId,campaignName:''}]){
  await assert.rejects(reconcile({}, {...batch,summary:{...batch.summary,rows:[{...rows[0],...malformed},rows[1]]}}),{status:409});
 }
});

test('original split allocations retain immutable names and compare allocation amounts independent of order',async()=>{
 const second=randomUUID();
 const split=[{...allocation,amountCents:60},{designationId:second,name:'Meals',amountCents:41}]
  .sort((a,b)=>a.designationId.localeCompare(b.designationId));
 const {designationId:ignored,designationName:ignoredName,...rest}=rows[1];
 const original={...rest,allocations:split};
 const record={...batch,summary:{...batch.summary,rows:[rows[0],original],
   designations:[{...allocation,amountCents:161},{designationId:second,name:'Meals',amountCents:41}]}};
 const liveSplit={...live[1],allocations:[...split].reverse().map(a=>({...a,name:'Renamed'}))};
 const result=await reconcile({gifts:[live[0],liveSplit]},record);
 assert.deepEqual(result.original.rows[1].allocations,split);
 assert.equal('designationId' in result.original.rows[1],false);
 assert.deepEqual(result.current.rows.map(r=>r.changed),[false,false]);
 assert.equal(result.current.postedCents,202);
 const shifted={...liveSplit,allocations:liveSplit.allocations.map((a,i)=>({...a,amountCents:a.amountCents+(i?1:-1)}))};
 const corrected=await reconcile({gifts:[live[0],shifted]},record);
 assert.equal(corrected.current.rows[1].changed,true);
 assert.deepEqual(corrected.original.rows[1].allocations,split);
 for(const invalid of [{...original,designationId},{...original,allocations:[split[0],split[0]]},
  {...original,allocations:[split[0],{...split[1],amountCents:1}]},{...original,pledgeId}])
  await assert.rejects(reconcile({gifts:[live[0],liveSplit]}, {...record,summary:{...record.summary,rows:[rows[0],invalid]}}),{status:409});
 await assert.rejects(reconcile({gifts:[live[0],liveSplit]}, {...record,summary:{...record.summary,designations:batch.summary.designations}}),{status:409});
});
