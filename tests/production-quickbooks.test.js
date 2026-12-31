import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {once} from 'node:events';
import {randomBytes,randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createQuickBooksClient,QuickBooksError} from '../server/production/quickbooks/quickbooksClient.js';
import {createQuickBooksSync,createTokenProtector,customerName,journalEntry} from '../server/production/quickbooks/quickbooksService.js';
import {installQuickBooksRoutes} from '../server/production/quickbooks/quickbooksRoutes.js';
import {requireModule} from '../server/production/moduleService.js';
import {createFundraisingApi} from '../src/production/fundraisingApi.js';
import {clearQuickBooksReturn,quickbooksReturn,takeQuickBooksReturn} from '../src/production/quickbooksReturn.js';
import {createFakeQuickBooks,FAKE_CLIENT} from './helpers/fake-quickbooks.mjs';

const tenantId=randomUUID(),identityId=randomUUID(),batchId=randomUUID();
const never={withTransaction:async()=>assert.fail('the database must not be reached')};
const signedIn=async()=>{
  const intuit=createFakeQuickBooks(),client=createQuickBooksClient({...FAKE_CLIENT,fetchImpl:intuit.fetch});
  const {code,realmId}=intuit.authorize(),tokens=await client.exchange({code,redirectUri:'https://crm.example.test/quickbooks/callback'});
  return {intuit,client,tokens,company:client.company({realmId,accessToken:tokens.accessToken})};
};

test('the client asks Intuit sandbox only and turns failures into plain words',async()=>{
  const seen=[];
  const client=createQuickBooksClient({clientId:'id',clientSecret:'secret',fetchImpl:async(url,options)=>{seen.push([String(url),options]);return new Response('{}',{status:200});}});
  const url=new URL(client.authorizeUrl({redirectUri:'https://crm.example.test/quickbooks/callback',state:'s'}));
  assert.equal(url.origin,'https://appcenter.intuit.com');assert.equal(url.searchParams.get('scope'),'com.intuit.quickbooks.accounting');
  assert.deepEqual(await client.company({realmId:'1',accessToken:'t'}).accounts(),[]);
  assert.ok(seen.every(([address])=>address.startsWith('https://sandbox-quickbooks.api.intuit.com/v3/company/1/')));
  assert.equal(seen[0][1].redirect,'error');

  const {intuit,company}=await signedIn();
  for(const [failure,kind,definitive,words] of [
    [{status:401},'auth',true,/Connect again/],[{status:429},'throttled',true,/slow down/],[{status:503},'server',false,/did not answer/],
    [{status:400,code:'6200',message:'Account period closed'},'rejected',true,/closed the books/],
    [{status:400,code:'9999',message:'Something odd'},'rejected',true,/did not accept this: Something odd/],
    [{network:true},'network',false,/did not answer/]]){
    intuit.fail(()=>true,failure);
    await assert.rejects(company.accounts(),error=>error instanceof QuickBooksError&&error.kind===kind&&error.definitive===definitive&&words.test(error.message),JSON.stringify(failure));
  }
});

test('a used or forgotten refresh token asks for a new connection',async()=>{
  const {client,tokens}=await signedIn();
  const next=await client.refresh(tokens.refreshToken);
  assert.notEqual(next.refreshToken,tokens.refreshToken);
  await assert.rejects(client.refresh(tokens.refreshToken),error=>error.kind==='grant'&&/Connect again/.test(error.message));
});

test('tokens are encrypted and bound to the organization and company',()=>{
  const protector=createTokenProtector(randomBytes(32)),sealed=protector.seal({refresh:'very-secret-refresh'},tenantId,'123');
  assert.ok(!sealed.includes('very-secret-refresh'));assert.deepEqual(protector.open(sealed,tenantId,'123'),{refresh:'very-secret-refresh'});
  for(const open of [()=>protector.open(sealed,randomUUID(),'123'),()=>protector.open(sealed,tenantId,'124'),
    ()=>createTokenProtector(randomBytes(32)).open(sealed,tenantId,'123'),()=>protector.open('v2.a.b.c',tenantId,'123')])assert.throws(open);
  // Node 24 accepts a shortened GCM tag unless the expected length is stated.
  const parts=sealed.split('.');parts[2]=Buffer.from(parts[2],'base64').subarray(0,4).toString('base64');
  assert.throws(()=>protector.open(parts.join('.'),tenantId,'123'));
});

