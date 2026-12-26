import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createOfflinePaymentService} from '../server/production/paymentOffline.js';
import {disabledPaymentProvider} from '../server/production/providers/paymentProvider.js';

const tenantId=randomUUID(),identityId=randomUUID(),enrollmentId=randomUUID(),partyId=randomUUID(),eventId=randomUUID(),registrationId=randomUUID();
const auth={tenantId,identityId,tenant:{status:'active'},membership:{status:'active',role:'owner'}};

function world(){
 const state={today:'2026-12-26',at:'2026-12-26T10:00:00.000Z',events:[],requests:new Map(),audits:[],gifts:[],linked:false,
  term:true,due:{due_minor:'10000',currency:'USD',currency_scale:2,source_version:1},
  modules:{core:'enabled',payments:'enabled',membership:'enabled',fundraising:'enabled'}};
 const latest=()=>[...new Set(state.events.map(e=>e.payment_id))].map(id=>state.events.filter(e=>e.payment_id===id).at(-1));
 const rows=list=>({rows:list,rowCount:list.length});
 const db={async query(sql,args){
  const tag=sql.match(/\/\*([a-z]+:[a-z-]+)\*\//)?.[1];
  switch(tag){
   case 'payments:actor':return rows([{role:'owner',at:state.at}]);
   case 'payments:request':return rows(state.requests.has(args[1])?[state.requests.get(args[1])]:[]);
   case 'payments:remember':state.requests.set(args[1],{actor_identity_id:args[2],request_sha256:args[3],result:JSON.parse(args[4])});return {rowCount:1,rows:[]};
   case 'payments:source-in-use':return rows(state.linked?[{}]:[]);
   case 'offline:term':return rows(state.term&&args[1]===enrollmentId?[{party_id:partyId}]:[]);
   case 'offline:registration':return rows(args[2]===registrationId?[{party_id:partyId,status:'confirmed'}]:[]);
   case 'offline:today':return rows([{today:state.today}]);
   case 'offline:due':return rows(state.due?[state.due]:[]);
   case 'offline:status':return rows([{status:'unpaid'}]);
   case 'offline:current':return rows(latest().filter(e=>e.payment_id===args[1]));
   case 'offline:held':return rows(latest().filter(e=>e.status==='received'&&e.payment_id!==args[3]&&e.amount_minor>e.returned_minor));
   case 'offline:duplicate':{
    const [,self,method,reference,,,amount,received]=args,norm=v=>v?.replace(/\s/g,'').toLowerCase();
    const others=latest().filter(e=>e.status==='received'&&e.payment_id!==self);
    const hit=others.find(e=>reference&&e.method===method&&norm(e.reference)===norm(reference))??
     others.find(e=>e.amount_minor===amount&&e.received_on===received);
    return rows(hit?[hit]:[]);
   }
   case 'offline:duplicate-gift':return rows(state.gifts.includes(args[2])?[{}]:[]);
   case 'offline:insert':{
    const keys=['tenant_id','payment_id','version','action','status','kind','enrollment_id','term_version','dues_version','amount_minor',
     'returned_minor','currency','currency_scale','method','reference','received_on','returned_on','reason','actor_identity_id','request_id','at',
     'event_id','registration_id'];
    state.events.push(Object.fromEntries(keys.map((key,i)=>[key,args[i]])));return {rowCount:1,rows:[]};
   }
   default:return rows([]);
  }
 }};
 const moduleService={async authorize({code,action}){
  const s=state.modules[code];
  return {allowed:s==='enabled'||action==='read'&&(s==='suspended'||s==='retiring')};
 }};
 const tenantPool={async withTransaction(_tenant,work){
  const before=[state.events.length,state.requests.size];
  try{return await work(db);}catch(error){
   state.events.length=before[0];for(const key of [...state.requests.keys()].slice(before[1]))state.requests.delete(key);throw error;
  }
 }};
 const auditService={async assertActor(){},async recordInTransaction(_db,entry){state.audits.push(entry);}};
 const service=createOfflinePaymentService({tenantPool,moduleService,auditService,provider:disabledPaymentProvider});
 const body=extra=>({requestId:randomUUID(),kind:'dues',sourceId:enrollmentId,termVersion:1,duesVersion:1,amountMinor:4000,currency:'USD',
  currencyScale:2,method:'cheque',reference:'1042',receivedOn:'2026-12-20',confirmDuplicate:false,...extra});
 const record=extra=>service.record({auth,body:body(extra)});
 const correct=(paymentId,extra)=>service.correct({auth,paymentId,body:{requestId:randomUUID(),expectedVersion:1,amountMinor:4000,
  method:'cheque',reference:'1042',receivedOn:'2026-12-20',reason:'Typing mistake',confirmDuplicate:false,...extra}});
 const giveBack=(paymentId,extra)=>service.returnMoney({auth,paymentId,body:{requestId:randomUUID(),expectedVersion:1,amountMinor:1000,
  returnedOn:'2026-12-21',reason:'Overpaid before',...extra}});
 const cancel=(paymentId,extra)=>service.voidPayment({auth,paymentId,body:{requestId:randomUUID(),expectedVersion:1,reason:'Entered twice',...extra}});
 return {state,service,body,record,correct,giveBack,cancel};
}
const refused=(promise,message)=>assert.rejects(promise,error=>{
 assert.equal(error.code,'PERSISTENCE_CONFLICT');assert.equal(error.detail?.refusal,message);return true;
});

test('a payment is recorded with no provider, audited without reference or reason, and replayed once',async()=>{
 const w=world(),body=w.body();
 const first=await w.service.record({auth,body});
 assert.deepEqual([first.version,first.status,first.replayed,first.requestId],[1,'received',false,body.requestId]);
 assert.deepEqual(await w.service.record({auth,body}),{...first,replayed:true});
 assert.equal(w.state.events.length,1);
 await assert.rejects(w.service.record({auth,body:{...body,amountMinor:4001}}),/already used/);
 await w.giveBack(first.paymentId);
 await w.cancel(first.paymentId,{expectedVersion:2});
 assert.deepEqual(w.state.audits.map(a=>[a.action,a.targetType,a.targetId===first.paymentId]),[
  ['payments.offline_recorded','offline_payment',true],['payments.offline_returned','offline_payment',true],['payments.offline_voided','offline_payment',true]]);
 assert.deepEqual(w.state.audits[0].details,{version:1,kind:'dues',enrollmentId,termVersion:1,amountMinor:4000,currency:'USD',method:'cheque'});
 assert.equal(w.state.audits[1].details.returnedMinor,1000);
 for(const audit of w.state.audits)assert.ok(!JSON.stringify(audit.details).match(/1042|Overpaid|Entered/));
});

test('recording refuses with a sentence the person can act on',async()=>{
 const w=world();
 await refused(w.record({amountMinor:10001}),'Only USD 100.00 is still owed for this term.');
 await refused(w.record({receivedOn:'2026-12-27'}),'The received date cannot be after today.');
 await refused(w.record({duesVersion:2}),'The dues for this term changed. Refresh and check the amount.');
 w.state.linked=true;await refused(w.record(),'A provider payment is linked to this term. Unlink it in Payments first.');w.state.linked=false;
 w.state.modules.membership='suspended';await refused(w.record(),'Membership is paused. Turn it on to record a payment.');w.state.modules.membership='enabled';
 await w.record();
 await refused(w.record({amountMinor:6001,reference:'2'}),'Only USD 60.00 is still owed for this term.');
 await w.record({amountMinor:6000,reference:'2'});
 await refused(w.record({amountMinor:1,reference:'3'}),'This term is already paid in full.');
 w.state.due={due_minor:'10000',currency:'EUR',currency_scale:2,source_version:3};
 await refused(w.record({currency:'EUR',duesVersion:3,reference:'4'}),'Earlier payments for this term are in USD. Before recording EUR, record that money as returned, or void it if it was entered by mistake.');
 w.state.due={due_minor:'0',currency:'USD',currency_scale:2,source_version:4};
 await refused(w.record({reference:'5'}),'Nothing is owed for this term.');
 w.state.due=null;await refused(w.record({reference:'6'}),'Nothing is owed for this term.');
 w.state.term=false;await assert.rejects(w.record(),error=>error.code==='PERSISTENCE_NOT_FOUND');
 assert.equal(w.state.events.length,2);assert.equal(w.state.audits.length,2);
});

test('a likely double entry warns, saves nothing and is accepted when confirmed with a new request ID',async()=>{
 const w=world(),duplicate=(promise,message)=>assert.rejects(promise,error=>{
  assert.equal(error.code,'PERSISTENCE_CONFLICT');assert.equal(error.detail?.paymentDuplicate,message);return true;});
 await w.record();
 await duplicate(w.record({reference:' 10 42 ',amountMinor:100}),'A cheque with reference 1042 was already recorded on 2026-12-20 for USD 40.00. Check that this is not the same payment.');
 await duplicate(w.record({method:'cash',reference:null}),'A cheque with reference 1042 was already recorded on 2026-12-20 for USD 40.00. Check that this is not the same payment.');
 w.state.gifts.push('77');
 await duplicate(w.record({reference:'77',amountMinor:100}),'A gift from this person already has reference 77. Check that this money was not entered as a gift.');
 w.state.modules.fundraising='disabled';
 await w.record({reference:'77',amountMinor:100});
 assert.equal(w.state.events.length,2);
 await w.record({confirmDuplicate:true,amountMinor:100});
 assert.equal(w.state.events.length,3);
 const cash=world();await cash.record({method:'cash',reference:null});
 await duplicate(cash.record({method:'cash',reference:null}),'A cash payment was already recorded on 2026-12-20 for USD 40.00. Check that this is not the same payment.');
});

test('correct, return and void keep the history and refuse what would falsify it',async()=>{
 const w=world(),{paymentId}=await w.record();
 await refused(w.correct(paymentId),'Change at least one detail before saving.');
 await refused(w.correct(paymentId,{expectedVersion:2,amountMinor:1}),'This payment changed. Refresh and check it before continuing.');
 await refused(w.correct(paymentId,{amountMinor:10001}),'Only USD 100.00 is still owed for this term.');
 await refused(w.correct(paymentId,{receivedOn:'2026-12-27'}),'The received date cannot be after today.');
 // Dues lowered afterwards: the typo can still be fixed while the amount does not rise.
 w.state.due={due_minor:'0',currency:'USD',currency_scale:2,source_version:2};
 assert.equal((await w.correct(paymentId,{amountMinor:3000})).version,2);
 await refused(w.correct(paymentId,{expectedVersion:2,amountMinor:3001}),'Nothing is owed for this term.');
 w.state.modules.membership='suspended';
 await refused(w.giveBack(paymentId,{expectedVersion:2,amountMinor:3001}),'Only USD 30.00 of this payment is left to return.');
 for(const returnedOn of ['2026-12-19','2026-12-27'])await refused(w.giveBack(paymentId,{expectedVersion:2,returnedOn}),'The return date must be between the received date and today.');
 assert.equal((await w.giveBack(paymentId,{expectedVersion:2,returnedOn:'2026-12-22'})).version,3);
 await refused(w.giveBack(paymentId,{expectedVersion:3,returnedOn:'2026-12-21'}),'The return date must be between the received date and today.');
 await w.giveBack(paymentId,{expectedVersion:3,returnedOn:'2026-12-22',amountMinor:2000});
 await refused(w.correct(paymentId,{expectedVersion:4,amountMinor:1}),'Money was already returned from this payment. Void it and record it again.');
 assert.equal((await w.cancel(paymentId,{expectedVersion:4})).status,'void');
 await refused(w.cancel(paymentId,{expectedVersion:5}),'This payment was already voided.');
 await refused(w.giveBack(paymentId,{expectedVersion:5}),'This payment was already voided.');
 assert.deepEqual(w.state.events.map(e=>[e.version,e.action,e.status,e.amount_minor,e.returned_minor,e.returned_on]),[
  [1,'record','received',4000,0,null],[2,'correct','received',3000,0,null],[3,'return','received',3000,1000,'2026-12-22'],
  [4,'return','received',3000,3000,'2026-12-22'],[5,'void','void',3000,3000,'2026-12-22']]);
 await assert.rejects(w.cancel(randomUUID()),error=>error.code==='PERSISTENCE_NOT_FOUND');
});

test('module states and roles are checked before anything is written',async()=>{
 const w=world(),{paymentId}=await w.record();
 const denied=promise=>assert.rejects(promise,error=>error.code==='PERSISTENCE_TENANT_ISOLATION');
 w.state.modules.payments='suspended';await denied(w.cancel(paymentId));
 w.state.modules.payments='enabled';w.state.modules.membership='disabled';
 await denied(w.cancel(paymentId));await denied(w.record({reference:'9'}));
 await denied(w.service.list({auth,sourceId:enrollmentId,termVersion:1,page:1}));
 w.state.modules.membership='enabled';
 await denied(w.service.record({auth:{...auth,membership:{status:'active',role:'staff'}},body:w.body()}));
 assert.equal(w.state.events.length,1);
});

test('money held in another currency is listed apart from the assessed currency',async()=>{
 const w=world(),view=()=>w.service.list({auth,sourceId:enrollmentId,termVersion:1,page:1});
 await w.record();
 assert.deepEqual((await view()).heldOther,[]);
 w.state.events.push({...w.state.events[0],payment_id:randomUUID(),currency:'KWD',currency_scale:3,amount_minor:500,returned_minor:100});
 w.state.due={due_minor:'10000',currency:'EUR',currency_scale:2,source_version:3};
 const after=await view();
 assert.deepEqual([after.currency,after.heldMinor],['EUR',0]);
 assert.deepEqual(after.heldOther,[{currency:'KWD',currencyScale:3,heldMinor:400},{currency:'USD',currencyScale:2,heldMinor:4000}]);
});

test('a registration payment needs Events and not Membership, and its audit names the registration',async()=>{
 const w=world();
 delete w.state.modules.membership;w.state.modules.events='enabled';
 const {sourceId,termVersion,duesVersion,...shared}=w.body();
 const record=extra=>w.service.record({auth,body:{...shared,requestId:randomUUID(),kind:'registration',eventId,registrationId,...extra}});
 await refused(record({amountMinor:10001}),'Only USD 100.00 is still owed for this registration.');
 await refused(record({currency:'EUR'}),'The ticket price does not match. Refresh and check the amount.');
 const {paymentId}=await record();
 assert.deepEqual(w.state.audits[0].details,{version:1,kind:'registration',eventId,registrationId,amountMinor:4000,currency:'USD',method:'cheque'});
 await w.giveBack(paymentId);
 assert.deepEqual(w.state.events.map(e=>[e.version,e.event_id,e.registration_id,e.enrollment_id,e.term_version,e.dues_version]),
  [[1,eventId,registrationId,null,null,null],[2,eventId,registrationId,null,null,null]]);
 w.state.modules.events='suspended';
 await refused(record({reference:'9'}),'Events is paused. Turn it on to record a payment.');
 await w.cancel(paymentId,{expectedVersion:2});
 await assert.rejects(w.record(),error=>error.code==='PERSISTENCE_TENANT_ISOLATION');
});
