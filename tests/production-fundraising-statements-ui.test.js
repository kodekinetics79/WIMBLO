import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createFundraisingApi,fundraisingAccess} from '../src/production/fundraisingApi.js';
import {createSyntheticEvaluationClient,SYNTHETIC_BASELINE} from '../src/production/syntheticEvaluationClient.js';

const root=new URL('../',import.meta.url);
function load(path){
  const result=buildSync({entryPoints:[fileURLToPath(new URL(path,root))],bundle:true,write:false,format:'cjs',platform:'node',external:['react'],loader:{'.css':'empty'},logLevel:'silent'});
  const module={exports:{}};
  new Function('require','module','exports',result.outputFiles[0].text)(()=>React,module,module.exports);
  return module.exports;
}
const screen=load('src/production/FundraisingStatements.jsx');
const html=(Component,props)=>renderToStaticMarkup(React.createElement(Component,props));
const ID=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const snapshot={kind:'GivingStatement',title:'Giving statement',policy:{version:1,jurisdictionCode:'US',wording:'Approved statement words.',effectiveFrom:'2025-01-01',approvalReference:'BOARD-1'},
  includeReceiptedGifts:true,profile:{profileVersion:1,organizationName:'Synthetic Trust',address:'1 Example Road',taxIdentifier:'SYN-1',signatureLabel:'Treasurer',customFooter:null},
  recipient:{partyId:ID(1),displayName:'Riley Morgan',partyType:'person'},basis:'calendar',year:2025,fiscalStartMonth:1,period:{start:'2025-01-01',end:'2025-12-31',label:'2025'},currency:'USD',
  cashCents:4567,giftCount:2,lines:[
    {giftId:ID(11),giftDate:'2025-03-01',giftType:'cash',amountCents:4567,receiptNumber:'R-1',allocations:[{designationId:ID(20),name:'Education fund',amountCents:4567}]},
    {giftId:ID(12),giftDate:'2025-04-01',giftType:'in_kind',amountCents:null,receiptNumber:null,allocations:[{designationId:ID(20),name:'Education fund',amountCents:null}]}],
  excluded:{feePayments:1,receiptedGifts:0},semantics:'A summary of recorded gifts.',taxDeductibility:'Not determined'};
const statement={statementId:ID(50),partyId:ID(1),partyName:'Riley Morgan',basis:'calendar',year:2025,currency:'USD',status:'issued',cashCents:4567,giftCount:2,snapshotSha256:'a'.repeat(64),
  priorStatementId:null,issuedAt:'2026-01-10T10:00:00.000Z',voidedAt:null,voidReasonCode:null,voidNote:null,snapshot};
const access=role=>fundraisingAccess([{code:'core',state:'enabled',capabilities:['read','write','export']},{code:'fundraising',state:'enabled',capabilities:['read','write','export']}],role);
const client={request:async()=>({})};

test('a statement shows its frozen lines, leaves in-kind unvalued, says fees are left out and is never called a receipt',()=>{
  const markup=html(screen.StatementView,{snapshot,locale:'en-US'});
  assert.match(markup,/\$45\.67/);assert.match(markup,/In kind, no value/);assert.match(markup,/Fee payments are not listed: 1\./);
  assert.match(markup,/Approved statement words\./);assert.match(markup,/1 January to 31 December|2025-01-01 to 2025-12-31/);
  // Gift lines may quote a real receipt number; the statement itself never calls itself a receipt.
  assert.doesNotMatch(markup.replace(/<[^>]*>/g,' ').replace(/Receipt number/g,''),/receipt|deductib/i);
});

test('an out of date or voided statement says so in words',()=>{
  const stale=html(screen.StatementStatus,{statement,stale:true});
  assert.match(stale,/Out of date/);assert.match(stale,/gifts have changed/i);
  assert.match(html(screen.StatementStatus,{statement,stale:false}),/Issued/);
  assert.match(html(screen.StatementStatus,{statement:{...statement,status:'voided'},stale:false}),/Voided.*must not be used/);
});

test('owners, admins and staff get issue, void and replace controls; viewers do not',()=>{
  const detail=role=>html(screen.StatementDetail,{client,access:access(role),statementId:statement.statementId,seed:{statement,stale:true},onBack(){},onOpen(){}});
  assert.match(detail('owner'),/>Void statement</);assert.match(detail('admin'),/>Replace statement</);
  assert.match(detail('staff'),/>Void statement</);assert.doesNotMatch(detail('viewer'),/Void statement|Replace statement/);
});

