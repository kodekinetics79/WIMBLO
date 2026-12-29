import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createAccountingExport} from '../server/production/accountingExport.js';
import {installFundraisingRoutes} from '../server/production/fundraisingRoutes.js';
import {requireModule} from '../server/production/moduleService.js';
import {createFundraisingApi} from '../src/production/fundraisingApi.js';

const tenantId=randomUUID(),identityId=randomUUID(),batchId=randomUUID();
const never={withTransaction:async()=>assert.fail('the database must not be reached')};

test('only an owner or admin with the export capability reaches the data',async()=>{
  const asked=[];
  const service=createAccountingExport({tenantPool:never,moduleService:{authorize:async query=>{asked.push(query);return {allowed:false};}}});
  const input={tenantId,actorIdentityId:identityId,actorRole:'owner'};
  for(const method of ['status','createBatch','download']){
    await assert.rejects(service[method]({...input,actorRole:'staff'}),/owner or admin/i);
    await assert.rejects(service[method](input),/unavailable/i);
  }
  assert.ok(asked.every(query=>query.action==='export'));
});

async function call(path,{method='GET',body,role='admin',state='enabled'}={}){
  const calls=[],record=name=>async input=>{calls.push([name,input]);return {name};};
  const app=express();
  app.locals.moduleService={authorize:async({action})=>({allowed:state==='enabled'||(state==='suspended'&&['read','export'].includes(action))})};
  app.use(express.json());
  const session=(req,res,next)=>{req.productionSession={tenantId,identityId,identity:{displayName:'Pat Bookkeeper'},membership:{role}};next();};
  const pass=(req,res,next)=>next();
  installFundraisingRoutes(app,{fundraisingService:{accountingExportStatus:record('status'),createAccountingExport:record('create'),downloadAccountingExport:record('download')},
    requireTenantSession:session,requireCsrf:pass,requireRecentAuthentication:pass,requireModule});
  app.use((error,req,res,next)=>res.headersSent?next(error):res.status(error.status||500).json({}));
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    const response=await fetch(`http://127.0.0.1:${server.address().port}/api/fundraising${path}`,{method,headers:{'Content-Type':'application/json'},body:body&&JSON.stringify(body)});
    return {status:response.status,calls,headers:response.headers};
  }finally{await new Promise(resolve=>server.close(resolve));}
}

test('the routes take the tenant, actor and name from the session and validate the rest',async()=>{
  const status=await call('/accounting-export?fromDate=none');
  assert.equal(status.status,200);assert.equal(status.calls[0][1].fromDate,null);assert.equal(status.calls[0][1].tenantId,tenantId);
  assert.equal((await call('/accounting-export')).calls[0][1].fromDate,undefined);
  const created=await call('/accounting-export',{method:'POST',body:{cashAccountCode:'1000',fromDate:'2026-01-01'}});
  assert.equal(created.status,201);assert.equal(created.calls[0][1].actorName,'Pat Bookkeeper');assert.equal(created.calls[0][1].actorIdentityId,identityId);
  const again=await call(`/accounting-export/${batchId}/download`,{method:'POST'});
  assert.equal(again.status,200);assert.equal(again.calls[0][1].batchId,batchId);
  for(const [path,options] of [['/accounting-export?fromDate=2026-13-01'],[`/accounting-export?tenantId=${randomUUID()}`],
    ['/accounting-export',{method:'POST',body:{}}],['/accounting-export',{method:'POST',body:{cashAccountCode:'1000',actorName:'Someone else'}}],
    ['/accounting-export/not-a-uuid/download',{method:'POST'}]]){
    const refused=await call(path,options);assert.equal(refused.status,400,path);assert.equal(refused.calls.length,0);
  }
  for(const role of ['staff','viewer'])assert.equal((await call('/accounting-export',{method:'POST',body:{cashAccountCode:'1000'},role})).status,403,role);
  assert.equal((await call('/accounting-export',{method:'POST',body:{cashAccountCode:'1000'},state:'suspended'})).status,201);
  assert.equal((await call('/accounting-export',{method:'POST',body:{cashAccountCode:'1000'},state:'disabled'})).status,403);
});

test('the client calls the three routes',async()=>{
  const seen=[],api=createFundraisingApi({request:async(path,options={})=>{seen.push([options.method??'GET',path,options.body]);return {accountingExport:{ok:true}};}});
  assert.deepEqual(await api.accountingExport({fromDate:'none'}),{ok:true});
  await api.createAccountingExport({cashAccountCode:'1000',fromDate:null});
  await api.downloadAccountingExport(batchId);
  assert.deepEqual(seen,[['GET','/fundraising/accounting-export?fromDate=none',undefined],['POST','/fundraising/accounting-export',{cashAccountCode:'1000',fromDate:null}],
    ['POST',`/fundraising/accounting-export/${batchId}/download`,undefined]]);
});

const root=new URL('../',import.meta.url);
function load(path){
  const result=buildSync({entryPoints:[fileURLToPath(new URL(path,root))],bundle:true,write:false,format:'cjs',platform:'node',external:['react'],loader:{'.css':'empty'},logLevel:'silent'});
  const module={exports:{}};
  new Function('require','module','exports',result.outputFiles[0].text)(()=>React,module,module.exports);
  return module.exports;
}
const screen=load('src/production/FundraisingAccountingExport.jsx');
const html=accountingExport=>renderToStaticMarkup(React.createElement(screen.default,{client:{request:async()=>({})},locale:'en-US',seed:accountingExport&&{accountingExport}}));
const status={currency:'USD',fromDate:'2026-01-01',cashAccountCode:'1000',pending:{gifts:2,entries:3,totalCents:12345},unmappedFunds:[],
  batches:[{batchId,batchNumber:1,createdAt:'2026-12-01T10:00:00.000Z',createdByName:'Ada <Lovelace>',giftCount:4,entryCount:4,totalCents:23545,currency:'USD'}]};

test('the screen says what is waiting, keeps the last choices and offers earlier files again',()=>{
  const markup=html(status);
  assert.match(markup,/<h2[^>]*>Accounting export<\/h2>/);assert.match(markup,/2 gifts in 3 entries, \$123\.45/);
  assert.match(markup,/value="1000"/);assert.match(markup,/value="2026-01-01"/);
  assert.match(markup,/<button type="submit" aria-disabled="false">Create export file<\/button>/);
  assert.match(markup,/Ada &lt;Lovelace&gt;/);assert.match(markup,/<td>Dec 1, 2026, 10:00 AM UTC<\/td>/);assert.match(markup,/\$235\.45/);assert.match(markup,/Download again<span class="sr-only"> batch 1<\/span>/);
});

test('missing account codes and an empty queue stop the export in words',()=>{
  const unmapped=html({...status,unmappedFunds:['Building']});
  assert.match(unmapped,/account code[^<]*Building/);assert.match(unmapped,/aria-disabled="true">Create export file/);
  const empty=html({...status,pending:{gifts:0,entries:0,totalCents:0},batches:[],currency:null});
  assert.match(empty,/Nothing new to export/);assert.match(empty,/aria-disabled="true">Create export file/);assert.match(empty,/No export files yet/);
  assert.match(html(),/role="status"/);
});
