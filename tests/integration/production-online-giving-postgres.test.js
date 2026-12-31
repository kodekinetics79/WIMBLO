// Online giving against real PostgreSQL: the public lookup, donations and provider events without an actor, two tenants.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {createGivingRepository} from '../../server/production/giving/givingRepository.js';
import {createDonationQueue,createGivingService} from '../../server/production/giving/givingService.js';
import {createFundraisingRepository} from '../../server/production/fundraisingRepository.js';
import {createFundraisingService} from '../../server/production/fundraisingService.js';
import {PERSISTENCE_CODES as C} from '../../server/persistence/contract.js';
import {assertRowLevelSecurityEffective} from '../../server/persistence/roles.js';
import {mergeFixture,backup,restoresEqual,refusesDamaged,funds,code,pgCode} from './partyMergeFixture.js';

const conflict={code:C.CONFLICT},missing={code:C.NOT_FOUND},isolated={code:C.ISOLATION};
const refused=code('23514','online_giving_conflict');
const unique=prefix=>prefix+randomBytes(6).toString('hex');
const donor={donorName:'Sam Lee',donorEmail:'Sam@example.invalid'};
const settings={title:'Winter appeal',designationId:null,minimumMinor:500,maximumMinor:100000,dailyLimit:20,status:'open'};
const insertSql=(table,row)=>[`INSERT INTO ${table}(${Object.keys(row)}) VALUES(${Object.keys(row).map((_,i)=>`$${i+1}`)})`,Object.values(row)];

async function setup(t){
 const f=await mergeFixture(t),giving=createGivingRepository(f.deps);
 const admin=(sql,values=[])=>f.owner.withAdminSession(s=>s.query(sql,values)).then(result=>result.rows);
 const charity=async()=>{
  const w=await f.world({modules:['core','payments']}),{tenantId}=w,account=unique('acct_');await funds(f,w);
  const page=(over={})=>w.run(auth=>giving.createPage(auth,{slug:unique('give-'),...settings,...over}));
  const reserve=(slug,over={})=>giving.reserve({tenantId,slug,...donor,amountMinor:2500,...over});
  // Direct writes as the application role with no actor, skipping the repository.
  const raw=(sql,values=[])=>f.tenantPool.withTransaction(tenantId,s=>s.query(sql,values));
  const donate=async(slug,over={})=>{
   const [{page_id}]=await admin('SELECT page_id FROM giving_pages WHERE public_slug=$1',[slug]);
   return raw(...insertSql('online_donations',{tenant_id:tenantId,donation_id:randomUUID(),page_id,provider:'stripe',provider_account_id:account,
    donor_name:'Sam Lee',donor_email:'sam@example.invalid',amount_minor:2500,currency:'USD',...over}));
  };
  const started=async slug=>{const {donationId}=await reserve(slug),sessionId=unique('cs_test_');await giving.recordSession({tenantId,donationId,sessionId});return {donationId,sessionId};};
  return {...w,account,page,reserve,raw,donate,started,
   row:async id=>(await admin('SELECT * FROM online_donations WHERE donation_id=$1',[id]))[0],
   event:(objectId,over={})=>({eventId:unique('evt_'),type:'checkout.session.completed',account,objectId,...over}),
   record:(event,over={})=>giving.recordEvent({tenantId,event,body:JSON.stringify(event),outcome:'paid',reference:'ch_'+event.objectId,paidAt:1798675200,...over}),
   connect:(id=account)=>w.run(auth=>giving.connectAccount(auth,{account:id}))};
 };
 return {f,giving,charity,admin};
}

test('the public page is found only when it can take money, and every other answer is the same',async t=>{
 const {giving,charity,admin}=await setup(t),a=await charity();
 const {slug}=await a.page();
 assert.equal(await giving.publicPage(slug),null,'no connected account yet');
 await a.connect();
 assert.deepEqual(await giving.publicPage(slug),{tenantId:a.tenantId,title:'Winter appeal',currency:'USD',minimumMinor:500,maximumMinor:100000});
 const closed=await a.page({status:'closed'});
 for(const other of [closed.slug,'no-such-page'])assert.equal(await giving.publicPage(other),null);
 const off=async(sql,undo)=>{
  await admin(sql,[a.tenantId]);
  assert.equal(await giving.publicPage(slug),null,sql);
  await assert.rejects(a.reserve(slug),missing,sql);
  // The guard refuses the same write when the lookup is skipped.
  await assert.rejects(a.donate(slug),error=>['42501','23514'].includes(pgCode(error)),sql);
  await admin(undo,[a.tenantId]);
 };
 const status=value=>`UPDATE tenants SET status='${value}' WHERE tenant_id=$1`;
 for(const value of ['suspended','legal_hold','closed'])await off(status(value),status('active'));
 const module=(key,state)=>`UPDATE wimblo_platform.tenant_modules SET state='${state}' WHERE tenant_id=$1 AND module_key='${key}'`;
 for(const key of ['core','payments','fundraising'])await off(module(key,'suspended'),module(key,'enabled'));
 assert.ok(await giving.publicPage(slug));
 await assert.rejects(a.reserve(closed.slug),missing);
 await assert.rejects(a.donate(closed.slug),refused);
});

