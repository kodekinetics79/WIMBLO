// Public event registration against real PostgreSQL: the public lookup, seats under concurrency, provider events without
// an actor, and staff adding a registrant to the event.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {createRegistrationRepository} from '../../server/production/registration/registrationRepository.js';
import {createGivingRepository} from '../../server/production/giving/givingRepository.js';
import {createEventsRepository} from '../../server/production/eventsRepository.js';
import {createEventsService} from '../../server/production/eventsService.js';
import {createRegistrationService} from '../../server/production/registration/registrationService.js';
import {MIGRATIONS} from '../../server/persistence/index.js';
import {PERSISTENCE_CODES as C} from '../../server/persistence/contract.js';
import {assertRowLevelSecurityEffective} from '../../server/persistence/roles.js';
import {mergeFixture,backup,restoresEqual,funds} from './partyMergeFixture.js';
import {ticketTools,member} from './eventTicketFixture.js';
import {ENGAGEMENT_DATASETS} from '../../server/production/reportDatasets/engagement.js';

const conflict={code:C.CONFLICT},missing={code:C.NOT_FOUND},isolated={code:C.ISOLATION};
const unique=prefix=>prefix+randomBytes(6).toString('hex');
const full=error=>error.code===C.CONFLICT&&error.detail?.constraint==='event_online_full';
const daily=error=>error.code===C.CONFLICT&&error.detail?.constraint==='event_online_daily_limit';
const stripeError=(type,more={})=>Object.assign(new Error('provider detail'),{type},more);
// Stands in for the Stripe connector: what it was asked for, and what it answers.
function provider(){
 const calls=[],state={ready:'finished',checkout:null,session:'open',expire:'expired',page:'open',paid:true,clock:0};
 const answer=value=>{if(value instanceof Error)throw value;return value;};
 return {calls,state,connector:{
  accountStatus:async input=>{calls.push(['account',input]);return answer(state.ready);},
  createRegistrationCheckout:async input=>{calls.push(['checkout',input]);answer(state.checkout);const sessionId='cs_test_'+input.onlineId.replaceAll('-','');return {sessionId,url:'https://checkout.stripe.com/c/pay/'+sessionId};},
  sessionState:async input=>{calls.push(['session',input]);return answer(state.session);},
  expireRegistrationSession:async input=>{calls.push(['expire',input]);return answer(state.expire);},
  openPage:async input=>{calls.push(['open-page',input]);return answer(state.page)==='open'?'https://checkout.stripe.com/c/pay/'+input.sessionId:null;},
  readRegistrationPayment:async input=>{calls.push(['payment',input]);return answer(state.paid)?{paid:true,reference:'ch_'+input.sessionId,paidAt:1798675200}:{paid:false,reference:null,paidAt:null};},
  readRegistrationCharge:async()=>({refundedMinor:0,disputed:false})
 }};
}

async function setup(t,{connector=null,upTo}={}){
 const f=await mergeFixture(t,{upTo}),repository=createRegistrationRepository(f.deps),giving=createGivingRepository(f.deps);
 // The service's clock can be moved on, past the rest it takes after the provider failed.
 let ahead=0;
 const service=createRegistrationService({repository,connector,appOrigin:'https://crm.example.test',now:()=>Date.now()+ahead});
 const events=createEventsService({repository:createEventsRepository(f.deps),connector,registrations:connector?service:null});
 const later=()=>{ahead+=120_000;};
 const admin=(sql,values=[])=>f.owner.withAdminSession(s=>s.query(sql,values)).then(result=>result.rows);
 const charity=async({connected=true}={})=>{
  const w=await f.world({modules:['core','events','payments']}),{tenantId}=w,account=unique('acct_');await funds(f,w);
  const tools=ticketTools(f,w);
  if(connected)await w.run(auth=>giving.connectAccount(auth,{account}));
  const change=async(action,body={},more={},auth)=>w.run(a=>events.mutate({auth:a,action,body:{requestId:randomUUID(),...body},...more}),auth);
  const open=eventId=>change('public-page',{status:'open'},{eventId});
  const detail=eventId=>w.run(auth=>events.get({auth,eventId}));
  const published=async(tickets,options)=>{
   const event=await tools.event(tickets,options);await open(event.eventId);
   const {slug}=(await detail(event.eventId)).publicPage;
   const reserve=(over={})=>repository.reserve({tenantId,slug,requestKey:randomUUID(),ticketTypeId:event.tickets[0].ticketTypeId,name:'Sam Lee',email:'sam@example.invalid',...over});
   return {...event,slug,reserve};
  };
  const started=async page=>{const made=await page.reserve(),sessionId=unique('cs_test_');await repository.recordSession({tenantId,onlineId:made.onlineId,sessionId});return {...made,sessionId};};
  const providerEvent=(objectId,over={})=>({eventId:unique('evt_'),type:'checkout.session.completed',account,objectId,...over});
  const record=(made,event,over={})=>repository.recordEvent({tenantId,onlineId:made.onlineId,event,body:JSON.stringify(event),outcome:'paid',reference:'ch_'+made.sessionId,paidAt:1798675200,refundedMinor:0,disputed:false,...over});
  const pay=made=>record(made,providerEvent(made.sessionId));
  // What the provider later says about the charge: how much went back, and whether it is disputed.
  const news=(made,refundedMinor,disputed=false,type='charge.refunded')=>record(made,providerEvent('ch_'+made.sessionId,{type}),{outcome:'review',reference:null,paidAt:null,refundedMinor,disputed});
  const row=async id=>(await admin('SELECT * FROM event_online_registrations WHERE online_id=$1',[id]))[0];
  // Time passes: only the owner can move a hold into the past, with the guard off.
  const expire=(id,at="now()-interval '1 second'")=>f.owner.withAdminSession(async s=>{
   await s.query("SELECT set_config('wimblo.tenant_id',$1,false)",[tenantId]);
   await s.query('ALTER TABLE event_online_registrations DISABLE TRIGGER event_online_guard');
   await s.query(`UPDATE event_online_registrations SET held_until=${at} WHERE online_id=$1`,[id]);
   await s.query('ALTER TABLE event_online_registrations ENABLE TRIGGER event_online_guard');
   await s.query("SELECT set_config('wimblo.tenant_id','',false)");
  });
  return {...w,account,tools,change,open,detail,published,started,providerEvent,record,pay,news,row,expire};
 };
 return {f,repository,events,service,charity,admin,later};
}

