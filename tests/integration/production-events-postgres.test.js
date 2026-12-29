import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
async function login(t,origin,{email,password,secret},grant){
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const client=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,extraHTTPHeaders:{Origin:origin},maxRedirects:0});
 t.after(()=>client.dispose());
 const {challengeToken}=await (await client.post('/api/auth/login',{data:{email,password}})).json();
 const verified=await client.post('/api/auth/mfa/verify',{data:{challengeToken,code:totp(secret)}});
 assert.equal(verified.status(),200);
 let {csrfToken}=await verified.json();
 if(grant){
  const {membershipId}=await grant();
  const switched=await client.post('/api/auth/tenant',{data:{membershipId},headers:{'X-CSRF-Token':csrfToken}});
  assert.equal(switched.status(),200);
  ({csrfToken}=await switched.json());
 }
 return async(url,data,expected=200,method=data?'POST':'GET',extraHeaders={})=>{
  const response=await client.fetch(url,{method,data,headers:{'X-CSRF-Token':csrfToken,...extraHeaders}});
  const status=response.status(),body=await response.json();
  if(expected?.status)return assert.deepEqual({status,body},expected);
  if(expected!==null)assert.equal(status,expected,method+' '+url+' '+JSON.stringify(body));
  if(status>=400&&status<500)assert.deepEqual(body,{error:'This could not be done. Refresh the page, check what you entered and try again. If it still fails, ask your workspace owner.',code:'REQUEST_REFUSED'});
  return expected===null?{status,body}:body;
 };
}

const base='/api/events';
const key=()=>({requestId:randomUUID()});
const change=(expectedVersion=1)=>({...key(),expectedVersion});
const cancel=(expectedVersion=1)=>({...change(expectedVersion),reason:'Private schedule conflict'});
const registration=(partyId,ticketTypeId)=>({...key(),partyId,ticketTypeId});
const create=(over={})=>({...key(),name:'Community workshop',location:'North room',
 startsAt:'2027-04-05T13:00:00.000Z',endsAt:'2027-04-05T15:00:00.000Z',capacity:2,
 ticketTypes:[{name:'Studio',capacity:1},{name:'General',capacity:2}],...over});
const checkReceipt=(result,request,eventId,registrationId=null,changes={})=>assert.deepEqual(result,{
 requestId:request.requestId,eventId,registrationId,promotedRegistrationId:null,alreadyCheckedIn:false,replayed:false,...changes
});
const getRegistration=(detail,id)=>detail.registrations.find(r=>r.registrationId===id);
const counts=detail=>[detail.event.confirmedCount,detail.event.waitlistedCount,detail.event.checkedInCount];

