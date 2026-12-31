// Priced event tickets, credits and hand-recorded registration payments (migration 89).
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {MIGRATIONS} from '../../server/persistence/index.js';
import {mergeFixture,code,pgCode} from './partyMergeFixture.js';
import {offlineWorkspace,date,reason as duesReason} from './paymentOfflineFixture.js';
import {ticketTools,member,insertInto,STATUS,DUE,COLUMNS,today} from './eventTicketFixture.js';

const conflict=code('23514','event_ticket_conflict'),payment=code('23514','payment_intent_conflict'),denied=code('42501');
const workspace=async(f,modules=['core','events','payments'])=>{const w=await f.world({modules});return {...w,...ticketTools(f,w)};};

test('priced event tickets in PostgreSQL',async t=>{
 const f=await mergeFixture(t),w=await workspace(f),other=await workspace(f);

 await t.test('existing ticket types become free and stay frozen, new price columns included',async()=>{
  const ev=await w.event([w.usd(5000)]);
  await w.q('INSERT INTO event_ticket_types(tenant_id,event_id,ticket_type_id,name,capacity) VALUES($1,$2,$3,$4,5)',[w.tenantId,ev.eventId,randomUUID(),'Old shape']);
  const rows=await w.q('SELECT price_minor::int AS price_minor,currency,currency_scale FROM event_ticket_types WHERE event_id=$1 AND name=$2',[ev.eventId,'Old shape']);
  assert.deepEqual(rows,[{price_minor:0,currency:null,currency_scale:null}]);
  for(const set of ['price_minor=1',"currency='EUR'",'currency_scale=3','capacity=1']){
   await assert.rejects(()=>w.q(`UPDATE event_ticket_types SET ${set} WHERE event_id=$1`,[ev.eventId]),denied,set);
   await assert.rejects(()=>f.owner.withTransaction(w.tenantId,s=>s.query(`UPDATE event_ticket_types SET ${set} WHERE event_id=$1`,[ev.eventId])),
    error=>pgCode(error)==='42501'&&/immutable/.test(error.message),set);
  }
 });

 await t.test('a price needs a currency and scale; a free ticket has neither',async()=>{
  for(const ticket of [{priceMinor:100,currency:null,currencyScale:null},{priceMinor:0,currency:'USD',currencyScale:2},
   {priceMinor:100,currency:'USD',currencyScale:null},{priceMinor:100,currency:null,currencyScale:2},
   {priceMinor:-1,currency:'USD',currencyScale:2},{priceMinor:100,currency:'usd',currencyScale:2},{priceMinor:100,currency:'USD',currencyScale:1}])
   await assert.rejects(()=>w.event([ticket]),code('23514'),JSON.stringify(ticket));
  await w.event([w.free,{priceMinor:1,currency:'JPY',currencyScale:0}]);
 });

 await t.test('only the currency and scale pairs that dues and payments allow are accepted',async()=>{
  const one=(currency,currencyScale)=>w.event([{priceMinor:100,currency,currencyScale}]);
  for(const [currency,scale] of [['USD',3],['JPY',2],['KWD',2],['EUR',0],['AAA',2]])
   await assert.rejects(()=>one(currency,scale),code('23514','event_ticket_currency_pair'),`${currency}/${scale}`);
  for(const [currency,scale] of [['KWD',3],['JPY',0],['USD',2]])await one(currency,scale);
 });

 await t.test('two currencies on one event are refused in either order; free beside priced is allowed',async()=>{
  const eur={priceMinor:100,currency:'EUR',currencyScale:2},dinar={priceMinor:100,currency:'KWD',currencyScale:3};
  for(const tickets of [[w.usd(100),eur],[eur,w.usd(100)],[w.usd(100),w.free,dinar]])await assert.rejects(()=>w.event(tickets),conflict);
  await w.event([w.free,w.usd(100),w.free,w.usd(200)]);
 });

 await t.test('a credit up to the price is accepted and one unit more is refused',async()=>{
  const ev=await w.event([w.usd(5000),w.free]),reg=await w.register(ev),gratis=await w.register(ev,{ticket:ev.tickets[1]});
  await assert.rejects(()=>w.credit(reg,5001),conflict);
  await assert.rejects(()=>w.credit(gratis,1),conflict,'a free ticket');
  await w.credit(reg,3000);
  await assert.rejects(()=>w.credit(reg,2001,{version:2}),conflict);
  await assert.rejects(()=>w.credit(reg,1,{version:3}),conflict,'skips a version');
  await w.credit(reg,2000,{version:2});
  assert.equal((await w.owed(reg)).due_minor,0);
  await assert.rejects(()=>w.credit(reg,1,{version:3}),conflict);
  await assert.rejects(async()=>w.credit(await w.register(ev),100,{version:2}),conflict,'starts at version 2');
  await assert.rejects(async()=>w.credit(await w.register(ev),100,{row:{at:new Date(Date.now()-60000).toISOString()}}),conflict,'backdated');
  // Closed events still take credits.
  const late=await w.register(ev);await w.close(ev);await w.credit(late,100);
  await assert.rejects(()=>w.q('UPDATE event_registration_credits SET amount_minor=1 WHERE event_id=$1',[ev.eventId]),denied);
  await assert.rejects(()=>f.owner.withTransaction(w.tenantId,s=>s.query('UPDATE event_registration_credits SET amount_minor=1 WHERE event_id=$1',[ev.eventId])),denied);
 });

 await t.test('a credit cannot be dated before the previous one, also when the owner loads the rows',async()=>{
  const ev=await w.event(),reg=await w.register(ev),T=w.tenantId,early='2026-01-01T00:00:00.000Z',late='2026-01-02T00:00:00.000Z';
  // The runtime role can only write the current time, so dates are chosen on the path a restore takes.
  const load=dates=>f.owner.withTransaction(T,async s=>{
   for(const [index,at] of dates.entries()){
    const request=randomUUID(),version=index+1;
    await s.query(...insertInto('event_registration_credits',{tenant_id:T,event_id:reg.eventId,registration_id:reg.registrationId,version,action:'credit',
     amount_minor:100,reason:duesReason,actor_identity_id:w.identityId,request_id:request,at}));
    await s.query(...insertInto('event_requests',{tenant_id:T,request_id:request,actor_identity_id:w.identityId,request_sha256:'c'.repeat(64),created_at:at,
     result:JSON.stringify({requestId:request,eventId:reg.eventId,registrationId:reg.registrationId,version,action:'credit',replayed:false})}));
   }
  });
  await assert.rejects(()=>load([late,early]),error=>pgCode(error)==='23514'&&/Invalid event credit revision/.test(error.message));
  await load([early,late]);
  assert.equal((await w.owed(reg)).due_minor,4800);
 });

 await t.test('a credit is reversed once, for the same amount',async()=>{
  const ev=await w.event(),reg=await w.register(ev);
  await w.credit(reg,3000);
  await assert.rejects(()=>w.credit(reg,2999,{version:2,reverses:1}),conflict,'another amount');
  await w.credit(reg,3000,{version:2,reverses:1});
  assert.equal((await w.owed(reg)).due_minor,5000);
  await w.credit(reg,3000,{version:3});
  await assert.rejects(()=>w.credit(reg,3000,{version:4,reverses:1}),code('23505'),'reversed twice');
  await assert.rejects(()=>w.credit(reg,3000,{version:4,reverses:2}),conflict,'reverses a reversal');
  await assert.rejects(()=>w.credit(reg,3000,{version:4,reverses:4}),error=>pgCode(error)==='23514','reverses itself');
 });

 await t.test('staff, another tenant, a paused module and a missing receipt cannot add a credit',async()=>{
  const ev=await w.event(),reg=await w.register(ev),staff=await member(f,w,'staff'),viewer=await member(f,w,'viewer');
  await assert.rejects(()=>w.credit(reg,100,{actor:staff}),denied);
  await assert.rejects(()=>w.credit(reg,100,{actor:viewer}),denied);
  await assert.rejects(()=>w.credit(reg,100,{row:{actor_identity_id:staff}}),denied,'another actor');
  await assert.rejects(()=>w.credit(reg,100,{row:{tenant_id:other.tenantId}}),denied);
  await assert.rejects(()=>other.credit(reg,100),conflict,'another tenant sees no such registration');
  for(const state of ['suspended','retiring','disabled']){await w.moduleState('events',state);await assert.rejects(()=>w.credit(reg,100),denied,state);}
  await w.moduleState('events','enabled');
  await assert.rejects(()=>w.credit(reg,100,{receipt:false}),error=>/^23/.test(pgCode(error)),'no receipt');
  await assert.rejects(()=>w.credit(reg,100,{result:{requestId:randomUUID()}}),error=>/^23/.test(pgCode(error)),'another result');
  const waiting=await w.event([{...w.usd(100),capacity:1}]);await w.register(waiting);
  await assert.rejects(async()=>w.credit(await w.register(waiting,{status:'waitlisted'}),100),conflict,'waitlisted');
  const gone=await w.register(ev);await w.cancel(gone);
  await assert.rejects(()=>w.credit(gone,100),conflict,'cancelled');
  assert.equal((await w.q('SELECT 1 FROM event_registration_credits WHERE event_id=$1',[ev.eventId])).length,0);
  assert.deepEqual(await other.q('SELECT * FROM event_registration_credits'),[]);
 });

 await t.test('owed is price minus credits when confirmed or checked in, 0 when waitlisted or cancelled, and no row when free',async()=>{
  const ev=await w.event([{...w.usd(5000),capacity:2},w.free]);
  const a=await w.register(ev),b=await w.register(ev),c=await w.register(ev,{status:'waitlisted'}),gratis=await w.register(ev,{ticket:ev.tickets[1]});
  await w.credit(a,1000);await w.credit(b,500);
  assert.deepEqual(await w.owed(a),{party_id:a.partyId,due_minor:4000,currency:'USD',currency_scale:2,source_version:1,linkable:false});
  await w.checkIn(a);
  assert.deepEqual([(await w.owed(a)).due_minor,(await w.owed(a)).source_version],[4000,2]);
  assert.equal((await w.owed(c)).due_minor,0);
  await w.cancel(b);
  assert.equal((await w.owed(b)).due_minor,0);
  await w.q("UPDATE event_registrations SET status='confirmed',version=2 WHERE registration_id=$1",[c.registrationId]);
  assert.equal((await w.owed(c)).due_minor,5000,'promotion makes the price due');
  assert.equal(await w.owed(gratis),undefined);
  assert.equal(await other.owed(a),undefined);
  assert.deepEqual(await w.q(DUE,['registration',a.eventId,'not-a-uuid']),[]);
 });

 await t.test('a registration payment over the amount owed is refused by the database',async()=>{
  const ev=await w.event([w.usd(5000),w.free]),reg=await w.register(ev);
  await assert.rejects(()=>w.payment(reg,5001),payment);
  await w.credit(reg,1000);
  await assert.rejects(()=>w.payment(reg,4001),payment);
  const first=await w.payment(reg,3000);
  await assert.rejects(()=>w.payment(reg,1001),payment);
  await w.payment(reg,1000);
  await assert.rejects(()=>w.revise(first,{amount_minor:3001}),payment);
  const corrected=await w.revise(first,{amount_minor:2000});
  await w.revise(corrected,{amount_minor:3000});
  await assert.rejects(async()=>w.payment(await w.register(ev,{ticket:ev.tickets[1]}),1),payment,'free ticket');
  await assert.rejects(async()=>w.payment(await w.register(ev),100,{currency:'EUR'}),payment,'another currency');
  await assert.rejects(async()=>w.payment(await w.register(ev),100,{currency_scale:3}),payment,'another scale');
  const gone=await w.register(ev),paid=await w.payment(gone,2000);
  await w.cancel(gone);await w.close(ev);
  await assert.rejects(()=>w.payment(gone,1),payment,'cancelled');
  await assert.rejects(()=>w.revise(paid,{amount_minor:2001}),payment);
  // Money can still be returned and voided after cancellation and after the event closed.
  const returned=await w.revise(paid,{action:'return',returned_minor:500,returned_on:today});
  await w.revise(returned,{action:'void',status:'void'});
  await w.moduleState('events','suspended');
  await assert.rejects(()=>w.payment(reg,1),denied);
  await w.moduleState('events','enabled');
 });

 await t.test('a payment row with both a term and a registration, or neither, is refused',async()=>{
  const reg=await w.register(await w.event());
  const seed=await w.payment(reg,100);
  // The owner reaches the table constraint; the row guard answers first for the runtime role.
  const asOwner=changes=>f.owner.withTransaction(w.tenantId,s=>s.query(...insertInto('payment_offline_events',
   {...seed,payment_id:randomUUID(),request_id:randomUUID(),...changes})));
  const constraint=code('23514','payment_offline_source'),term={enrollment_id:randomUUID(),term_version:1,dues_version:1};
  for(const changes of [term,{enrollment_id:term.enrollment_id},{event_id:null,registration_id:null},{registration_id:null},
   {kind:'dues'},{kind:'dues',event_id:null,registration_id:null},{kind:'dues',...term}])
   await assert.rejects(()=>asOwner(changes),constraint,JSON.stringify(changes));
  await assert.rejects(()=>w.payment(reg,100,term),constraint);
  await assert.rejects(()=>w.payment(reg,100,{event_id:null,registration_id:null}),error=>pgCode(error)==='23514');
 });

 await t.test('a payment cannot move to another registration in a later version',async()=>{
  const ev=await w.event(),reg=await w.register(ev),second=await w.register(ev),elsewhere=await w.register(await w.event());
  const paid=await w.payment(reg,2000);
  for(const to of [second,elsewhere])await assert.rejects(()=>w.revise(paid,{event_id:to.eventId,registration_id:to.registrationId,amount_minor:2100}),payment);
  await w.revise(paid,{amount_minor:2100});
 });

 await t.test('status gives unpaid, part_paid, paid, refund_due, nothing_due and unavailable for registrations; staff and viewer may ask, helper may not',async()=>{
  const ev=await w.event([w.usd(5000),w.free]);
  const [unpaid,part,paid,over,none,gone]=[await w.register(ev),await w.register(ev),await w.register(ev),await w.register(ev),await w.register(ev),await w.register(ev)];
  const gratis=await w.register(ev,{ticket:ev.tickets[1]});
  await w.payment(part,1000);
  await w.payment(paid,2000);await w.payment(paid,3000);
  await w.payment(over,5000);await w.credit(over,1);
  await w.credit(none,5000);
  await w.payment(gone,5000);await w.cancel(gone);
  const all=[unpaid,part,paid,over,none,gone,gratis];
  const expected=['unpaid','part_paid','paid','refund_due','nothing_due','refund_due',undefined];
  assert.deepEqual(await w.statuses(all),expected);
  const staff=await member(f,w,'staff'),viewer=await member(f,w,'viewer'),helper=await member(f,w,'helper');
  for(const actor of [staff,viewer])assert.deepEqual(await w.statuses(all,actor),expected);
  await assert.rejects(()=>w.statuses(all,helper),denied);
  for(const actor of [staff,viewer])await assert.rejects(()=>w.asActor(actor,db=>db.query(STATUS,['dues',[randomUUID()],['1']])),denied);
  assert.deepEqual(await other.statuses(all),Array(all.length).fill(undefined));
  // A voided payment holds nothing.
  const voided=await w.register(ev),row=await w.payment(voided,5000);await w.revise(row,{action:'void',status:'void'});
  assert.deepEqual(await w.statuses([voided]),['unpaid']);
  await w.moduleState('events','suspended');
  assert.deepEqual(await w.statuses([unpaid,paid]),['unpaid','paid']);
  await w.moduleState('events','disabled');
  await assert.rejects(()=>w.statuses(all),denied);
  await w.moduleState('events','enabled');
  await w.moduleState('payments','suspended');
  assert.deepEqual(await w.statuses(all),[...Array(6).fill('unavailable'),undefined]);
  await w.moduleState('payments','enabled');
  await assert.rejects(()=>w.q(STATUS,['ticket',[],[]]),code('22023'));
  await assert.rejects(()=>w.q(STATUS,['registration',Array(101).fill(ev.eventId),Array(101).fill(unpaid.part)]),code('22023'));
  assert.deepEqual(await w.statuses([{id:ev.eventId,part:'1'}]),[undefined]);
 });
});

