import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {checkGiftReceipts} from '../server/production/fundraisingReceiptCheck.js';

const tenantId=randomUUID(),partyId=randomUUID(),giftId=randomUUID();
const input={externalRef:'OLD-01',partyId,giftDate:'2025-02-02',amountCents:1045,currency:'USD',
 receiptNumber:'G-11',issueDate:'2025-03-01',receiptStatus:'issued'};
const exact={base_currency:'USD',gift_id:giftId,party_id:partyId,gift_date:input.giftDate,
 amount_cents:'1045',currency:'USD',gift_type:'cash',gift_status:'posted',
 receipt_gift_id:giftId,receipt_party_id:partyId,receipt_currency:'USD',monetary_cents:'1045',
 issue_date:input.issueDate,receipt_status:'issued',snapshot_matches:true,annual:false,tax_identifier:'secret'};
const run=(patch={},row=input)=>checkGiftReceipts({query:async(sql,args)=>{
 assert.deepEqual(args,[tenantId,[row.externalRef],[row.receiptNumber]]);
 assert.doesNotMatch(sql,/\b(?:UPDATE|INSERT|DELETE|TRUNCATE)\b/);
 assert.match(sql,/fundraising_annual_receipts/);
 return {rows:[{...exact,...patch}]};
}},{tenantId,rows:[row]});

test('an exact prior individual receipt returns only the supplied fields and comparison totals',async()=>{
 assert.deepEqual(await run(),{count:1,totalCents:1045,matchedCount:1,matchedCents:1045,currency:'USD',rows:[{...input,issues:[]}]});
 for(const gift_status of ['posted','refunded','voided']){
  const result=await run({gift_status,receipt_status:'voided'},{...input,receiptStatus:'voided'});
  assert.equal(result.matchedCents,1045);
 }
});

test('neither number nor external reference alone can match a prior receipt',async()=>{
 for(const [patch,code] of [
  [{gift_id:null,receipt_gift_id:null},'missing_gift'],[{party_id:randomUUID()},'donor_mismatch'],
  [{amount_cents:'1046'},'gift_mismatch'],[{gift_date:'2025-02-03'},'gift_mismatch'],
  [{currency:'EUR'},'gift_mismatch'],[{gift_status:'refunded'},'gift_mismatch'],[{gift_type:'grant'},'gift_mismatch'],
  [{receipt_gift_id:null},'receipt_missing'],[{receipt_gift_id:randomUUID()},'number_conflict'],
  [{annual:true,receipt_gift_id:null},'number_conflict'],[{annual:true},'number_conflict'],
  [{receipt_party_id:randomUUID()},'receipt_mismatch'],[{issue_date:'2025-02-28'},'receipt_mismatch'],
  [{receipt_currency:'EUR'},'receipt_mismatch'],[{monetary_cents:'1044'},'receipt_mismatch'],
  [{receipt_status:'voided'},'receipt_mismatch'],[{snapshot_matches:false},'receipt_mismatch']
 ]){
  const result=await run(patch);
  assert.deepEqual(result.rows[0].issues,[code]);
  assert.equal(result.matchedCount,0);
  assert.equal(result.matchedCents,0);
 }
});

test('one tenant-scoped read preserves file order and counts only exact matches',async()=>{
 let queries=0;
 const db={query:async(sql,args)=>{
  queries++;
  assert.match(sql,/WITH ORDINALITY/);
  assert.match(sql,/ORDER BY .*ordinal/);
  assert.deepEqual(args,[tenantId,['OLD-01','OLD-02'],['G-11','G-12']]);
  return {rows:[{...exact,receipt_gift_id:null},exact]};
 }};
 const result=await checkGiftReceipts(db,{tenantId,rows:[input,{...input,externalRef:'OLD-02',receiptNumber:'G-12'}]});
 assert.equal(queries,1);
 assert.deepEqual(result.rows.map(row=>row.issues),[['receipt_missing'],[]]);
 assert.equal(result.totalCents,2090);
 assert.equal(result.matchedCents,1045);
 assert.equal(result.matchedCount,1);
});

test('missing settings and currency mismatch cannot count as matches',async()=>{
 await assert.rejects(run({base_currency:'EUR'}),{status:400});
 await assert.rejects(checkGiftReceipts({query:async()=>({rows:[]})},{tenantId,rows:[input]}),{status:409});
});
