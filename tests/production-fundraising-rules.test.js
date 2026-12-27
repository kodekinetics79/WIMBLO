import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {pledgeSchedule as legacyPledgeSchedule} from '../src/phaseTwo.js';
import {fiscalYear as legacyFiscalYear,cents as legacyCents} from '../src/lib.js';
import {PERSISTENCE_CODES} from '../server/persistence/index.js';
import {
  MAX_MONEY_CENTS,parseMoneyToCents,assertCents,assertIsoDate,validateAllocations,normalizeGiftInput,giftRequestHash,
  assertGiftTransition,requireReason,assertRefundDate,assertAcknowledgeable,planCorrection,
  pledgeSchedule,fiscalYearLabel,fiscalYearRange,planPartialRefund
} from '../server/production/fundraisingRules.js';

const invalid=code=>error=>{assert.equal(error.code,code);return true;};
const INVALID=invalid(PERSISTENCE_CODES.INVALID),CONFLICT=invalid(PERSISTENCE_CODES.CONFLICT);
const d1=randomUUID(),d2=randomUUID(),d3=randomUUID();
const baseGift=(over={})=>({partyId:randomUUID(),giftDate:'2026-03-01',amountCents:10000,currency:'USD',giftType:'cash',paymentMethod:'check',allocations:[{designationId:d1,amountCents:10000}],...over});

// Deterministic PRNG so a failing randomized case reproduces.
const prng=seed=>()=>{seed|=0;seed=seed+0x6D2B79F5|0;let t=Math.imul(seed^seed>>>15,1|seed);t=t+Math.imul(t^t>>>7,61|t)^t;return((t^t>>>14)>>>0)/4294967296;};

test('money parsing matches legacy cents() for decimal strings and never accepts floats',()=>{
  for(const text of ['0','12','12.3','12.34','0.07','1000000.00',' 5.50 '])assert.equal(parseMoneyToCents(text),legacyCents(text),text);
  for(const bad of ['','-1','1.234','1e3','12.','.5','abc','1,000.00','NaN',12.34,12,null,undefined,{}])assert.throws(()=>parseMoneyToCents(bad),INVALID,String(bad));
  assert.throws(()=>parseMoneyToCents('99999999999999999999'),INVALID);
});

test('cents and date assertions enforce integer range and real calendar dates',()=>{
  assert.equal(assertCents(1,'Amount'),1);assert.equal(assertCents(MAX_MONEY_CENTS,'Amount'),MAX_MONEY_CENTS);
  for(const bad of [0,-1,1.5,'5',MAX_MONEY_CENTS+1,NaN,Number.MAX_SAFE_INTEGER+1])assert.throws(()=>assertCents(bad,'Amount'),INVALID,String(bad));
  assert.equal(assertCents(0,'Goal',{min:0}),0);
  assert.equal(assertIsoDate('2028-02-29','Date'),'2028-02-29');
  for(const bad of ['2027-02-29','2026-13-01','2026-1-1','','2026-04-31',20260101,null])assert.throws(()=>assertIsoDate(bad,'Date'),INVALID,String(bad));
});