test('every dues status and dues guard result is the same as before 89',async t=>{
 const f=await mergeFixture(t,{upTo:88}),w=await offlineWorkspace(f);
 const staff=await member(f,w,'staff');
 const owing=async(name,amount)=>w.owing(await w.person(name),amount);
 const unpaid=await owing('Unpaid'),part=await owing('Part'),paid=await owing('Paid'),over=await owing('Over'),waived=await owing('Waived'),
  cancelled=await owing('Cancelled'),held=await owing('Held'),euros=await owing('Euros'),linkedPerson=await w.person('Linked'),linked=await w.owing(linkedPerson),
  returned=await owing('Returned');
 await w.record(part,{amountMinor:2000});
 await w.record(paid);
 await w.record(over);await w.decide(over,'void',1,5000);await w.decide(over,'assess',2,3000);
 await w.decide(waived,'void',1,5000);
 await w.record(held,{amountMinor:1000});await w.cancel(held);
 await w.cancel(cancelled);
 await w.record(euros,{amountMinor:1000});await w.decide(euros,'void',1,5000);await w.decide(euros,'assess',2,5000,'EUR');
 await w.link(await w.paidByProvider(linkedPerson),linked);
 const back=await w.record(returned,{amountMinor:4000});await w.giveBack(back,1,1000);
 const items=[unpaid,part,paid,over,waived,cancelled,held,euros,linked,returned];

 const template=(await w.q(`SELECT ${COLUMNS.filter(c=>!['event_id','registration_id'].includes(c)).map(c=>c.endsWith('_on')?`${c}::text AS ${c}`:c).join(',')} FROM payment_offline_events WHERE payment_id=$1`,[back.paymentId]))[0];
 const ROLLBACK=new Error('roll back');
 // Writes one version as the runtime role, keeps what the database said and leaves nothing behind.
 const probe=async changes=>{
  let written=false;
  try{
   await w.tx(async db=>{
    const {rows:[now]}=await db.query("SELECT date_trunc('milliseconds',transaction_timestamp()) AS at");
    await db.query(...insertInto('payment_offline_events',{...template,request_id:randomUUID(),at:now.at,...changes}));
    written=true;throw ROLLBACK;
   });
  }catch(error){
   if(written)return 'accepted';
   return `${pgCode(error)} ${error.detail?.constraint??''}`;
  }
 };
 const first=(item,extra={})=>({payment_id:randomUUID(),version:1,action:'record',reason:null,returned_minor:0,returned_on:null,
  enrollment_id:item.id,term_version:item.termVersion,amount_minor:100,...extra});
 const later=extra=>({version:3,action:'correct',reason:duesReason,returned_minor:1000,...extra});
 const guard=async()=>{
  const results={};
  for(const [name,item] of Object.entries({unpaid,part,paid,over,waived,cancelled,held,euros,linked}))results[name]=await probe(first(item));
  Object.assign(results,{
   exact:await probe(first(part,{amount_minor:3000})),tooMuch:await probe(first(part,{amount_minor:3001})),
   staleDues:await probe(first(over,{dues_version:1,amount_minor:1})),currency:await probe(first(unpaid,{currency:'EUR'})),
   scale:await probe(first(unpaid,{currency_scale:3})),future:await probe(first(unpaid,{received_on:date(2)})),
   noAssessment:await probe(first(unpaid,{term_version:99})),
   give:await probe(later({action:'return',returned_minor:2000,returned_on:today})),
   giveLess:await probe(later({action:'return',returned_minor:500,returned_on:today})),
   void:await probe(later({action:'void',status:'void'})),
   unchanged:await probe(later()),afterReturn:await probe(later({amount_minor:4500})),
   moved:await probe(later({action:'void',status:'void',enrollment_id:part.id}))
  });
  await w.moduleState('membership','suspended');
  results.paused=await probe(first(unpaid));results.pausedVoid=await probe(later({action:'void',status:'void'}));
  await w.moduleState('membership','enabled');
  results.staff=await w.tx(async db=>{await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[staff]);
   return (await db.query('SELECT count(*)::int AS n FROM payment_offline_events')).rows[0].n;});
  return results;
 };
 const due=async()=>{const rows=[];for(const item of items)rows.push((await w.q(DUE,['dues',item.id,item.part]))[0]);return rows;};
 const everything=async()=>({statuses:await w.statuses(items),due:await due(),guard:await guard(),
  payments:await Promise.all(items.map(item=>w.list(item)))});

 const before=await everything();
 assert.deepEqual(before.statuses,['unpaid','part_paid','paid','refund_due','nothing_due','nothing_due','refund_due','review','paid','part_paid']);
 assert.equal(before.guard.exact,'accepted');
 assert.equal(before.guard.tooMuch,'23514 payment_intent_conflict');
 assert.deepEqual((await f.migrate()).applied.map(entry=>entry.version),MIGRATIONS.slice(88).map(entry=>entry.version));
 assert.deepEqual(await everything(),before);
 // Dues are recorded as before and still stay with owners and administrators.
 await w.record(unpaid);
 assert.equal(await w.status(unpaid),'paid');
 await assert.rejects(()=>w.tx(async db=>{await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[staff]);
  return db.query(STATUS,['dues',[unpaid.id],[unpaid.part]]);}),denied);
});