test('an entry is a balanced journal and a reversal swaps the sides',()=>{
  const job={batch_number:3,entry_number:2,batch_id:batchId,entry_type:'gift',fund:'General',amount_cents:'12345',entry_date:'2026-02-01',external_ref:null,gift_id:'g',deposit_account_id:'35',fund_account_id:'79'};
  const sides=journal=>journal.Line.map(line=>[line.JournalEntryLineDetail.AccountRef.value,line.JournalEntryLineDetail.PostingType,line.Amount,line.JournalEntryLineDetail.Entity.EntityRef.value]);
  const gift=journalEntry(job,'7');
  assert.equal(gift.DocNumber,'W3-2');assert.equal(gift.TxnDate,'2026-02-01');assert.ok(gift.PrivateNote.startsWith(`Wimblo ${batchId}#2`));
  assert.deepEqual(sides(gift),[['35','Debit',123.45,'7'],['79','Credit',123.45,'7']]);
  assert.deepEqual(sides(journalEntry({...job,entry_type:'reversal',amount_cents:'-12345'},'7')),[['35','Credit',123.45,'7'],['79','Debit',123.45,'7']]);
  assert.equal(customerName('  A: B\tC\n'),'A- B C');assert.equal(customerName('x'.repeat(200)).length,100);assert.equal(customerName('\t'),'Donor');
});

test('only an owner or admin with the export capability reaches the connection',async()=>{
  const service=createQuickBooksSync({tenantPool:never,moduleService:{authorize:async()=>({allowed:false})},appOrigin:'https://crm.example.test'});
  const input={tenantId,actorIdentityId:identityId,actorRole:'owner'};
  for(const method of ['status','connect','complete','disconnect','accounts','saveMappings','sync','send','retry','markManual']){
    await assert.rejects(service[method]({...input,actorRole:'staff'}),/owner or admin/i,method);
    await assert.rejects(service[method](input),/unavailable/i,method);
  }
  const off=createQuickBooksSync({tenantPool:never,moduleService:{authorize:async()=>({allowed:true})},appOrigin:'https://crm.example.test'});
  await assert.rejects(off.connect(input),error=>/not set up/.test(error.detail.refusal));
});

async function call(path,{method='GET',body,role='admin',state='enabled'}={}){
  const calls=[],service=Object.fromEntries(['status','accounts','connect','complete','disconnect','saveMappings','sync','send','retry','markManual']
    .map(name=>[name,async input=>{calls.push([name,input]);return {name};}]));
  const app=express();
  app.locals.moduleService={authorize:async({action})=>({allowed:state==='enabled'||(state==='suspended'&&['read','export'].includes(action))})};
  app.use(express.json());
  const session=(req,res,next)=>{req.productionSession={tenantId,identityId,identity:{displayName:'Pat Bookkeeper'},membership:{role}};next();};
  const pass=(req,res,next)=>next();
  installQuickBooksRoutes(app,{service,requireTenantSession:session,requireCsrf:pass,requireRecentAuthentication:pass,requireModule});
  app.use((error,req,res,next)=>res.headersSent?next(error):res.status(error.status||500).json({}));
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    const response=await fetch(`http://127.0.0.1:${server.address().port}/api/fundraising/quickbooks${path}`,{method,headers:{'Content-Type':'application/json'},body:body&&JSON.stringify(body)});
    return {status:response.status,calls,headers:response.headers};
  }finally{await new Promise(resolve=>server.close(resolve));}
}
const complete={code:'c',state:'s',realmId:'123'};
const mappings={depositAccountId:'35',fromDate:null,fundAccounts:[{designationId:randomUUID(),accountId:null}]};