test('allocations must be 1..100 distinct designations of positive integer cents that sum exactly',()=>{
  assert.deepEqual(validateAllocations([{designationId:d2,amountCents:300},{designationId:d1,amountCents:700}],1000),[{designationId:d1,amountCents:700},{designationId:d2,amountCents:300}].sort((a,b)=>a.designationId<b.designationId?-1:1));
  assert.throws(()=>validateAllocations([],1000),INVALID);
  assert.throws(()=>validateAllocations('x',1000),INVALID);
  assert.throws(()=>validateAllocations([{designationId:d1,amountCents:500},{designationId:d1,amountCents:500}],1000),INVALID,'duplicate designation');
  assert.throws(()=>validateAllocations([{designationId:d1.toUpperCase(),amountCents:500},{designationId:d1,amountCents:500}],1000),INVALID,'duplicate by case');
  assert.throws(()=>validateAllocations([{designationId:d1,amountCents:999}],1000),INVALID,'short sum');
  assert.throws(()=>validateAllocations([{designationId:d1,amountCents:1001}],1000),INVALID,'long sum');
  assert.throws(()=>validateAllocations([{designationId:d1,amountCents:0},{designationId:d2,amountCents:1000}],1000),INVALID,'zero part');
  assert.throws(()=>validateAllocations([{designationId:d1,amountCents:-5},{designationId:d2,amountCents:1005}],1000),INVALID,'negative part');
  assert.throws(()=>validateAllocations([{designationId:d1,amountCents:500.5},{designationId:d2,amountCents:499.5}],1000),INVALID,'fractional');
  assert.throws(()=>validateAllocations([{designationId:'not-a-uuid',amountCents:1000}],1000),INVALID);
  assert.throws(()=>validateAllocations([{designationId:d1,amountCents:1000,extra:1}],1000),INVALID,'unknown key');
  const many=Array.from({length:100},()=>({designationId:randomUUID(),amountCents:1}));
  assert.equal(validateAllocations(many,100).length,100);
  assert.throws(()=>validateAllocations([...many,{designationId:randomUUID(),amountCents:1}],101),INVALID,'101 allocations');
});

test('gift input is normalized and refuses combinations the database would refuse',()=>{
  const normalized=normalizeGiftInput(baseGift({currency:' usd ',externalRef:'  CHK-1 ',notes:'  hello '}));
  assert.equal(normalized.currency,'USD');assert.equal(normalized.externalRef,'CHK-1');assert.equal(normalized.notes,'hello');
  assert.equal(normalized.giftKind,'one_time');assert.equal(normalized.campaignId,null);assert.equal(normalized.pledgeId,null);
  assert.throws(()=>normalizeGiftInput(baseGift({giftType:'in_kind'})),INVALID,'in-kind type needs in-kind method');
  assert.throws(()=>normalizeGiftInput(baseGift({paymentMethod:'in_kind'})),INVALID,'in-kind method needs in-kind type');
  assert.doesNotThrow(()=>normalizeGiftInput(baseGift({giftType:'in_kind',paymentMethod:'in_kind'})));
  for(const giftType of ['in_kind','fee_payment'])assert.throws(()=>normalizeGiftInput(baseGift({giftType,paymentMethod:giftType==='in_kind'?'in_kind':'check',pledgeId:randomUUID()})),INVALID,`pledge with ${giftType}`);
  assert.throws(()=>normalizeGiftInput(baseGift({giftType:'barter'})),INVALID);
  assert.throws(()=>normalizeGiftInput(baseGift({paymentMethod:'bitcoin'})),INVALID);
  assert.throws(()=>normalizeGiftInput(baseGift({giftKind:'weekly'})),INVALID);
  assert.throws(()=>normalizeGiftInput(baseGift({currency:'US'})),INVALID);
  assert.throws(()=>normalizeGiftInput(baseGift({amountCents:0,allocations:[]})),INVALID);
  assert.throws(()=>normalizeGiftInput(baseGift({externalRef:'x'.repeat(201)})),INVALID);
  assert.throws(()=>normalizeGiftInput(baseGift({giftDate:'2026-02-30'})),INVALID);
  assert.throws(()=>normalizeGiftInput(baseGift({allocations:[{designationId:d1,amountCents:9999}]})),INVALID);
});