test('Event registration, capacity, waitlists and attendance over authenticated HTTPS and PostgreSQL',async t=>{
 const {origin,accounts,tenantPool,grantMembership,database}=await createProductionHarness(root,cleanup=>t.after(cleanup),{includeStaff:true,includeEvents:true});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [owner,staff,viewer,other]=await Promise.all([a.owner,a.staff,a.viewer,b.owner].map(user=>login(t,origin,user)));
 const admin=await login(t,origin,b.viewer,()=>grantMembership({tenantId,identityId:b.viewer.identityId,role:'admin'}));
 const rows=async(sql,...params)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...params]))).rows;
 const person=async(name,status='active',actor=owner)=>(await actor('/api/crm/people',{
  firstName:name,lastName:'Local',displayName:name+' Local',status},201)).party.partyId;
 const [ada,bea,cal,dia,eli,fay]=await Promise.all(['Ada','Bea','Cal','Dia','Eli','Fay'].map(name=>person(name)));
 const inactive=await person('Inactive','inactive'),foreign=await person('Casey','active',other);
 const {party:org}=await owner('/api/crm/organizations',{displayName:'Synthetic Foundation',legalName:'Synthetic Foundation'},201);
 const email='ada-private@example.invalid';
 await owner('/api/crm/parties/'+ada+'/contacts',{type:'email',value:email},201);
 const requests=()=>rows('SELECT request_id,actor_identity_id,request_sha256,result FROM event_requests WHERE tenant_id=$1 ORDER BY request_id');
 const audit=()=>rows("SELECT transaction_key,actor_identity_id,action,target_type,target_id,details FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND action LIKE 'events.%' ORDER BY audit_id");
 const systemState=async()=>rows(`SELECT
  (SELECT count(*) FROM wimblo_platform.durable_jobs WHERE tenant_id=$1) AS jobs,
  (SELECT count(*) FROM crm_tasks WHERE tenant_id=$1) AS tasks,
  (SELECT count(*) FROM fundraising_gifts WHERE tenant_id=$1) AS gifts,
  (SELECT count(*) FROM fundraising_receipts WHERE tenant_id=$1) AS receipts`);
 const original=await systemState();
 const input=create();
 await t.test('strict free-event creation, CSRF and viewer restrictions fail before a write',async()=>{
  assert.deepEqual(await viewer(base),{events:[]});
  await viewer(base,input,403);
  await staff(base,input,403,'POST',{'X-CSRF-Token':'invalid'});
  for(const fields of [
   {endsAt:input.startsAt},{capacity:0},{capacity:10001},{ticketTypes:[]},{priceCents:2500},
   {ticketTypes:[{name:'Room',capacity:1},{name:'room',capacity:1}]},
   {ticketTypes:[{name:'Room',capacity:3}]},{ticketTypes:[{name:'Room',capacity:1,priceCents:1}]}
  ])await owner(base,create(fields),400);
  assert.deepEqual(await requests(),[]);
  assert.deepEqual(await audit(),[]);
 });

 const created=await staff(base,input,201),{eventId}=created;
 checkReceipt(created,input,eventId);
 const path=base+'/'+eventId,register=path+'/registrations';
 const route=(id,action)=>register+'/'+id+'/'+action;
 const initial=await viewer(path);
 const ticket=name=>initial.ticketTypes.find(type=>type.name===name).ticketTypeId;
 const studio=ticket('Studio'),general=ticket('General');
 const secondInput=create({name:'Evening workshop',startsAt:'2027-04-05T18:00:00.000Z',endsAt:'2027-04-05T20:00:00.000Z',
  capacity:1,ticketTypes:[{name:'Studio',capacity:1},{name:'General',capacity:1}]});
 const second=await admin(base,secondInput,201),secondPath=base+'/'+second.eventId;
 const secondTickets=(await staff(secondPath)).ticketTypes;
 await t.test('create replay belongs to its actor and payload, and the detail is readable only inside the tenant',async()=>{
  assert.deepEqual(initial.event,{eventId,name:input.name,location:input.location,startsAt:input.startsAt,endsAt:input.endsAt,
   capacity:2,status:'open',version:1,confirmedCount:0,waitlistedCount:0,checkedInCount:0});
  assert.deepEqual(initial.registrations,[]);
  assert.deepEqual(initial.history.map(h=>h.action),['created']);
  assert.equal(initial.history[0].actorIdentityId,a.staff.identityId);
  assert.deepEqual((await viewer(base)).events.map(e=>e.eventId),[second.eventId,eventId]);
  assert.deepEqual(await staff(base,input),{...created,replayed:true});
  await staff(base,{...input,name:'Different'},409);
  await owner(base,input,409);
  await other(path,undefined,404);
  assert.deepEqual(await other(base),{events:[]});
  await other(register,registration(foreign,studio),404);
  await viewer(register,registration(ada,studio),403);
  await owner(register,registration(foreign,studio),404);
  await owner(register,registration(ada,secondTickets[0].ticketTypeId),404);
  await owner(register,registration(inactive,studio),409);
  await owner(register,registration(org.partyId,studio),409);
  assert.deepEqual(await owner(path),initial);
 });

 await t.test('simultaneous last-seat requests across ticket types keep one confirmed and one waiting',async()=>{
  const url=secondPath+'/registrations';
  const competing=[registration(ada,secondTickets[0].ticketTypeId),registration(bea,secondTickets[1].ticketTypeId)];
  const attempts=await Promise.all([staff(url,competing[0],201),owner(url,competing[1],201)]);
  assert.notEqual(attempts[0].registrationId,attempts[1].registrationId);
  const detail=await viewer(secondPath);
  assert.deepEqual(counts(detail),[1,1,0]);
  assert.deepEqual(detail.registrations.map(r=>r.status).sort(),['confirmed','waitlisted']);
  assert.equal(detail.ticketTypes.reduce((n,t)=>n+t.confirmedCount,0),1);
  const queued=await rows('SELECT queue_number::int AS position,status FROM event_registrations WHERE tenant_id=$1 AND event_id=$2 ORDER BY queue_number',second.eventId);
  assert.deepEqual(queued,[{position:1,status:'confirmed'},{position:2,status:'waitlisted'}]);
  await owner(route(attempts[0].registrationId,'cancel'),cancel(),404);
  await owner(route(attempts[1].registrationId,'check-in'),change(),404);
  assert.deepEqual(await staff(secondPath),detail);
 });

 const first=registration(ada,studio);
 const pair=await Promise.all([staff(register,first,null),staff(register,first,null)]);
 assert.deepEqual(pair.map(r=>r.status).sort(),[200,201],JSON.stringify(pair));
 const registered=pair.find(r=>r.status===201).body,{registrationId:adaId}=registered;
 checkReceipt(registered,first,eventId,adaId);
 assert.deepEqual(pair.find(r=>r.status===200).body,{...registered,replayed:true});
 const enroll=async(id,type)=>(await owner(register,registration(id,type),201)).registrationId;
 const beaId=await enroll(bea,studio),calId=await enroll(cal,general),diaId=await enroll(dia,general);
 const eliId=await enroll(eli,general),fayId=await enroll(fay,general);
 await t.test('ticket capacity applies before the event fills, and contacts and duplicate registrations stay out',async()=>{
  await staff(register,registration(ada,general),409);
  await owner(register,first,409);
  await staff(register,{...first,partyId:cal},409);
  const detail=await viewer(path);
  assert.deepEqual(counts(detail),[2,4,0]);
  assert.deepEqual([adaId,beaId,calId,diaId,eliId,fayId].map(id=>getRegistration(detail,id).status),
   ['confirmed','waitlisted','confirmed','waitlisted','waitlisted','waitlisted']);
  const entry=getRegistration(detail,adaId);
  assert.deepEqual(entry,{registrationId:adaId,ticketTypeId:studio,partyId:ada,displayName:'Ada Local',status:'confirmed',version:1,
   createdAt:new Date(entry.createdAt).toISOString(),checkedInAt:null,cancelledAt:null,creditMinor:0,creditVersion:0,onlineMinor:0,dueMinor:0});
  assert.equal(JSON.stringify(detail).includes(email),false);
  for(const type of detail.ticketTypes)assert.deepEqual([type.confirmedCount,type.waitlistedCount],type.ticketTypeId===studio?[1,1]:[1,3]);
  await viewer(route(calId,'cancel'),cancel(),403);
  await viewer(route(adaId,'check-in'),change(),403);
  await owner(route(eliId,'check-in'),change(),409);
  await owner(route(calId,'cancel'),cancel(2),409);
  await owner(route(calId,'cancel'),{...cancel(),reason:'  '},400);
  assert.deepEqual(await owner(path),detail);
 });

 await owner('/api/crm/parties/'+dia,{status:'inactive',expectedVersion:1},200,'PATCH');
 const release=cancel(),releasePath=route(calId,'cancel');
 await t.test('an audit failure during promotion rolls back cancellation, capacity, activities and retry key',async()=>{
  const before=await owner(path),priorKeys=await requests(),priorAudit=await audit();
  const url=localDatabaseUrl();url.pathname='/'+database;
  const db=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1});
  try{
   await db.withAdminSession(async session=>{
    await session.query(`CREATE FUNCTION refuse_event_audit() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN IF NEW.action='events.promoted' THEN RAISE EXCEPTION 'Synthetic event audit failure'; END IF; RETURN NEW; END $$`);
    await session.query('CREATE TRIGGER refuse_event_audit BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION refuse_event_audit()');
   });
   const result=await admin(releasePath,release,null);
   assert.ok([500,503].includes(result.status),JSON.stringify(result));
   assert.deepEqual(await owner(path),before);
   assert.deepEqual(await requests(),priorKeys);
   assert.deepEqual(await audit(),priorAudit);
  }finally{
   try{await db.withAdminSession(async session=>{
    await session.query('DROP TRIGGER IF EXISTS refuse_event_audit ON wimblo_platform.sensitive_audit');
    await session.query('DROP FUNCTION IF EXISTS refuse_event_audit()');
   });}finally{await db.end();}
  }
 });

 await t.test('cancellation promotes the oldest eligible active person whose ticket fits and replays atomically',async()=>{
  const result=await admin(releasePath,release);
  checkReceipt(result,release,eventId,calId,{promotedRegistrationId:eliId});
  const detail=await viewer(path);
  assert.deepEqual(counts(detail),[2,3,0]);
  assert.equal(getRegistration(detail,beaId).status,'waitlisted','Studio still full');
  assert.equal(getRegistration(detail,diaId).status,'waitlisted','inactive party stays unpromoted');
  assert.equal(getRegistration(detail,fayId).status,'waitlisted','later arrival cannot skip Eli');
  const promoted=getRegistration(detail,eliId),cancelled=getRegistration(detail,calId);
  assert.deepEqual([promoted.status,promoted.version,cancelled.status,cancelled.version],['confirmed',2,'cancelled',2]);
  assert.equal(new Date(cancelled.cancelledAt).toISOString(),cancelled.cancelledAt);
  assert.equal(JSON.stringify(detail).includes(release.reason),false);
  const actions=(await audit()).filter(e=>e.transaction_key===release.requestId);
  assert.deepEqual(actions.map(e=>e.action).sort(),['events.cancelled','events.promoted']);
  assert.ok(actions.every(e=>e.actor_identity_id===b.viewer.identityId));
  assert.equal(actions.find(e=>e.action==='events.promoted').target_id,eliId);
  assert.deepEqual(await admin(releasePath,release),{...result,replayed:true});
  await admin(releasePath,{...release,reason:'Different reason'},409);
  await admin(releasePath,cancel(2),409);
  await owner(route(eliId,'check-in'),change(1),409);
  assert.deepEqual(await staff(path),detail);
  const leave=cancel();
  checkReceipt(await staff(route(fayId,'cancel'),leave),leave,eventId,fayId);
  const freeStudio=cancel();
  checkReceipt(await owner(route(adaId,'cancel'),freeStudio),freeStudio,eventId,adaId,{promotedRegistrationId:beaId});
  const latest=await owner(path);
  assert.deepEqual(counts(latest),[2,1,0]);
  assert.equal(getRegistration(latest,beaId).status,'confirmed');
  assert.equal(getRegistration(latest,beaId).version,2);
  assert.equal(getRegistration(latest,fayId).status,'cancelled');
  assert.deepEqual(await staff(register,first),{...registered,replayed:true});
  const rejoined=await enroll(ada,general);
  assert.notEqual(rejoined,adaId);
  assert.equal(getRegistration(await staff(path),rejoined).status,'waitlisted');
 });

 const scan=route(eliId,'check-in');
 await t.test('simultaneous scans and fresh retries return one attendance record and consume one seat',async()=>{
  const keys=[change(2),change(2)];
  const results=await Promise.all(keys.map(body=>staff(scan,body)));
  assert.deepEqual(results.map(result=>result.alreadyCheckedIn).sort(),[false,true]);
  for(const [i,result] of results.entries()){
   checkReceipt(result,keys[i],eventId,eliId,{alreadyCheckedIn:result.alreadyCheckedIn});
   assert.deepEqual(await staff(scan,keys[i]),{...result,replayed:true});
  }
  const repeat=change(3);
  checkReceipt(await owner(scan,repeat),repeat,eventId,eliId,{alreadyCheckedIn:true});
  const detail=await viewer(path),entry=getRegistration(detail,eliId);
  assert.equal(entry.status,'checked_in');
  assert.equal(entry.version,3);
  assert.equal(new Date(entry.checkedInAt).toISOString(),entry.checkedInAt);
  assert.equal(detail.history.filter(e=>e.action==='checked_in').length,1);
  assert.deepEqual(counts(detail),[2,2,1]);
  assert.equal(detail.ticketTypes.reduce((n,t)=>n+t.confirmedCount,0),2);
  await admin(route(eliId,'cancel'),cancel(3),409);
  assert.deepEqual(await owner(path),detail);
 });

 await t.test('tenant SQL enforces isolation, immutable history, capacity and registration transitions',async()=>{
  for(const table of ['event_sessions','event_ticket_types','event_registrations','event_activities','event_requests']){
   const hidden=await tenantPool.withTenantSession(b.tenantId,db=>db.query('SELECT tenant_id FROM '+table));
   assert.deepEqual(hidden.rows,[]);
  }
  const deny=(sql,code,...args)=>assert.rejects(()=>tenantPool.withTransaction(tenantId,async db=>{
   await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[a.staff.identityId]);
   await db.query(sql,[tenantId,...args]);
   await db.query('SET CONSTRAINTS ALL IMMEDIATE');
  }),error=>error.detail?.pgCode===code);
  await deny('DELETE FROM event_activities WHERE tenant_id=$1','42501');
  await deny("UPDATE event_requests SET result='{}'::jsonb WHERE tenant_id=$1",'42501');
  await deny('UPDATE event_ticket_types SET capacity=10 WHERE tenant_id=$1','42501');
  await deny("UPDATE event_registrations SET status='confirmed',version=version+1 WHERE tenant_id=$1 AND registration_id=$2",'23514',eliId);
  const waiting=(await owner(path)).registrations.find(r=>r.partyId===ada&&r.status==='waitlisted');
  await deny("UPDATE event_registrations SET status='confirmed',version=version+1 WHERE tenant_id=$1 AND registration_id=$2",'23514',waiting.registrationId);
 });

 await t.test('owner or admin closes once, preserving attendance and allowing only exact retries',async()=>{
  const close=path+'/close',body=change();
  await viewer(close,body,403);
  await staff(close,body,403);
  await owner(close,change(2),409);
  const result=await admin(close,body);
  checkReceipt(result,body,eventId);
  const closed=await viewer(path);
  assert.equal(closed.event.status,'closed');
  assert.equal(closed.event.version,2);
  assert.deepEqual(counts(closed),[2,2,1]);
  assert.deepEqual(await admin(close,body),{...result,replayed:true});
  await owner(close,change(2),409);
  await staff(register,registration(cal,general),409);
  await staff(route(beaId,'cancel'),cancel(2),409);
  await staff(route(beaId,'check-in'),change(2),409);
  await staff(scan,change(3),409);
  assert.deepEqual(await staff(register,first),{...registered,replayed:true});
  assert.deepEqual(await viewer(path),closed);
  assert.deepEqual((await owner(base)).events.find(e=>e.eventId===eventId),closed.event);
 });

 await t.test('a reactivated waiter takes the vacant seat before a new arrival, once even on replay',async()=>{
  const {eventId:id}=await owner(base,create({name:'One-seat session',capacity:1,ticketTypes:[{name:'General',capacity:1}]}),201);
  const session=base+'/'+id,url=session+'/registrations';
  const [{ticketTypeId}]=(await owner(session)).ticketTypes;
  const [first,waiting,arrival]=await Promise.all(['Gloria','Hugo','Ines'].map(name=>person(name)));
  const {registrationId:firstId}=await staff(url,registration(first,ticketTypeId),201);
  const {registrationId:waitingId}=await staff(url,registration(waiting,ticketTypeId),201);
  const setStatus=(status,expectedVersion)=>owner('/api/crm/parties/'+waiting,{status,expectedVersion},200,'PATCH');
  await setStatus('inactive',1);
  const leave=cancel();
  checkReceipt(await staff(url+'/'+firstId+'/cancel',leave),leave,id,firstId);
  const vacancy=await viewer(session);
  assert.deepEqual(counts(vacancy),[0,1,0]);
  assert.equal(getRegistration(vacancy,waitingId).status,'waitlisted');
  await setStatus('active',2);
  const body=registration(arrival,ticketTypeId),result=await staff(url,body,201);
  checkReceipt(result,body,id,result.registrationId,{promotedRegistrationId:waitingId});
  const detail=await viewer(session);
  assert.deepEqual(counts(detail),[1,1,0]);
  const queue=await rows(`SELECT queue_number::int AS position,registration_id,status,version FROM event_registrations
   WHERE tenant_id=$1 AND event_id=$2 ORDER BY queue_number`,id);
  assert.deepEqual(queue,[
   {position:1,registration_id:firstId,status:'cancelled',version:2},
   {position:2,registration_id:waitingId,status:'confirmed',version:2},
   {position:3,registration_id:result.registrationId,status:'waitlisted',version:1}
  ]);
  assert.deepEqual(detail.history.filter(e=>e.action==='promoted').map(e=>e.registrationId),[waitingId]);
  assert.deepEqual(await staff(url,body),{...result,replayed:true});
  assert.deepEqual(await owner(session),detail);
  const changes=(await audit()).filter(e=>e.transaction_key===body.requestId);
  assert.deepEqual(changes.map(e=>e.action).sort(),['events.promoted','events.waitlisted']);
  assert.equal(changes.find(e=>e.action==='events.promoted').target_id,waitingId);
  await setStatus('inactive',3);
  await staff(url+'/'+waitingId+'/check-in',change(2),409);
  assert.deepEqual(counts(await viewer(session)),[1,1,0]);
 });

 await t.test('a deceased person cannot register or check in even if the CRM party status is active',async()=>{
  const {party}=await owner('/api/crm/people',{firstName:'Jules',lastName:'Local',displayName:'Jules Local',status:'active',isDeceased:true},201);
  const url=secondPath+'/registrations';
  await staff(url,registration(party.partyId,secondTickets[0].ticketTypeId),409);
  const confirmed=(await owner(secondPath)).registrations.find(r=>r.status==='confirmed');
  // The CRM HTTP patch changes party status only. Simulate a subsequent person record update in this isolated tenant.
  const changed=await rows('UPDATE people SET is_deceased=true WHERE tenant_id=$1 AND party_id=$2 RETURNING party_id',confirmed.partyId);
  assert.equal(changed.length,1);
  const before=await viewer(secondPath);
  await staff(url+'/'+confirmed.registrationId+'/check-in',change(confirmed.version),409);
  assert.deepEqual(await viewer(secondPath),before);
 });

 await t.test('each event activity has one matching actor and audit with no contact, payment or outbound effects',async()=>{
  const ledger=await audit(),keys=await requests();
  const entries=await rows('SELECT * FROM event_activities WHERE tenant_id=$1');
  assert.equal(ledger.length,entries.length);
  assert.deepEqual([...new Set(entries.map(e=>e.action))].sort(),['cancelled','checked_in','closed','created','promoted','registered','waitlisted']);
  for(const item of ledger){
   const request=keys.find(r=>r.request_id===item.transaction_key);
   assert.equal(request.actor_identity_id,item.actor_identity_id);
   assert.match(request.request_sha256,/^[a-f0-9]{64}$/);
   const eventAction=item.action.slice('events.'.length);
   const isEvent=['created','closed'].includes(eventAction);
   assert.equal(item.target_type,isEvent?'event':'event_registration');
   assert.equal(entries.filter(e=>e.action===eventAction&&e.actor_identity_id===item.actor_identity_id&&
    (isEvent?e.event_id:e.registration_id)===item.target_id).length,1);
  }
  const detail=await viewer(path);
  assert.deepEqual(detail.history.map(h=>h.activityId).sort(),entries.filter(e=>e.event_id===eventId).map(e=>e.activity_id).sort());
  for(const secret of [email,release.reason])assert.equal(JSON.stringify(ledger).includes(secret),false);
  assert.deepEqual(await systemState(),original);
 });

 await t.test('suspension blocks mutations and replay without changing any request, audit or registration',async()=>{
  const modules=createModuleService({tenantPool});
  const enabled=(await modules.list(tenantId)).find(m=>m.code==='events');
  const priorKeys=await requests(),priorAudit=await audit();
  const before=await rows('SELECT * FROM event_registrations WHERE tenant_id=$1 ORDER BY registration_id');
  await modules.suspend({tenantId,code:'events',reason:'Synthetic suspension',expectedVersion:enabled.version});
  const suspended={status:403,body:{error:'Capability is unavailable for this action.',code:'MODULE_UNAVAILABLE',module:'events',state:'suspended'}};
  await staff(base,input,suspended);
  await owner(base,create(),suspended);
  await admin(secondPath+'/close',change(),suspended);
  assert.deepEqual(await requests(),priorKeys);
  assert.deepEqual(await audit(),priorAudit);
  assert.deepEqual(await rows('SELECT * FROM event_registrations WHERE tenant_id=$1 ORDER BY registration_id'),before);
 });
});