test('the page exists only while staff leave it open and it can be used',async t=>{
 const {f,repository,charity,admin}=await setup(t),a=await charity(),b=await charity({connected:false});
 const event=await a.tools.event([a.tools.usd(5000),{...a.tools.free,capacity:2}],{capacity:10});
 assert.equal((await a.detail(event.eventId)).publicPage,null);
 const staff=a.context(await member(f,a,'staff'),'staff');
 await assert.rejects(a.change('public-page',{status:'open'},{eventId:event.eventId},staff),isolated,'only an owner or administrator');
 await a.open(event.eventId);
 const {slug,status}=(await a.detail(event.eventId)).publicPage;
 assert.equal(status,'open');assert.match(slug,/^[a-z0-9-]{8,80}$/);
 const page=await repository.publicPage(slug);
 assert.deepEqual([page.tenantId,page.eventId,page.name],[a.tenantId,event.eventId,'Gala']);
 assert.deepEqual(page.tickets.map(x=>[x.priceMinor,x.currency,x.available]),[[5000,'USD',10],[0,null,2]]);
 assert.equal(await repository.publicPage('no-such-page'),null);
 const off=async(sql,undo)=>{await admin(sql,[a.tenantId]);assert.equal(await repository.publicPage(slug),null,sql);
  await assert.rejects(repository.reserve({tenantId:a.tenantId,slug,requestKey:randomUUID(),ticketTypeId:event.tickets[0].ticketTypeId,name:'A',email:'a@b.co'}),missing,sql);
  await admin(undo,[a.tenantId]);};
 await off("UPDATE tenants SET status='suspended' WHERE tenant_id=$1","UPDATE tenants SET status='active' WHERE tenant_id=$1");
 const module=(key,state)=>`UPDATE wimblo_platform.tenant_modules SET state='${state}' WHERE tenant_id=$1 AND module_key='${key}'`;
 for(const key of ['core','events'])await off(module(key,'suspended'),module(key,'enabled'));
 // Without Payments only free tickets are offered.
 await admin(module('payments','suspended'),[a.tenantId]);
 assert.deepEqual((await repository.publicPage(slug)).tickets.map(x=>x.priceMinor),[0]);
 await admin(module('payments','enabled'),[a.tenantId]);
 await a.change('public-page',{status:'closed'},{eventId:event.eventId});
 assert.equal(await repository.publicPage(slug),null);
 await a.open(event.eventId);
 assert.equal((await a.detail(event.eventId)).publicPage.slug,slug,'the address stays');
 // Priced tickets need a payment account before the page opens.
 const priced=await b.tools.event([b.tools.usd(5000)]);
 await assert.rejects(b.open(priced.eventId),conflict);
 await assert.rejects(b.change('public-page',{status:'open'},{eventId:event.eventId}),missing,'another tenant');
});

test('the price is the server\'s, a repeated request holds one seat, and a free ticket is confirmed at once',async t=>{
 const {charity,admin}=await setup(t),a=await charity();
 const page=await a.published([a.tools.usd(5000),a.tools.free],{capacity:5});
 const requestKey=randomUUID(),first=await page.reserve({requestKey});
 assert.deepEqual([first.status,first.amountMinor,first.currency,first.account,first.replayed],['held',5000,'USD',a.account,false]);
 assert.deepEqual(await page.reserve({requestKey}),{...first,replayed:true});
 await assert.rejects(page.reserve({requestKey,email:'other@example.invalid'}),conflict,'the key belongs to one request');
 const saved=await a.row(first.onlineId);
 assert.equal(saved.held_until-saved.created_at,45*60*1000);
 assert.equal((await page.reserve({ticketTypeId:page.tickets[1].ticketTypeId})).status,'confirmed');
 await assert.rejects(page.reserve({ticketTypeId:randomUUID()}),missing);
 assert.deepEqual(await admin('SELECT count(*)::int n FROM event_online_registrations WHERE tenant_id=$1',[a.tenantId]),[{n:2}]);
 assert.deepEqual(await admin('SELECT count(*)::int n FROM parties WHERE tenant_id=$1',[a.tenantId]),[{n:0}],'the public makes no record of a person');
 // Skipping the repository changes nothing: the database keeps the price, the hold and the status.
 const insert=over=>{const row={tenant_id:a.tenantId,online_id:randomUUID(),event_id:page.eventId,ticket_type_id:page.tickets[0].ticketTypeId,name:'Sam',email:'sam@example.invalid',
  amount_minor:5000,currency:'USD',currency_scale:2,status:'held',request_key:randomUUID(),provider:'stripe',provider_account_id:a.account,...over};
  const names=Object.keys(row);return a.q(`INSERT INTO event_online_registrations(${names},held_until) VALUES(${names.map((_,i)=>`$${i+1}`)},now()+interval '45 minutes')`,Object.values(row));};
 for(const over of [{amount_minor:1},{status:'confirmed'},{amount_minor:0,currency:null,currency_scale:null,status:'confirmed',provider:null,provider_account_id:null}])
  await assert.rejects(insert(over),conflict,JSON.stringify(over));
 for(const sql of ["UPDATE event_online_registrations SET status='confirmed' WHERE status='held'",'UPDATE event_online_registrations SET amount_minor=1','DELETE FROM event_online_registrations'])
  await assert.rejects(a.q(sql),sql);
});