test('request hashing is stable across key and allocation order and sensitive to every business field',()=>{
  const partyId=randomUUID(),a=normalizeGiftInput(baseGift({partyId,amountCents:1000,allocations:[{designationId:d1,amountCents:400},{designationId:d2,amountCents:600}]}));
  const b=normalizeGiftInput({allocations:[{amountCents:600,designationId:d2},{amountCents:400,designationId:d1}],paymentMethod:'check',giftType:'cash',currency:'USD',amountCents:1000,giftDate:'2026-03-01',partyId});
  assert.match(giftRequestHash(a),/^[0-9a-f]{64}$/);
  assert.equal(giftRequestHash(a),giftRequestHash(b));
  for(const change of [{amountCents:1001,allocations:[{designationId:d1,amountCents:401},{designationId:d2,amountCents:600}]},{giftDate:'2026-03-02'},{giftType:'grant'},{paymentMethod:'ach'},{notes:'x'},{externalRef:'r'},{campaignId:randomUUID()},{pledgeId:randomUUID()},{giftKind:'planned'},{partyId:randomUUID()},{allocations:[{designationId:d1,amountCents:500},{designationId:d3,amountCents:500}]}]){
    assert.notEqual(giftRequestHash(normalizeGiftInput(baseGift({partyId,amountCents:1000,allocations:[{designationId:d1,amountCents:400},{designationId:d2,amountCents:600}],...change}))),giftRequestHash(a),JSON.stringify(change));
  }
});

test('gift state transitions allow only posted to voided or refunded, both terminal',()=>{
  assert.doesNotThrow(()=>assertGiftTransition('posted','voided'));
  assert.doesNotThrow(()=>assertGiftTransition('posted','refunded'));
  for(const [from,to] of [['voided','posted'],['voided','refunded'],['refunded','posted'],['refunded','voided'],['posted','posted'],['posted','archived']])assert.throws(()=>assertGiftTransition(from,to),CONFLICT,`${from}->${to}`);
  assert.equal(requireReason('  duplicate entry '),'duplicate entry');
  for(const bad of [undefined,null,'','   ',7,'x'.repeat(2001)])assert.throws(()=>requireReason(bad),INVALID,String(bad));
  assert.equal(requireReason('x'.repeat(2000)).length,2000);
  assert.equal(assertRefundDate('2026-03-01','2026-03-01','2026-06-01'),'2026-03-01');
  assert.equal(assertRefundDate('2026-06-01','2026-03-01','2026-06-01'),'2026-06-01');
  assert.throws(()=>assertRefundDate('2026-02-28','2026-03-01','2026-06-01'),INVALID,'before gift');
  assert.throws(()=>assertRefundDate('2026-06-02','2026-03-01','2026-06-01'),INVALID,'future');
});

test('acknowledgement is once per posted non-fee gift with a date between gift date and today',()=>{
  const gift={status:'posted',giftType:'cash',giftDate:'2026-03-01',acknowledgedOn:null};
  assert.equal(assertAcknowledgeable(gift,'2026-03-01','2026-06-01'),'2026-03-01');
  assert.throws(()=>assertAcknowledgeable({...gift,acknowledgedOn:'2026-03-02'},'2026-03-03','2026-06-01'),CONFLICT,'twice');
  for(const status of ['voided','refunded'])assert.throws(()=>assertAcknowledgeable({...gift,status},'2026-03-03','2026-06-01'),CONFLICT,status);
  assert.throws(()=>assertAcknowledgeable({...gift,giftType:'fee_payment'},'2026-03-03','2026-06-01'),CONFLICT,'fee payment');
  assert.throws(()=>assertAcknowledgeable(gift,'2026-02-28','2026-06-01'),INVALID,'before gift');
  assert.throws(()=>assertAcknowledgeable(gift,'2026-06-02','2026-06-01'),INVALID,'future');
});

const current=(over={})=>({...normalizeGiftInput(baseGift({partyId:'11111111-1111-4111-8111-111111111111',allocations:[{designationId:d1,amountCents:6000},{designationId:d2,amountCents:4000}],...over})),acknowledgedOn:null});

