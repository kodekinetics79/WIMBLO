import test from 'node:test';
import assert from 'node:assert/strict';
import {createFundraisingReconciliationService} from '../server/production/fundraisingReconciliation.js';

// The two mismatches the database will not let a test create: its constraints stop a gift being receipted twice, and the export
// reads its rows and its total from one snapshot. The service still reports both, so it is checked here against canned rows.
const ID=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const gift={gift_id:ID(1),party_id:ID(2),gift_date:'2026-03-01',gift_type:'cash',status:'posted',amount_cents:'500',
  own_number:null,own_cents:null,annual_number:null,annual_cents:null};

async function exported({row=gift,databaseCash='500'}={}){
  const query=async sql=>{
    if(sql.includes('FROM fundraising_settings'))return {rows:[{base_currency:'USD',fiscal_year_start_month:1}]};
    if(sql.includes('own.receipt_number AS own_number'))return {rows:[row]};
    if(sql.includes('FROM fundraising_giving_statements'))return {rows:[]};
    if(sql.includes('AS cash FROM fundraising_gifts'))return {rows:[{cash:databaseCash}]};
    throw new Error(`Unexpected query: ${sql}`);
  };
  const service=createFundraisingReconciliationService({tenantPool:{withTransaction:(tenant,work)=>work({query})},moduleService:{authorize:async()=>({allowed:true})}});
  return service.exportReconciliation({tenantId:ID(3),actorIdentityId:ID(4),actorRole:'owner',basis:'calendar',year:2026});
}

test('a gift on both an individual and an annual receipt is reported and counted once',async()=>{
  const {csv,manifest}=await exported({row:{...gift,own_number:'R-000001',own_cents:'500',annual_number:'R-000002',annual_cents:'500'}});
  assert.deepEqual([manifest.status,manifest.exceptions],['exceptions',[{code:'gift_receipted_twice',giftId:ID(1)}]]);
  assert.deepEqual([manifest.totals.postedCashCents,manifest.totals.individuallyReceiptedCents,manifest.totals.annuallyReceiptedCents],[500,500,0]);
  assert.match(csv,/posted_cash,individual,R-000001,gift_receipted_twice/);
});

test('a database total that differs from the listed rows is reported',async()=>{
  assert.equal((await exported()).manifest.status,'matched');
  const {manifest}=await exported({databaseCash:'499'});
  assert.deepEqual([manifest.status,manifest.exceptions],['exceptions',[{code:'totals_do_not_match'}]]);
});