test('seats are never oversold, by public requests, staff or both together',async t=>{
 const {charity,admin}=await setup(t),a=await charity();
 const page=await a.published([a.tools.free],{capacity:3});
 const people=[];for(let i=0;i<4;i++)people.push(await a.person('Guest '+i));
 const staff=people.map(partyId=>()=>a.change('register',{partyId,ticketTypeId:page.tickets[0].ticketTypeId},{eventId:page.eventId}));
 const results=await Promise.allSettled([...Array.from({length:6},()=>page.reserve()),...staff.map(go=>go())]);
 const [{seats}]=await admin(`SELECT (SELECT count(*) FROM event_online_registrations WHERE event_id=$1 AND status IN ('held','confirmed'))
  +(SELECT count(*) FROM event_registrations WHERE event_id=$1 AND status IN ('confirmed','checked_in'))::int AS seats`,[page.eventId]);
 assert.equal(Number(seats),3);
 for(const result of results.slice(0,6))if(result.status==='rejected')assert.ok(full(result.reason),result.reason.message);
 for(const result of results.slice(6))assert.equal(result.status,'fulfilled',result.reason?.message);
 const one=await a.published([{...a.tools.free,capacity:1}],{capacity:9});
 const together=await Promise.allSettled(Array.from({length:8},()=>one.reserve()));
 assert.equal(together.filter(r=>r.status==='fulfilled').length,1,'the ticket type has its own capacity');
});

// Two VIP places taken and four people waiting for one, in an event with room for ten.
async function fullVip(a){
 const page=await a.published([{...a.tools.free,capacity:2},{...a.tools.free,capacity:9}],{capacity:10}),[vip,general]=page.tickets,made=[];
 for(let i=0;i<6;i++)made.push(await a.change('register',{partyId:await a.person('VIP '+i),ticketTypeId:vip.ticketTypeId},{eventId:page.eventId}));
 return {page,made,ask:()=>page.reserve({ticketTypeId:general.ticketTypeId})};
}
const available=async(repository,slug)=>(await repository.publicPage(slug)).tickets.map(x=>x.available);
const taken=async(admin,eventId)=>Number((await admin(`SELECT (SELECT count(*) FROM event_online_registrations WHERE event_id=$1 AND registration_id IS NULL AND status IN ('held','confirmed'))
  +(SELECT count(*) FROM event_registrations WHERE event_id=$1 AND status IN ('confirmed','checked_in')) AS seats`,[eventId]))[0].seats);

test('people waiting for a full ticket type do not use up the event for the others, and nothing is oversold',async t=>{
 const {charity,repository,admin}=await setup(t),a=await charity(),{page,made,ask}=await fullVip(a);
 assert.deepEqual(await available(repository,page.slug),[0,8]);
 const results=await Promise.allSettled(Array.from({length:12},ask));
 assert.equal(results.filter(r=>r.status==='fulfilled').length,8);
 for(const result of results)if(result.status==='rejected')assert.ok(full(result.reason),result.reason.message);
 assert.equal(await taken(admin,page.eventId),10);
 assert.deepEqual(await available(repository,page.slug),[0,0]);
 // A freed VIP place goes to the first person waiting, not to the public.
 await a.change('cancel',{reason:'Cannot come',expectedVersion:1},{eventId:page.eventId,registrationId:made[0].registrationId});
 assert.equal((await a.detail(page.eventId)).registrations.find(x=>x.registrationId===made[2].registrationId).status,'confirmed');
 assert.equal(await taken(admin,page.eventId),10);
 assert.deepEqual(await available(repository,page.slug),[0,0]);
 await assert.rejects(ask(),full);
});

test('a person waiting whose ticket type has room keeps the next place from the public',async t=>{
 const {charity,repository}=await setup(t),a=await charity();
 const page=await a.published([a.tools.usd(5000)],{capacity:1}),hold=await page.reserve();
 await a.change('register',{partyId:await a.person('Waiting'),ticketTypeId:page.tickets[0].ticketTypeId},{eventId:page.eventId});
 await a.expire(hold.onlineId);
 assert.deepEqual(await available(repository,page.slug),[0]);
 await assert.rejects(page.reserve(),full);
});

test('an upgrade from 103 frees the places and keeps who may run the public functions',async t=>{
 const {f,charity,repository,admin}=await setup(t,{upTo:103}),a=await charity(),{page,ask}=await fullVip(a);
 const guards=()=>admin(`SELECT proname,prosecdef,proconfig,proacl::text,pg_get_userbyid(proowner) AS owner FROM pg_proc
  WHERE proname IN ('wimblo_crm_event_page','wimblo_crm_event_online_guard') ORDER BY proname`);
 const before=await guards();
 assert.deepEqual(await available(repository,page.slug),[0,4]);
 assert.deepEqual((await f.migrate()).applied.map(entry=>entry.version),MIGRATIONS.slice(103).map(entry=>entry.version));
 assert.deepEqual(await guards(),before);
 assert.deepEqual(await available(repository,page.slug),[0,8]);
 assert.equal((await ask()).status,'confirmed');
});