test('the list shows issued statements and an empty state',()=>{
  const list=items=>html(screen.default,{client,access:access('viewer'),seed:{statements:items}});
  assert.match(list([statement]),/Riley Morgan/);assert.match(list([statement]),/>View statement</);
  assert.match(list([]),/No statements yet/);
});

test('the statement routes are called with their exact bodies and the sample client lists nothing',async()=>{
  const calls=[],api=createFundraisingApi({request:async(path,options={})=>{calls.push([options.method||'GET',path,options.body]);return {statement,stale:false,statements:[],nextCursor:null};}});
  await api.previewStatement({partyId:ID(1),basis:'fiscal',year:2025});
  await api.listStatements({status:'issued'});
  assert.equal((await api.getStatement(ID(50))).statement.statementId,ID(50));
  await api.issueStatement({requestId:ID(9),partyId:ID(1),basis:'calendar',year:2025,previewSha256:'a'.repeat(64)});
  await api.voidStatement(ID(50),{reasonCode:'other'});
  await api.reissueStatement(ID(50),{requestId:ID(8)});
  assert.deepEqual(calls.map(([method,path])=>`${method} ${path}`),['POST /fundraising/statements/preview','GET /fundraising/statements?status=issued',`GET /fundraising/statements/${ID(50)}`,
    'POST /fundraising/statements',`POST /fundraising/statements/${ID(50)}/void`,`POST /fundraising/statements/${ID(50)}/reissue`]);
  const sample=createFundraisingApi(createSyntheticEvaluationClient(SYNTHETIC_BASELINE));
  assert.deepEqual((await sample.listStatements({})).statements,[]);
});

const annualScreen=load('src/production/FundraisingAnnualReceipts.jsx');
const annualSnapshot={profile:snapshot.profile,recipient:snapshot.recipient,policy:snapshot.policy,currency:'USD',calendarYear:2025,totalCents:100,giftCount:1,gifts:[{giftId:ID(61),giftDate:'2025-02-01',amountCents:100}]};
const pdfScreen=load('src/production/FundraisingPdfDownload.jsx');

test('the PDF of an issued document is requested with a protected POST that reads bytes',async()=>{
  const calls=[],api=createFundraisingApi({request:async(path,options={})=>{calls.push([path,options.method,options.body,options.response]);return 'bytes';}});
  assert.equal(await api.downloadPdf('annual-receipts',ID(50)),'bytes');
  assert.deepEqual(calls,[[`/fundraising/annual-receipts/${ID(50)}/pdf`,'POST',undefined,'blob']]);
});

test('owners, admins and staff with export get Download PDF, including while suspended; viewers and sample data do not',()=>{
  const button=(allowed,extra={})=>html(pdfScreen.default,{client,access:allowed,collection:'receipts',documentId:ID(50),fileName:'receipt-R-1.pdf',...extra});
  for(const role of ['owner','admin','staff'])assert.match(button(access(role)),/>Download PDF</);
  assert.match(button({role:'staff',canExport:true,canWrite:false}),/>Download PDF</);
  assert.equal(button(access('viewer')),'');
  assert.equal(button({role:'owner',canExport:false}),'');
  assert.equal(button(access('owner'),{client:{...client,synthetic:true}}),'');
});

test('Download PDF appears only on an issued, current statement and an issued annual receipt',()=>{
  const detail=(record,stale)=>html(screen.StatementDetail,{client,access:access('staff'),statementId:record.statementId,seed:{statement:record,stale},onBack(){},onOpen(){}});
  assert.match(detail(statement,false),/>Download PDF</);
  assert.doesNotMatch(detail(statement,true),/Download PDF/);
  assert.doesNotMatch(detail({...statement,status:'voided'},false),/Download PDF/);
  const annual=status=>html(annualScreen.AnnualReceiptDetail,{client,access:access('staff'),annualReceiptId:ID(60),onBack(){},onOpen(){},
    seed:{annualReceiptId:ID(60),status,receiptNumber:'R-9',snapshot:annualSnapshot,events:[]}});
  assert.match(annual('issued'),/>Download PDF</);
  assert.doesNotMatch(annual('prepared'),/Download PDF/);
  assert.doesNotMatch(annual('voided'),/Download PDF/);
});