test('corrections diff financial fields, require a reason for every change, and refuse no-op patches',()=>{
  const before=current();
  const notesOnly=planCorrection(before,{notes:'updated note',reason:'clarified'},{});
  assert.deepEqual(notesOnly.financialFields,[]);assert.deepEqual(notesOnly.changedFields,['notes']);assert.equal(notesOnly.reason,'clarified');
  // fundraising_gift_adjustments.reason is NOT NULL, so no correction can be saved without one.
  for(const patch of [{notes:'updated note'},{notes:'updated note',reason:null}])assert.throws(()=>planCorrection(before,patch,{}),{code:PERSISTENCE_CODES.INVALID,message:/reason/i});
  const dated=planCorrection(before,{giftDate:'2026-03-02',reason:' keyed wrong date '},{});
  assert.deepEqual(dated.changedFields,['giftDate']);assert.deepEqual(dated.financialFields,['giftDate']);assert.equal(dated.reason,'keyed wrong date');
  assert.equal(dated.before.giftDate,'2026-03-01');assert.equal(dated.after.giftDate,'2026-03-02');
  assert.throws(()=>planCorrection(before,{giftDate:'2026-03-02'},{}),INVALID,'financial change without reason');
  assert.throws(()=>planCorrection(before,{giftDate:'2026-03-02',reason:'   '},{}),INVALID);
  assert.throws(()=>planCorrection(before,{notes:before.notes},{}),INVALID,'no change');
  assert.throws(()=>planCorrection(before,{},{}),INVALID,'empty patch');
  // Same allocations in another order is not a change.
  assert.throws(()=>planCorrection(before,{allocations:[{designationId:d2,amountCents:4000},{designationId:d1,amountCents:6000}]},{}),INVALID);
  const re=planCorrection(before,{allocations:[{designationId:d1,amountCents:5000},{designationId:d2,amountCents:5000}],reason:'split corrected'},{});
  assert.deepEqual(re.financialFields,['allocations']);
  const amount=planCorrection(before,{amountCents:12000,allocations:[{designationId:d1,amountCents:12000}],reason:'amount keyed wrong'},{});
  assert.deepEqual([...amount.changedFields].sort(),['allocations','amountCents']);
  assert.throws(()=>planCorrection(before,{amountCents:12000,reason:'amount'},{}),INVALID,'amount change needs fresh allocations');
  assert.throws(()=>planCorrection(before,{amountCents:12000,allocations:[{designationId:d1,amountCents:1}],reason:'amount'},{}),INVALID,'allocations must sum');
  const cleared=planCorrection(current({campaignId:randomUUID(),externalRef:'A1'}),{campaignId:null,externalRef:null,reason:'unlinked'},{});
  assert.deepEqual([...cleared.changedFields].sort(),['campaignId','externalRef']);assert.equal(cleared.after.externalRef,null);
  assert.throws(()=>planCorrection(before,{currency:'EUR',reason:'x'},{}),INVALID,'currency is not correctable');
  assert.throws(()=>planCorrection(before,{status:'voided',reason:'x'},{}),INVALID,'status is not correctable');
  assert.throws(()=>planCorrection(before,{giftType:'in_kind',reason:'x'},{}),INVALID,'result must still satisfy the in-kind pairing');
});

test('after acknowledgement the donor and type cannot change and the date cannot pass the acknowledgement',()=>{
  const acknowledged={...current(),acknowledgedOn:'2026-03-10'};
  assert.throws(()=>planCorrection(acknowledged,{partyId:randomUUID(),reason:'wrong donor'},{}),CONFLICT);
  assert.throws(()=>planCorrection(acknowledged,{giftType:'grant',reason:'wrong type'},{}),CONFLICT);
  assert.throws(()=>planCorrection(acknowledged,{giftDate:'2026-03-11',reason:'later'},{}),INVALID);
  assert.doesNotThrow(()=>planCorrection(acknowledged,{giftDate:'2026-03-10',reason:'same day'},{}));
  assert.doesNotThrow(()=>planCorrection(acknowledged,{paymentMethod:'ach',reason:'method'},{}));
});

// ---- pledge schedule parity -------------------------------------------------

