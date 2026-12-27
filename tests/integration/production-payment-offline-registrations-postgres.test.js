// Money received by hand for an event registration (migration 89). No second database is made.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createOfflinePaymentService} from '../../server/production/paymentOffline.js';
import {createPaymentStatusService} from '../../server/production/paymentStatus.js';
import {disabledPaymentProvider} from '../../server/production/providers/paymentProvider.js';
import {mergeFixture,funds} from './partyMergeFixture.js';
import {offlineWorkspace} from './paymentOfflineFixture.js';
import {ticketTools,member,today,reason} from './eventTicketFixture.js';

const refused=text=>error=>error.status===409&&error.detail?.refusal===text;
const warned=error=>error.status===409&&typeof error.detail?.paymentDuplicate==='string';
const missing=error=>error.status===404&&error.message==='The registration or payment was not found.';
const forbidden=error=>error.status===403;

// A workspace that has Events and Payments but no Membership.
async function ticketWorkspace(f){
 const w=await f.world({modules:['core','events','payments']}),tt=ticketTools(f,w);
 const offline=createOfflinePaymentService({...f.deps,provider:disabledPaymentProvider});
 const call=fn=>w.run(fn);
 const fields=(reg,extra)=>({requestId:randomUUID(),kind:'registration',eventId:reg.eventId,registrationId:reg.registrationId,amountMinor:5000,
  currency:'USD',currencyScale:2,method:'cash',reference:null,receivedOn:today,confirmDuplicate:true,...extra});
 const record=(reg,extra)=>call(auth=>offline.record({auth,body:fields(reg,extra)}));
 const correct=(paid,expectedVersion,extra)=>call(auth=>offline.correct({auth,paymentId:paid.paymentId,
  body:{requestId:randomUUID(),expectedVersion,amountMinor:5000,method:'cash',reference:null,receivedOn:today,reason,confirmDuplicate:true,...extra}}));
 const giveBack=(paid,expectedVersion,amountMinor)=>call(auth=>offline.returnMoney({auth,paymentId:paid.paymentId,
  body:{requestId:randomUUID(),expectedVersion,amountMinor,returnedOn:today,reason}}));
 const voided=(paid,expectedVersion)=>call(auth=>offline.voidPayment({auth,paymentId:paid.paymentId,body:{requestId:randomUUID(),expectedVersion,reason}}));
 const list=reg=>call(auth=>offline.list({auth,kind:'registration',eventId:reg.eventId,registrationId:reg.registrationId}));
 const history=paid=>call(auth=>offline.history({auth,paymentId:paid.paymentId}));
 const status=reg=>tt.statuses([reg]).then(rows=>rows[0]);
 const booking=async(tickets)=>tt.register(await tt.event(tickets));
 return {...w,tt,offline,call,fields,record,correct,giveBack,voided,list,history,status,booking};
}