test('only an owner or administrator can connect an account or change a page',async t=>{
 const {f,giving,charity}=await setup(t),a=await charity(),b=await charity();
 await a.connect();
 await assert.rejects(a.connect(unique('acct_')),conflict,'one account for each workspace');
 await assert.rejects(b.connect(a.account),conflict,'two charities cannot share an account');
 assert.equal(await a.run(auth=>giving.connectedAccount(auth)),a.account);assert.equal(await b.run(auth=>giving.connectedAccount(auth)),null);
 await assert.rejects(giving.connectedAccount(a.helperAuth),isolated);
 const page=await a.page();
 const change={...settings,expectedVersion:1,title:'Spring appeal',status:'closed'},update=(w,body)=>w.run(auth=>giving.updatePage(auth,page.pageId,body));
 assert.deepEqual(await update(a,change),{pageId:page.pageId,slug:page.slug,version:2,status:'closed'});
 await assert.rejects(update(a,change),conflict,'stale version');
 await assert.rejects(update(b,{...change,expectedVersion:2}),missing,'another tenant');
 await assert.rejects(b.page({slug:page.slug}),conflict,'the address is taken');
 await assert.rejects(a.page({designationId:randomUUID()}),conflict,'unknown designation');
 await assert.rejects(giving.createPage(a.helperAuth,{slug:unique('x-'),...settings}),isolated);
 // Skipping the service changes nothing: no actor, or a helper, is refused by the database.
 for(const actor of ['',a.helperId]){
  const as=(sql,values)=>f.tenantPool.withTransaction(a.tenantId,async s=>{await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);return s.query(sql,values);});
  await assert.rejects(as(...insertSql('giving_pages',{tenant_id:a.tenantId,page_id:randomUUID(),public_slug:unique('y-'),title:'No',currency:'USD',minimum_minor:500,maximum_minor:600,daily_limit:1,status:'open',actor_identity_id:a.identityId})),isolated);
  await assert.rejects(as(...insertSql('giving_accounts',{tenant_id:a.tenantId,provider:'stripe',provider_account_id:'acct_x',actor_identity_id:a.identityId})),isolated);
 }
 await assert.rejects(a.raw("UPDATE giving_pages SET status='open',version=version+1"),isolated,'no actor');
 await assert.rejects(a.q('UPDATE giving_pages SET public_slug=$1',[unique('moved-')]),isolated);
 const audits=await a.q("SELECT action FROM wimblo_platform.sensitive_audit WHERE action LIKE 'giving.%' ORDER BY audit_id");
 assert.deepEqual(audits.map(row=>row.action),['giving.account.connect','giving.page.create','giving.page.update']);
});

test('a donation is reserved inside the page limits, with no actor and no money or person touched',async t=>{
 const {giving,charity,admin}=await setup(t),a=await charity(),b=await charity();
 await a.connect();await b.connect();
 const {slug}=await a.page(),made=await a.reserve(slug);
 assert.deepEqual({...made,donationId:null},{donationId:null,account:a.account,amountMinor:2500,currency:'USD',title:'Winter appeal'});
 const saved=await a.row(made.donationId);
 assert.deepEqual([saved.status,saved.session_id,saved.donor_email],['reserved',null,'Sam@example.invalid']);
 for(const amountMinor of [499,100001])await assert.rejects(a.reserve(slug,{amountMinor}),{code:C.INVALID});
 await assert.rejects(giving.reserve({tenantId:b.tenantId,slug,...donor,amountMinor:2500}),missing,'the page belongs to another tenant');
 for(const [over,label] of [[{amount_minor:499},'below'],[{amount_minor:100001},'above'],[{provider_account_id:b.account},'account'],[{currency:'EUR'},'currency'],
  [{status:'paid',session_id:'cs_test_z',provider_reference:'ch_z'},'already paid'],[{session_id:'cs_test_z'},'session set'],[{reserved_at:'2020-01-01T00:00:00Z'},'back-dated']])
  await assert.rejects(a.donate(slug,over),refused,label);
 await assert.rejects(a.donate(slug,{tenant_id:b.tenantId}),isolated);
 const session={tenantId:a.tenantId,donationId:made.donationId,sessionId:unique('cs_test_')};
 assert.deepEqual(await giving.recordSession(session),{donationId:made.donationId,replayed:false});
 assert.deepEqual(await giving.recordSession(session),{donationId:made.donationId,replayed:true});
 await assert.rejects(giving.recordSession({...session,sessionId:unique('cs_test_')}),conflict);
 await assert.rejects(giving.recordSession({...session,tenantId:b.tenantId}),missing);
 await assert.rejects(giving.recordSession({...session,donationId:(await a.reserve(slug)).donationId}),conflict,'one session, one donation');
 for(const table of ['payment_requests','payment_intents','payment_events','fundraising_gifts','parties'])
  assert.deepEqual(await admin(`SELECT count(*)::int n FROM ${table} WHERE tenant_id=$1`,[a.tenantId]),[{n:0}],table);
});

