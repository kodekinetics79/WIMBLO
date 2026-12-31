// Free places confirmed by an emailed link, against real PostgreSQL: the hold, the link, the guard and the upgrade.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {createRegistrationRepository} from '../../server/production/registration/registrationRepository.js';
import {createRegistrationService} from '../../server/production/registration/registrationService.js';
import {createEventsRepository} from '../../server/production/eventsRepository.js';
import {createEventsService} from '../../server/production/eventsService.js';
import {MIGRATIONS} from '../../server/persistence/index.js';
import {PERSISTENCE_CODES as C} from '../../server/persistence/contract.js';
import {mergeFixture,backup,restoresEqual} from './partyMergeFixture.js';
import {ticketTools} from './eventTicketFixture.js';

const conflict={code:C.CONFLICT},constraint=name=>error=>error.code===C.CONFLICT&&error.detail?.constraint===name;
// Refused by the guard or by a check on the table.
const refused=error=>error.code===C.CONFLICT||/check constraint/.test(error.message);
const sha256=value=>createHash('sha256').update(value).digest('hex');

async function setup(t,{upTo}={}){
 const f=await mergeFixture(t,{upTo}),repository=createRegistrationRepository(f.deps),sent=[],mail={fail:false};
 const events=createEventsService({repository:createEventsRepository(f.deps)});
 const services=[async message=>{if(mail.fail)throw new Error('no');sent.push(message);},null]
  .map(deliverLink=>createRegistrationService({repository,deliverLink,appOrigin:'https://crm.example.test'}));
 const charity=async()=>{
  const w=await f.world({modules:['core','events']}),tools=ticketTools(f,w);
  const change=(action,body={},more={})=>w.run(auth=>events.mutate({auth,action,body:{requestId:randomUUID(),...body},...more}));
  const detail=eventId=>w.run(auth=>events.get({auth,eventId}));
  const published=async(ticket={},options)=>{
   const event=await tools.event([{...tools.free,...ticket}],options);await change('public-page',{status:'open'},{eventId:event.eventId});
   const {slug}=(await detail(event.eventId)).publicPage,ticketTypeId=event.tickets[0].ticketTypeId;
   const ask=(over={},service=services[0])=>service.checkout(slug,{requestKey:randomUUID(),ticketTypeId,name:'Sam Lee',email:'sam@example.invalid',...over});
   const rows=()=>w.q('SELECT * FROM event_online_registrations WHERE event_id=$1 ORDER BY created_at',[event.eventId]);
   const left=async()=>(await repository.publicPage(slug)).tickets[0].available;
   return {...event,slug,ticketTypeId,ask,rows,left,confirm:(token=sent.at(-1).token)=>services[0].confirm(slug,{token})};
  };
  const expire=()=>f.owner.withAdminSession(async s=>{
   await s.query('ALTER TABLE event_online_registrations DISABLE TRIGGER USER');
   await s.query("UPDATE event_online_registrations SET held_until=now()-interval '1 second' WHERE tenant_id=$1 AND status='held'",[w.tenantId]);
   await s.query('ALTER TABLE event_online_registrations ENABLE TRIGGER USER');
  });
  return {...w,tools,change,detail,published,expire};
 };
 return {f,repository,charity,sent,mail,services};
}

test('a free place is held until its link is used, and then it is confirmed once and for all',async t=>{
 const {f,charity,sent}=await setup(t),a=await charity(),page=await a.published({},{capacity:2});
 assert.deepEqual(await page.ask(),{status:'check_email'});
 const [held]=await page.rows(),{token}=sent[0];
 assert.deepEqual([held.status,held.confirmation_sha256,held.held_until-held.created_at],['held',sha256(token),30*60_000]);
 assert.equal(await page.left(),1,'the place is kept meanwhile');
 assert.deepEqual((await a.detail(page.eventId)).online.map(r=>[r.status,r.amountMinor]),[['held',0]]);
 assert.deepEqual(await page.confirm('A'.repeat(43)),{confirmed:false});
 assert.deepEqual(await page.confirm(),{confirmed:true});assert.deepEqual(await page.confirm(),{confirmed:true});
 assert.equal((await page.rows())[0].status,'confirmed');
 // Used after its time it still answers, because the place is confirmed.
 const added=await a.change('add-online',{partyId:await a.person('Sam Lee')},{eventId:page.eventId,onlineId:held.online_id});
 assert.ok(added.registrationId);assert.deepEqual(await page.confirm(),{confirmed:true});
 await page.ask();
 await restoresEqual(await backup(f,a.tenantId));
});

test('a place nobody confirms is free again when its time is up, and the old link no longer works',async t=>{
 const {charity,mail,sent}=await setup(t),a=await charity(),page=await a.published({},{capacity:1}),body={requestKey:randomUUID()};
 await page.ask(body);const {token}=sent[0];
 await assert.rejects(page.ask(),constraint('event_online_full'));
 await a.expire();
 assert.equal(await page.left(),1);assert.deepEqual((await a.detail(page.eventId)).online,[]);
 assert.deepEqual(await page.confirm(token),{confirmed:false});
 await assert.rejects(page.ask(body),{code:C.INVALID},'the same request cannot bring it back');
 assert.deepEqual(await page.ask(),{status:'check_email'});assert.deepEqual(await page.confirm(),{confirmed:true});
 assert.deepEqual(await page.confirm(token),{confirmed:false},'the place went to someone else');
 // Released by staff, or because the email was refused: the link is dead and the place free.
 const other=await a.published({},{capacity:1});await other.ask();
 await a.change('release-online',{},{eventId:other.eventId,onlineId:(await other.rows())[0].online_id});
 assert.deepEqual(await other.confirm(),{confirmed:false});assert.equal(await other.left(),1);
 mail.fail=true;await assert.rejects(other.ask(),{code:C.INVALID});assert.equal(await other.left(),1);
 // A link belongs to its own event.
 mail.fail=false;await other.ask();assert.deepEqual(await page.confirm(),{confirmed:false});
 await a.change('public-page',{status:'closed'},{eventId:other.eventId});
 assert.deepEqual(await other.confirm(),{confirmed:false},'the page was closed');
});

