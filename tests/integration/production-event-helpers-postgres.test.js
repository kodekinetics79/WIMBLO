import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';
import {SIGN_IN_AGAIN_MESSAGE} from '../../shared/signInAgain.js';

// The answer to an old sign-in, whole: it is not the answer to a missing role.
const signInAgain={status:403,body:{error:SIGN_IN_AGAIN_MESSAGE,code:'SIGN_IN_AGAIN'}};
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

const events='/api/events',checkin='/api/event-checkin/events';
const version=(expectedVersion=1)=>({requestId:randomUUID(),expectedVersion});
const scan=(assignmentVersion=1)=>({...version(),assignmentVersion});

test('Event helpers have a revocable, per-event check-in roster over authenticated HTTPS and PostgreSQL',async t=>{
 const {origin,accounts,tenantPool,grantMembership,database}=await createProductionHarness(root,cleanup=>t.after(cleanup),
  {includeEvents:true,includeStaff:true,includeHelper:true});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a,{identityId}=a.helper;
 const [owner,staff,helper,foreign]=await Promise.all([a.owner,a.staff,a.helper,b.helper].map(user=>login(t,origin,user)));
 const admin=await login(t,origin,b.viewer,()=>grantMembership({tenantId,identityId:b.viewer.identityId,role:'admin'}));
 const url=localDatabaseUrl();url.pathname='/'+database;
 const fixture=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1});
 const privileged=(sql,...args)=>fixture.withAdminSession(db=>db.query(sql,args));
 const rows=async(sql,...args)=>(await tenantPool.withTenantSession(tenantId,db=>db.query(sql,[tenantId,...args]))).rows;
 const access=()=>rows('SELECT * FROM event_helper_access WHERE tenant_id=$1 ORDER BY event_id,version');
 const audits=()=>rows("SELECT action,transaction_key,actor_identity_id,target_type,target_id,details FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND action LIKE 'events.%' ORDER BY audit_id");
 try{
  const body={name:'Local workshop',location:'North hall',startsAt:'2027-04-05T13:00:00.000Z',endsAt:'2027-04-05T15:00:00.000Z'};
  const create=async name=>{
   const {eventId}=await owner(events,{...body,name,requestId:randomUUID(),capacity:4,ticketTypes:[{name:'General',capacity:4}]},201);
   const [{ticketTypeId}]=(await owner(events+'/'+eventId)).ticketTypes;
   return {eventId,ticketTypeId};
  };
  const main=await create(body.name),second=await create('Private meeting'),{eventId}=main;
  const event=events+'/'+eventId,manage=event+'/helpers',roster=checkin+'/'+eventId;
  const view=(v=1)=>roster+'?assignmentVersion='+v;
  const route=id=>roster+'/registrations/'+id+'/check-in';
  const assign=(expectedVersion=0,assigned=true)=>({...version(expectedVersion),identityId,assigned,reason:'Private shift coverage'});
  const card=assignmentVersion=>({...body,eventId,assignmentVersion});
  const enroll=async(name,session=main)=>{
   const {party}=await owner('/api/crm/people',{firstName:name,lastName:'Test',displayName:name+' Test',status:'active'},201);
   const {registrationId}=await staff(events+'/'+session.eventId+'/registrations',{requestId:randomUUID(),ticketTypeId:session.ticketTypeId,partyId:party.partyId},201);
   return {registrationId,partyId:party.partyId,displayName:party.displayName};
  };
  const cancelled=await enroll('Cancelled');
  await owner(event+'/registrations/'+cancelled.registrationId+'/cancel',{...version(),reason:'Private schedule conflict'});
  const ada=await enroll('Ada'),bea=await enroll('Bea'),inactive=await enroll('Inactive'),deceased=await enroll('Deceased');
  const waiting=await enroll('Waitlisted'),different=await enroll('Other',second);
  const email='private-attendee@example.invalid';
  await owner('/api/crm/parties/'+ada.partyId+'/contacts',{type:'email',value:email},201);
  await owner('/api/crm/parties/'+inactive.partyId,{expectedVersion:1,status:'inactive'},200,'PATCH');
  await rows('UPDATE people SET is_deceased=true WHERE tenant_id=$1 AND party_id=$2',deceased.partyId);
  const first=assign(),attempt=scan(),adaPath=route(ada.registrationId);
  const expectedHelper=(assigned,version)=>({helpers:[{identityId,displayName:'Browser helper',assigned,version}]});
  const rawScan=(registrationId,v)=>tenantPool.withTransaction(tenantId,async db=>{
   await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true),set_config('wimblo.event_assignment_version',$2,true)",[identityId,String(v)]);
   await db.query(`UPDATE event_registrations SET status='checked_in',version=version+1,checked_in_at=now()
    WHERE tenant_id=$1 AND registration_id=$2`,[tenantId,registrationId]);
  });
  const denied=operation=>assert.rejects(operation,e=>e.detail?.pgCode==='42501');

  await t.test('helper MFA session cannot use ordinary events, CRM records, unrelated modules or assignment controls',async()=>{
   assert.deepEqual(await owner(manage),expectedHelper(false,0));
   assert.deepEqual(await admin(manage),expectedHelper(false,0));
   assert.deepEqual(await helper(checkin),{events:[]});
   await helper(view(),undefined,404);
   await helper(adaPath,attempt,404);
   for(const path of [events,event,manage,'/api/crm/parties','/api/crm/parties/'+ada.partyId,'/api/grants','/api/fundraising/gifts']){
    await helper(path,undefined,403);
   }
   await helper('/api/crm/people',{firstName:'Denied',lastName:'Test',displayName:'Denied Test'},403);
   await helper(event+'/registrations/'+ada.registrationId+'/check-in',version(),403);
   await helper(manage,first,403);
   await staff(manage,undefined,403);
   await staff(manage,first,403);
   for(const actor of [owner,admin,staff]){
    await actor(checkin,undefined,403);
    await actor(view(),undefined,403);
    await actor(adaPath,attempt,403);
   }
   await owner(manage,{...assign(),identityId:a.staff.identityId},404);
   await owner(manage,{...assign(),identityId:b.helper.identityId},404);
   await owner(manage,{...assign(),reason:' '},400);
   await owner(manage,first,403,'POST',{'X-CSRF-Token':'invalid'});
   await denied(()=>rawScan(ada.registrationId,1));
   assert.deepEqual(await access(),[]);
  });

  await t.test('admin assignment is serialized, replayable only by the same actor and limited to the named event',async()=>{
   const attempts=await Promise.all([owner(manage,first),owner(manage,first)]);
   const expected={requestId:first.requestId,identityId,assigned:true,version:1};
   assert.deepEqual(attempts.find(result=>!result.replayed),{...expected,replayed:false});
   assert.deepEqual(attempts.find(result=>result.replayed),{...expected,replayed:true});
   await admin(manage,first,409);
   await owner(manage,{...first,reason:'Another shift'},409);
   await owner(manage,assign(0,false),409);
   assert.deepEqual(await owner(manage),expectedHelper(true,1));
   assert.deepEqual(await helper(checkin),{events:[card(1)]});
   assert.deepEqual(await foreign(checkin),{events:[]});
   await foreign(view(),undefined,404);
   await foreign(adaPath,attempt,404);
   await helper(checkin+'/'+second.eventId+'?assignmentVersion=1',undefined,404);
   await helper(route(different.registrationId),scan(),404);
   const hidden=await tenantPool.withTenantSession(b.tenantId,db=>db.query('SELECT * FROM event_helper_access'));
   assert.deepEqual(hidden.rows,[]);
   await denied(()=>rawScan(ada.registrationId,2));
   await denied(()=>rows('UPDATE event_helper_access SET assigned=false WHERE tenant_id=$1'));
   await denied(()=>rows('DELETE FROM event_helper_access WHERE tenant_id=$1'));
  });

  await t.test('the roster includes only eligible attendees and suppresses contacts, private reasons, party IDs and activity',async()=>{
   const data=await helper(view());
   const attendee=({registrationId,displayName})=>({registrationId,displayName,ticketName:'General',status:'confirmed',version:1});
   const ordered=list=>list.toSorted((a,b)=>a.displayName.localeCompare(b.displayName));
   assert.deepEqual({...data,attendees:ordered(data.attendees)},{event:card(1),attendees:[attendee(ada),attendee(bea)]});
   for(const secret of [email,first.reason,ada.partyId,identityId,a.owner.identityId])assert.equal(JSON.stringify(data).includes(secret),false);
   await helper(roster,undefined,400);
   await helper(view()+'&extra=1',undefined,400);
   await helper(view(2),undefined,409);
   await helper(adaPath,{...attempt,partyId:ada.partyId},400);
   await helper(adaPath,attempt,403,'POST',{'X-CSRF-Token':'invalid'});
   await helper(adaPath,{...scan(),expectedVersion:2},409);
   for(const entry of [inactive,deceased,waiting,cancelled])await helper(route(entry.registrationId),scan(),404);
   assert.deepEqual(await helper(view()),data);
  });

  await t.test('stale authentication blocks assignment changes and check-in even with valid CSRF tokens',async()=>{
   const age=async actor=>{
    const {rows:[prior]}=await privileged(`SELECT recent_authenticated_at::text AS stamp FROM wimblo_platform.opaque_sessions
     WHERE tenant_id=$1 AND identity_id=$2 AND revoked_at IS NULL`,tenantId,actor);
    const set=stamp=>privileged(`UPDATE wimblo_platform.opaque_sessions SET recent_authenticated_at=$3::timestamptz
     WHERE tenant_id=$1 AND identity_id=$2 AND revoked_at IS NULL`,tenantId,actor,stamp);
    await set(new Date(Date.now()-3600000).toISOString());
    return ()=>set(prior.stamp);
   };
   const restoreOwner=await age(a.owner.identityId);
   try{await owner(manage,undefined,signInAgain);await owner(manage,assign(1,false),signInAgain);}finally{await restoreOwner();}
   const restoreHelper=await age(identityId);
   try{await helper(checkin,undefined,signInAgain);await helper(view(),undefined,signInAgain);await helper(adaPath,attempt,signInAgain);}finally{await restoreHelper();}
   assert.deepEqual(await owner(manage),expectedHelper(true,1));
  });

  await t.test('a failed check-in audit rolls back attendance, activity and the request receipt',async()=>{
   const before=await owner(event),prior=await audits();
   try{
    await privileged(`CREATE FUNCTION fail_helper_audit() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN IF NEW.action='events.checked_in' THEN RAISE EXCEPTION 'Synthetic audit outage'; END IF; RETURN NEW; END $$`);
    await privileged('CREATE TRIGGER fail_helper_audit BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION fail_helper_audit()');
    const result=await helper(adaPath,attempt,null);
    assert.ok([500,503].includes(result.status),JSON.stringify(result));
    assert.deepEqual(await owner(event),before);
    assert.deepEqual(await audits(),prior);
    assert.deepEqual(await rows('SELECT request_id FROM event_requests WHERE tenant_id=$1 AND request_id=$2',attempt.requestId),[]);
   }finally{
    await privileged('DROP TRIGGER IF EXISTS fail_helper_audit ON wimblo_platform.sensitive_audit');
    await privileged('DROP FUNCTION IF EXISTS fail_helper_audit()');
   }
  });

  const expected={requestId:attempt.requestId,eventId,registrationId:ada.registrationId,alreadyCheckedIn:false,replayed:false};
  await t.test('two scans then a repeat with a new key produce one helper attendance record and audit',async()=>{
   const pair=await Promise.all([helper(adaPath,attempt),helper(adaPath,attempt)]);
   assert.deepEqual(pair.find(r=>!r.replayed),expected);
   assert.deepEqual(pair.find(r=>r.replayed),{...expected,replayed:true});
   const repeat=scan();
   assert.deepEqual(await helper(adaPath,repeat),{...expected,requestId:repeat.requestId,alreadyCheckedIn:true});
   await helper(route(bea.registrationId),attempt,409);
   const {attendees}=await helper(view());
   assert.deepEqual(attendees.find(r=>r.registrationId===ada.registrationId),{registrationId:ada.registrationId,
    displayName:ada.displayName,ticketName:'General',version:2,status:'checked_in'});
   const history=(await staff(event)).history.filter(h=>h.action==='checked_in');
   assert.equal(history.length,1);
   assert.equal(history[0].actorIdentityId,identityId);
   const records=(await audits()).filter(item=>item.action==='events.checked_in');
   assert.equal(records.length,1);
   const [record]=records;
   assert.deepEqual([record.actor_identity_id,record.target_type,record.target_id,record.transaction_key],
    [identityId,'event_registration',ada.registrationId,attempt.requestId]);
  });

  await t.test('revocation blocks existing sessions and old successful requests, and reassignment requires a new version',async()=>{
   const remove=assign(1,false);
   assert.deepEqual(await admin(manage,remove),{requestId:remove.requestId,identityId,assigned:false,version:2,replayed:false});
   assert.deepEqual(await owner(manage),expectedHelper(false,2));
   assert.deepEqual(await helper(checkin),{events:[]});
   await helper(view(),undefined,404);
   await helper(adaPath,attempt,404);
   await helper(route(bea.registrationId),scan(),404);
   await denied(()=>rawScan(bea.registrationId,1));
   await owner(manage,assign(1),409);
   const restore=assign(2);
   assert.deepEqual(await owner(manage,restore),{requestId:restore.requestId,identityId,assigned:true,version:3,replayed:false});
   assert.deepEqual(await helper(checkin),{events:[card(3)]});
   await helper(view(),undefined,409);
   await helper(adaPath,attempt,409);
   await helper(adaPath,{...attempt,assignmentVersion:3},409);
   await helper(route(bea.registrationId),scan(1),409);
   await denied(()=>rawScan(bea.registrationId,1));
   assert.equal((await helper(view(3))).attendees.length,2);
   const changes=await access();
   assert.deepEqual(changes.map(r=>[r.version,r.assigned,r.request_id,r.actor_identity_id]),[
    [1,true,first.requestId,a.owner.identityId],[2,false,remove.requestId,b.viewer.identityId],[3,true,restore.requestId,a.owner.identityId]
   ]);
   const ledger=(await audits()).filter(item=>item.action.startsWith('events.helper_'));
   assert.equal(ledger.length,changes.length);
   for(const change of changes){
    const item=ledger.find(r=>r.transaction_key===change.request_id);
    assert.equal(item.action,change.assigned?'events.helper_assigned':'events.helper_revoked');
    assert.deepEqual([item.target_type,item.target_id,item.actor_identity_id],['event_helper',identityId,change.actor_identity_id]);
    assert.equal(JSON.stringify(item).includes(change.reason),false);
   }
  });

  const beaPath=route(bea.registrationId),fresh=scan(3);
  await t.test('a helper and a staff member scanning simultaneously cannot count attendance twice',async()=>{
   const results=await Promise.all([helper(beaPath,fresh),staff(event+'/registrations/'+bea.registrationId+'/check-in',version())]);
   assert.deepEqual(results.map(r=>r.alreadyCheckedIn).sort(),[false,true]);
   const detail=await owner(event);
   assert.equal(detail.event.checkedInCount,2);
   assert.equal(detail.history.filter(r=>r.action==='checked_in'&&r.registrationId===bea.registrationId).length,1);
   assert.equal((await audits()).filter(r=>r.action==='events.checked_in'&&r.target_id===bea.registrationId).length,1);
   assert.deepEqual(await helper(beaPath,fresh),{...results[0],replayed:true});
  });

  await t.test('closing removes the roster and disables scan replay while retaining the right to revoke',async()=>{
   await admin(event+'/close',version());
   assert.deepEqual(await helper(checkin),{events:[]});
   await helper(view(3),undefined,404);
   await helper(beaPath,fresh,404);
   const removal=await owner(manage,assign(3,false));
   assert.equal(removal.version,4);
   assert.equal(removal.assigned,false);
   await admin(manage,assign(4),409);
   assert.deepEqual(await owner(manage),expectedHelper(false,4));
  });

  const nextManage=events+'/'+second.eventId+'/helpers',next=checkin+'/'+second.eventId;
  await admin(nextManage,assign());
  await t.test('suspended Events bars both the helper and assignment manager without new activity',async()=>{
   const modules=createModuleService({tenantPool});
   const current=(await modules.list(tenantId)).find(m=>m.code==='events');
   const prior=await access(),ledger=await audits();
   const paused=await modules.suspend({tenantId,code:'events',expectedVersion:current.version,reason:'Synthetic suspension'});
   await helper(checkin,undefined,403);
   await helper(next+'?assignmentVersion=1',undefined,403);
   await helper(next+'/registrations/'+different.registrationId+'/check-in',scan(),403);
   await owner(nextManage,undefined,403);
   await owner(nextManage,assign(1,false),403);
   assert.deepEqual(await access(),prior);
   assert.deepEqual(await audits(),ledger);
   await modules.enable({tenantId,code:'events',expectedVersion:paused.version,actorIdentityId:a.owner.identityId,reason:'Synthetic restoration'});
  });

  await t.test('reinstating a suspended membership never restores old assignments or sessions',async()=>{
   assert.deepEqual(await admin(nextManage),expectedHelper(true,1));
   for(const status of ['suspended','active']){
    const result=await privileged('UPDATE wimblo_platform.memberships SET status=$3,version=version+1 WHERE tenant_id=$1 AND identity_id=$2',tenantId,identityId,status);
    assert.equal(result.rowCount,1);
   }
   await helper(checkin,undefined,401);
   assert.deepEqual(await owner(nextManage),expectedHelper(false,1));
   await denied(()=>rawScan(different.registrationId,1));
   const nextAssignment=await admin(nextManage,assign(1));
   assert.equal(nextAssignment.version,2);
   assert.deepEqual(await owner(nextManage),expectedHelper(true,2));
  });
 }finally{await fixture.end();}
});