test('the daily limit holds for each page, also when donations arrive together',async t=>{
 const {charity}=await setup(t),a=await charity(),limit={code:C.CONFLICT};
 await a.connect();
 const {slug}=await a.page({dailyLimit:3}),other=await a.page({dailyLimit:3});
 const results=await Promise.allSettled(Array.from({length:8},()=>a.reserve(slug)));
 assert.equal(results.filter(row=>row.status==='fulfilled').length,3);
 for(const row of results.filter(result=>result.status==='rejected'))assert.equal(row.reason.code,limit.code);
 await assert.rejects(a.donate(slug),code('23514','online_giving_daily_limit'));
 await a.reserve(other.slug);
});

// Moves the start of a gift back, as if it had begun then.
async function age(f,table,id,interval){
 const [key,at]=table==='online_donations'?['donation_id','reserved_at']:['monthly_id','started_at'];
 await f.owner.withAdminSession(async s=>{
  await s.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
  await s.query(`UPDATE ${table} SET ${at}=now()-$2::interval WHERE ${key}=$1`,[id,interval]);
  await s.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
 });
}

test('checkouts nobody paid stop counting toward the daily limit after an hour, and paid gifts keep counting',async t=>{
 const {f,giving,charity}=await setup(t),a=await charity();await a.connect();
 const full=code('23514','online_giving_daily_limit'),{slug}=await a.page({dailyLimit:2});
 const refusedNow=async()=>{
  await assert.rejects(a.donate(slug),full);await assert.rejects(a.reserve(slug),conflict);
  await assert.rejects(giving.reserveMonthly({tenantId:a.tenantId,slug,...donor,amountMinor:2500}),conflict);
 };
 const left=await a.started(slug),promise=await monthly(giving,a,slug);
 await age(f,'online_donations',left.donationId,'59 minutes');await age(f,'online_monthly_gifts',promise.monthlyId,'59 minutes');
 await refusedNow();
 await age(f,'online_donations',left.donationId,'61 minutes');await age(f,'online_monthly_gifts',promise.monthlyId,'61 minutes');
 // Both places are free again: one for a gift that is paid, one for a promise that starts.
 const paid=await a.started(slug);await a.record(a.event(paid.sessionId));
 const kept=await monthly(giving,a,slug);await kept.move('active',1);
 await age(f,'online_donations',paid.donationId,'23 hours');await age(f,'online_monthly_gifts',kept.monthlyId,'23 hours');
 await refusedNow();
 // A payment that arrives late is still recorded, whatever the limit says.
 assert.equal((await a.record(a.event(left.sessionId))).status,'paid');
 await age(f,'online_donations',paid.donationId,'25 hours');await refusedNow();
 await age(f,'online_monthly_gifts',kept.monthlyId,'25 hours');
 // Together again: one place is left, and only one of these gets it.
 const together=await Promise.allSettled(Array.from({length:6},()=>a.reserve(slug)));
 assert.equal(together.filter(row=>row.status==='fulfilled').length,1);
});

test('a page filled before the upgrade by checkouts nobody paid opens again',async t=>{
 const f=await mergeFixture(t,{upTo:110}),giving=createGivingRepository(f.deps),w=await f.world({modules:['core','payments']}),{tenantId}=w,account=unique('acct_');
 await funds(f,w);await w.run(auth=>giving.connectAccount(auth,{account}));
 const {slug}=await w.run(auth=>giving.createPage(auth,{slug:unique('give-'),...settings,dailyLimit:1})),reserve=()=>giving.reserve({tenantId,slug,...donor,amountMinor:2500});
 const {donationId}=await reserve();await age(f,'online_donations',donationId,'2 hours');
 await assert.rejects(reserve(),conflict,'the old limit');
 const before=await w.q('SELECT * FROM online_donations');
 await f.migrate();
 assert.deepEqual(await w.q('SELECT * FROM online_donations'),before);
 await reserve();await assert.rejects(reserve(),conflict);
});