const toLegacy=(pledge,gifts)=>({
  pledge:{id:pledge.pledgeId,constituentId:pledge.partyId,startDate:pledge.startDate,frequency:{monthly:'Monthly',quarterly:'Quarterly',annual:'Annual'}[pledge.frequency],amount:pledge.amountCents,installments:pledge.installments,status:{active:'Active',paused:'Paused',cancelled:'Cancelled'}[pledge.status]},
  gifts:gifts.map(gift=>({id:gift.giftId,constituentId:gift.partyId,pledgeId:gift.pledgeId,status:{posted:'Posted',voided:'Voided',refunded:'Voided'}[gift.status],type:{cash:'Cash',in_kind:'In-kind',fee_payment:'Fee payment',grant:'Grant'}[gift.giftType],date:gift.giftDate,amount:gift.amountCents}))
});
const assertParity=(pledge,gifts,asOf,label)=>{
  const mine=pledgeSchedule(pledge,gifts,asOf),input=toLegacy(pledge,gifts),legacy=legacyPledgeSchedule(input.pledge,input.gifts,asOf);
  assert.equal(mine.receivedCents,legacy.received,`${label} received`);
  assert.equal(mine.balanceCents,legacy.balance,`${label} balance`);
  assert.equal(mine.overdueCents,legacy.overdue,`${label} overdue`);
  assert.deepEqual(mine.schedule.map(row=>({date:row.dueDate,amount:row.amountCents,received:row.receivedCents,balance:row.balanceCents,status:row.status})),legacy.rows,`${label} rows`);
};
const pledgeOf=(over={})=>({pledgeId:randomUUID(),partyId:randomUUID(),amountCents:100000,startDate:'2026-01-31',installments:4,frequency:'monthly',status:'active',...over});
const giftOf=(pledge,over={})=>({giftId:randomUUID(),partyId:pledge.partyId,pledgeId:pledge.pledgeId,status:'posted',giftType:'cash',giftDate:'2026-02-01',amountCents:1000,...over});

test('pledgeSchedule clamps a January 31 monthly start to month ends and returns to the 31st',()=>{
  const pledge=pledgeOf({amountCents:100001,installments:5}),schedule=pledgeSchedule(pledge,[],'2026-01-01').schedule;
  assert.deepEqual(schedule.map(row=>row.dueDate),['2026-01-31','2026-02-28','2026-03-31','2026-04-30','2026-05-31']);
  assert.deepEqual(schedule.map(row=>row.amountCents),[20001,20000,20000,20000,20000],'remainder cents go to the earliest instalments');
  assert.equal(schedule.reduce((total,row)=>total+row.amountCents,0),100001);
  assertParity(pledge,[],'2026-03-15','jan31');
  assert.equal(pledgeSchedule(pledgeOf({startDate:'2027-12-31',installments:3,frequency:'annual'}),[],'2027-01-01').schedule.at(-1).dueDate,'2029-12-31');
  assert.equal(pledgeSchedule(pledgeOf({startDate:'2027-11-30',installments:4,frequency:'quarterly'}),[],'2027-01-01').schedule.map(row=>row.dueDate).join(),'2027-11-30,2028-02-29,2028-05-30,2028-08-30');
});

