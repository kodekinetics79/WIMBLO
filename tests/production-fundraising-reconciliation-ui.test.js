import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createFundraisingApi} from '../src/production/fundraisingApi.js';

const root=new URL('../',import.meta.url);
function load(path){
  const result=buildSync({entryPoints:[fileURLToPath(new URL(path,root))],bundle:true,write:false,format:'cjs',platform:'node',external:['react'],loader:{'.css':'empty'},logLevel:'silent'});
  const module={exports:{}};
  new Function('require','module','exports',result.outputFiles[0].text)(()=>React,module,module.exports);
  return module.exports;
}
const screen=load('src/production/FundraisingReconciliation.jsx');
const html=(Component,props)=>renderToStaticMarkup(React.createElement(Component,props));
const result={csv:'record_type,gift_id\r\ngift,1\r\n',filename:'reconciliation-calendar-2025.csv',manifest:{status:'matched',basis:'calendar',year:2025,month:null,
  period:{start:'2025-01-01',end:'2025-12-31'},currency:'USD',totals:{giftCount:3,postedCashCents:4567,individuallyReceiptedCents:1000,annuallyReceiptedCents:2000,unreceiptedCents:1567,inKindCents:5000,feeCents:70},
  exceptions:[],rowCount:3,csvSha256:'b'.repeat(64)}};

test('the panel asks for the period with labelled fields',()=>{
  const markup=html(screen.default,{client:{request:async()=>({})},today:'2026-02-01',locale:'en-US'});
  assert.match(markup,/<h2[^>]*>Reconciliation<\/h2>/);
  for(const [id,label] of [['fr-reconciliation-basis','Year type'],['fr-reconciliation-year','Year'],['fr-reconciliation-month','Month']])assert.match(markup,new RegExp(`<label for="${id}">${label}`));
  assert.match(markup,/>Whole year</);assert.match(markup,/>Prepare export</);
});

test('a result states match or exceptions in words, shows the totals and hash, and offers the file',()=>{
  const matched=html(screen.ReconciliationResult,{result,locale:'en-US'});
  assert.match(matched,/Matched\. No exceptions\./);assert.match(matched,/\$45\.67/);assert.match(matched,/b{64}/);
  assert.match(matched,/<button[^>]*>Download reconciliation-calendar-2025\.csv<\/button>/);
  assert.doesNotMatch(matched,/data:|record_type/,'the file is never written into the page');
  const exceptions=[{code:'receipt_on_unposted_gift',giftId:'00000000-0000-4000-8000-000000000001'},{code:'statement_out_of_date',statementId:'00000000-0000-4000-8000-000000000002'},{code:'totals_do_not_match'}];
  const open=html(screen.ReconciliationResult,{result:{...result,manifest:{...result.manifest,status:'exceptions',exceptions}},locale:'en-US'});
  assert.match(open,/3 exceptions found\./);assert.match(open,/A receipt is held on a gift that is not posted: gift 00000000-0000-4000-8000-000000000001/);
  assert.match(open,/A giving statement is out of date: statement 00000000-0000-4000-8000-000000000002/);assert.match(open,/The totals do not add up\./);
});

test('the export is requested with the period only',async()=>{
  const calls=[],api=createFundraisingApi({request:async(path,options={})=>{calls.push([options.method,path,options.body]);return result;}});
  assert.equal((await api.exportReconciliation({basis:'calendar',year:2025,month:3})).filename,result.filename);
  assert.equal(calls[0][0],'POST');assert.equal(calls[0][1],'/fundraising/reconciliation-export');
});

test('the file is handed over through a Blob URL that is revoked afterwards',async t=>{
  const made=[],revoked=[],clicked=[],removed=[];
  t.mock.method(URL,'createObjectURL',blob=>{made.push(blob);return 'blob:synthetic';});
  t.mock.method(URL,'revokeObjectURL',url=>revoked.push(url));
  t.mock.timers.enable({apis:['setTimeout']});
  const before=globalThis.document;
  globalThis.document={body:{append(){}},createElement:()=>{const anchor={click(){clicked.push([anchor.href,anchor.download]);},remove(){removed.push(anchor);}};return anchor;}};
  t.after(()=>{globalThis.document=before;});
  screen.saveCsv(result);
  assert.equal(await made[0].text(),result.csv);assert.equal(made[0].type,'text/csv;charset=utf-8');
  assert.deepEqual(clicked,[['blob:synthetic',result.filename]]);assert.equal(removed.length,1);
  assert.deepEqual(revoked,[]);
  t.mock.timers.tick(1000);
  assert.deepEqual(revoked,['blob:synthetic']);
});