test('a provider event is recorded once and only for its own account',async t=>{
 const {giving,charity,admin}=await setup(t),a=await charity(),b=await charity();
 await a.connect();await b.connect();
 const {slug}=await a.page(),{donationId,sessionId}=await a.started(slug);
 assert.equal(await giving.accountTenant(a.account),a.tenantId);
 assert.equal(await giving.accountTenant('acct_unknown'),null);
 const find=(w,account)=>giving.findDonation({tenantId:w.tenantId,account,objectId:sessionId});
 assert.deepEqual(await find(a,a.account),{donationId,sessionId,account:a.account,amountMinor:2500,currency:'USD',status:'reserved',reference:null});
 assert.equal(await find(a,b.account),null);assert.equal(await find(b,b.account),null);
 // Stripe names the donation itself when neither the session nor the charge is stored yet.
 const named=(w,account,id=donationId)=>giving.findDonation({tenantId:w.tenantId,account,donationId:id});
 assert.equal((await named(a,a.account)).sessionId,sessionId);
 for(const other of [named(a,b.account),named(b,b.account),named(a,a.account,randomUUID())])assert.equal(await other,null);

 const paid=a.event(sessionId),count=async()=>(await admin('SELECT count(*)::int n FROM online_donation_events WHERE donation_id=$1',[donationId]))[0].n;
 await assert.rejects(a.record({...paid,account:b.account}),missing,'another charity account');
 await assert.rejects(b.record({...paid,account:b.account}),missing,'another tenant');
 await assert.rejects(a.record({...paid,objectId:'cs_test_other'}),missing);
 assert.equal((await a.row(donationId)).status,'reserved');assert.equal(await count(),0);
 assert.deepEqual(await a.record(paid),{donationId,status:'paid',replayed:false});
 assert.deepEqual(await a.record(paid),{donationId,status:'paid',replayed:true});
 await assert.rejects(a.record(paid,{body:JSON.stringify(paid)+' '}),conflict,'same event, other body');
 assert.equal(await count(),1);
 const same=a.event((await a.started(slug)).sessionId),together=await Promise.all([a.record(same),a.record(same)]);
 assert.deepEqual(together.map(row=>row.replayed).sort(),[false,true]);
 await assert.rejects(a.record(a.event(sessionId),{reference:'ch_different'}),conflict,'a second charge for one donation');

 // A refund names the charge. It flags the donation, and a late paid event does not clear the flag.
 const reference='ch_'+sessionId;
 assert.equal((await a.record(a.event(reference,{type:'charge.refunded'}),{outcome:'review',reference:null,paidAt:null})).status,'review');
 assert.equal((await a.record(a.event(sessionId),{reference})).status,'review');
 assert.equal(await count(),3);
});

test('money already taken is still recorded after the page is closed',async t=>{
 const {giving,charity}=await setup(t),a=await charity();
 await a.connect();
 const page=await a.page(),{sessionId}=await a.started(page.slug);
 await a.run(auth=>giving.updatePage(auth,page.pageId,{...settings,expectedVersion:1,status:'closed'}));
 assert.equal((await a.record(a.event(sessionId))).status,'paid');
});

test('the database refuses a status without its event, and any rewrite of history',async t=>{
 const {f,charity}=await setup(t),a=await charity();
 await a.connect();
 const {slug}=await a.page(),{donationId,sessionId}=await a.started(slug);
 await assert.rejects(a.raw("UPDATE online_donations SET status='paid',provider_reference='ch_1'"),refused);
 await assert.rejects(a.raw("UPDATE online_donations SET status='review'"),refused);
 for(const sql of ['UPDATE online_donations SET amount_minor=1','UPDATE online_donations SET donor_email=donor_email','UPDATE online_donation_events SET outcome=outcome','UPDATE giving_accounts SET provider=provider'])
  await assert.rejects(a.raw(sql),isolated,sql);
 const event=over=>a.raw(...insertSql('online_donation_events',{tenant_id:a.tenantId,provider:'stripe',provider_event_id:unique('evt_'),event_type:'checkout.session.completed',
  provider_account_id:a.account,donation_id:donationId,object_id:sessionId,outcome:'paid',provider_reference:'ch_1',body_sha256:'a'.repeat(64),provider_paid_at:'2026-12-31T00:00:00Z',...over}));
 await assert.rejects(event({provider_account_id:'acct_other'}),refused);
 await assert.rejects(event({object_id:'cs_test_other'}),refused);
 await assert.rejects(event({}),/must mark its donation/,'an event cannot be stored without its effect');
 await a.record(a.event(sessionId));
 await assert.rejects(a.raw("UPDATE online_donations SET status='reserved'"),refused);
 for(const sql of ['DELETE FROM online_donations','DELETE FROM giving_pages','DELETE FROM giving_accounts','DELETE FROM online_donation_events',
  'UPDATE online_donation_events SET outcome=outcome','UPDATE online_donations SET amount_minor=1','TRUNCATE giving_accounts,giving_paypal_apps,giving_pages,online_monthly_gifts,online_donations,online_donation_events,event_online_registrations,event_online_events'])
  await assert.rejects(f.owner.withTransaction(a.tenantId,s=>s.query(sql)),code('42501'),sql);
 // Staff who are not administrators see no supporter.
 const seen=actor=>f.tenantPool.withTransaction(a.tenantId,async s=>{await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);return (await s.query('SELECT donation_id FROM online_donations')).rows.length;});
 assert.equal(await seen(a.identityId),1);assert.equal(await seen(a.helperId),0);
 await f.tenantPool.withAdminSession(s=>assertRowLevelSecurityEffective(s));
});