test('pledgeSchedule applies only same-donor posted monetary linked gifts dated on or before asOf, in date order',()=>{
  const pledge=pledgeOf({amountCents:40000,installments:4,startDate:'2026-01-10'});
  const gifts=[
    giftOf(pledge,{giftId:'b',giftDate:'2026-02-15',amountCents:15000}),giftOf(pledge,{giftId:'a',giftDate:'2026-01-12',amountCents:10000}),
    giftOf(pledge,{status:'voided',amountCents:99999}),giftOf(pledge,{status:'refunded',amountCents:88888}),
    giftOf(pledge,{giftType:'in_kind',amountCents:77777}),giftOf(pledge,{giftType:'fee_payment',amountCents:66666}),
    giftOf(pledge,{partyId:randomUUID(),amountCents:55555}),giftOf(pledge,{pledgeId:randomUUID(),amountCents:44444}),giftOf(pledge,{giftDate:'2026-09-01',amountCents:33333})
  ];
  const result=pledgeSchedule(pledge,gifts,'2026-03-01');
  assert.equal(result.receivedCents,25000);assert.equal(result.balanceCents,15000);
  assert.deepEqual(result.schedule.map(row=>row.status),['Received','Received','Partially received','Scheduled']);
  assertParity(pledge,gifts,'2026-03-01','mixed');
  assert.equal(pledgeSchedule({...pledge,status:'cancelled'},gifts,'2026-03-01').schedule[2].status,'Cancelled');
  assert.equal(pledgeSchedule({...pledge,status:'paused'},gifts,'2026-03-01').schedule[2].status,'Paused');
  assert.equal(pledgeSchedule({...pledge,status:'paused'},gifts,'2026-03-01').overdueCents,0,'only active pledges are overdue');
  const partial=pledgeSchedule(pledge,[giftOf(pledge,{giftDate:'2026-01-11',amountCents:12000})],'2026-01-20');
  assert.deepEqual(partial.schedule.map(row=>row.status),['Received','Partially received','Scheduled','Scheduled']);
  assert.equal(pledgeSchedule(pledge,[giftOf(pledge,{giftDate:'2026-01-11',amountCents:12000})],'2026-02-20').schedule[1].status,'Overdue','due and still short is Overdue');
});

test('pledgeSchedule matches the legacy implementation on 400 randomized pledges',()=>{
  const random=prng(20261211),pick=list=>list[Math.floor(random()*list.length)],int=(low,high)=>low+Math.floor(random()*(high-low+1));
  const pad=value=>String(value).padStart(2,'0');
  const date=()=>`${int(2024,2028)}-${pad(int(1,12))}-${pad(int(1,31)>28?pick([28,29,30,31]):int(1,28))}`;
  const real=value=>{const [y,m,day]=value.split('-').map(Number);return new Date(Date.UTC(y,m-1,day)).getUTCDate()===day;};
  for(let n=0;n<400;n++){
    let startDate=date();while(!real(startDate))startDate=date();
    const pledge=pledgeOf({amountCents:int(1,5_000_000),installments:int(1,36),frequency:pick(['monthly','quarterly','annual']),status:pick(['active','active','paused','cancelled']),startDate});
    const gifts=Array.from({length:int(0,8)},()=>{let giftDate=date();while(!real(giftDate))giftDate=date();return giftOf(pledge,{giftDate,amountCents:int(1,Math.max(1,Math.floor(pledge.amountCents/2))),status:pick(['posted','posted','voided','refunded']),giftType:pick(['cash','cash','in_kind','fee_payment','grant']),partyId:random()<0.1?randomUUID():pledge.partyId,pledgeId:random()<0.1?randomUUID():pledge.pledgeId});});
    let asOf=date();while(!real(asOf))asOf=date();
    assertParity(pledge,gifts,asOf,`random #${n}`);
  }
});

test('pledgeSchedule refuses malformed pledges and dates instead of guessing',()=>{
  assert.throws(()=>pledgeSchedule(pledgeOf({frequency:'weekly'}),[],'2026-01-01'),INVALID);
  assert.throws(()=>pledgeSchedule(pledgeOf({installments:0}),[],'2026-01-01'),INVALID);
  assert.throws(()=>pledgeSchedule(pledgeOf({amountCents:1.5}),[],'2026-01-01'),INVALID);
  assert.throws(()=>pledgeSchedule(pledgeOf({startDate:'2026-02-30'}),[],'2026-01-01'),INVALID);
  assert.throws(()=>pledgeSchedule(pledgeOf(),[],'tomorrow'),INVALID);
});

// ---- fiscal years -----------------------------------------------------------