test('the routes take the tenant and actor from the session and validate the rest',async()=>{
  for(const [path,method,body,name] of [['','GET',undefined,'status'],['/accounts','GET',undefined,'accounts'],['/connect','POST',{},'connect'],
    ['/complete','POST',complete,'complete'],['/disconnect','POST',{},'disconnect'],['/mappings','PUT',mappings,'saveMappings'],
    ['/sync','POST',{previewHash:'a'.repeat(64)},'sync'],['/send','POST',{},'send'],['/retry','POST',{},'retry'],[`/entries/${batchId}/2/manual`,'POST',{},'markManual']]){
    const done=await call(path,{method,body});
    assert.equal(done.status,200,name);assert.equal(done.calls[0][0],name);assert.equal(done.calls[0][1].tenantId,tenantId);
    assert.equal(done.calls[0][1].actorIdentityId,identityId);assert.equal(done.headers.get('cache-control'),'no-store');
  }
  assert.equal((await call(`/entries/${batchId}/2/manual`,{method:'POST',body:{}})).calls[0][1].entryNumber,2);
  assert.equal((await call(`/entries/${batchId}/2/manual`,{method:'POST',body:{anyway:true}})).calls[0][1].anyway,true);
  for(const [path,method,body] of [[`?tenantId=${randomUUID()}`],['/connect','POST',{realmId:'1'}],['/complete','POST',{...complete,tenantId}],
    ['/complete','POST',{...complete,realmId:'1/2'}],['/mappings','PUT',{...mappings,depositAccountId:"35' or 1"}],['/mappings','PUT',{...mappings,fromDate:'2026-13-01'}],
    ['/sync','POST',{}],['/entries/not-a-uuid/1/manual','POST',{}],[`/entries/${batchId}/2/manual`,'POST',{anyway:'yes'}],[`/entries/${batchId}/2/manual`,'POST',{checked:true}],[`/entries/${batchId}/0/manual`,'POST',{}]]){
    const refused=await call(path,{method:method??'GET',body});assert.equal(refused.status,400,path);assert.equal(refused.calls.length,0);
  }
  for(const role of ['staff','viewer'])assert.equal((await call('/send',{method:'POST',body:{},role})).status,403,role);
  assert.equal((await call('/send',{method:'POST',body:{},state:'disabled'})).status,403);
});

test('the client calls the QuickBooks routes',async()=>{
  const seen=[],api=createFundraisingApi({request:async(path,options={})=>{seen.push([options.method??'GET',path,options.body]);return {quickbooks:{ok:true}};}});
  assert.deepEqual(await api.quickbooks(),{ok:true});await api.quickbooksAccounts();await api.quickbooksAction('send');
  await api.quickbooksMappings(mappings);await api.quickbooksManual(batchId,4);await api.quickbooksManual(batchId,4,{anyway:true});
  assert.deepEqual(seen,[['GET','/fundraising/quickbooks',undefined],['GET','/fundraising/quickbooks/accounts',undefined],['POST','/fundraising/quickbooks/send',{}],
    ['PUT','/fundraising/quickbooks/mappings',mappings],['POST',`/fundraising/quickbooks/entries/${batchId}/4/manual`,{}],['POST',`/fundraising/quickbooks/entries/${batchId}/4/manual`,{anyway:true}]]);
});

test('the answer from Intuit is taken out of the address at once',()=>{
  const replaced=[],scope=path=>({location:{pathname:path,search:'?code=abc&state=xyz&realmId=12'},history:{state:null,replaceState:(...args)=>replaced.push(args[2])}});
  takeQuickBooksReturn(scope('/'));assert.equal(quickbooksReturn(),null);assert.equal(replaced.length,0);
  takeQuickBooksReturn(scope('/quickbooks/callback'));
  assert.deepEqual(quickbooksReturn(),{code:'abc',state:'xyz',realmId:'12',error:null});assert.deepEqual(replaced,['/?view=fundraising']);
  clearQuickBooksReturn();assert.equal(quickbooksReturn(),null);
});