test('an unpaid attempt holds a place only until it expires, and a late payment never oversells',async t=>{
 const {charity,repository}=await setup(t),a=await charity(),tenantId=a.tenantId;
 const page=await a.published([a.tools.usd(5000)],{capacity:1});
 // No payment page was ever stored, so nobody can pay: time alone frees the place.
 const lost=await page.reserve();
 await assert.rejects(page.reserve(),full);
 await a.expire(lost.onlineId);
 assert.equal((await repository.publicPage(page.slug)).tickets[0].available,1);
 const first=await a.started(page);
 assert.deepEqual((await repository.stale({tenantId,eventId:page.eventId})),[],'still running');
 await a.expire(first.onlineId);
 // There is a payment page: the buyer may have paid and the news be late.
 await assert.rejects(page.reserve(),full);
 assert.equal((await repository.publicPage(page.slug)).tickets[0].available,0);
 assert.deepEqual((await a.detail(page.eventId)).online.map(r=>r.onlineId),[first.onlineId],'staff can see and release it');
 assert.deepEqual(await repository.stale({tenantId,eventId:page.eventId}),[{onlineId:first.onlineId,sessionId:first.sessionId,account:a.account}]);
 assert.deepEqual(await a.pay(first),{status:'confirmed',replayed:false},'paid in time, heard late');
 // Once the provider says the page is closed, the place is free.
 const other=await a.published([a.tools.usd(5000)],{capacity:1}),gone=await a.started(other);
 assert.deepEqual(await repository.abandon({tenantId,onlineId:gone.onlineId}),{released:false},'a running payment page is never given up');
 await a.expire(gone.onlineId);
 assert.deepEqual(await repository.abandon({tenantId,onlineId:gone.onlineId}),{released:true});
 const next=await a.started(other);
 assert.deepEqual(await a.pay(gone),{status:'full',replayed:false},'money after release is kept for staff');
 assert.deepEqual(await a.pay(next),{status:'confirmed',replayed:false});
});

test('a page visit asks the provider about an overdue payment page before giving its place away',async t=>{
 const stripe=provider(),{charity,service,later}=await setup(t,{connector:stripe.connector}),a=await charity();
 const page=await a.published([a.tools.usd(5000)],{capacity:1}),made=await a.started(page);
 await a.expire(made.onlineId);
 for(const answer of ['open',stripeError('StripeConnectionError')]){
  stripe.state.session=answer;
  assert.equal((await service.publicPage(page.slug)).tickets[0].available,0);
  assert.equal((await a.row(made.onlineId)).status,'held');
 }
 assert.deepEqual(stripe.calls.at(-1),['session',{sessionId:made.sessionId,account:a.account}]);
 stripe.state.session='expired';later();
 assert.equal((await service.publicPage(page.slug)).tickets[0].available,1);
 assert.equal((await a.row(made.onlineId)).status,'released');
});

