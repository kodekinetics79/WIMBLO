import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import express from 'express';
import {installPaymentOfflineRoutes} from '../server/production/paymentOfflineRoutes.js';
import {installPaymentStatusRoutes} from '../server/production/paymentStatusRoutes.js';
import {paymentStatusWords} from '../shared/paymentStatus.js';
import {createProductionApp} from '../server/production/app.js';
import {PERSISTENCE_CODES as C,persistenceFail} from '../server/persistence/contract.js';

const path='/api/payments/offline',payment=randomUUID(),source=randomUUID();
const record={requestId:randomUUID(),kind:'dues',sourceId:source,termVersion:1,duesVersion:1,amountMinor:4000,currency:'USD',
 currencyScale:2,method:'cheque',reference:'1042',receivedOn:'2026-12-20',confirmDuplicate:false};
const step={requestId:randomUUID(),expectedVersion:1,reason:'Entered by mistake'};
const commands=[
 [path,record,'record'],
 [`${path}/${payment}/correct`,{...step,amountMinor:1,method:'cash',reference:null,receivedOn:'2026-12-20',confirmDuplicate:false},'correct'],
 [`${path}/${payment}/return`,{...step,amountMinor:1,returnedOn:'2026-12-21'},'returnMoney'],
 [`${path}/${payment}/void`,step,'voidPayment']
];

async function setup(t){
 const app=express(),auth={identityId:randomUUID(),tenantId:randomUUID(),membership:{role:'owner'}},calls=[];
 const service=Object.fromEntries(['list','history','record','correct','returnMoney','voidPayment'].map(name=>[name,async input=>{calls.push({name,input});return {name};}]));
 const gate=name=>(req,res,next)=>{if(req.get('x-deny')===name)return res.sendStatus(403);req.productionSession=auth;next();};
 app.use(express.json());
 installPaymentOfflineRoutes(app,{service,requireModule:(code,action)=>gate(code+'.'+action),requireTenantSession:gate('session'),requireCsrf:gate('csrf'),requireRecentAuthentication:gate('recent')});
 app.use((error,req,res,next)=>res.sendStatus(error.status||500));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 const request=async(url,body,deny='')=>{
  const response=await fetch('http://127.0.0.1:'+server.address().port+url,{method:body?'POST':'GET',
   body:JSON.stringify(body),headers:{'content-type':'application/json','x-deny':deny}});
  await response.text();return response.status;
 };
 return {auth,calls,request};
}

test('offline payments require a signed-in administrator, a recent sign-in and CSRF on writes',async t=>{
 const {auth,calls,request}=await setup(t);
 const reads=[[`${path}?kind=dues&sourceId=${source}&termVersion=1&page=2`,undefined,'list'],[`${path}/${payment}`,undefined,'history']];
 for(const role of ['owner','admin','staff','viewer','helper']){
  auth.membership.role=role;
  const allowed=['owner','admin'].includes(role);
  for(const [url,body,name] of [...reads,...commands]){
   const count=calls.length;
   for(const gate of ['session','recent',...(body?['csrf','payments.write']:['payments.read'])])assert.equal(await request(url,body,gate),403);
   assert.equal(calls.length,count);
   assert.equal(await request(url,body),allowed?200:403,url);
   if(!allowed){assert.equal(calls.length,count);continue;}
   const call=calls.at(-1);
   assert.equal(call.name,name);assert.equal(call.input.auth,auth);
   if(body)assert.deepEqual(call.input.body,body);
   if(name!=='list'&&name!=='record')assert.equal(call.input.paymentId,payment);
   if(name==='list')assert.deepEqual([call.input.sourceId,call.input.termVersion,call.input.page],[source,1,2]);
  }
 }
});

test('bodies and queries are strict and amounts are whole positive numbers',async t=>{
 const {calls,request}=await setup(t);
 for(const [url,body] of commands){
  const amounts='amountMinor' in body?[{amountMinor:1.5},{amountMinor:-1},{amountMinor:0},{amountMinor:'1'},{amountMinor:9007199254740992}]:[];
  for(const bad of [...amounts,{partyId:randomUUID()},{card:'x'},{requestId:'no'}])assert.equal(await request(url,{...body,...bad}),400,url);
  assert.equal(await request(url+'?page=1',body),400);
 }
 for(const bad of [{method:'card'},{reference:null},{reference:'a\nb'},{reference:''},{reference:'x'.repeat(81)},{receivedOn:'2026-02-30'},
  {receivedOn:'1999-12-31'},{kind:'gift'},{termVersion:0},{currency:'usd'},{confirmDuplicate:'true'}])
  assert.equal(await request(path,{...record,...bad}),400,JSON.stringify(bad));
 for(const bad of [{reason:'no'},{reason:'a\u200bbc'},{expectedVersion:0}])assert.equal(await request(`${path}/${payment}/void`,{...step,...bad}),400);
 for(const url of [path,`${path}?kind=gift&sourceId=${source}&termVersion=1`,`${path}?kind=dues&sourceId=${source}`,
  `${path}?kind=dues&sourceId=${source}&termVersion=1&page=0`,`${path}?kind=dues&sourceId=${source}&termVersion=1&q=x`,
  `${path}/not-an-id`,`${path}/${payment}?page=x`])assert.equal(await request(url),400,url);
 assert.equal(calls.length,0);
});