const root=new URL('../',import.meta.url);
function load(path){
  const result=buildSync({entryPoints:[fileURLToPath(new URL(path,root))],bundle:true,write:false,format:'cjs',platform:'node',external:['react'],loader:{'.css':'empty'},logLevel:'silent'});
  const module={exports:{}};
  new Function('require','module','exports',result.outputFiles[0].text)(()=>React,module,module.exports);
  return module.exports;
}
const screen=load('src/production/QuickBooksSync.jsx');
const html=(quickbooks,quickbooksAccounts)=>renderToStaticMarkup(React.createElement(screen.default,{client:{request:async()=>({})},locale:'en-US',timeZone:'UTC',seed:quickbooks&&{quickbooks,quickbooksAccounts}}));
const view={configured:true,currency:'USD',connection:{status:'connected',companyName:'Sandbox <Co>',homeCurrency:'USD'},fromDate:'2026-01-01',depositAccount:{id:'35',name:'Checking'},
  funds:[{designationId:'d1',name:'General',accountId:'79'}],
  preview:{gifts:1,entries:1,totalCents:12345,unmappedFunds:[],hash:'a'.repeat(64),rows:[{date:'2026-02-01',type:'gift',donor:'Ada <Lovelace>',fund:'General',cents:12345}]},
  totals:{wimblo:23545,posted:11000,waiting:100,failed:200,manual:0,sentByFile:0,notSent:12245,difference:0},
  log:[{batchId,entryNumber:1,number:'W1-1',status:'failed',type:'gift',cents:200,donor:'Grace',fund:'General',error:'QuickBooks has closed the books for this date.',updatedAt:'2026-12-01T10:00:00.000Z'}]};

test('the screen shows the preview, totals and history with a way to retry',()=>{
  const markup=html(view);
  assert.match(markup,/Sandbox &lt;Co&gt;/);assert.match(markup,/1 entry, \$123\.45/);assert.match(markup,/Ada &lt;Lovelace&gt;/);
  assert.match(markup,/Send to QuickBooks<\/button>/);assert.match(markup,/Retry failed entries/);assert.match(markup,/closed the books/);
  assert.match(markup,/I entered it by hand<span class="sr-only"> for W1-1/);assert.match(markup,/Recorded in Wimblo<\/th><td class="fr-num">\$235\.45/);
  assert.match(markup,/>Disconnect<\/button>/);
});

test('missing accounts stop the send, and the account form offers suggestions',()=>{
  const markup=html({...view,preview:{...view.preview,unmappedFunds:['Building']}},{deposit:[{id:'35',name:'Checking',number:'1000'}],fund:[{id:'79',name:'Contributions'}],suggestions:{d1:'79'}});
  assert.match(markup,/Choose a QuickBooks account for: (<!-- -->)?Building/);assert.match(markup,/aria-disabled="true">Send to QuickBooks/);
  assert.match(markup,/Income account for General/);assert.match(markup,/<option value="35" selected="">1000 Checking/);
});

test('a server without QuickBooks and an organization without a connection say so',()=>{
  assert.match(html({...view,configured:false}),/not set up on this server/);
  const off=html({...view,connection:{status:'disconnected'},preview:null,totals:null,log:[]});
  assert.match(off,/Connect QuickBooks<\/button>/);assert.doesNotMatch(off,/Send to QuickBooks/);
  assert.match(html(),/role="status"/);
});

test('the export screen says when its file carries changes to gifts sent to QuickBooks',()=>{
  const exportScreen=load('src/production/FundraisingAccountingExport.jsx');
  const render=fromQuickBooks=>renderToStaticMarkup(React.createElement(exportScreen.default,{client:{request:async()=>({})},locale:'en-US',timeZone:'UTC',
    seed:{accountingExport:{currency:'USD',fromDate:null,cashAccountCode:'1000',pending:{gifts:1,entries:1,totalCents:100},heldForQuickBooks:0,fromQuickBooks,unmappedFunds:[],batches:[]}}}));
  assert.match(render(1),/changes to (<!-- -->)?1 gift(<!-- -->)? sent to QuickBooks, because QuickBooks is disconnected/);
  assert.doesNotMatch(render(0),/because QuickBooks is disconnected/);
});