test('Priced tickets, credits and payment codes over authenticated HTTPS and PostgreSQL',async t=>{
 const {origin,accounts,tenantPool,grantMembership}=await createProductionHarness(root,cleanup=>t.after(cleanup),{includeStaff:true,includeEvents:true,includePayments:true});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [owner,staff,viewer,other]=await Promise.all([a.owner,a.staff,a.viewer,b.owner].map(user=>login(t,origin,user)));
 const admin=await login(t,origin,b.viewer,()=>grantMembership({tenantId,identityId:b.viewer.identityId,role:'admin'}));
 const person=async name=>(await owner('/api/crm/people',{firstName:name,lastName:'Local',displayName:name+' Local',status:'active'},201)).party.partyId;
 const [ada,bea,cal]=await Promise.all(['Ada','Bea','Cal'].map(person));
 const paid={name:'Table',capacity:1,priceMinor:5000,currency:'USD',currencyScale:2};
 await owner(base,create({ticketTypes:[{...paid,priceMinor:50.5}]}),400);
 await owner(base,create({ticketTypes:[{...paid,currencyScale:0}]}),400);
 await owner(base,create({ticketTypes:[paid,{...paid,name:'Box',currency:'EUR'}]}),400);
 const {eventId}=await staff(base,create({ticketTypes:[paid,{name:'Free',capacity:1}]}),201),path=base+'/'+eventId;
 const types=(await viewer(path)).ticketTypes;
 assert.deepEqual(types.map(type=>[type.name,type.priceMinor,type.currency,type.currencyScale]),[['Free',0,null,null],['Table',5000,'USD',2]]);
 const [freeType,paidType]=types.map(type=>type.ticketTypeId);
 const enroll=async(partyId,type)=>(await owner(path+'/registrations',registration(partyId,type),201)).registrationId;
 const adaId=await enroll(ada,paidType),beaId=await enroll(bea,paidType),calId=await enroll(cal,freeType);
 const owes=async()=>{const detail=await viewer(path);
  return [adaId,beaId,calId].map(id=>{const r=getRegistration(detail,id);return [r.status,r.creditMinor,r.creditVersion,r.dueMinor];});};
 assert.deepEqual(await owes(),[['confirmed',0,0,5000],['waitlisted',0,0,0],['confirmed',0,0,0]]);
 const credits=id=>path+'/registrations/'+id+'/credits';
 const refusal=message=>({status:409,body:{error:message,code:'CONFLICT_REFUSED'}});
 const give=(expectedVersion,amountMinor)=>({...key(),expectedVersion,amountMinor,reason:'Hardship agreed privately'});
 await staff(credits(adaId),give(0,100),403);
 await viewer(credits(adaId),undefined,403);
 await other(credits(adaId),undefined,404);
 await other(credits(adaId),give(0,100),404);
 await owner(credits(calId),give(0,100),refusal('This ticket is free, so there is nothing to credit.'));
 await owner(credits(beaId),give(0,100),refusal('Only a confirmed or checked-in registration can be credited.'));
 const first=give(0,2000),saved=await admin(credits(adaId),first);
 assert.deepEqual(saved,{requestId:first.requestId,eventId,registrationId:adaId,version:1,action:'credit',replayed:false});
 await owner(credits(adaId),give(1,3001),refusal('Only USD 30.00 of this ticket is left to credit.'));
 await owner(credits(adaId),give(0,1),refusal('The credits changed. Refresh and check them before trying again.'));
 await owner(credits(adaId),give(1,3000));
 const undo={...key(),expectedVersion:2,reason:'Entered by mistake'};
 assert.equal((await owner(credits(adaId)+'/1/reverse',undo)).version,3);
 await owner(credits(adaId)+'/1/reverse',{...key(),expectedVersion:3,reason:'Again'},refusal('This credit was already reversed.'));
 await owner(credits(adaId)+'/1.0/reverse',{...key(),expectedVersion:3,reason:'Again'},400);
 const listed=await owner(credits(adaId));
 assert.deepEqual([listed.creditMinor,listed.dueMinor,listed.creditVersion,listed.canCredit,listed.hasMore],[3000,2000,3,true,false]);
 assert.deepEqual(listed.credits.map(c=>[c.version,c.action,c.reversesVersion,c.reversed,c.amountMinor]),
  [[3,'reverse',1,false,2000],[2,'credit',null,false,3000],[1,'credit',null,true,2000]]);
 assert.equal(JSON.stringify([await viewer(path),await staff(path)]).includes('Hardship'),false);
 assert.deepEqual(await viewer(path+'/payment-status'),{eventId,codes:{[adaId]:'unpaid'}});
 await other(path+'/payment-status',undefined,404);
 await owner(path+'/registrations/'+adaId+'/cancel',cancel());
 assert.deepEqual(await owes(),[['cancelled',3000,3,0],['confirmed',0,0,5000],['confirmed',0,0,0]]);
 assert.deepEqual((await staff(path+'/payment-status')).codes,{[adaId]:'nothing_due',[beaId]:'unpaid'});
 await owner(path+'/close',change());
 assert.deepEqual(await admin(credits(adaId),first),{...saved,replayed:true});
 await owner(credits(beaId),give(0,5000));
 assert.equal((await viewer(path+'/payment-status')).codes[beaId],'nothing_due');
 const {rows:audit}=await tenantPool.withTenantSession(tenantId,db=>db.query(
  "SELECT action,details FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND action LIKE 'events.credit%' ORDER BY audit_id",[tenantId]));
 assert.deepEqual(audit.map(e=>e.action),['events.credit_added','events.credit_added','events.credit_reversed','events.credit_added']);
 assert.deepEqual(audit[0].details,{eventId,registrationId:adaId,version:1,amountMinor:2000,currency:'USD'});
 assert.equal(JSON.stringify(audit).includes('Hardship'),false);
});