test('the application sends the duplicate warning as PAYMENT_DUPLICATE, keeps driver text in and refuses rounded amounts',async t=>{
 const identityId=randomUUID(),tenantId=randomUUID();
 const session={identityId,tenantId,identity:{identityId,status:'active'},membership:{identityId,tenantId,role:'owner',status:'active',version:1}};
 let failure,saved=0;
 const app=createProductionApp({
  config:{processRole:'web',appOrigin:'https://crm.example.test',cookieName:'wimblo_session',mfaEncryptionKey:'11'.repeat(32),sessionSecret:'s'.repeat(40),
   network:{trustedProxyCidrs:['127.0.0.1/32']},limits:{dbPoolMax:4},publicMetadata:()=>({mode:'saas',processRole:'web'})},
  controlPool:{healthy:async()=>true},tenantPool:{healthy:async()=>true},
  services:{identityService:{},mfaService:{},
   sessionService:{cookieName:'wimblo_session',authenticate:async()=>session,verifyCsrf:()=>true,isRecent:()=>true},
   moduleService:{authorize:async()=>({allowed:true,state:'enabled'})},
   paymentOfflineService:{record:async()=>{saved++;return failure();}}}
 });
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 const send=async amount=>{
  const response=await fetch('http://127.0.0.1:'+server.address().port+path,{method:'POST',
   headers:{'X-Forwarded-Proto':'https',Origin:'https://crm.example.test','Content-Type':'application/json','X-CSRF-Token':'csrf',Cookie:'wimblo_session=valid'},
   body:JSON.stringify({...record,amountMinor:'AMOUNT'}).replace('"AMOUNT"',amount)});
  return [response.status,await response.json()];
 };
 failure=()=>persistenceFail(C.CONFLICT,'x',{paymentDuplicate:'Check that this is not the same payment.'});
 assert.deepEqual(await send('1'),[409,{error:'Check that this is not the same payment.',code:'PAYMENT_DUPLICATE'}]);
 failure=()=>persistenceFail(C.CONFLICT,'violates unique constraint "private"');
 const [status,body]=await send('1');
 assert.equal(status,409);assert.ok(!JSON.stringify(body).includes('private'));
 for(const raw of ['1.00000000000000001','-1','1e2'])assert.equal((await send(raw))[0],400,raw);
 assert.equal(saved,2);
});

test('a registration is named by its event and registration, in lowercase, and never mixed with a term',async t=>{
 const {auth,calls,request}=await setup(t),event=randomUUID(),registration=randomUUID(),{sourceId,termVersion,duesVersion,...shared}=record;
 const body={...shared,kind:'registration',eventId:event,registrationId:registration};
 assert.equal(await request(path,{...body,eventId:event.toUpperCase(),registrationId:registration.toUpperCase()}),200);
 assert.deepEqual(calls.at(-1).input.body,body);
 const query=`kind=registration&eventId=${event.toUpperCase()}&registrationId=${registration.toUpperCase()}`;
 assert.equal(await request(`${path}?${query}&page=3`),200);
 assert.deepEqual(calls.at(-1).input,{auth,kind:'registration',eventId:event,registrationId:registration,page:3});
 const before=calls.length;
 for(const bad of [{sourceId},{termVersion},{duesVersion},{eventId:'no'},{registrationId:undefined},{method:'transfer',reference:null},{amountMinor:0}])
  assert.equal(await request(path,{...body,...bad}),400,JSON.stringify(bad));
 assert.equal(await request(path,{...record,eventId:event}),400);
 for(const url of [`${path}?kind=registration&eventId=${event}`,`${path}?${query}&termVersion=1`,`${path}?kind=dues&eventId=${event}&registrationId=${registration}`])
  assert.equal(await request(url),400,url);
 assert.equal(calls.length,before);
});

test('registration payment status takes event and registration pairs, for four roles, with Events readable',async t=>{
 const app=express(),auth={identityId:randomUUID(),tenantId:randomUUID(),membership:{role:'owner'}},calls=[];
 const gate=name=>(req,res,next)=>{if(req.get('x-deny')===name)return res.sendStatus(403);req.productionSession=auth;next();};
 installPaymentStatusRoutes(app,{service:{read:async input=>{calls.push(input);return [];}},requireModule:(code,action)=>gate(code+'.'+action),requireTenantSession:gate('session')});
 app.use((error,req,res,next)=>res.sendStatus(error.status||500));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 const get=async(query,deny='')=>{const response=await fetch(`http://127.0.0.1:${server.address().port}/api/payment-status?${query}`,{headers:{'x-deny':deny}});await response.text();return response.status;};
 const event=randomUUID(),registration=randomUUID(),pair=`${event}:${registration}`;
 const many=count=>'kind=registration&ids='+Array.from({length:count},()=>`${randomUUID()}:${randomUUID()}`).join(',');
 assert.equal(await get(`kind=registration&ids=${pair.toUpperCase()}`),200);
 assert.deepEqual([calls.at(-1).kind,calls.at(-1).asked],['registration',[{id:event,part:registration}]]);
 assert.equal(await get(many(100)),200);assert.equal(calls.at(-1).asked.length,100);
 for(const bad of [many(101),`kind=registration&ids=${event}`,`kind=registration&ids=${event}:1`,`kind=registration&ids=${pair}:1`])
  assert.equal(await get(bad),400,bad.slice(0,80));
 assert.equal(await get(`kind=registration&ids=${pair}`,'events.read'),403);
 for(const role of ['admin','staff','viewer']){auth.membership.role=role;assert.equal(await get(`kind=registration&ids=${pair}`),200,role);}
 auth.membership.role='helper';assert.equal(await get(`kind=registration&ids=${pair}`),403);
 assert.deepEqual(['unpaid','part_paid','paid','refund_due','nothing_due','unavailable'].map(code=>paymentStatusWords('registration',code)),
  ['Not paid','Part paid','Paid','Holding more than is owed','Nothing owed','Payment status unavailable']);
});