test('a lapsed hold stays with staff while somebody waits, so that releasing it lets them in',async t=>{
 const {charity}=await setup(t),a=await charity(),page=await a.published({},{capacity:1});
 await page.ask();
 const added=await a.change('register',{partyId:await a.person('Alex Roe'),ticketTypeId:page.ticketTypeId},{eventId:page.eventId});
 await a.expire();
 const [shown]=(await a.detail(page.eventId)).online;
 assert.deepEqual([shown.status,shown.overdue],['held',true]);
 const released=await a.change('release-online',{},{eventId:page.eventId,onlineId:shown.onlineId});
 assert.equal(released.promotedRegistrationId,added.registrationId);
 assert.deepEqual((await a.detail(page.eventId)).online,[]);
});

test('the database refuses a free place that skips its link, and two presses confirm one place',async t=>{
 const {charity,sent}=await setup(t),a=await charity(),page=await a.published({},{capacity:9});
 const insert=over=>{const row={tenant_id:a.tenantId,online_id:randomUUID(),event_id:page.eventId,ticket_type_id:page.ticketTypeId,name:'Sam',email:'sam@example.invalid',amount_minor:0,status:'held',
   confirmation_sha256:sha256(randomUUID()),request_key:randomUUID(),minutes:30,...over},{minutes,...rest}=row,names=Object.keys(rest);
  return a.q(`INSERT INTO event_online_registrations(${names},held_until) VALUES(${names.map((_,i)=>`$${i+1}`)},${minutes===null?'NULL':`now()+interval '${minutes} minutes'`})`,Object.values(rest));};
 for(const over of [{confirmation_sha256:null},{minutes:31},{minutes:null},{status:'confirmed'},{status:'confirmed',minutes:null},{confirmation_sha256:'x'}])
  await assert.rejects(insert(over),refused,JSON.stringify(over));
 await insert({});
 for(const sql of ["UPDATE event_online_registrations SET confirmation_sha256=NULL","UPDATE event_online_registrations SET held_until=now()+interval '1 day'"])
  await assert.rejects(a.q(sql),{code:C.ISOLATION},sql);
 for(const sql of ["UPDATE event_online_registrations SET session_id='cs_test_1'","UPDATE event_online_registrations SET status='full'","UPDATE event_online_registrations SET status='review'"])
  await assert.rejects(a.q(sql),refused,sql);
 await a.expire();
 await assert.rejects(a.q("UPDATE event_online_registrations SET status='confirmed'"),conflict,'its time is up');
 await page.ask();
 const together=await Promise.all(Array.from({length:5},()=>page.confirm(sent.at(-1).token)));
 assert.ok(together.every(answer=>answer.confirmed));
 assert.deepEqual((await page.rows()).map(row=>row.status).sort(),['confirmed','held']);
});

test('without email a free place is confirmed at once, as before',async t=>{
 const {charity,services,sent}=await setup(t),a=await charity(),page=await a.published();
 assert.deepEqual(await page.ask({},services[1]),{status:'confirmed'});assert.equal(sent.length,0);
 const [row]=await page.rows();assert.deepEqual([row.status,row.confirmation_sha256,row.held_until],['confirmed',null,null]);
});

test('an upgrade from 109 keeps every registration and lets the running release go on',async t=>{
 const {f,charity}=await setup(t,{upTo:109}),a=await charity(),page=await a.published();
 // As the release before this one writes it.
 const plant=email=>a.q(`INSERT INTO event_online_registrations(tenant_id,online_id,event_id,ticket_type_id,name,email,amount_minor,status,request_key)
  VALUES($1,$2,$3,$4,'Sam Lee',$5,0,'confirmed',$6)`,[a.tenantId,randomUUID(),page.eventId,page.ticketTypeId,email,randomUUID()]);
 await plant('before@example.invalid');
 const before=await page.rows();
 const guards=()=>f.owner.withAdminSession(s=>s.query("SELECT proname,prosecdef,proconfig,proacl::text FROM pg_proc WHERE proname='wimblo_crm_event_online_guard'")).then(r=>r.rows);
 const guard=await guards();
 assert.deepEqual((await f.migrate()).applied.map(entry=>entry.version),MIGRATIONS.slice(109).map(entry=>entry.version));
 assert.deepEqual(await page.rows(),before.map(row=>({...row,confirmation_sha256:null})));assert.deepEqual(await guards(),guard);
 // The old release goes on confirming free places directly until it is replaced.
 await plant('during@example.invalid');
 await page.ask();assert.deepEqual(await page.confirm(),{confirmed:true});
});