test('a payment page that could not be started frees its place only when none can exist',async t=>{
 const stripe=provider(),{charity,service}=await setup(t,{connector:stripe.connector}),a=await charity();
 const page=await a.published([a.tools.usd(5000)],{capacity:1});
 const body={requestKey:randomUUID(),ticketTypeId:page.tickets[0].ticketTypeId,name:'Sam Lee',email:'sam@example.invalid'};
 const rows=()=>a.q('SELECT online_id,status,session_id FROM event_online_registrations WHERE event_id=$1 ORDER BY created_at',[page.eventId]);
 // Stripe refused: there is no session.
 stripe.state.checkout=stripeError('StripeInvalidRequestError');
 await assert.rejects(service.checkout(page.slug,body),{code:C.INVALID});
 assert.deepEqual((await rows()).map(r=>r.status),['released']);
 // Not known: the hold stays and the same request key tries again.
 const again={...body,requestKey:randomUUID()};
 stripe.state.checkout=stripeError('StripeConnectionError');
 await assert.rejects(service.checkout(page.slug,again),{type:'StripeConnectionError'});
 assert.deepEqual((await rows()).map(r=>r.status),['released','held']);
 stripe.state.checkout=null;
 assert.match((await service.checkout(page.slug,again)).url,/^https:\/\/checkout\.stripe\.com\//);
 // Too close to the end of the hold for Stripe to accept it: nothing is sent, and the place is free again.
 const other=await a.published([a.tools.usd(5000)],{capacity:1}),late={...body,requestKey:randomUUID(),ticketTypeId:other.tickets[0].ticketTypeId};
 stripe.state.checkout=stripeError('StripeConnectionError');
 await assert.rejects(service.checkout(other.slug,late));
 const [held]=await a.q('SELECT online_id FROM event_online_registrations WHERE event_id=$1',[other.eventId]);
 await a.expire(held.online_id,"created_at+interval '39 minutes'");
 const sent=stripe.calls.length;
 await assert.rejects(service.checkout(other.slug,late),{code:C.INVALID});
 assert.equal(stripe.calls.length,sent);
 assert.equal((await a.row(held.online_id)).status,'released');
});

test('priced tickets open only when the payment account can take charges',async t=>{
 const stripe=provider(),{charity}=await setup(t,{connector:stripe.connector}),a=await charity();
 const priced=await a.tools.event([a.tools.usd(5000)]),free=await a.tools.event([a.tools.free]);
 for(const ready of ['unfinished','pending',new Error('no answer')]){
  stripe.state.ready=ready;
  await assert.rejects(a.open(priced.eventId),{code:ready instanceof Error?C.UNAVAILABLE:C.CONFLICT});
  assert.equal((await a.detail(priced.eventId)).publicPage,null);
 }
 const asked=stripe.calls.length;
 await a.open(free.eventId);
 assert.equal(stripe.calls.length,asked,'free tickets need no account');
 stripe.state.ready='finished';
 await a.open(priced.eventId);
 assert.deepEqual(stripe.calls.at(-1),['account',{account:a.account}]);
 assert.equal((await a.detail(priced.eventId)).publicPage.status,'open');
});

test('the daily limit counts only what is unpaid and still held or free, and staff can change it',async t=>{
 const {charity}=await setup(t),a=await charity();
 const big=await a.published([a.tools.free],{capacity:500}),small=await a.published([a.tools.usd(5000),a.tools.free],{capacity:9});
 assert.equal((await a.detail(big.eventId)).publicPage.dailyLimit,1000,'twice the capacity');
 assert.equal((await a.detail(small.eventId)).publicPage.dailyLimit,200,'at least 200');
 await a.change('public-page',{status:'open',dailyLimit:2},{eventId:small.eventId});
 assert.equal((await a.detail(small.eventId)).publicPage.dailyLimit,2);
 await a.change('public-page',{status:'open'},{eventId:small.eventId});
 assert.equal((await a.detail(small.eventId)).publicPage.dailyLimit,2,'kept unless changed');
 const one=await a.started(small),two=await a.started(small);
 await assert.rejects(small.reserve(),daily);
 // Paid sales never use it up.
 await a.pay(one);
 const three=await a.started(small);
 await assert.rejects(small.reserve(),daily);
 // Nor do released places, or holds that ran out.
 await a.change('release-online',{},{eventId:small.eventId,onlineId:two.onlineId});
 const four=await small.reserve();
 await assert.rejects(small.reserve(),daily);
 await a.expire(four.onlineId);
 assert.equal((await small.reserve()).status,'held');
 assert.ok(three.onlineId);
 for(const dailyLimit of [0,10001,1.5])await assert.rejects(a.change('public-page',{status:'open',dailyLimit},{eventId:small.eventId}),{code:C.INVALID});
});

test('a partial refund keeps the seat and the payment less the refund, and a dispute can be won back',async t=>{
 const {charity,repository}=await setup(t),a=await charity();
 const page=await a.published([a.tools.usd(5000)],{capacity:1}),made=await a.started(page);
 await a.pay(made);
 const added=await a.change('add-online',{partyId:await a.person('Sam Lee')},{eventId:page.eventId,onlineId:made.onlineId});
 const reg={eventId:page.eventId,registrationId:added.registrationId,id:page.eventId,part:added.registrationId};
 const money=async()=>{
  const [r]=(await a.detail(page.eventId)).registrations,[report]=await a.q(`SELECT due_minor::int AS due FROM ${ENGAGEMENT_DATASETS.event_registrations.source}`,[a.tenantId]);
  assert.equal((await a.tools.owed(reg)).due_minor,r.dueMinor);assert.equal(report.due,r.dueMinor);
  return [r.status,r.onlineMinor,r.dueMinor,(await a.tools.statuses([reg]))[0]];
 };
 assert.equal((await a.news(made,1000)).status,'confirmed');
 assert.deepEqual(await money(),['confirmed',4000,1000,'paid']);
 assert.equal((await a.news(made,0)).status,'confirmed','older news never takes a refund back');
 assert.deepEqual(await money(),['confirmed',4000,1000,'paid']);
 await a.news(made,1000,true,'charge.dispute.created');
 assert.deepEqual(await money(),['confirmed',4000,1000,'review']);
 assert.equal((await a.detail(page.eventId)).online.length,0,'still an attendee only');
 await a.news(made,1000,false,'charge.dispute.closed');
 assert.deepEqual(await money(),['confirmed',4000,1000,'paid']);
 // All of it back: the payment is gone, and staff close the matter.
 assert.equal((await a.news(made,5000)).status,'review');
 assert.deepEqual(await money(),['confirmed',0,5000,'review']);
 assert.deepEqual((await a.detail(page.eventId)).online.map(r=>[r.onlineId,r.status,r.refundedMinor,r.added]),[[made.onlineId,'review',5000,true]]);
 await a.change('release-online',{},{eventId:page.eventId,onlineId:made.onlineId});
 assert.equal((await a.row(made.onlineId)).status,'released');
 assert.deepEqual((await a.detail(page.eventId)).online,[]);
 assert.notEqual((await a.tools.statuses([reg]))[0],'review');
 // Not yet added: a partial refund or an open dispute keeps the place, a full refund frees it.
 const other=await a.published([a.tools.usd(5000)],{capacity:1}),next=await a.started(other);
 await a.pay(next);
 await a.news(next,100,true);
 assert.equal((await repository.publicPage(other.slug)).tickets[0].available,0);
 assert.deepEqual((await a.detail(other.eventId)).online.map(r=>[r.status,r.refundedMinor,r.disputed]),[['confirmed',100,true]]);
 await a.news(next,5000);
 assert.equal((await repository.publicPage(other.slug)).tickets[0].available,1);
 await a.change('release-online',{},{eventId:other.eventId,onlineId:next.onlineId});
 assert.deepEqual((await a.detail(other.eventId)).online,[]);
 // Money the database has not heard from the provider cannot be written by the application.
 await assert.rejects(a.q('UPDATE event_online_registrations SET refunded_minor=1 WHERE online_id=$1',[made.onlineId]));
});

test('releasing an unpaid place closes its payment page first',async t=>{
 const stripe=provider(),{charity}=await setup(t,{connector:stripe.connector}),a=await charity();
 const page=await a.published([a.tools.usd(5000)],{capacity:3}),made=await a.started(page);
 const release=()=>a.change('release-online',{},{eventId:page.eventId,onlineId:made.onlineId});
 // A closed page whose payment the provider does not confirm: nothing is recorded and the place is not given up.
 stripe.state.expire='complete';stripe.state.paid=false;
 await assert.rejects(release(),conflict,'they may have paid');
 stripe.state.expire=stripeError('StripeConnectionError');
 await assert.rejects(release(),{code:C.UNAVAILABLE});
 assert.equal((await a.row(made.onlineId)).status,'held');
 stripe.state.expire='expired';
 await release();
 assert.deepEqual(stripe.calls.at(-1),['expire',{sessionId:made.sessionId,account:a.account}]);
 assert.equal((await a.row(made.onlineId)).status,'released');
});

test('closing an event strands nobody: registrants can still be added or released',async t=>{
 const {charity}=await setup(t),a=await charity();
 const page=await a.published([a.tools.usd(5000)],{capacity:3}),made=await a.started(page),held=await a.started(page);
 await a.pay(made);
 await a.change('close',{expectedVersion:(await a.detail(page.eventId)).event.version},{eventId:page.eventId});
 await assert.rejects(a.change('register',{partyId:await a.person('Walk In'),ticketTypeId:page.tickets[0].ticketTypeId},{eventId:page.eventId}),conflict);
 const partyId=await a.person('Sam Lee');
 await a.change('add-online',{partyId},{eventId:page.eventId,onlineId:made.onlineId});
 await a.change('release-online',{},{eventId:page.eventId,onlineId:held.onlineId});
 const detail=await a.detail(page.eventId);
 assert.deepEqual(detail.registrations.map(r=>[r.partyId,r.status,r.onlineMinor]),[[partyId,'confirmed',5000]]);
 assert.deepEqual(detail.online,[]);
});

test('the wrong person, once cancelled, gives way to the right one with the payment',async t=>{
 const {charity}=await setup(t),a=await charity();
 const page=await a.published([a.tools.usd(5000)],{capacity:1}),made=await a.started(page);
 await a.pay(made);
 const add=async name=>a.change('add-online',{partyId:await a.person(name)},{eventId:page.eventId,onlineId:made.onlineId});
 const wrong=await add('Wrong Person');
 await assert.rejects(add('Right Person'),conflict,'cancel the first record first');
 const reg={eventId:page.eventId,registrationId:wrong.registrationId,id:page.eventId,part:wrong.registrationId};
 await a.tools.cancel(reg);
 assert.deepEqual((await a.detail(page.eventId)).online.map(r=>[r.onlineId,r.status,r.added]),[[made.onlineId,'confirmed',true]]);
 const right=await add('Right Person');
 const detail=await a.detail(page.eventId);
 assert.deepEqual(detail.registrations.map(r=>[r.registrationId,r.status,r.onlineMinor,r.dueMinor]),
  [[wrong.registrationId,'cancelled',0,0],[right.registrationId,'confirmed',5000,0]]);
 assert.deepEqual(detail.online,[]);
});

test('a provider event counts once, only for its own account, and a refund frees the seat',async t=>{
 const {charity,repository,admin}=await setup(t),a=await charity(),b=await charity();
 const page=await a.published([a.tools.usd(5000)],{capacity:2}),made=await a.started(page);
 assert.equal((await repository.find({tenantId:a.tenantId,account:a.account,objectId:made.sessionId})).onlineId,made.onlineId);
 assert.equal(await repository.find({tenantId:a.tenantId,account:b.account,objectId:made.sessionId}),null);
 assert.equal(await repository.find({tenantId:b.tenantId,account:b.account,onlineId:made.onlineId}),null);
 const event=a.providerEvent(made.sessionId);
 await assert.rejects(a.record(made,{...event,account:b.account}),missing);
 await assert.rejects(b.record(made,{...event,account:b.account}),missing);
 assert.deepEqual(await a.record(made,event),{status:'confirmed',replayed:false});
 assert.deepEqual(await a.record(made,event),{status:'confirmed',replayed:true});
 await assert.rejects(a.record(made,event,{body:JSON.stringify(event)+' '}),conflict);
 const together=a.providerEvent(made.sessionId);
 assert.deepEqual((await Promise.all([a.record(made,together),a.record(made,together)])).map(r=>r.replayed).sort(),[false,true]);
 await assert.rejects(a.record(made,a.providerEvent(made.sessionId),{reference:'ch_other'}),conflict,'a second charge for one registration');
 assert.deepEqual(await admin('SELECT count(*)::int n FROM event_online_events WHERE online_id=$1',[made.onlineId]),[{n:2}]);
 const refund=a.providerEvent('ch_'+made.sessionId,{type:'charge.refunded'});
 assert.equal((await a.record(made,refund,{outcome:'review',reference:null,paidAt:null,refundedMinor:5000})).status,'review');
 assert.equal((await repository.publicPage(page.slug)).tickets[0].available,2);
});

test('staff add a registrant to the event once, and the money paid online counts as paid',async t=>{
 const {f,charity,admin}=await setup(t),a=await charity();
 const page=await a.published([a.tools.usd(5000)],{capacity:2}),made=await a.started(page),waiting=await a.started(page);
 await a.pay(made);
 const listed=(await a.detail(page.eventId)).online;
 assert.deepEqual(listed.map(r=>[r.name,r.email,r.status,r.paid]).sort(),[['Sam Lee','sam@example.invalid','confirmed',true],['Sam Lee','sam@example.invalid','held',false]]);
 const partyId=await a.person('Sam Lee'),requestId=randomUUID(),add=()=>a.change('add-online',{partyId,requestId},{eventId:page.eventId,onlineId:made.onlineId});
 await assert.rejects(a.change('add-online',{partyId},{eventId:page.eventId,onlineId:waiting.onlineId}),conflict,'not paid yet');
 const added=await add();
 assert.equal((await add()).registrationId,added.registrationId);
 await assert.rejects(a.change('add-online',{partyId:await a.person('Other')},{eventId:page.eventId,onlineId:made.onlineId}),conflict);
 const detail=await a.detail(page.eventId);
 assert.deepEqual(detail.registrations.map(r=>[r.partyId,r.status,r.dueMinor,r.onlineMinor]),[[partyId,'confirmed',0,5000]]);
 assert.equal(detail.online.length,1,'the added one is now an attendee');
 assert.deepEqual(await admin('SELECT count(*)::int n FROM event_registrations WHERE event_id=$1',[page.eventId]),[{n:1}]);
 await assert.rejects(page.reserve(),full,'one attendee and one hold fill two places');
 const reg={eventId:page.eventId,registrationId:added.registrationId,id:page.eventId,part:added.registrationId};
 assert.deepEqual(await a.tools.statuses([reg]),['paid']);
 assert.equal((await a.tools.owed(reg)).due_minor,0);
 const report=await a.q(`SELECT due_minor::int AS due FROM ${ENGAGEMENT_DATASETS.event_registrations.source}`,[a.tenantId]);
 assert.deepEqual(report,[{due:0}],'reports agree');
 await assert.rejects(a.tools.payment(reg),'no second collection by hand');
 await assert.rejects(a.change('release-online',{},{eventId:page.eventId,onlineId:made.onlineId}),conflict,'already an attendee');
 await a.tools.cancel(reg);
 assert.deepEqual(await a.tools.statuses([reg]),['refund_due']);
 // Releasing a hold frees its place.
 await a.change('release-online',{},{eventId:page.eventId,onlineId:waiting.onlineId});
 assert.equal((await a.row(waiting.onlineId)).status,'released');
 assert.equal((await a.pay(waiting)).status,'full','money after release is kept for staff');
 await f.tenantPool.withAdminSession(s=>assertRowLevelSecurityEffective(s));
});

test('two tenants stay apart and a backup restores every row',async t=>{
 const {f,charity}=await setup(t),a=await charity(),b=await charity();
 const page=await a.published([a.tools.usd(5000),a.tools.free],{capacity:5}),made=await a.started(page);await a.pay(made);
 await a.change('add-online',{partyId:await a.person('Sam Lee')},{eventId:page.eventId,onlineId:made.onlineId});
 await a.started(page);await page.reserve({ticketTypeId:page.tickets[1].ticketTypeId});
 assert.deepEqual(await b.q('SELECT * FROM event_online_registrations'),[]);
 assert.deepEqual(await b.q('SELECT * FROM event_public_pages'),[]);
 await restoresEqual(await backup(f,a.tenantId));
});

const session=made=>({onlineId:made.onlineId});

test('a paid page whose news never came is recorded when it is asked about, once',async t=>{
 const stripe=provider(),{charity,service,later}=await setup(t,{connector:stripe.connector}),a=await charity();
 const page=await a.published([a.tools.usd(5000)],{capacity:2}),first=await a.started(page);
 await a.expire(first.onlineId);
 stripe.state.session='complete';
 // Not confirmed by the provider's payment read: nothing is recorded and the place stays.
 stripe.state.paid=false;
 await service.publicPage(page.slug);
 assert.equal((await a.row(first.onlineId)).status,'held');
 stripe.state.paid=true;later();
 await service.publicPage(page.slug);
 const row=await a.row(first.onlineId);
 assert.deepEqual([row.status,row.provider_reference],['confirmed','ch_'+first.sessionId]);
 // The webhook arrives after all.
 const event={registrationId:first.onlineId,eventId:unique('evt_'),type:'checkout.session.completed',account:a.account,objectId:first.sessionId};
 assert.equal(await service.receive({tenantId:a.tenantId,event,rawBody:JSON.stringify(event)}),true);
 assert.deepEqual(await a.q('SELECT count(*)::int n FROM event_online_events WHERE online_id=$1',[first.onlineId]),[{n:1}]);
});

test('staff can give up an overdue place that the provider no longer lets Wimblo ask about',async t=>{
 const stripe=provider(),{charity}=await setup(t,{connector:stripe.connector}),a=await charity();
 const page=await a.published([a.tools.usd(5000)],{capacity:2}),made=await a.started(page),running=await a.started(page);
 await a.expire(made.onlineId);
 const release=(row,body={})=>a.change('release-online',body,{eventId:page.eventId,onlineId:row.onlineId});
 stripe.state.expire=stripeError('StripeConnectionError');
 await assert.rejects(release(made,{checked:true}),{code:C.UNAVAILABLE},'a timeout is no refusal');
 stripe.state.expire=stripeError('StripePermissionError');
 await assert.rejects(release(made),conflict,'staff must say the payment was checked');
 await assert.rejects(release(running,{checked:true}),{code:C.UNAVAILABLE},'its page may still be open');
 assert.equal((await a.row(made.onlineId)).status,'held');
 await release(made,{checked:true});
 assert.equal((await a.row(made.onlineId)).status,'released');
 // Closed at the provider and paid: recorded, not released.
 const paid=await a.started(await a.published([a.tools.usd(5000)]));
 stripe.state.expire='complete';
 const [{event_id:eventId}]=await a.q('SELECT event_id FROM event_online_registrations WHERE online_id=$1',[paid.onlineId]);
 await assert.rejects(a.change('release-online',{checked:true},{eventId,onlineId:paid.onlineId}),conflict);
 assert.equal((await a.row(paid.onlineId)).status,'confirmed');
});

test('the staff view frees overdue places also when the page is off or the event closed',async t=>{
 const stripe=provider(),{charity,later}=await setup(t,{connector:stripe.connector}),a=await charity();
 for(const end of ['public-page','close']){
  const page=await a.published([a.tools.usd(5000)],{capacity:1}),made=await a.started(page);
  if(end==='close'){const {version}=(await a.detail(page.eventId)).event;await a.change('close',{expectedVersion:version},{eventId:page.eventId});}
  else await a.change('public-page',{status:'closed'},{eventId:page.eventId});
  await a.expire(made.onlineId);
  stripe.state.session='open';
  assert.deepEqual((await a.detail(page.eventId)).online.map(r=>[r.onlineId,r.overdue]),[[made.onlineId,true]]);
  stripe.state.session='expired';later();
  assert.deepEqual((await a.detail(page.eventId)).online,[],end);
  assert.equal((await a.row(made.onlineId)).status,'released');
 }
});

test('sending the same registration again opens the page already made for it',async t=>{
 const stripe=provider(),{charity,service}=await setup(t,{connector:stripe.connector}),a=await charity();
 const page=await a.published([a.tools.usd(5000)],{capacity:2});
 const body={requestKey:randomUUID(),ticketTypeId:page.tickets[0].ticketTypeId,name:'Sam Lee',email:'sam@example.invalid'};
 const {url}=await service.checkout(page.slug,body);
 const [{online_id:id}]=await a.q('SELECT online_id FROM event_online_registrations WHERE event_id=$1',[page.eventId]);
 await a.expire(id,"created_at+interval '39 minutes'");
 assert.deepEqual(await service.checkout(page.slug,body),{url});
 assert.equal(stripe.calls.filter(([name])=>name==='checkout').length,1);
 assert.equal((await a.row(id)).status,'held');
 stripe.state.page='complete';
 await assert.rejects(service.checkout(page.slug,body),conflict);
});

test('on a closed event only an attendee who registered online can still be cancelled',async t=>{
 const {charity}=await setup(t),a=await charity();
 const page=await a.published([a.tools.usd(5000)],{capacity:3}),made=await a.started(page);await a.pay(made);
 const ticketTypeId=page.tickets[0].ticketTypeId,eventId=page.eventId;
 const plain=(await a.change('register',{partyId:await a.person('Walk In'),ticketTypeId},{eventId})).registrationId;
 const linked=(await a.change('add-online',{partyId:await a.person('Wrong Lee')},{eventId,...session(made)})).registrationId;
 const before=await a.detail(eventId);
 assert.deepEqual(before.registrations.map(r=>r.online??false),[false,true]);
 await a.change('close',{expectedVersion:before.event.version},{eventId});
 const cancel=registrationId=>a.change('cancel',{expectedVersion:1,reason:'Wrong person'},{eventId,registrationId});
 await assert.rejects(cancel(plain),conflict);
 await assert.rejects(a.change('check-in',{expectedVersion:1},{eventId,registrationId:linked}),conflict);
 // The database holds the same line without the service.
 for(const sql of [`UPDATE event_registrations SET status='cancelled',cancelled_at=now(),cancel_reason='No reason',version=version+1 WHERE registration_id='${plain}'`,
  `UPDATE event_registrations SET status='checked_in',checked_in_at=now(),version=version+1 WHERE registration_id='${linked}'`])await assert.rejects(a.q(sql),sql);
 await cancel(linked);
 const right=(await a.change('add-online',{partyId:await a.person('Right Lee')},{eventId,...session(made)})).registrationId;
 assert.equal((await a.detail(eventId)).registrations.find(r=>r.registrationId===right).onlineMinor,5000);
});

test('a cancelled attendee can be taken off the list and the payment stays on record',async t=>{
 const {charity}=await setup(t),a=await charity();
 const page=await a.published([a.tools.usd(5000)],{capacity:2}),made=await a.started(page),eventId=page.eventId;await a.pay(made);
 const linked=(await a.change('add-online',{partyId:await a.person('Sam Lee')},{eventId,...session(made)})).registrationId;
 await assert.rejects(a.change('release-online',{},{eventId,...session(made)}),conflict,'an attendee is not taken off');
 await assert.rejects(a.q('UPDATE event_online_registrations SET dismissed=true'));
 await a.change('cancel',{expectedVersion:1,reason:'Cannot come'},{eventId,registrationId:linked});
 assert.deepEqual((await a.detail(eventId)).online.map(r=>r.added),[true]);
 await a.change('release-online',{},{eventId,...session(made)});
 const after=await a.detail(eventId);
 assert.deepEqual(after.online,[]);
 assert.equal(after.registrations[0].onlineMinor,5000);
 const row=await a.row(made.onlineId);
 assert.deepEqual([row.status,row.registration_id,row.dismissed],['confirmed',linked,true]);
 await assert.rejects(a.q('UPDATE event_online_registrations SET dismissed=false'),'it stays off');
});