// One writer holds the CRM write gate while both commands queue for it, in the given order.
async function race(f,w,first,second){
 let release,entered;const gate=new Promise(resolve=>{release=resolve;}),ready=new Promise(resolve=>{entered=resolve;});
 const holder=w.tx(async()=>{entered();await gate;});
 await ready;
 const settle=promise=>promise.then(value=>({value:value??true}),error=>({error}));
 let one,two;
 try{one=settle(first());await f.waitBlocked(1);two=settle(second());await f.waitBlocked(2);}finally{release();}
 await holder;
 return Promise.all([one,two]);
}

test('two writers at once never take more than is owed or give an event two currencies',async t=>{
 const f=await mergeFixture(t),w=await workspace(f);
 const priced=async()=>w.register(await w.event([w.usd(5000)]));
 const money=async reg=>({owed:(await w.owed(reg)).due_minor,held:Number((await w.q(`SELECT coalesce(sum(amount_minor-returned_minor),0) AS held
   FROM payment_offline_events WHERE event_id=$1 AND registration_id=$2 AND status='received'`,[reg.eventId,reg.registrationId]))[0].held)});

 await t.test('payment against payment',async()=>{
  const reg=await priced(),[one,two]=await race(f,w,()=>w.payment(reg,3000),()=>w.payment(reg,3000));
  assert.ok(one.value);assert.ok(payment(two.error),two.error?.message);
  assert.deepEqual(await money(reg),{owed:5000,held:3000});
 });

 await t.test('a credit queued before a full payment refuses the payment',async()=>{
  const reg=await priced(),[one,two]=await race(f,w,()=>w.credit(reg,1000),()=>w.payment(reg,5000));
  assert.ok(one.value);assert.ok(payment(two.error),two.error?.message);
  assert.deepEqual(await money(reg),{owed:4000,held:0});
 });

 // A credit may follow money already taken: the difference is then to be returned.
 await t.test('a full payment queued before a credit keeps both and shows a refund due',async()=>{
  const reg=await priced(),[one,two]=await race(f,w,()=>w.payment(reg,5000),()=>w.credit(reg,1000));
  assert.ok(one.value);assert.ok(two.value,two.error?.message);
  assert.deepEqual(await money(reg),{owed:4000,held:5000});
  assert.deepEqual(await w.statuses([reg]),['refund_due']);
 });

 await t.test('two ticket types in different currencies',async()=>{
  const ev=await w.event([w.free]);
  const add=currency=>()=>w.q(`INSERT INTO event_ticket_types(tenant_id,event_id,ticket_type_id,name,capacity,price_minor,currency,currency_scale)
    VALUES($1,$2,$3,$4,5,100,$4,2)`,[w.tenantId,ev.eventId,randomUUID(),currency]);
  const [one,two]=await race(f,w,add('USD'),add('EUR'));
  assert.ok(one.value);assert.ok(conflict(two.error),two.error?.message);
  assert.deepEqual(await w.q('SELECT DISTINCT currency FROM event_ticket_types WHERE event_id=$1 AND currency IS NOT NULL',[ev.eventId]),[{currency:'USD'}]);
 });
});

