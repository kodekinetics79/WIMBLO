import test from 'node:test';
import assert from 'node:assert/strict';
import {parseGiftImport,parseReceiptCheck} from '../server/production/fundraisingImport.js';
import {PERSISTENCE_CODES} from '../server/persistence/contract.js';

const header='external_ref,party_id,gift_date,amount_cents,currency,payment_method,designation_id,pledge_id,receipt_status';
const donor='af444444-1234-4111-8111-112233445566',designation='de222222-1234-4111-8222-112233445566',pledge='be222222-1234-4111-8222-112233445566';
const row=['TX-1',donor,'2024-02-29','1305','USD','check',designation,'','none'];
const source=[header,row.join(',')].join('\n');
const parse=(overrides={})=>parseGiftImport({source,expectedCount:1,expectedCents:1305,...overrides},'2026-03-01');
const receiptHeader='external_ref,party_id,gift_date,amount_cents,currency,receipt_number,issue_date,receipt_status';
const issued=['X-1',donor,'2024-02-29','1305','USD','R-00000001','2024-03-01','issued'];
const compare=(items,changes={})=>parseReceiptCheck({source:[receiptHeader,...items.map(r=>r.join(','))].join('\r\n'),
 expectedCount:items.length,expectedCents:items.length*1305,...changes},'2026-03-01');

test('prior receipts compare independent controls and preserve exact source facts',()=>{
 const rows=compare([issued,issued.with(0,'X-2').with(5,'R-2').with(7,'voided')]);
 assert.deepEqual(rows[0],{externalRef:'X-1',partyId:donor,giftDate:'2024-02-29',amountCents:1305,currency:'USD',
  receiptNumber:'R-00000001',issueDate:'2024-03-01',receiptStatus:'issued'});
 assert.equal(rows[1].receiptStatus,'voided');
});
test('receipt checks cannot silently repeat a source, mismatch totals, coerce a date or process ambiguous evidence',()=>{
 const bad={code:PERSISTENCE_CODES.INVALID};
 for(const patch of [{expectedCount:2},{expectedCents:1304},{source:source},{source:'x'.repeat(65537)},{post:true}]){
  assert.throws(()=>compare([issued],patch),bad);
 }
 for(const second of [issued.with(0,'X-2'),issued.with(5,'R-2'),issued.with(0,'X-2').with(5,'R-2').with(4,'GBP')])
  assert.throws(()=>compare([issued,second]),bad);
 for(const [index,value] of [[0,'-1'],[1,'Ana'],[2,'2023-02-29'],[3,'13.05'],[3,'0'],[4,'JPY'],[5,'R'.repeat(41)],[5,'=SUM(A1)'],
  [6,'2024-02-28'],[6,'2025-02-29'],[6,'2026-03-02'],[7,'prepared'],[7,'issued ']])
  assert.throws(()=>compare([issued.with(index,value)]),bad);
});

const invalid=changes=>assert.throws(()=>parse(changes),{code:PERSISTENCE_CODES.INVALID});

test('balanced gift CSV maps canonical donors, single allocations and optional pledge links',()=>{
 const input='\uFEFF'+header+'\r\n'+row.join(',')+'\r\n'+['"TX-2"',donor,'2026-03-01',1,'USD','ach',designation,pledge,'none'].join(',')+'\r\n';
 const gifts=parse({source:input,expectedCount:2,expectedCents:1306});
 assert.equal(gifts[0].partyId,donor);
 assert.deepEqual(gifts[0].allocations,[{designationId:designation,amountCents:1305}]);
 assert.equal(gifts[0].giftKind,'one_time');
 assert.equal(gifts[1].externalRef,'TX-2');
 assert.equal(gifts[1].pledgeId,pledge);
 assert.equal(gifts[1].giftKind,'pledge_payment');
});
test('independent counts and cents must match every row, without coercion',()=>{
 for(const changes of [{expectedCount:2},{expectedCount:'1'},{expectedCents:1304},{expectedCents:1306},{expectedCents:'1305'},{expectedCount:2,expectedCents:2610,source:source+'\n'+row.join(',')}])invalid(changes);
});
test('reject malformed CSV, padded headers, unreviewed columns, empty records and byte overflow',()=>{
 for(const s of [header,source+',',source+'\n\n',source.replace('\n','\n\n'),source.replace('party_id',' party_id'),source.replace('TX-1','"TX-1'),source.replace('TX-1','\0'),source.replace('TX-1','a'.repeat(65536))])invalid({source:s});
});
test('reject ambiguous donors, prior receipts, noncanonical money and unsupported source facts',()=>{
 for(const [index,values] of [[0,['','=1',' TX-1','x'.repeat(121)]],[1,['Sam',donor.toUpperCase()]],[2,['2025-02-29','2026-03-02']],[3,['01305','1305.0','+1305','1.305e3',' 1305']],[4,['usd','ZZZ','JPY','KWD']],[5,['in_kind','payroll']],[6,['']],[7,['missing']],[8,['issued','voided','']]]){
  for(const value of values)invalid({source:header+'\n'+row.with(index,value).join(',')});
 }
});
test('reject mixed currencies and enforce the 100 row limit without losing integer precision',()=>{
 const rows=Array.from({length:101},(_,i)=>row.with(0,'REF'+i).with(3,'1000000000000').join(','));
 const batch=n=>({expectedCount:n,expectedCents:n*1000000000000,source:[header,...rows.slice(0,n)].join('\n')});
 assert.equal(parse(batch(100)).length,100);
 invalid(batch(101));
 invalid({...batch(2),source:batch(2).source.replace('USD','CAD')});
});

