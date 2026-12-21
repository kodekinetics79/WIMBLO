import test from 'node:test';
import assert from 'node:assert/strict';
import {salesScale,isSalesCurrency,parseSalesAmount,formatSalesAmount,salesScaleFields} from '../shared/salesMoney.js';
import {MIGRATIONS} from '../server/persistence/migrations.js';

test('Sales unit scale is explicit on new records and never inferred from legacy amounts',()=>{
 for(const [code,scale,text,n] of [['JPY',0,'800',800],['USD',2,'1.90',190],['KWD',3,'2.005',2005],['BHD',3,'0.001',1]]){
  assert.equal(salesScale(code),scale);
  assert.equal(isSalesCurrency(code),scale===2);
  assert.equal(isSalesCurrency(code,scale),true);
  assert.equal(isSalesCurrency(code,1),false);
  assert.equal(parseSalesAmount(text,code),n);
  assert.equal(formatSalesAmount(BigInt(n),code),text);
  assert.deepEqual(salesScaleFields(code),scale===2?{}:{currencyScale:scale});
 }
 assert.equal(salesScale('ZZZ'),null);
 for(const text of ['.1','1e3','1.0','-2','0.9','9007199254740992'])assert.equal(parseSalesAmount(text,'JPY'),null);
 assert.equal(parseSalesAmount('1.0001','KWD'),null);
 assert.equal(parseSalesAmount('9007199254740.991','KWD'),Number.MAX_SAFE_INTEGER);
 assert.equal(formatSalesAmount(900719925474099162n,'OMR'),'900719925474099.162');
});
test('migration 46 preserves schema 45 and adds no inferred scale or monetary conversion',()=>{
 assert.equal(MIGRATIONS[44].checksum,'5fed8e8986dd9093425e9865fc0502bf92a7d1ce27081f9fbd9981e2177b943f');
 const sql=MIGRATIONS[45].statements.join(' ');
 for(const t of ['leads','opportunities','sales_products','sales_quote_drafts','sales_team_targets'])assert.ok(sql.includes('ALTER TABLE '+t+' ADD COLUMN currency_scale smallint'));
 assert.doesNotMatch(sql,/UPDATE\s+\w+\s+SET|currency_scale smallint DEFAULT/i);
});