test('hand-recorded payments for event registrations in PostgreSQL',async t=>{
 const f=await mergeFixture(t),w=await ticketWorkspace(f),other=await ticketWorkspace(f),dues=await offlineWorkspace(f);

 await t.test('records, corrects, returns and voids a payment for a registration',async()=>{
  const reg=await w.booking();
  const empty=await w.list(reg);
  assert.deepEqual(empty,{kind:'registration',eventId:reg.eventId,registrationId:reg.registrationId,registrationStatus:'confirmed',today,
   status:'unpaid',dueMinor:5000,heldMinor:0,heldOther:[],currency:'USD',currencyScale:2,canRecord:true,payments:[],page:1,hasMore:false});
  const body=w.fields(reg,{amountMinor:2000,method:'cheque',reference:'1042'});
  const paid=await w.call(auth=>w.offline.record({auth,body}));
  assert.deepEqual([paid.version,paid.status,paid.replayed],[1,'received',false]);
  assert.equal((await w.call(auth=>w.offline.record({auth,body}))).replayed,true);
  assert.equal(await w.status(reg),'part_paid');
  await w.correct(paid,1,{amountMinor:5000,method:'cheque',reference:'1043'});
  assert.equal(await w.status(reg),'paid');
  assert.equal((await w.list(reg)).canRecord,false);
  await w.giveBack(paid,2,1000);
  assert.equal((await w.list(reg)).heldMinor,4000);
  assert.equal((await w.voided(paid,3)).status,'void');
  assert.equal(await w.status(reg),'unpaid');
  const {events}=await w.history(paid);
  assert.deepEqual(events.map(e=>[e.version,e.action,e.kind,e.eventId,e.registrationId,e.amountMinor,e.returnedMinor]),
   [[4,'void'],[3,'return'],[2,'correct'],[1,'record']].map(([version,action],i)=>
    [version,action,'registration',reg.eventId,reg.registrationId,[5000,5000,5000,2000][i],[1000,1000,0,0][i]]));
  for(const gone of ['sourceId','termVersion','duesVersion'])assert.ok(!(gone in events[0]),gone);
  const {rows}=await f.owner.withTransaction(w.tenantId,db=>db.query(
   "SELECT action,details FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND target_id=$2 ORDER BY audit_id",[w.tenantId,paid.paymentId]));
  assert.deepEqual(rows.map(r=>r.action),['recorded','corrected','returned','voided'].map(past=>`payments.offline_${past}`));
  assert.deepEqual(rows[0].details,{version:1,kind:'registration',eventId:reg.eventId,registrationId:reg.registrationId,amountMinor:2000,currency:'USD',method:'cheque'});
 });

 await t.test('a workspace with Events but not Membership can use registration payments, and the reverse for dues',async()=>{
  const reg=await w.booking(),paid=await w.record(reg,{amountMinor:100});
  await w.history(paid);
  await assert.rejects(()=>w.call(auth=>w.offline.list({auth,sourceId:randomUUID(),termVersion:1})),forbidden);
  await assert.rejects(()=>w.call(auth=>w.offline.record({auth,body:{...dues.fields({id:randomUUID(),termVersion:1})}})),forbidden);
  await assert.rejects(()=>w.voided({paymentId:randomUUID()},1),missing);
  const item=await dues.owing(await dues.person('Member')),due=await dues.record(item,{amountMinor:100});
  await dues.history(due);
  await assert.rejects(()=>dues.call(auth=>dues.offline.list({auth,kind:'registration',eventId:randomUUID(),registrationId:randomUUID()})),forbidden);
  await assert.rejects(()=>dues.call(auth=>dues.offline.record({auth,body:w.fields({eventId:randomUUID(),registrationId:randomUUID()})})),forbidden);
  await assert.rejects(()=>dues.voided({paymentId:randomUUID()},1),error=>error.status===404&&error.message==='The membership term or payment was not found.');
 });

 await t.test('each registration refusal gives its sentence',async()=>{
  const nothing='Nothing is owed for this registration.';
  const free=await w.booking([w.tt.free]);
  await assert.rejects(()=>w.record(free,{amountMinor:1}),refused(nothing));
  const view=await w.list(free);
  assert.deepEqual([view.status,view.dueMinor,view.currency,view.canRecord],['nothing_due',0,null,false]);
  // One seat only, so the second booking is waitlisted.
  const full=await w.tt.event([w.tt.usd(5000)],{capacity:1});
  await w.tt.register(full);
  await assert.rejects(async()=>w.record(await w.tt.register(full,{status:'waitlisted'})),refused(nothing));
  const ev=await w.tt.event();
  const gone=await w.tt.register(ev);await w.tt.cancel(gone);
  await assert.rejects(()=>w.record(gone),refused(nothing));
  assert.equal((await w.list(gone)).registrationStatus,'cancelled');
  const reg=await w.tt.register(ev);
  for(const wrong of [{currency:'EUR'},{currencyScale:3}])
   await assert.rejects(()=>w.record(reg,wrong),refused('The ticket price does not match. Refresh and check the amount.'));
  await assert.rejects(()=>w.record(reg,{amountMinor:5001}),refused('Only USD 50.00 is still owed for this registration.'));
  await w.record(reg,{amountMinor:2000});
  await assert.rejects(()=>w.record(reg,{amountMinor:3001}),refused('Only USD 30.00 is still owed for this registration.'));
  await w.record(reg,{amountMinor:3000});
  await assert.rejects(()=>w.record(reg,{amountMinor:1}),refused('This registration is already paid in full.'));
  const fresh=await w.tt.register(ev);
  await w.tt.moduleState('events','suspended');
  try{
   await assert.rejects(()=>w.record(fresh),refused('Events is paused. Turn it on to record a payment.'));
   assert.equal((await w.list(fresh)).canRecord,false);
  }finally{await w.tt.moduleState('events','enabled');}
  const foreign=await other.booking();
  for(const unknown of [foreign,{...fresh,registrationId:randomUUID()},{...fresh,eventId:foreign.eventId}]){
   await assert.rejects(()=>w.record(unknown),missing);
   await assert.rejects(()=>w.list(unknown),missing);
  }
  const theirs=await other.record(foreign);
  await assert.rejects(()=>w.history(theirs),missing);
 });

 await t.test('money can be returned or voided after cancellation and after the event closed',async()=>{
  const reg=await w.booking(),paid=await w.record(reg,{amountMinor:3000});
  await w.tt.cancel(reg);await w.tt.close(reg);
  assert.equal(await w.status(reg),'refund_due');
  await assert.rejects(()=>w.correct(paid,1,{amountMinor:3001}),refused('Nothing is owed for this registration.'));
  await w.correct(paid,1,{amountMinor:2000});
  await w.giveBack(paid,2,500);
  await w.voided(paid,3);
  assert.equal(await w.status(reg),'nothing_due');
 });

 await t.test('a check-in between opening and saving does not refuse the payment',async()=>{
  const reg=await w.booking();
  assert.equal((await w.list(reg)).canRecord,true);
  await w.tt.checkIn(reg);
  const paid=await w.record(reg,{amountMinor:1000});
  assert.equal((await w.correct(paid,1,{amountMinor:5000})).version,2);
  assert.equal(await w.status(reg),'paid');
 });

 await t.test('the same transfer reference on a second registration warns, and is saved after confirmation',async()=>{
  const ev=await w.tt.event(),first=await w.tt.register(ev),second=await w.tt.register(ev);
  const transfer={method:'transfer',reference:'GROUP-77',confirmDuplicate:false};
  await w.record(first,transfer);
  await assert.rejects(()=>w.record(second,transfer),warned);
  assert.equal((await w.list(second)).payments.length,0);
  await w.record(second,{...transfer,confirmDuplicate:true});
  assert.equal(await w.status(second),'paid');
  // The same amount on the same day for the same registration is also a likely double entry.
  const third=await w.tt.register(ev),cash={amountMinor:700,confirmDuplicate:false};
  await w.record(third,cash);
  await assert.rejects(()=>w.record(third,cash),warned);
 });

 await t.test('two payments at once cannot take more than is owed',async()=>{
  const reg=await w.booking();
  let release,entered;
  const gate=new Promise(resolve=>{release=resolve;}),ready=new Promise(resolve=>{entered=resolve;});
  const holder=w.tx(async db=>{await db.query('/*tenant:write-gate*/ SELECT public.wimblo_crm_write_gate()');entered();await gate;});
  await ready;
  let both;
  try{
   both=Promise.allSettled([w.record(reg,{amountMinor:3000}),w.record(reg,{amountMinor:3000})]);
   // Two writers wait on the gate at the same time, so each is on its own connection.
   await f.waitBlocked(2);
  }finally{release();await holder;}
  const results=await both;
  assert.deepEqual(results.map(r=>r.status).sort(),['fulfilled','rejected']);
  assert.ok(refused('Only USD 20.00 is still owed for this registration.')(results.find(r=>r.status==='rejected').reason));
  assert.equal((await w.list(reg)).heldMinor,3000);
 });

 await t.test('after a merge, payments and credits stay on their registrations',async()=>{
  const [a,b]=[await w.person('Old record'),await w.person('Kept record')];
  const reg=await w.tt.register(await w.tt.event(),{partyId:a});
  await w.tt.credit(reg,1000);
  const paid=await w.record(reg,{amountMinor:1500,method:'cheque',reference:'M-1'});
  const {gift}=await funds(f,w);
  const given=await gift(b,900);
  await w.q("UPDATE fundraising_gifts SET external_ref='SURVIVOR-9' WHERE gift_id=$1",[given]);
  await w.merge(a,b);
  const view=await w.list(reg);
  assert.deepEqual([view.dueMinor,view.heldMinor,view.status,view.payments[0].paymentId],[4000,1500,'part_paid',paid.paymentId]);
  // The booking still names the earlier record; its gifts are looked up across the whole merged person.
  await assert.rejects(()=>w.record(reg,{amountMinor:100,method:'transfer',reference:'survivor-9',confirmDuplicate:false}),
   error=>warned(error)&&/A gift from this person already has reference/.test(error.detail.paymentDuplicate));
  await w.record(reg,{amountMinor:2500});
  assert.equal(await w.status(reg),'paid');
  assert.equal((await w.q('SELECT count(*)::int AS n FROM event_registration_credits WHERE registration_id=$1',[reg.registrationId]))[0].n,1);
 });

 await t.test('a paid double booking: cancel, void, record on the other booking, then merge',async()=>{
  const [a,b]=[await w.person('Booked twice'),await w.person('Booked once')];
  const ev=await w.tt.event(),extra=await w.tt.register(ev,{partyId:a}),kept=await w.tt.register(ev,{partyId:b});
  const paid=await w.record(extra,{method:'transfer',reference:'D-1'});
  assert.deepEqual(await w.blockers(a,b),['EVENT_REGISTRATION_CONFLICT']);
  await w.tt.cancel(extra);
  await w.voided(paid,1);
  await w.record(kept,{method:'transfer',reference:'D-1',confirmDuplicate:false});
  await w.merge(a,b);
  assert.deepEqual([await w.status(extra),await w.status(kept)],['nothing_due','paid']);
 });

 await t.test('status codes for registrations: four roles may ask, a helper may not',async()=>{
  const reg=await w.booking(),service=createPaymentStatusService({tenantPool:f.tenantPool,auditService:f.auditService});
  const ask=auth=>service.read({auth,kind:'registration',asked:[{id:reg.eventId,part:reg.registrationId}]});
  for(const role of ['owner','admin','staff','viewer']){
   const auth=role==='owner'?w.context():w.context(await member(f,w,role),role);
   assert.deepEqual(await w.run(ask,auth),[{id:reg.eventId,part:reg.registrationId,status:'unpaid'}],role);
  }
  await assert.rejects(()=>w.run(ask,w.helperAuth),forbidden);
 });

 await t.test('dues requests, responses and sentences are unchanged',async()=>{
  const item=await dues.owing(await dues.person('Unchanged'));
  const paid=await dues.record(item,{amountMinor:2000});
  await assert.rejects(()=>dues.record(item,{amountMinor:3001}),refused('Only USD 30.00 is still owed for this term.'));
  const view=await dues.list(item);
  assert.deepEqual(Object.keys(view),['kind','sourceId','termVersion','today','status','dueMinor','heldMinor','heldOther','currency','currencyScale',
   'duesVersion','canRecord','payments','page','hasMore']);
  assert.deepEqual(Object.keys(view.payments[0]),['paymentId','version','status','amountMinor','returnedMinor','currency','currencyScale','method',
   'reference','receivedOn','returnedOn','recordedAt','changedAt']);
  const {events:[event]}=await dues.history(paid);
  assert.deepEqual(Object.keys(event),['version','status','amountMinor','returnedMinor','currency','currencyScale','method','reference','receivedOn',
   'returnedOn','action','kind','sourceId','termVersion','duesVersion','reason','actorIdentityId','at']);
  await dues.record(item,{amountMinor:3000});
  await assert.rejects(()=>dues.record(item,{amountMinor:1}),refused('This term is already paid in full.'));
 });
});