test('two tenants stay apart and a backup restores every row',async t=>{
 const {f,charity}=await setup(t),a=await charity(),b=await charity();
 await a.connect();await b.connect();
 const page=await a.page(),other=await b.page();
 const paid=await a.started(page.slug);await a.record(a.event(paid.sessionId));
 const flagged=await a.started(page.slug);await a.record(a.event(flagged.sessionId));
 await a.record(a.event('ch_'+flagged.sessionId,{type:'charge.refunded'}),{outcome:'review',reference:null,paidAt:null});
 await a.reserve(page.slug);await b.reserve(other.slug);
 for(const [table,n] of [['giving_accounts',1],['giving_pages',1],['online_donations',1],['online_donation_events',0]])
  assert.deepEqual((await b.raw(`SELECT tenant_id FROM ${table}`)).rows,Array(n).fill({tenant_id:b.tenantId}),table);
 const saved=await backup(f,a.tenantId);
 assert.equal(saved.dump.tenantData.online_donation_events.length,3);
 await refusesDamaged(saved,data=>{data.online_donation_events=data.online_donation_events.filter(row=>row.outcome!=='review');},/requires its provider event/);
 await refusesDamaged(saved,data=>{Object.assign(data.online_donations.find(row=>row.status==='paid'),{status:'reserved',provider_reference:null});},/must mark its donation/);
 await restoresEqual(saved);
});

test('the queue records a paid donation as one gift and reads the link back without a column for it',async t=>{
 const {f,giving,charity,admin}=await setup(t),a=await charity(),b=await charity();
 await a.connect();await b.connect();
 const fundraising=createFundraisingService({moduleService:f.deps.moduleService,
  repository:createFundraisingRepository({tenantPool:f.tenantPool,auditService:f.deps.auditService})});
 const service=createDonationQueue({repository:giving,createGift:fundraising.createGift});
 const designationId=randomUUID();
 await a.q("INSERT INTO fundraising_designations(tenant_id,designation_id,name,status) VALUES($1,$2,'General','active')",[a.tenantId,designationId]);
 const {slug}=await a.page({designationId}),{donationId,sessionId}=await a.started(slug),flagged=await a.started(slug);
 const queue=w=>w.run(auth=>service.listDonations(auth)),partyId=await a.person(),other=await a.person('Other Person');
 const record=(w,id,donor=partyId)=>w.run(auth=>service.record(auth,id,{partyId:donor,designationId}));
 const ids=list=>list.items.map(row=>row.donationId);
 assert.deepEqual(await queue(a),{waiting:{items:[],more:false},reported:{items:[],more:false},dismissed:{items:[],more:false},review:{items:[],more:false},recorded:{items:[],more:false}},'started is not paid');
 await a.record(a.event(sessionId));await a.record(a.event(flagged.sessionId));
 await a.record(a.event('ch_'+flagged.sessionId,{type:'charge.refunded'}),{outcome:'review',reference:null,paidAt:null});
 let seen=await queue(a);
 assert.deepEqual([ids(seen.waiting),ids(seen.review),ids(seen.recorded)],[[donationId],[flagged.donationId],[]]);
 assert.ok(!('sessionId' in seen.waiting.items[0]));assert.equal(seen.waiting.items[0].paidOn,'2026-12-31','the day the donor paid, not the day the event arrived');
 assert.deepEqual(ids((await queue(b)).waiting),[]);
 await assert.rejects(record(b,donationId),missing,'another tenant');
 await assert.rejects(record(a,flagged.donationId),conflict);
 const both=await Promise.all([record(a,donationId),record(a,donationId)]);
 assert.equal(both[0].giftId,both[1].giftId);assert.deepEqual(both.map(row=>row.created).sort(),[false,true]);
 await assert.rejects(record(a,donationId,other),conflict,'another donor cannot record it again');
 assert.deepEqual(await admin('SELECT idempotency_key,amount_cents::int AS amount,external_ref,payment_method FROM fundraising_gifts WHERE tenant_id=$1',[a.tenantId]),
  [{idempotency_key:'online:'+sessionId,amount:2500,external_ref:'ch_'+sessionId,payment_method:'credit_card'}]);
 seen=await queue(a);
 assert.deepEqual([ids(seen.waiting),ids(seen.recorded),seen.recorded.items[0].giftStatus],[[],[donationId],'posted']);
 assert.deepEqual((await a.run(auth=>giving.listPages(auth))).map(page=>page.slug),[slug]);
 assert.deepEqual(await b.run(auth=>giving.listPages(auth)),[]);
 await assert.rejects(giving.listDonations(a.helperAuth),isolated);await assert.rejects(giving.listPages(a.helperAuth),isolated);
});

