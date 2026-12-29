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
async function login(t,origin,{email,password,secret}){
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const client=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,extraHTTPHeaders:{Origin:origin},maxRedirects:0});
 t.after(()=>client.dispose());
 const {challengeToken}=await (await client.post('/api/auth/login',{data:{email,password}})).json();
 const verified=await client.post('/api/auth/mfa/verify',{data:{challengeToken,code:totp(secret)}});
 assert.equal(verified.status(),200);
 const {csrfToken}=await verified.json();
 return async(url,data,expected=200,method=data?'POST':'GET',extraHeaders={})=>{
  const response=await client.fetch(url,{method,data,headers:{'X-CSRF-Token':csrfToken,...extraHeaders}});
  const status=response.status(),body=await response.json();
  if(expected!==null)assert.equal(status,expected,method+' '+url+' '+JSON.stringify(body));
  if(status>=400&&status<500)assert.deepEqual(body,{error:'This could not be done. Refresh the page, check what you entered and try again. If it still fails, ask your workspace owner.',code:'REQUEST_REFUSED'});
  return expected===null?{status,body}:body;
 };
}

const base='/api/events';
const key=(expectedVersion=1)=>({requestId:randomUUID(),expectedVersion});

test('Internal attendee follow-ups commit through Core and Events over authenticated HTTPS and PostgreSQL',async t=>{
 const {origin,accounts,tenantPool,grantMembership,database}=await createProductionHarness(root,cleanup=>t.after(cleanup),
  {includeEvents:true,includeStaff:true,includeHelper:true});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [owner,staff,viewer,helper,other]=await Promise.all([a.owner,a.staff,a.viewer,a.helper,b.owner].map(user=>login(t,origin,user)));
 await grantMembership({tenantId,identityId:b.staff.identityId,role:'admin'});
 await grantMembership({tenantId,identityId:b.viewer.identityId,role:'staff',status:'suspended'});
 const rows=async(sql,...params)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...params]))).rows;
 const create=async name=>{
  const {eventId}=await owner(base,{requestId:randomUUID(),name,location:'Local hall',startsAt:'2026-11-12T12:00:00.000Z',
   endsAt:'2026-11-12T14:00:00.000Z',capacity:6,ticketTypes:[{name:'General',capacity:6}]},201);
  const [{ticketTypeId}]=(await staff(base+'/'+eventId)).ticketTypes;
  return {eventId,ticketTypeId,name};
 };
 const workshop=await create('Local studio workshop'),second=await create('Local evening session'),{eventId}=workshop;
 const path=base+'/'+eventId,list=path+'/follow-ups';
 const enroll=async name=>{
  const {party:{partyId}}=await owner('/api/crm/people',{firstName:name,lastName:'Test',displayName:name+' Test',status:'active'},201);
  const {registrationId}=await staff(path+'/registrations',{requestId:randomUUID(),ticketTypeId:workshop.ticketTypeId,partyId},201);
  const route=path+'/registrations/'+registrationId;
  return {partyId,registrationId,route,followUp:route+'/follow-up',tasks:'/api/crm/subjects/'+partyId+'/tasks'};
 };
 const cancelled=await enroll('Cancelled');
 await staff(cancelled.route+'/cancel',{...key(),reason:'Schedule changed'});
 const ada=await enroll('Ada'),bea=await enroll('Bea'),inactive=await enroll('Inactive'),deceased=await enroll('Deceased');
 const present=await enroll('Present'),confirmed=await enroll('Confirmed'),waiting=await enroll('Waiting');
 for(const entry of [ada,bea,inactive,deceased,present])await staff(entry.route+'/check-in',key());
 const deactivate=partyId=>owner('/api/crm/parties/'+partyId,{status:'inactive',expectedVersion:1},200,'PATCH');
 await deactivate(inactive.partyId);
 await rows('UPDATE people SET is_deceased=true WHERE tenant_id=$1 AND party_id=$2',deceased.partyId);
 const input=(over={})=>({...key(2),title:'Review workshop notes',ownerIdentityId:a.staff.identityId,dueAt:'2027-02-03T14:30:00.000Z',...over});
 const command=input();
 const ineligibleRegistrationIds=[inactive.registrationId,deceased.registrationId];
 const afterInactivation=[ada.registrationId,...ineligibleRegistrationIds];
 const inspect=async()=>({
  tasks:await rows('SELECT * FROM crm_tasks WHERE tenant_id=$1 ORDER BY task_id'),
  history:await rows('SELECT * FROM crm_task_events WHERE tenant_id=$1 ORDER BY event_id'),
  links:await rows('SELECT * FROM event_follow_ups WHERE tenant_id=$1 ORDER BY task_id'),
  keys:await rows('SELECT * FROM event_requests WHERE tenant_id=$1 ORDER BY request_id'),
  audit:await rows("SELECT transaction_key,action,actor_identity_id,target_type,target_id,details FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND action IN ('events.follow_up_created','crm.task.created') ORDER BY audit_id")
 });
 const background=()=>rows(`SELECT
  (SELECT count(*) FROM wimblo_platform.durable_jobs WHERE tenant_id=$1) AS jobs,
  (SELECT count(*) FROM crm_notices WHERE tenant_id=$1) AS notices,
  (SELECT count(*) FROM contact_points WHERE tenant_id=$1) AS contacts`);
 const noEffects=await background();
 await t.test('only checked-in eligible attendees and active writer assignees can enter the task flow',async()=>{
  const before=await inspect();
  assert.deepEqual(await staff(list),{followUps:[],ineligibleRegistrationIds});
  for(const denied of [viewer,helper]){
   await denied(list,undefined,403);
   await denied(ada.followUp,command,403);
  }
  await other(list,undefined,404);
  await other(ada.followUp,command,404);
  await owner(base+'/'+second.eventId+'/registrations/'+ada.registrationId+'/follow-up',command,404);
  await owner(ada.followUp,command,403,'POST',{'X-CSRF-Token':'invalid'});
  await owner(list+'?attendee=all',undefined,400);
  for(const over of [{title:' '},{title:'x'.repeat(201)},{dueAt:'2026-02-30T12:00:00Z'},{dueAt:null},{reminderAt:command.dueAt},{expectedVersion:0}]){
   await owner(ada.followUp,input(over),400);
  }
  for(const actor of [a.viewer,a.helper,b.owner,b.viewer])await staff(ada.followUp,input({ownerIdentityId:actor.identityId}),409);
  for(const entry of [confirmed,waiting])await staff(entry.followUp,input({expectedVersion:1}),409);
  for(const entry of [inactive,deceased,cancelled])await staff(entry.followUp,input(),409);
  await staff(ada.followUp,input({expectedVersion:1}),409);
  assert.deepEqual(await inspect(),before);
 });

 await t.test('a failure at the Events audit undoes the Core task, history, audit, link and request key',async()=>{
  const url=localDatabaseUrl();url.pathname='/'+database;
  const db=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1});
  const before=await inspect();
  try{
   await db.withAdminSession(async session=>{
    await session.query(`CREATE FUNCTION refuse_follow_up_audit() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN IF NEW.action='events.follow_up_created' THEN RAISE EXCEPTION 'Synthetic event audit failure'; END IF; RETURN NEW; END $$`);
    await session.query('CREATE TRIGGER refuse_follow_up_audit BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION refuse_follow_up_audit()');
   });
   const result=await staff(ada.followUp,command,null);
   assert.ok([500,503].includes(result.status),JSON.stringify(result));
   assert.deepEqual(await inspect(),before);
  }finally{
   try{await db.withAdminSession(async session=>{
    await session.query('DROP TRIGGER IF EXISTS refuse_follow_up_audit ON wimblo_platform.sensitive_audit');
    await session.query('DROP FUNCTION IF EXISTS refuse_follow_up_audit()');
   });}finally{await db.end();}
  }
 });

 const attempts=await Promise.all([staff(ada.followUp,command),staff(ada.followUp,command)]);
 const result=attempts.find(r=>!r.replayed),{taskId}=result;
 const taskPath='/api/crm/tasks/'+taskId;
 const followUp={registrationId:ada.registrationId,taskId,title:command.title,status:'open',ownerIdentityId:command.ownerIdentityId,dueAt:command.dueAt};
 await t.test('identical concurrent assignments share one transaction result bound to the actor, request and attendee',async()=>{
  assert.deepEqual(result,{requestId:command.requestId,eventId,registrationId:ada.registrationId,taskId,replayed:false});
  assert.deepEqual(attempts.find(r=>r.replayed),{...result,replayed:true});
  assert.deepEqual(await owner(list),{followUps:[followUp],ineligibleRegistrationIds});
  const saved=await inspect();
  assert.deepEqual([saved.tasks.length,saved.history.length,saved.links.length,saved.audit.length],[1,1,1,2]);
  const [link]=saved.links,[history]=saved.history;
  assert.deepEqual([link.event_id,link.registration_id,link.task_id,link.actor_identity_id,link.request_id],
   [eventId,ada.registrationId,taskId,a.staff.identityId,command.requestId]);
  assert.deepEqual([history.task_id,history.subject_id,history.action,history.actor_identity_id],[taskId,ada.partyId,'created',a.staff.identityId]);
  const core=saved.audit.find(r=>r.action==='crm.task.created');
  assert.deepEqual([core.target_type,core.target_id,core.actor_identity_id],['task',taskId,a.staff.identityId]);
  const audit=saved.audit.find(r=>r.action==='events.follow_up_created');
  assert.deepEqual([audit.transaction_key,audit.actor_identity_id,audit.target_type,audit.target_id],
   [command.requestId,a.staff.identityId,'event_registration',ada.registrationId]);
  assert.deepEqual(audit.details,{eventId,taskId});
  assert.equal(saved.keys.filter(r=>r.request_id===command.requestId).length,1);
  await owner(ada.followUp,command,409);
  await staff(ada.followUp,{...command,title:'Changed payload'},409);
  await staff(bea.followUp,command,409);
  await staff(ada.followUp,input(),409);
  assert.deepEqual(await staff(ada.followUp,command),{...result,replayed:true});
  assert.deepEqual(await inspect(),saved);
  const hidden=await tenantPool.withTenantSession(b.tenantId,db=>db.query('SELECT task_id FROM event_follow_ups'));
  assert.deepEqual(hidden.rows,[]);
 });

 await t.test('Core edits and completion are reflected in Events without duplicating or reopening the task',async()=>{
  const {task}=await owner(taskPath);
  assert.deepEqual(await viewer(taskPath),{task});
  await viewer(list,undefined,403);
  await viewer(ada.followUp,command,403);
  assert.equal(task.subjectId,ada.partyId);
  assert.ok(task.details.includes(workshop.name));
  assert.equal(task.reminderAt,null);
  assert.equal(task.dueAt,command.dueAt);
  assert.deepEqual((await staff(ada.tasks)).tasks.map(item=>item.taskId),[taskId]);
  assert.deepEqual((await owner(bea.tasks)).tasks,[]);
  await other(taskPath,undefined,404);
  const beforeEdits=await inspect();
  for(const {identityId} of [a.viewer,a.helper]){
   await owner(taskPath,{expectedVersion:task.version,ownerIdentityId:identityId},409,'PATCH');
  }
  for(const {identityId} of [a.viewer,a.helper,b.viewer]){
   await assert.rejects(()=>rows('UPDATE crm_tasks SET owner_identity_id=$3,version=version+1 WHERE tenant_id=$1 AND task_id=$2',
    taskId,identityId),e=>e.detail?.pgCode==='23514');
  }
  assert.deepEqual(await inspect(),beforeEdits);
  const changes={title:'Updated workshop notes',status:'in_progress',ownerIdentityId:b.staff.identityId,dueAt:null};
  const {task:updated}=await owner(taskPath,{expectedVersion:task.version,...changes},200,'PATCH');
  assert.deepEqual(await staff(list),{followUps:[{...followUp,...changes}],ineligibleRegistrationIds});
  await owner(taskPath,{expectedVersion:updated.version,status:'completed'},200,'PATCH');
  await deactivate(ada.partyId);
  assert.deepEqual(await staff(ada.followUp,command),{...result,replayed:true});
  assert.deepEqual(await owner(list),{followUps:[{...followUp,...changes,status:'completed'}],ineligibleRegistrationIds:afterInactivation});
  assert.equal((await inspect()).tasks.length,1);
  assert.deepEqual(await background(),noEffects);
 });

 await t.test('database guards reject altered history, mismatched people, unchecked attendees and invalid owners',async()=>{
  for(const query of ['DELETE FROM event_follow_ups','UPDATE event_follow_ups SET at=now()']){
   await assert.rejects(()=>rows(query+' WHERE tenant_id=$1'),e=>e.detail?.pgCode==='42501');
  }
  const before=await inspect();
  async function invalidLink(registration,subjectId,assignee){
   await assert.rejects(()=>tenantPool.withTransaction(tenantId,async db=>{
    const id=randomUUID();
    await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[a.staff.identityId]);
    await db.query(`INSERT INTO crm_tasks(tenant_id,task_id,subject_id,title,owner_identity_id,due_at)
      VALUES($1,$2,$3,'Synthetic task',$4,$5)`,[tenantId,id,subjectId,assignee,command.dueAt]);
    await db.query(`INSERT INTO crm_task_events(tenant_id,event_id,task_id,subject_id,action,actor_identity_id,occurred_at)
      VALUES($1,$2,$3,$4,'created',$5,now())`,[tenantId,randomUUID(),id,subjectId,a.staff.identityId]);
    await db.query(`INSERT INTO event_follow_ups(tenant_id,event_id,registration_id,task_id,actor_identity_id,request_id,at)
      VALUES($1,$2,$3,$4,$5,$6,now())`,[tenantId,eventId,registration.registrationId,id,a.staff.identityId,randomUUID()]);
    await db.query('SET CONSTRAINTS ALL IMMEDIATE');
   }),e=>e.detail?.pgCode==='23514');
  }
  await invalidLink(bea,present.partyId,a.owner.identityId);
  await invalidLink(confirmed,confirmed.partyId,a.owner.identityId);
  await invalidLink(present,present.partyId,a.viewer.identityId);
  assert.deepEqual(await inspect(),before);
 });

 await t.test('after closure two writers with different keys can create only one task for the same registration',async()=>{
  await owner(path+'/close',key());
  const choices=[input({title:'Review final notes',ownerIdentityId:a.owner.identityId}),input({title:'Review attendance',ownerIdentityId:b.staff.identityId})];
  const attempts=await Promise.all([owner(bea.followUp,choices[0],null),staff(bea.followUp,choices[1],null)]);
  assert.deepEqual(attempts.map(r=>r.status).sort(),[200,409],JSON.stringify(attempts));
  const index=attempts.findIndex(r=>r.status===200),winner=attempts[index].body,selected=choices[index];
  assert.equal(winner.requestId,selected.requestId);
  assert.equal(winner.replayed,false);
  assert.deepEqual(await (index?staff:owner)(bea.followUp,selected),{...winner,replayed:true});
  const {followUps:active,ineligibleRegistrationIds:blocked}=await staff(list);
  assert.deepEqual(blocked,afterInactivation);
  assert.equal(active.length,2);
  assert.deepEqual(active.find(r=>r.registrationId===bea.registrationId),{registrationId:bea.registrationId,taskId:winner.taskId,
   title:selected.title,status:'open',ownerIdentityId:selected.ownerIdentityId,dueAt:selected.dueAt});
  assert.deepEqual((await owner(bea.tasks)).tasks.map(item=>item.taskId),[winner.taskId]);
  const final=await inspect();
  assert.equal(final.links.length,2);
  assert.equal(final.tasks.length,2);
  assert.equal(final.history.filter(e=>e.action==='created').length,2);
  assert.equal(final.audit.length,4);
  assert.equal(final.keys.some(k=>k.request_id===choices[1-index].requestId),false);
  assert.deepEqual(await background(),noEffects);
 });

 await t.test('suspension disables list, new assignments and replay, leaving Core task history intact',async()=>{
  const modules=createModuleService({tenantPool});
  const current=(await modules.list(tenantId)).find(m=>m.code==='events');
  const before=await inspect();
  await modules.suspend({tenantId,code:'events',expectedVersion:current.version,reason:'Synthetic suspension'});
  await owner(list,undefined,403);
  await staff(ada.followUp,command,403);
  await owner(present.followUp,input(),403);
  assert.equal((await owner(taskPath)).task.status,'completed');
  assert.deepEqual(await inspect(),before);
 });
});
