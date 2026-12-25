import test from 'node:test';
import assert from 'node:assert/strict';
import {buildStatement,statementPeriod} from '../server/production/fundraisingStatements.js';
import {MIGRATIONS} from '../server/persistence/migrations.js';

test('both statement tables refuse truncation through the fundraising append-only function',()=>{
  const statements=MIGRATIONS.find(item=>item.version===79).statements.join('\n');
  for(const table of ['fundraising_giving_statements','fundraising_giving_statement_gifts'])
    assert.match(statements,new RegExp(`CREATE TRIGGER ${table}_no_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION public\\.wimblo_fundraising_append_only\\(\\)`),table);
});

const profile={profileVersion:1,organizationName:'Hope Foundation',address:'1 Main St',taxIdentifier:'12-3456789',signatureLabel:'Treasurer',customFooter:''};
const policy={policyVersion:3,jurisdictionCode:'US-CA',statementWording:'Synthetic statement wording.',statementTitle:'Giving statement',includeReceiptedGifts:true,effectiveFrom:'2026-01-01',approvalReference:'SYN-1'};
const party={partyId:'p-1',displayName:'Ada Lovelace',partyType:'person'};
const gift=(giftId,over={})=>({giftId,giftDate:'2025-03-01',giftType:'cash',paymentMethod:'check',amountCents:10000,
  allocations:[{designationId:'d-1',name:'General fund',amountCents:10000}],receiptNumber:null,...over});
const build=(gifts,over={})=>buildStatement({profile,policy,party,basis:'calendar',year:2025,startMonth:7,currency:'USD',gifts,...over});

test('the calendar year runs January to December and the fiscal year from its start month',()=>{
  assert.deepEqual(statementPeriod('calendar',2025,7),{start:'2025-01-01',end:'2025-12-31',label:'2025'});
  assert.deepEqual(statementPeriod('fiscal',2025,7),{start:'2025-07-01',end:'2026-06-30',label:'2025–2026'});
  assert.deepEqual(statementPeriod('fiscal',2025,1),{start:'2025-01-01',end:'2025-12-31',label:'2025'});
});

test('totals are integer cents of cash, split by designation; in-kind has no value and fees are excluded and counted',()=>{
  const split=[{designationId:'d-2',name:'Scholarships',amountCents:2500},{designationId:'d-1',name:'General fund',amountCents:7500}];
  const {snapshot}=build([
    gift('g-2',{giftDate:'2025-05-01',giftType:'in_kind',paymentMethod:'in_kind',amountCents:999999}),
    gift('g-1',{allocations:split}),
    gift('g-3',{giftType:'fee_payment',amountCents:5000}),
    gift('g-4',{giftDate:'2025-02-01',amountCents:1,allocations:[{designationId:'d-1',name:'General fund',amountCents:1}],receiptNumber:'R-00000007'})
  ]);
  assert.equal(snapshot.cashCents,10001);
  assert.equal(snapshot.giftCount,3);
  assert.deepEqual(snapshot.excluded,{feePayments:1,receiptedGifts:0});
  assert.deepEqual(snapshot.lines.map(line=>line.giftId),['g-4','g-1','g-2'],'oldest first');
  assert.equal(snapshot.lines[0].receiptNumber,'R-00000007');
  assert.deepEqual(snapshot.lines[1].allocations,[{designationId:'d-1',name:'General fund',amountCents:7500},{designationId:'d-2',name:'Scholarships',amountCents:2500}]);
  const inKind=snapshot.lines[2];
  assert.equal(inKind.amountCents,null);
  assert.deepEqual(inKind.allocations,[{designationId:'d-1',name:'General fund',amountCents:null}]);
  assert.equal(JSON.stringify(snapshot).includes('999999'),false,'an in-kind value never reaches the statement');
  assert.equal(snapshot.taxDeductibility,'Not determined');
  assert.equal(snapshot.title,'Giving statement');
  assert.equal(snapshot.policy.version,3);
  assert.equal(/receipt\b/i.test(snapshot.title),false);
});

test('a policy that leaves out receipted gifts omits them and says how many',()=>{
  const {snapshot,included}=build([gift('g-1'),gift('g-2',{receiptNumber:'R-00000001'})],{policy:{...policy,includeReceiptedGifts:false}});
  assert.deepEqual(snapshot.lines.map(line=>line.giftId),['g-1']);
  assert.deepEqual(snapshot.excluded,{feePayments:0,receiptedGifts:1});
  assert.equal(snapshot.cashCents,10000);
  assert.deepEqual(included.map(row=>row.giftId),['g-1']);
});

test('the gift digest changes with any listed fact and ignores input order',()=>{
  const base=[gift('g-1'),gift('g-2',{giftDate:'2025-04-01'})];
  const digest=rows=>build(rows).giftsSha256;
  assert.equal(digest(base),digest([...base].reverse()));
  for(const changed of [{giftDate:'2025-03-02'},{giftType:'sponsorship'},{amountCents:10001},{receiptNumber:'R-00000002'},
    {allocations:[{designationId:'d-9',name:'General fund',amountCents:10000}]}])
    assert.notEqual(digest([{...base[0],...changed},base[1]]),digest(base),JSON.stringify(changed));
  assert.notEqual(digest([base[0]]),digest(base));
});

test('a designation rename does not make a statement out of date',()=>{
  assert.equal(build([gift('g-1')]).giftsSha256,build([gift('g-1',{allocations:[{designationId:'d-1',name:'Renamed',amountCents:10000}]})]).giftsSha256);
});

test('a change in what the statement says it left out makes it out of date',()=>{
  const digest=(rows,over)=>build(rows,over).giftsSha256,listed=[gift('g-1')];
  assert.notEqual(digest([...listed,gift('g-2',{giftType:'fee_payment'})]),digest(listed),'a fee payment recorded after issue');
  const without={policy:{...policy,includeReceiptedGifts:false}},receipted=id=>gift(id,{receiptNumber:'R-00000001'});
  assert.notEqual(digest([...listed,receipted('g-2')],without),digest(listed,without),'an already receipted gift recorded after issue');
});