// A monthly gift whose first payment went through, and one month of it.
async function monthly(giving,w,slug,over={}){
 const {tenantId,account}=w,{monthlyId}=await giving.reserveMonthly({tenantId,slug,...donor,amountMinor:2500,...over}),subscriptionId=unique('sub_');
 const move=(state,version,extra={})=>giving.saveMonthlyState({tenantId,monthlyId,subscriptionId,state,version,...extra});
 const charge=(invoiceId=unique('in_'),extra={})=>giving.reserveCharge({tenantId,account,monthlyId,invoiceId,amountMinor:2500,...extra});
 return {monthlyId,subscriptionId,move,charge,find:()=>giving.findMonthly({tenantId,account,monthlyId})};
}

test('a monthly gift starts on an open page, and its state moves by version until it is stopped for good',async t=>{
 const {giving,charity}=await setup(t),a=await charity(),b=await charity();
 await a.connect();await b.connect();
 const {slug}=await a.page(),m=await monthly(giving,a,slug);
 assert.deepEqual(await m.find(),{monthlyId:m.monthlyId,account:a.account,subscriptionId:null,state:'started',version:1,currency:'USD',provider:'stripe'});
 assert.equal(await giving.findMonthly({tenantId:a.tenantId,account:b.account,monthlyId:m.monthlyId}),null);
 assert.equal(await giving.findMonthly({tenantId:b.tenantId,account:b.account,monthlyId:m.monthlyId}),null);
 const bySubscription=(w,subscriptionId=m.subscriptionId)=>giving.findMonthly({tenantId:w.tenantId,account:w.account,subscriptionId});
 assert.equal(await bySubscription(a),null,'not linked yet');
 const start=over=>giving.reserveMonthly({tenantId:a.tenantId,slug,...donor,amountMinor:2500,...over});
 for(const amountMinor of [499,100001])await assert.rejects(start({amountMinor}),{code:C.INVALID});
 await assert.rejects(start({tenantId:b.tenantId}),missing);
 await assert.rejects(start({slug:(await a.page({status:'closed'})).slug}),missing);

 assert.equal(await m.move('active',1),true);assert.equal(await m.move('failing',1),false,'a lost race changes nothing');
 assert.equal(await m.move('failing',2),true);
 await assert.rejects(m.move('active',3,{subscriptionId:unique('sub_')}),conflict,'one subscription');
 assert.equal(await m.move('failing',3,{tenantId:b.tenantId}),false,'another tenant');
 assert.equal(await m.move('stopped',3),true);await assert.rejects(m.move('active',4),conflict,'stopped is final');
 const second=await monthly(giving,a,slug);
 await assert.rejects(second.move('active',1,{subscriptionId:m.subscriptionId}),conflict,'one gift for each subscription');
 for(const sql of ['UPDATE online_monthly_gifts SET amount_minor=1','UPDATE online_monthly_gifts SET donor_email=donor_email'])await assert.rejects(a.raw(sql),isolated,sql);
 await assert.rejects(a.raw("UPDATE online_monthly_gifts SET state='active',version=version+1,state_at=now() WHERE state='started'"),code('23514'),'no subscription');
});

test('monthly starts and one-time gifts share the daily limit, and months already promised do not count',async t=>{
 const {giving,charity}=await setup(t),a=await charity();
 await a.connect();
 const {slug}=await a.page({dailyLimit:3}),start=()=>giving.reserveMonthly({tenantId:a.tenantId,slug,...donor,amountMinor:2500});
 const m=await monthly(giving,a,slug);await m.move('active',1);
 for(let i=0;i<4;i++)await m.charge();
 const results=await Promise.allSettled([start(),a.reserve(slug),start(),a.reserve(slug),start()]);
 assert.equal(results.filter(row=>row.status==='fulfilled').length,2);
 await assert.rejects(start(),conflict);await assert.rejects(a.reserve(slug),conflict);
});