test('fiscalYearLabel matches the legacy fiscalYear for every month boundary and start month',()=>{
  for(const startMonth of [1,2,3,4,5,6,7,8,9,10,11,12])for(const year of [2024,2025,2026,2027])for(let month=1;month<=12;month++)for(const day of ['01','15','28'])
    assert.equal(fiscalYearLabel(`${year}-${String(month).padStart(2,'0')}-${day}`,startMonth),legacyFiscalYear(`${year}-${String(month).padStart(2,'0')}-${day}`,startMonth));
  assert.equal(fiscalYearLabel('2025-07-01'),'2025–2026');assert.equal(fiscalYearLabel('2026-06-30'),'2025–2026');assert.equal(fiscalYearLabel('2026-03-01',1),'2026');
  assert.throws(()=>fiscalYearLabel('2026-03-01',0),INVALID);assert.throws(()=>fiscalYearLabel('2026-03-01',13),INVALID);assert.throws(()=>fiscalYearLabel('2026-03-01',7.5),INVALID);assert.throws(()=>fiscalYearLabel('03/01/2026',7),INVALID);
});

test('fiscalYearRange returns inclusive bounds whose edges carry the same label and whose neighbours do not',()=>{
  assert.deepEqual(fiscalYearRange('2026-03-15',7),{label:'2025–2026',start:'2025-07-01',end:'2026-06-30'});
  assert.deepEqual(fiscalYearRange('2026-03-15',1),{label:'2026',start:'2026-01-01',end:'2026-12-31'});
  assert.deepEqual(fiscalYearRange('2026-01-31',3),{label:'2025–2026',start:'2025-03-01',end:'2026-02-28'});
  for(const startMonth of [1,2,3,7,9,12]){
    const range=fiscalYearRange('2027-02-14',startMonth);
    assert.equal(fiscalYearLabel(range.start,startMonth),range.label);assert.equal(fiscalYearLabel(range.end,startMonth),range.label);
    const before=new Date(Date.parse(range.start+'T00:00:00Z')-86400000).toISOString().slice(0,10),after=new Date(Date.parse(range.end+'T00:00:00Z')+86400000).toISOString().slice(0,10);
    assert.notEqual(fiscalYearLabel(before,startMonth),range.label);assert.notEqual(fiscalYearLabel(after,startMonth),range.label);
  }
});

test('a part refund leaves exact cents in the designations the gift already has and never moves or raises money',()=>{
  const gift={amountCents:10000,giftType:'cash',allocations:[{designationId:d1,amountCents:6000},{designationId:d2,amountCents:4000}]};
  const plan=(amountCents,allocations,over={})=>planPartialRefund({...gift,...over},{amountCents,allocations});
  assert.deepEqual(plan(1,[{designationId:d2,amountCents:4000},{designationId:d1,amountCents:5999}]),
    {refundedCents:1,remainingCents:9999,allocations:[{designationId:d1,amountCents:5999},{designationId:d2,amountCents:4000}].sort((a,b)=>a.designationId.localeCompare(b.designationId))});
  assert.deepEqual(plan(6000,[{designationId:d2,amountCents:4000}]).allocations,[{designationId:d2,amountCents:4000}]);
  for(const amount of [0,-1,1.5,'100',undefined])assert.throws(()=>plan(amount,[{designationId:d1,amountCents:6000},{designationId:d2,amountCents:4000}]),INVALID,String(amount));
  assert.throws(()=>plan(1000,undefined),INVALID);
  assert.throws(()=>plan(1000,[{designationId:d1,amountCents:6000}]),INVALID,'must add up to what remains');
  assert.throws(()=>plan(10000,[]),INVALID,'the whole amount is a full refund, not a part');
  assert.throws(()=>plan(10001,[{designationId:d1,amountCents:1}]),CONFLICT);
  assert.throws(()=>plan(1000,[{designationId:d3,amountCents:9000}]),CONFLICT,'another designation');
  assert.throws(()=>plan(1000,[{designationId:d1,amountCents:7000},{designationId:d2,amountCents:2000}]),CONFLICT,'a designation cannot grow');
  assert.throws(()=>plan(1000,[{designationId:d1,amountCents:9000}],{giftType:'in_kind',allocations:[{designationId:d1,amountCents:10000}]}),CONFLICT);
});