test('optional exact appended campaign ID is canonical; blank retains the legacy normalized gift',()=>{
 const campaign='af222222-1234-4111-8222-112233445566', extended=header+',campaign_id';
 const withCampaign=parse({source:[extended,[...row,campaign].join(',')].join('\n')});
 assert.deepEqual(withCampaign,[{...parse()[0],campaignId:campaign}]);
 assert.deepEqual(parse({source:[extended,[...row,''].join(',')].join('\n')}),parse());
 for(const value of ['Appeal',campaign.toUpperCase(),' '+campaign,campaign+' ',campaign+':extra'])
  invalid({source:[extended,[...row,value].join(',')].join('\n')});
 // No guessed mapping, alternate order, duplicate header, or dropped/extra column.
 for(const badHeader of [header+',campaign',header+',campaign_id,campaign_id',header.replace('receipt_status','campaign_id,receipt_status')])
  invalid({source:[badHeader,[...row,campaign].join(',')].join('\n')});
 invalid({source:[extended,row.join(',')].join('\n')});
 invalid({source:[header,[...row,campaign].join(',')].join('\n')});
 assert.throws(()=>compare([issued],{source:[receiptHeader+',campaign_id',[...issued,campaign].join(',')].join('\n')}),{code:PERSISTENCE_CODES.INVALID});
});

test('split template accepts exact conserved allocations, ordered by ID, and permits mixed old rows',()=>{
 const other='cd111111-1234-4111-8111-112233445566', campaign='af222222-1234-4111-8222-112233445566';
 const extended=header+',campaign_id,split_allocations';
 const split=[...row.with(6,''),campaign,designation+':1000;'+other+':305'];
 const legacy=[...row.with(0,'TX-2'),'',''];
 const result=parse({source:[extended,split.join(','),legacy.join(',')].join('\n'),expectedCount:2,expectedCents:2610});
 assert.deepEqual(result[0],{...parse()[0],campaignId:campaign,allocations:[
  {designationId:other,amountCents:305},{designationId:designation,amountCents:1000}]});
 assert.deepEqual(result[1],{...parse()[0],externalRef:'TX-2'});
 for(const bad of [split.with(6,designation),split.with(7,pledge),split.with(10,designation+':1305'),
  split.with(10,designation+':1000;'+designation+':305'),split.with(10,designation+':1000;'+other+':304'),
  split.with(10,designation+':1000;'+other+':0305'),split.with(10,designation+':1000;'+other+':305.0'),
  split.with(10,designation.toUpperCase()+':1000;'+other+':305'),split.with(10,designation+':1000;'+other+':0'),
  split.with(10,designation+':1000; '+other+':305'),split.with(10,designation+':1000;'+other+':305;')])
  invalid({source:[extended,bad.join(',')].join('\n')});
 invalid({source:[header+',split_allocations,campaign_id',split.join(',')].join('\n')});
});

test('gift imports refuse every currency without two decimals',()=>{
 for(const code of ['JPY','KRW','KWD','BHD','TND','ZZZ'])
  assert.throws(()=>parse({source:[header,row.with(4,code).join(',')].join('\n')}),{code:PERSISTENCE_CODES.INVALID,message:/two-decimal/},code);
});

// ISO 4217 gives these two decimals, whatever the platform's own formatting data says.
test('gift imports accept two-decimal currencies that formatting data shows without decimals',()=>{
 for(const code of ['HUF','PKR','IDR','COP'])
  assert.equal(parse({source:[header,row.with(4,code).join(',')].join('\n')})[0].currency,code);
});