test('each invoice is one donation with what Stripe took, also after the page closed',async t=>{
 const {giving,charity,admin}=await setup(t),a=await charity(),b=await charity();
 await a.connect();await b.connect();
 const page=await a.page(),m=await monthly(giving,a,page.slug),invoice=unique('in_');
 await m.move('active',1);
 const both=await Promise.all([m.charge(invoice),m.charge(invoice)]);
 assert.equal(both[0].donationId,both[1].donationId);assert.deepEqual([both[0].sessionId,both[0].status],[invoice,'reserved']);
 assert.equal((await a.record(a.event(invoice,{type:'invoice.paid'}))).status,'paid');
 assert.equal((await m.charge(invoice)).status,'paid','asked again, nothing new');
 await a.run(auth=>giving.updatePage(auth,page.pageId,{...settings,expectedVersion:1,status:'closed'}));
 assert.equal(await giving.manageAccount(page.slug),a.account,'the supporter can still stop it');assert.equal(await giving.manageAccount('no-such-page'),null);
 await m.move('stopped',2);
 const late=await m.charge(undefined,{amountMinor:100001}),saved=await a.row(late.donationId);
 assert.deepEqual([saved.monthly_id,saved.donor_name,saved.donor_email,Number(saved.amount_minor)],[m.monthlyId,'Sam Lee','Sam@example.invalid',100001]);
 // A refund that came first: the invoice stands in for the charge.
 assert.equal((await a.record(a.event(late.sessionId,{type:'charge.refunded'}),{outcome:'review',reference:null,paidAt:null})).status,'review');
 await assert.rejects(m.charge(unique('in_'),{account:b.account}),missing);
 await assert.rejects(m.charge(unique('in_'),{tenantId:b.tenantId,account:b.account}),missing);
 // Skipping the repository: the donation must be what the monthly gift promised.
 const [{page_id}]=await admin('SELECT page_id FROM giving_pages WHERE public_slug=$1',[page.slug]);
 const raw=over=>a.raw(...insertSql('online_donations',{tenant_id:a.tenantId,donation_id:randomUUID(),page_id,provider:'stripe',provider_account_id:a.account,donor_name:'Sam Lee',
  donor_email:'Sam@example.invalid',amount_minor:2500,currency:'USD',session_id:unique('in_'),monthly_id:m.monthlyId,...over}));
 for(const [over,label] of [[{donor_name:'Someone Else'},'name'],[{donor_email:'other@example.invalid'},'email'],[{session_id:null},'no invoice'],[{monthly_id:randomUUID()},'unknown'],[{monthly_id:null},'closed page']])
  await assert.rejects(raw(over),refused,label);
 await assert.rejects(raw({page_id:randomUUID()}),code('23503'),'another page');
});

