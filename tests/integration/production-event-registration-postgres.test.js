// Public event registration against real PostgreSQL: the public lookup, seats under concurrency, provider events without
// an actor, and staff adding a registrant to the event.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {createRegistrationRepository} from '../../server/production/registration/registrationRepository.js';
import {createGivingRepository} from '../../server/production/giving/givingRepository.js';
import {createEventsRepository} from '../../server/production/eventsRepository.js';
import {createEventsService} from '../../server/production/eventsService.js';
import {PERSISTENCE_CODES as C} from '../../server/persistence/contract.js';
import {assertRowLevelSecurityEffective} from '../../server/persistence/roles.js';
import {mergeFixture,backup,restoresEqual,funds} from './partyMergeFixture.js';
import {ticketTools,member} from './eventTicketFixture.js';
import {ENGAGEMENT_DATASETS} from '../../server/production/reportDatasets/engagement.js';

const conflict={code:C.CONFLICT},missing={code:C.NOT_FOUND},isolated={code:C.ISOLATION};
const unique=prefix=>prefix+randomBytes(6).toString('hex');
const full=error=>error.code===C.CONFLICT&&error.detail?.constraint==='event_online_full';

async function setup(t){
 const f=await mergeFixture(t),repository=createRegistrationRepository(f.deps),giving=createGivingRepository(f.deps);
 const events=createEventsService({repository:createEventsRepository(f.deps)});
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
  const record=(made,event,over={})=>repository.recordEvent({tenantId,onlineId:made.onlineId,event,body:JSON.stringify(event),outcome:'paid',reference:'ch_'+made.sessionId,paidAt:1798675200,...over});
  const pay=made=>record(made,providerEvent(made.sessionId));
  const row=async id=>(await admin('SELECT * FROM event_online_registrations WHERE online_id=$1',[id]))[0];
  // Time passes: only the owner can move a hold into the past, with the guard off.
  const expire=id=>f.owner.withAdminSession(async s=>{
   await s.query("SELECT set_config('wimblo.tenant_id',$1,false)",[tenantId]);
   await s.query('ALTER TABLE event_online_registrations DISABLE TRIGGER event_online_guard');
   await s.query("UPDATE event_online_registrations SET held_until=now()-interval '1 second' WHERE online_id=$1",[id]);
   await s.query('ALTER TABLE event_online_registrations ENABLE TRIGGER event_online_guard');
   await s.query("SELECT set_config('wimblo.tenant_id','',false)");
  });
  return {...w,account,tools,change,open,detail,published,started,providerEvent,record,pay,row,expire};
 };
 return {f,repository,events,charity,admin};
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

test('an unpaid attempt holds a place only until it expires, and a late payment never oversells',async t=>{
 const {charity,repository}=await setup(t),a=await charity();
 const page=await a.published([a.tools.usd(5000)],{capacity:1});
 const first=await a.started(page);
 await assert.rejects(page.reserve(),full);
 assert.equal((await repository.publicPage(page.slug)).tickets[0].available,0);
 await a.expire(first.onlineId);
 assert.equal((await repository.publicPage(page.slug)).tickets[0].available,1);
 const second=await a.started(page);
 assert.deepEqual(await a.pay(first),{status:'full',replayed:false},'paid too late: kept for staff to refund');
 assert.deepEqual(await a.pay(second),{status:'confirmed',replayed:false});
 // A hold that expired with the seat still free is honoured.
 const other=await a.published([a.tools.usd(5000)],{capacity:1}),late=await a.started(other);
 await a.expire(late.onlineId);
 assert.deepEqual(await a.pay(late),{status:'confirmed',replayed:false});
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
 assert.equal((await a.record(made,refund,{outcome:'review',reference:null,paidAt:null})).status,'review');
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
 await a.tools.cancel(reg);
 assert.deepEqual(await a.tools.statuses([reg]),['refund_due']);
 // Releasing a hold frees its place.
 await a.change('release-online',{},{eventId:page.eventId,onlineId:waiting.onlineId});
 assert.equal((await a.row(waiting.onlineId)).status,'released');
 assert.equal((await a.pay(waiting)).status,'full','money after release is kept for staff');
 await assert.rejects(a.change('release-online',{},{eventId:page.eventId,onlineId:made.onlineId}),conflict,'already an attendee');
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