// A connection keeps the plan it made while the tables were empty. Autovacuum is off, so nothing tells it they grew.
test('status for 10,000 registrations stays under 10 seconds with a plan made on empty tables',async t=>{
 const f=await mergeFixture(t),w=await workspace(f),TABLES=['event_registrations','event_registration_credits','event_ticket_types',
  'payment_offline_events','payment_requests','event_requests','payment_source_events'];
 await f.owner.withAdminSession(async s=>{
  for(const table of TABLES){await s.query(`ALTER TABLE ${table} SET (autovacuum_enabled=false)`);}
  for(const table of TABLES)await s.query(`ANALYZE ${table}`);
 });
 const eventId=randomUUID(),ticketTypeId=randomUUID(),ids=Array.from({length:10000},()=>randomUUID());
 const groups=Array.from({length:100},(_,i)=>ids.slice(i*100,i*100+100));
 await f.tenantPool.withTenantSession(w.tenantId,async session=>{
  await session.query("SELECT set_config('wimblo.actor_identity_id',$1,false)",[w.identityId]);
  const ask=group=>session.query(STATUS,['registration',group.map(()=>eventId),group]).then(r=>r.rows);
  const all=async()=>{
   await session.query('BEGIN');
   try{const rows=[];for(const group of groups)rows.push(...await ask(group));return rows;}
   finally{await session.query('ROLLBACK');}
  };
  // PostgreSQL keeps one general plan after a few runs.
  for(let run=0;run<8;run+=1)assert.deepEqual(await ask(groups[0]),[]);
  // Loaded as a restore would: the owner writes, the row guards return early.
  await f.owner.withTransaction(w.tenantId,async s=>{
   const T=w.tenantId,A=w.identityId;
   await s.query("INSERT INTO event_sessions(tenant_id,event_id,name,location,starts_at,ends_at,capacity,created_by_identity_id) VALUES($1,$2,'Big','Hall','2027-01-01','2027-01-02',10000,$3)",[T,eventId,A]);
   await s.query("INSERT INTO event_ticket_types(tenant_id,event_id,ticket_type_id,name,capacity,price_minor,currency,currency_scale) VALUES($1,$2,$3,'General',10000,5000,'USD',2)",[T,eventId,ticketTypeId]);
   await s.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name) SELECT $1,id,'person','Guest' FROM unnest($2::uuid[]) id",[T,ids]);
   await s.query("INSERT INTO people(tenant_id,party_id,first_name,last_name) SELECT $1,id,'A','Guest' FROM unnest($2::uuid[]) id",[T,ids]);
   // The registration and its person share an ID here.
   await s.query(`INSERT INTO event_registrations(tenant_id,event_id,registration_id,ticket_type_id,party_id,status,queue_number)
    SELECT $1,$2,id,$3,id,'confirmed',n FROM unnest($4::uuid[]) WITH ORDINALITY AS g(id,n)`,[T,eventId,ticketTypeId,ids]);
   // Every registration holds two payments of 1000, one of them in two versions, and every fourth has a credit of 3000.
   await s.query(`WITH made AS (SELECT gen_random_uuid() AS payment_id,id AS registration_id,p,date_trunc('milliseconds',transaction_timestamp()) AS at
       FROM unnest($4::uuid[]) id, generate_series(1,2) p),
     versions AS (SELECT payment_id,registration_id,v,gen_random_uuid() AS request_id,at FROM made,generate_series(1,2) v WHERE v<=p),
     rows AS (INSERT INTO payment_offline_events(tenant_id,payment_id,version,action,status,kind,event_id,registration_id,
       amount_minor,currency,currency_scale,method,reference,received_on,reason,actor_identity_id,request_id,at)
      SELECT $1,payment_id,v,CASE v WHEN 1 THEN 'record' ELSE 'correct' END,'received','registration',$2,registration_id,
       1000,'USD',2,'cash',CASE v WHEN 2 THEN 'Receipt 2' END,current_date-1,CASE v WHEN 2 THEN 'Typed wrongly' END,$3,request_id,at FROM versions)
    INSERT INTO payment_requests(tenant_id,request_id,actor_identity_id,request_sha256,result,at)
     SELECT $1,request_id,$3,repeat('d',64),jsonb_build_object('requestId',request_id,'paymentId',payment_id,'version',v,'status','received','replayed',false),at FROM versions`,
    [T,eventId,A,ids]);
   await s.query(`WITH made AS (SELECT id AS registration_id,gen_random_uuid() AS request_id,date_trunc('milliseconds',transaction_timestamp()) AS at
       FROM unnest($4::uuid[]) WITH ORDINALITY AS g(id,n) WHERE n%4=0),
     rows AS (INSERT INTO event_registration_credits(tenant_id,event_id,registration_id,version,action,amount_minor,reason,actor_identity_id,request_id,at)
      SELECT $1,$2,registration_id,1,'credit',3000,'Seeded credit',$3,request_id,at FROM made)
    INSERT INTO event_requests(tenant_id,request_id,actor_identity_id,request_sha256,result,created_at)
     SELECT $1,request_id,$3,repeat('c',64),jsonb_build_object('requestId',request_id,'eventId',$2::uuid,'registrationId',registration_id,'version',1,'action','credit','replayed',false),at FROM made`,
    [T,eventId,A,ids]);
  });
  const started=performance.now(),rows=await all(),elapsed=performance.now()-started;
  t.diagnostic(`10,000 statuses took ${Math.round(elapsed)} ms`);
  assert.deepEqual(rows.reduce((n,row)=>({...n,[row.status]:(n[row.status]??0)+1}),{}),{part_paid:7500,paid:2500});
  // The bound catches a runaway plan, not runner speed: shared CI runners have measured just over 5 s.
  assert.ok(elapsed<10000,`10,000 statuses took ${Math.round(elapsed)} ms`);
 });
});