test('staff see monthly gifts and stop them, months are recurring gifts, and a backup restores them',async t=>{
 const {f,giving,charity,admin}=await setup(t),a=await charity(),b=await charity();
 await a.connect();await b.connect();
 const fundraising=createFundraisingService({moduleService:f.deps.moduleService,repository:createFundraisingRepository({tenantPool:f.tenantPool,auditService:f.deps.auditService})});
 const states=new Map(),connector={stopMonthly:async({subscriptionId})=>{states.set(subscriptionId,'stopped');},monthlyState:async({subscriptionId})=>states.get(subscriptionId)};
 const service=createGivingService({repository:giving,connector,appOrigin:'https://crm.example.test'}),queue=createDonationQueue({repository:giving,createGift:fundraising.createGift});
 const designationId=randomUUID();
 await a.q("INSERT INTO fundraising_designations(tenant_id,designation_id,name,status) VALUES($1,$2,'General','active')",[a.tenantId,designationId]);
 const {slug}=await a.page({designationId}),active=await monthly(giving,a,slug),failing=await monthly(giving,a,slug),started=await monthly(giving,a,slug);
 await active.move('active',1);await failing.move('failing',1);
 const list=w=>w.run(auth=>service.listMonthly(auth)),stop=(w,id)=>w.run(auth=>service.stopMonthly(auth,id));
 const seen=await list(a);
 assert.deepEqual(seen.items.map(row=>[row.monthlyId,row.state]),[[failing.monthlyId,'failing'],[active.monthlyId,'active']]);
 assert.deepEqual(Object.keys(seen.items[0]).sort(),['amountCents','currency','donorEmail','donorName','monthlyId','pageTitle','provider','since','state']);
 assert.deepEqual((await list(b)).items,[]);await assert.rejects(giving.listMonthly(a.helperAuth),isolated);
 await assert.rejects(giving.monthlyToStop(a.helperAuth,active.monthlyId),isolated);
 for(const [w,id] of [[b,active.monthlyId],[a,started.monthlyId],[a,randomUUID()]])await assert.rejects(stop(w,id),missing);
 assert.deepEqual(await stop(a,active.monthlyId),{state:'stopped'});assert.deepEqual(await stop(a,active.monthlyId),{state:'stopped'});
 assert.deepEqual(await a.q("SELECT count(*)::int n FROM wimblo_platform.sensitive_audit WHERE action='giving.monthly.stop'"),[{n:1}]);

 const {donationId,sessionId}=await active.charge();await a.record(a.event(sessionId,{type:'invoice.paid'}));
 assert.equal((await a.run(auth=>queue.listDonations(auth))).waiting.items[0].monthly,true);
 const partyId=await a.person();
 assert.equal((await a.run(auth=>queue.record(auth,donationId,{partyId,designationId}))).created,true);
 assert.deepEqual(await admin('SELECT gift_kind,idempotency_key FROM fundraising_gifts WHERE tenant_id=$1',[a.tenantId]),[{gift_kind:'recurring',idempotency_key:'online:'+sessionId}]);

 const visible=actor=>f.tenantPool.withTransaction(a.tenantId,async s=>{await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);return (await s.query('SELECT 1 FROM online_monthly_gifts')).rows.length;});
 assert.equal(await visible(a.identityId),3);assert.equal(await visible(a.helperId),0);
 assert.deepEqual((await b.raw('SELECT 1 FROM online_monthly_gifts')).rows,[]);
 const saved=await backup(f,a.tenantId);assert.equal(saved.dump.tenantData.online_monthly_gifts.length,3);
 await restoresEqual(saved);
});

test('a monthly gift is found by its subscription, every one can be listed, and it can be stopped while Payments is suspended',async t=>{
 const {f,giving,charity,admin}=await setup(t),a=await charity(),b=await charity();
 await a.connect();await b.connect();
 const {slug}=await a.page({dailyLimit:1000}),gifts=[];
 for(let n=0;n<103;n++){const gift=await monthly(giving,a,slug);await gift.move(n%3?'active':'failing',1);gifts.push(gift);}
 const [one]=gifts,by=w=>giving.findMonthly({tenantId:w.tenantId,account:w.account,subscriptionId:one.subscriptionId});
 assert.equal((await by(a)).monthlyId,one.monthlyId);assert.equal(await by(b),null);
 const list=after=>a.run(auth=>giving.listMonthly(auth,after)),first=await list(),last=first.items.at(-1);
 assert.equal(first.items.length,100);assert.ok(first.next.startsWith('active.')&&first.next.endsWith(last.monthlyId));
 // The last gift shown moves to the end: the rest still follows from where it was.
 await gifts.find(gift=>gift.monthlyId===last.monthlyId).move('stopped',2);
 const rest=await list(first.next);
 assert.equal(rest.next,null);
 assert.deepEqual([...new Set([...first.items,...rest.items].map(row=>row.monthlyId))].sort(),gifts.map(gift=>gift.monthlyId).sort());
 assert.deepEqual(rest.items.map(row=>row.state),['active','active','active','stopped']);
 for(const after of ['','x','active.1.x',first.next+"'",['a']])await assert.rejects(list(after),{code:C.INVALID},String(after));
 assert.deepEqual((await b.run(auth=>giving.listMonthly(auth,first.next))).items,[],'a cursor opens no other workspace');

 const states=new Map(),connector={stopMonthly:async({subscriptionId})=>{states.set(subscriptionId,'stopped');},monthlyState:async({subscriptionId})=>states.get(subscriptionId)??'active'};
 const service=createGivingService({repository:giving,connector,appOrigin:'https://crm.example.test'});
 for(const [n,state] of ['suspended','retiring'].entries()){
  await admin("UPDATE wimblo_platform.tenant_modules SET state=$2 WHERE tenant_id=$1 AND module_key='payments'",[a.tenantId,state]);
  assert.deepEqual(await a.run(auth=>service.stopMonthly(auth,gifts[n+1].monthlyId)),{state:'stopped'},state);
  await assert.rejects(giving.monthlyToStop(a.helperAuth,one.monthlyId),isolated);
  await assert.rejects(a.run(auth=>giving.donationToRecord(auth,randomUUID())),isolated,'recording still waits');
 }
 assert.deepEqual(await a.q("SELECT count(*)::int n FROM wimblo_platform.sensitive_audit WHERE action='giving.monthly.stop'"),[{n:2}]);
});
