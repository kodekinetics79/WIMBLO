// Events and volunteering accept a merged person (migration 84). The fixture is the one in production-crm-merge-history-postgres.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {MIGRATIONS,applyMigrations,applicationRoleGrants,createPostgresPool,createPostgresRepository,createTenantBackup,readBackupManifest} from '../../server/persistence/index.js';
import {createPrivateObjectStore,createMemoryObjectBackend,createPostgresObjectCatalog} from '../../server/persistence/objectStore.js';
import {createCrmRepository} from '../../server/production/crmRepository.js';
import {createCrmDocumentRepository} from '../../server/production/crmDocumentRepository.js';
import {createCrmDocumentService} from '../../server/production/crmDocumentService.js';
import {createEventsRepository} from '../../server/production/eventsRepository.js';
import {createEventSponsorshipService} from '../../server/production/eventSponsorships.js';
import {createEventFollowUpService} from '../../server/production/eventFollowUps.js';
import {createEventHelperService} from '../../server/production/eventHelpers.js';
import {createVolunteerRepository} from '../../server/production/volunteerRepository.js';
import {createVolunteerHoursService} from '../../server/production/volunteerHours.js';
import {createVolunteerSelfService} from '../../server/production/volunteerSelf.js';
import {createVolunteerReminderService} from '../../server/production/volunteerReminders.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createSensitiveAuditService} from '../../server/production/sensitiveAuditService.js';
import {runWithAuditSession} from '../../server/production/auditContext.js';

const baseValue=process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation';
const identifier=value=>{assert.match(value,/^[a-z_][a-z0-9_]{0,62}$/);return `"${value}"`;};
const reason='Reviewed these accidental duplicate records and confirmed the survivor';
const DUE='2030-01-01T09:00:00.000Z';
const H='a'.repeat(64),H2='b'.repeat(64);
const COMMIT='SELECT public.wimblo_crm_merge_commit_v2($1,$2::jsonb,$3,$4,$5,$6) m';
const pgCode=error=>error.detail?.pgCode??error.code;
const code=(expected,constraint)=>error=>pgCode(error)===expected&&(!constraint||error.detail?.constraint===constraint);
const TERMINAL=code('23505','crm_merge_terminal_reference');
// Refused by one named rule, never by another one that happens to fire first.
const refusal=(sqlState,message)=>error=>pgCode(error)===sqlState&&message.test(error.message);
const merged=survivorPartyId=>error=>error.status===409&&error.detail?.survivorPartyId===survivorPartyId;
// Refused with no hint of the other record.
const hidden=error=>error.status===409&&error.detail?.survivorPartyId===undefined;
const day=(offset,hour)=>new Date(Date.UTC(2026,11,1+offset,hour)).toISOString();
const PAST=-200,FUTURE=200;

// Grants on objects an earlier version does not have yet.
const SINCE_86=/party_contact_holds|wimblo_crm_held_parties/;
const SINCE_87=/wimblo_crm_payment_(due|status)/;
const SINCE_88=/payment_offline_events|wimblo_crm_workspace_today/;
const SINCE_89=/event_registration_credits/;
const SINCE_90=/event_gift_links/;
const SINCE_94=/giving_(accounts|pages?\b|account_tenant)|online_donation/;
const SINCE_95=/giving_page_account|online_monthly_gifts/;
const SINCE_96=/accounting_export_/;
const SINCE_97=/crm_household/;
const SINCE_98=/marketing_sends|marketing_deliveries|wimblo_crm_giving_match|wimblo_crm_unsubscribe_proof/;
const SINCE_100=/event_public_pages|event_online|wimblo_crm_event_(page|paid_online)/;
const SINCE_101=/donor_(portal|sign_ins|sessions|party|email|proof)/;
const SINCE_102=/crm_automation_/;
const SINCE_105=/grant_expenditures|grant_outcomes|grant_outcome_results/;
const SINCE_107=/opportunity_gift_links/;
const SINCE_108=/workspace_operator_actions/;
const SINCE_109=/volunteer_application|wimblo_crm_volunteer_page/;
const SINCE_112=/\bai_(settings|usage)\b/;
const SINCE_113=/\bsms_|wimblo_crm_sms_/;
const SINCE_114=/quickbooks_/;
const SINCE_115=/crm_api_|crm_webhook/;
async function fixture(t,{upTo}={}){
 const base=new URL(baseValue);assert.equal(base.hostname,'127.0.0.1');assert.equal(base.port,'57733');assert.equal(base.search,'');
 const stamp=`${process.pid}_${randomBytes(6).toString('hex')}`,ownerRole=`mergeev_o_${stamp}`,runtimeRole=`mergeev_t_${stamp}`;
 const databases=[`mergeev_source_${stamp}`,`mergeev_restore_${stamp}`],password=randomBytes(24).toString('hex');
 const admin=createPostgresPool({connectionString:base.toString(),max:1,acquireAttempts:1}),pools=[],roles=[],created=[];
 t.after(async()=>{
  const errors=[],attempt=async fn=>{try{await fn();}catch(error){errors.push(error);}};
  for(const pool of pools.reverse())await attempt(()=>pool.end());
  for(const database of created.reverse())await attempt(()=>admin.withAdminSession(s=>s.query(`DROP DATABASE ${identifier(database)} WITH (FORCE)`)));
  for(const role of roles.reverse())await attempt(()=>admin.withAdminSession(s=>s.query(`DROP ROLE ${identifier(role)}`)));
  await attempt(()=>admin.end());if(errors.length)throw new AggregateError(errors,'Merge events fixture cleanup failed');
 });
 await admin.withAdminSession(async s=>{
  for(const [role,rls] of [[ownerRole,'BYPASSRLS'],[runtimeRole,'NOBYPASSRLS']]){
   await s.query(`CREATE ROLE ${identifier(role)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE ${rls} PASSWORD '${password}'`);roles.push(role);
  }
  for(const database of databases){await s.query(`CREATE DATABASE ${identifier(database)} OWNER ${identifier(ownerRole)}`);created.push(database);}
 });
 const poolFor=(database,role)=>{const url=new URL(base);url.pathname=`/${database}`;url.username=role;url.password=password;
  const pool=createPostgresPool({connectionString:url.toString(),max:4,acquireAttempts:1});pools.push(pool);return pool;};
 const [owner,restoreOwner]=databases.map(database=>poolFor(database,ownerRole));
 for(const pool of [owner,restoreOwner])await pool.withAdminSession(async s=>{await applyMigrations(s,upTo?{list:MIGRATIONS.filter(m=>m.version<=upTo)}:{});for(const grant of applicationRoleGrants(runtimeRole))if(!upTo||!SINCE_86.test(grant)&&!SINCE_87.test(grant)&&!SINCE_88.test(grant)&&!SINCE_89.test(grant)&&!SINCE_90.test(grant)&&!SINCE_94.test(grant)&&!SINCE_95.test(grant)&&!SINCE_96.test(grant)&&!SINCE_97.test(grant)&&!SINCE_98.test(grant)&&!SINCE_100.test(grant)&&!SINCE_101.test(grant)&&!SINCE_102.test(grant)&&!SINCE_105.test(grant)&&!SINCE_107.test(grant)&&!SINCE_108.test(grant)&&!SINCE_109.test(grant)&&!/giving_paypal_apps|wimblo_crm_giving_page_paypal/.test(grant)&&!SINCE_112.test(grant)&&!SINCE_113.test(grant)&&!SINCE_114.test(grant)&&!SINCE_115.test(grant))await s.query(grant);});
 const tenantPool=poolFor(databases[0],runtimeRole);
 const clock=()=>new Date(),auditService=createSensitiveAuditService({tenantPool,clock});
 const moduleService=createModuleService({tenantPool}),repository=createCrmRepository({tenantPool,auditService,clock});
 const deps={tenantPool,moduleService,auditService,clock};
 const events=createEventsRepository(deps),sponsorships=createEventSponsorshipService(deps),followUps=createEventFollowUpService({...deps,crmRepository:repository});
 const volunteers=createVolunteerRepository(deps),hours=createVolunteerHoursService(deps);
 const backend=createMemoryObjectBackend(),namespace=`mergeev-${stamp}`.replaceAll('_','-'),objectKey=randomBytes(32).toString('hex');
 const storeFor=tenantId=>createPrivateObjectStore({backend,namespace,encryptionKey:objectKey,residency:{databaseRegion:'us-east-1',storageRegion:'us-east-1'},catalog:createPostgresObjectCatalog({pool:tenantPool,tenantId})});
 const world=async()=>{
  const tenantId=randomUUID(),identityId=randomUUID(),otherId=randomUUID(),helperId=randomUUID();
  await owner.withAdminSession(async s=>{
   await s.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Merge fixture','north-america','us-east-1','us-east-1')",[tenantId]);
   for(const [id,role] of [[identityId,'owner'],[otherId,'owner'],[helperId,'helper']]){
    await s.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Merge actor','fixture')",[id,`${id}@example.invalid`]);
    await s.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,$4,'active')",[randomUUID(),tenantId,id,role]);
   }
  });
  const context=(actor=identityId,role='owner',version=1)=>({tenantId,identityId:actor,tenant:{status:'active'},membership:{status:'active',role,version}});
  const run=(fn,auth=context())=>runWithAuditSession(auth,()=>fn(auth));
  for(const module of ['core','events','volunteer'])await run(()=>moduleService.enable({tenantId,code:module,expectedVersion:0,reason:'Verify merged people in events and volunteering',actorIdentityId:identityId}));
  await owner.withAdminSession(s=>s.query("INSERT INTO wimblo_platform.tenant_modules(tenant_id,module_key,state) VALUES($1,'fundraising','enabled')",[tenantId]));
  const helperVersion=(await owner.withAdminSession(s=>s.query('SELECT version FROM wimblo_platform.memberships WHERE tenant_id=$1 AND identity_id=$2',[tenantId,helperId]))).rows[0].version;
  const helperAuth=context(helperId,'helper',helperVersion);
  const controlRepository={listAssignmentMembers:async()=>[{identityId:helperId,role:'helper',displayName:'Helper'}]};
  const reminders=createVolunteerReminderService(deps);
  const helpers=createEventHelperService({...deps,controlRepository}),self=createVolunteerSelfService({...deps,controlRepository});
  const input=()=>({tenantId,actorIdentityId:identityId,actorRole:'owner',auditSession:context()});
  const person=(name='Merge Person')=>run(()=>repository.createPerson({...input(),displayName:name,firstName:'Merge',lastName:'Person'})).then(p=>p.partyId);
  const organization=(name='Merge Organization')=>run(()=>repository.createOrganization({...input(),displayName:name,legalName:name})).then(p=>p.partyId);
  const tx=fn=>tenantPool.withTransaction(tenantId,async s=>{await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[identityId]);return fn(s);});
  const q=(sql,values=[])=>tx(async s=>(await s.query(sql,values)).rows);
  const review=(a,b)=>q('SELECT public.wimblo_crm_merge_review_v2($1,$2) r',[a,b]).then(rows=>rows[0].r);
  const commit=r=>q(COMMIT,[randomUUID(),JSON.stringify(r),reason,randomUUID(),H,H2]).then(rows=>rows[0].m);
  const blockers=async(a,b)=>(await review(a,b)).blockers;
  const merge=async(a,b)=>{const r=await review(a,b);assert.deepEqual(r.blockers,[],JSON.stringify(r.blockers));await commit(r);};
  const event=(action,body={},extra={})=>run(auth=>events.mutate({auth,action,body:{requestId:randomUUID(),...body},...extra}));
  const openEvent=async(capacity=10)=>{
   const {eventId}=await event('create',{name:'Gala',location:'Hall',startsAt:day(FUTURE,9),endsAt:day(FUTURE,17),capacity,ticketTypes:[{name:'General',capacity}]});
   return {eventId,ticketTypeId:(await run(auth=>events.get({auth,eventId}))).ticketTypes[0].ticketTypeId};
  };
  const eventDetail=eventId=>run(auth=>events.get({auth,eventId}));
  const register=(e,partyId)=>event('register',{partyId,ticketTypeId:e.ticketTypeId},{eventId:e.eventId}).then(r=>r.registrationId);
  const registration=async(e,registrationId)=>(await eventDetail(e.eventId)).registrations.find(r=>r.registrationId===registrationId);
  const act=async(action,e,registrationId,body={})=>event(action,{expectedVersion:(await registration(e,registrationId)).version,...body},{eventId:e.eventId,registrationId});
  const checkIn=(e,id)=>act('check-in',e,id),cancelRegistration=(e,id)=>act('cancel',e,id,{reason:'Duplicate booking'});
  const closeEvent=async e=>event('close',{expectedVersion:(await eventDetail(e.eventId)).event.version},{eventId:e.eventId});
  const volunteer=(action,body={},extra={})=>run(auth=>volunteers.mutate({auth,action,body:{requestId:randomUUID(),...body},...extra}));
  const opportunity=()=>volunteer('create',{name:'Food bank',description:'Sorting',location:'Depot'}).then(r=>r.opportunityId);
  // Each shift is on its own day unless the test asks for a clash.
  let nextDay=0;
  const shift=async(opportunityId,{offset=FUTURE+(++nextDay),start=9,end=12,capacity=5}={})=>({opportunityId,startsAt:day(offset,start),endsAt:day(offset,end),
   shiftId:(await volunteer('shift',{name:'Morning',startsAt:day(offset,start),endsAt:day(offset,end),capacity},{opportunityId})).shiftId});
  const signup=(s,partyId)=>volunteer('signup',{partyId},{opportunityId:s.opportunityId,shiftId:s.shiftId}).then(r=>r.signupId);
  const signupRow=(s,signupId)=>q('SELECT status,version,party_id FROM volunteer_signups WHERE signup_id=$1',[signupId]).then(rows=>rows[0]);
  const cancelSignup=async(s,signupId)=>volunteer('cancel',{expectedVersion:(await signupRow(s,signupId)).version,reason:'Cannot attend'},{opportunityId:s.opportunityId,shiftId:s.shiftId,signupId});
  const submitHours=(s,signupId,signupVersion=1,expectedVersion=0)=>run(auth=>hours.mutate({auth,opportunityId:s.opportunityId,signupId,action:'submit',body:{requestId:randomUUID(),shiftId:s.shiftId,signupVersion,expectedVersion,startsAt:s.startsAt,endsAt:s.endsAt}}));
  const access=(opportunityId,partyId,assigned,expectedVersion)=>run(auth=>self.assign({auth,opportunityId,body:{requestId:randomUUID(),identityId:helperId,expectedVersion,assigned,partyId,reason:'Self-service for this volunteer'}}));
  return {tenantId,identityId,otherId,helperId,helperAuth,context,input,run,person,organization,tx,q,review,commit,blockers,merge,
   event,openEvent,eventDetail,register,registration,checkIn,cancelRegistration,closeEvent,volunteer,opportunity,shift,signup,signupRow,cancelSignup,submitHours,access,reminders,helpers,self};
 };
 // Every tenant transaction queues at the write gate, so writers are told apart by how many are waiting.
 const waitBlocked=async writers=>{
  const until=Date.now()+5000;
  while(Date.now()<until){
   const {rows:[row]}=await admin.withAdminSession(s=>s.query("SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname=$1 AND usename=$2 AND position('tenant:write-gate' in query)>0 AND cardinality(pg_blocking_pids(pid))>0",[databases[0],runtimeRole]));
   if(row.waiting>=writers)return;await new Promise(resolve=>setTimeout(resolve,20));
  }
  assert.fail(`No actual PostgreSQL lock wait observed for ${writers} writers`);
 };
 return {runtimeRole,owner,restoreOwner,tenantPool,auditService,moduleService,repository,events,sponsorships,followUps,volunteers,hours,storeFor,world,waitBlocked};
}

async function backup(f,tenantId){
 const source=await createPostgresRepository({pool:f.tenantPool,tenantId,ensureTenant:false}),key=randomBytes(32).toString('hex');
 const {dump}=readBackupManifest({archive:(await createTenantBackup({repository:source,encryptionKey:key})).archive,encryptionKey:key});
 const control=await f.owner.withAdminSession(async s=>({tenants:(await s.query('SELECT * FROM tenants WHERE tenant_id=$1',[tenantId])).rows,m:(await s.query('SELECT * FROM wimblo_platform.memberships WHERE tenant_id=$1',[tenantId])).rows,i:(await s.query('SELECT * FROM wimblo_platform.global_identities WHERE identity_id IN (SELECT identity_id FROM wimblo_platform.memberships WHERE tenant_id=$1)',[tenantId])).rows}));
 await f.restoreOwner.withAdminSession(async s=>{for(const [table,rows] of [['tenants',control.tenants],['wimblo_platform.global_identities',control.i],['wimblo_platform.memberships',control.m]])for(const row of rows){const k=Object.keys(row);await s.query(`INSERT INTO ${table}(${k.map(identifier).join(',')}) VALUES(${k.map((_,i)=>`$${i+1}`).join(',')})`,k.map(n=>row[n]));}});
 const target=await createPostgresRepository({pool:f.restoreOwner,tenantId,ensureTenant:false,requireRowLevelSecurity:false,allowOwnerRestore:true});
 return {dump,target};
}
const restoresEqual=async({dump,target})=>{await target.importTenant(dump);const out=await target.exportTenant();for(const x of Object.keys(dump.tenantData))assert.deepEqual(out.tenantData[x],dump.tenantData[x],x);};
const refusesDamaged=async({dump,target},damage,match)=>{const d=structuredClone(dump);damage(d.tenantData);await assert.rejects(()=>target.importTenant(d),match);};

// Money rows a test needs, written as the runtime role.
async function funds(f,w){
 const designation=randomUUID(),T=w.tenantId,A=w.identityId;
 await w.q("INSERT INTO fundraising_settings(tenant_id,base_currency) VALUES($1,'USD')",[T]);
 await w.q("INSERT INTO fundraising_designations(tenant_id,designation_id,name,department,account_code) VALUES($1,$2,'General','Dev','4000')",[T,designation]);
 await w.q("INSERT INTO fundraising_receipt_policies(tenant_id,policy_version,jurisdiction_code,receipt_wording,statement_wording,statement_title,include_receipted_gifts,effective_from,approval_reference,approved_by_identity_id,approved_at) VALUES($1,1,'US','w','w','t',true,'2020-01-01','ref',$2,now())",[T,A]);
 await w.q("INSERT INTO fundraising_receipt_profiles(tenant_id,profile_version,organization_name,address,tax_identifier,signature_label,approved_by_identity_id) VALUES($1,1,'Org','Addr','12-3','Sig',$2)",[T,A]);
 const gift=(party,amount,type='cash')=>w.tx(async s=>{const id=randomUUID();await s.query("INSERT INTO fundraising_gifts(tenant_id,gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,recorded_by_identity_id) VALUES($1,$2,$3,'2025-03-01',$4,'USD',$5,'check',$6)",[T,id,party,amount,type,A]);await s.query("INSERT INTO fundraising_gift_allocations VALUES($1,$2,$3,$4,'USD')",[T,id,designation,amount]);return id;});
 const receipt=(giftId,party,amount)=>{const id=randomUUID();return w.q("INSERT INTO fundraising_receipts(tenant_id,receipt_id,gift_id,party_id,profile_version,snapshot,snapshot_sha256,monetary_cents,currency,prepared_by_identity_id) VALUES($1,$2,$3,$4,1,'{\"policy\":{\"version\":1}}',$5,$6,'USD',$7)",[T,id,giftId,party,H,amount,A]).then(()=>id);};
 return {gift,receipt};
}

const EVENT_BLOCK=['EVENT_REGISTRATION_CONFLICT'],SHIFT_BLOCK=['VOLUNTEER_SHIFT_CONFLICT'],ACCESS_BLOCK=['VOLUNTEER_ACCESS_ACTIVE'];

test('events and volunteering keep a merged person\'s history in PostgreSQL',async t=>{
 const f=await fixture(t);
 const w=await f.world(),other=await f.world();

 await t.test('two registrations for one open event block until one is cancelled; past and attended ones merge',async()=>{
  const [a,b]=[await w.person('A'),await w.person('B')],e=await w.openEvent();
  const ra=await w.register(e,a);await w.register(e,b);
  assert.deepEqual(await w.blockers(a,b),EVENT_BLOCK);
  await w.cancelRegistration(e,ra);await w.merge(a,b);
  const [c,d]=[await w.person('C'),await w.person('D')],both=await w.openEvent();
  await w.checkIn(both,await w.register(both,c));await w.checkIn(both,await w.register(both,d));
  const closed=await w.openEvent();await w.register(closed,c);await w.register(closed,d);await w.closeEvent(closed);
  await w.merge(c,d);
 });

 await t.test('a retained registration is checked in, promoted and cancelled; the survivor cannot register again',async()=>{
  const [a,b,x]=[await w.person('Retained'),await w.person('Survivor'),await w.person('Other guest')];
  const attend=await w.openEvent(),full=await w.openEvent(1),drop=await w.openEvent(),helped=await w.openEvent();
  const checked=await w.register(attend,a),dropped=await w.register(drop,a),helperRow=await w.register(helped,a);
  const seat=await w.register(full,x),waiting=await w.register(full,a);
  await w.run(auth=>w.helpers.assign({auth,eventId:helped.eventId,body:{requestId:randomUUID(),identityId:w.helperId,assigned:true,expectedVersion:0,reason:'Door duty'}}));
  await w.merge(a,b);
  for(const e of [attend,full,drop])await assert.rejects(()=>w.register(e,b),error=>error.status===409&&/already has an active registration/.test(error.message));
  await w.checkIn(attend,checked);assert.equal((await w.registration(attend,checked)).status,'checked_in');
  await w.cancelRegistration(full,seat);assert.equal((await w.registration(full,waiting)).status,'confirmed');
  await w.cancelRegistration(drop,dropped);assert.equal((await w.registration(drop,dropped)).status,'cancelled');
  // Shown under the current name, with the record it was made on.
  const shown=await w.registration(attend,checked);
  assert.equal(shown.partyId,a);assert.equal(shown.displayName,'Survivor');assert.equal(shown.recordedName,'Retained');assert.equal(shown.personPartyId,b);
  const roster=await w.run(()=>w.helpers.roster({auth:w.helperAuth,eventId:helped.eventId,assignmentVersion:1}),w.helperAuth);
  assert.deepEqual(roster.attendees.map(r=>r.displayName),['Survivor']);
  await w.run(()=>w.helpers.checkIn({auth:w.helperAuth,eventId:helped.eventId,registrationId:helperRow,body:{requestId:randomUUID(),assignmentVersion:1,expectedVersion:1}}),w.helperAuth);
  // Follow-up work is new, so it lands on the survivor.
  const list=()=>w.run(auth=>f.followUps.list({auth,eventId:attend.eventId}));
  assert.deepEqual((await list()).ineligibleRegistrationIds,[]);
  const version=(await w.registration(attend,checked)).version;
  const {taskId}=await w.run(auth=>f.followUps.assign({auth,eventId:attend.eventId,registrationId:checked,body:{requestId:randomUUID(),expectedVersion:version,ownerIdentityId:w.identityId,title:'Call',dueAt:DUE}}));
  assert.equal((await w.q('SELECT subject_id FROM crm_tasks WHERE task_id=$1',[taskId]))[0].subject_id,b);
  assert.deepEqual((await list()).followUps.map(r=>r.taskId),[taskId]);
  // A new row for the retained record is refused, by the application and by the database.
  const fresh=await w.openEvent();
  await assert.rejects(()=>w.register(fresh,a),merged(b));
  await assert.rejects(()=>w.q("INSERT INTO event_registrations(tenant_id,event_id,registration_id,ticket_type_id,party_id,status,version,queue_number,created_at) VALUES($1,$2,$3,$4,$5,'confirmed',1,1,now())",[w.tenantId,fresh.eventId,randomUUID(),fresh.ticketTypeId,a]),refusal('23514',/Registration requires an active person/));
  await assert.rejects(()=>w.q("INSERT INTO event_registrations(tenant_id,event_id,registration_id,ticket_type_id,party_id,status,version,queue_number,created_at) VALUES($1,$2,$3,$4,$5,'confirmed',1,2,now())",[w.tenantId,attend.eventId,randomUUID(),attend.ticketTypeId,b]),refusal('23505',/already registered under an earlier record/));
 });

 await t.test('a follow-up made before the merge stays listed',async()=>{
  const [a,b]=[await w.person('Followed'),await w.person('Kept')],e=await w.openEvent(),id=await w.register(e,a);await w.checkIn(e,id);
  const {taskId}=await w.run(auth=>f.followUps.assign({auth,eventId:e.eventId,registrationId:id,body:{requestId:randomUUID(),expectedVersion:2,ownerIdentityId:w.identityId,title:'Thank',dueAt:DUE}}));
  await w.merge(a,b);
  assert.deepEqual((await w.run(auth=>f.followUps.list({auth,eventId:e.eventId}))).followUps.map(r=>r.taskId),[taskId]);
 });

 const M=await funds(f,w);
 await t.test('a survivor gift links to a retained sponsorship; another organization\'s gift is refused',async()=>{
  const [a,b,x]=[await w.organization('Sponsor'),await w.organization('Sponsor again'),await w.organization('Unrelated')],e=await w.openEvent();
  const sponsor=(partyId,title)=>w.run(auth=>f.sponsorships.mutate({auth,eventId:e.eventId,action:'create',body:{requestId:randomUUID(),partyId,title,amountCents:1000,currency:'USD',benefits:['Logo']}}));
  const {sponsorshipId}=await sponsor(a,'Gold');await sponsor(b,'Silver');
  await w.merge(a,b);
  const list=()=>w.run(auth=>f.sponsorships.list({auth,eventId:e.eventId})).then(r=>r.sponsorships.find(s=>s.sponsorshipId===sponsorshipId));
  let item=await list();
  assert.equal(item.organizationActive,true);assert.equal(item.displayName,'Sponsor again');assert.equal(item.recordedName,'Sponsor');
  const mine=await M.gift(b,100,'sponsorship'),theirs=await M.gift(x,100,'sponsorship');
  const eligible=await w.run(auth=>f.sponsorships.eligible({auth,eventId:e.eventId,sponsorshipId}));
  assert.deepEqual(eligible.gifts.map(g=>g.giftId),[mine]);
  const change=async(action,giftId,extra={})=>w.run(auth=>f.sponsorships.mutate({auth,eventId:e.eventId,sponsorshipId,action,body:{requestId:randomUUID(),expectedVersion:item.version,giftId,giftVersion:1,...extra}}));
  await assert.rejects(()=>change('link',theirs),error=>error.status===409);
  await change('link',mine);item=await list();assert.equal(item.receivedCents,100);
  await change('unlink',mine,{reason:'Wrong event'});item=await list();assert.equal(item.receivedCents,0);
  await assert.rejects(()=>sponsor(b,'Gold'),error=>error.status===409&&/already has a sponsorship/.test(error.message));
  await assert.rejects(()=>sponsor(a,'Bronze'),merged(b));
  await assert.rejects(()=>w.q("INSERT INTO event_sponsorships(tenant_id,event_id,sponsorship_id,party_id,title,amount_cents,currency,benefits,actor_identity_id,request_id,at) VALUES($1,$2,$3,$4,'Raw',1,'USD','[]',$5,$6,now())",[w.tenantId,e.eventId,randomUUID(),a,w.identityId,randomUUID()]),refusal('23514',/Sponsor organization is unavailable/));
 });

 await t.test('clashing live shifts block until one signup is cancelled; past clashes and recorded hours merge',async()=>{
  const [a,b]=[await w.person('A'),await w.person('B')],o=await w.opportunity();
  const same=await w.shift(o,{offset:FUTURE+100}),over=await w.shift(o,{offset:FUTURE+100,start:11,end:13});
  const sa=await w.signup(same,a);await w.signup(over,b);
  assert.deepEqual(await w.blockers(a,b),SHIFT_BLOCK);
  await w.cancelSignup(same,sa);await w.merge(a,b);
  const [c,d]=[await w.person('C'),await w.person('D')];
  const past=await w.shift(o,{offset:PAST});
  const pc=await w.signup(past,c);await w.signup(past,d);await w.submitHours(past,pc);
  await w.merge(c,d);
 });

 await t.test('a waitlisted signup on an ended shift still blocks; back-to-back shifts merge',async()=>{
  const [a,b,x]=[await w.person('A'),await w.person('B'),await w.person('X')],o=await w.opportunity();
  const past=await w.shift(o,{offset:PAST+10,capacity:1});
  await w.signup(past,x);const waiting=await w.signup(past,a);await w.signup(past,b);
  assert.deepEqual(await w.blockers(a,b),SHIFT_BLOCK);
  await w.cancelSignup(past,waiting);
  const early=await w.shift(o,{offset:FUTURE+101,start:9,end:12}),late=await w.shift(o,{offset:FUTURE+101,start:12,end:14});
  await w.signup(early,a);await w.signup(late,b);await w.merge(a,b);
 });

 await t.test('a retained signup is cancelled, promoted and given hours; the survivor cannot take an overlapping shift',async()=>{
  const [a,b,x]=[await w.person('Retained volunteer'),await w.person('Surviving volunteer'),await w.person('Other volunteer')],o=await w.opportunity();
  const drop=await w.shift(o),full=await w.shift(o,{capacity:1}),done=await w.shift(o,{offset:PAST+20}),held=await w.shift(o,{offset:FUTURE+102});
  const dropped=await w.signup(drop,a),seat=await w.signup(full,x),waiting=await w.signup(full,a),served=await w.signup(done,a);await w.signup(held,a);
  await w.merge(a,b);
  const clash=await w.shift(o,{offset:FUTURE+102,start:10,end:11});
  await assert.rejects(()=>w.signup(clash,b),error=>error.status===409&&/already has a confirmed or waitlisted signup/.test(error.message));
  await w.cancelSignup(drop,dropped);assert.equal((await w.signupRow(drop,dropped)).status,'cancelled');
  await w.cancelSignup(full,seat);assert.equal((await w.signupRow(full,waiting)).status,'confirmed');
  await w.submitHours(done,served);
  const sheet=await w.run(auth=>f.hours.list({auth,opportunityId:o}));
  const entry=sheet.items.find(row=>row.signup.signupId===served);
  assert.equal(entry.signup.eligible,true);assert.equal(entry.signup.displayName,'Surviving volunteer');
  assert.equal(entry.signup.recordedName,'Retained volunteer');assert.equal(entry.signup.partyId,a);
  const signups=(await w.run(auth=>f.volunteers.signups({auth,opportunityId:o,shiftId:full.shiftId,query:{q:'surviving'}}))).items;
  assert.deepEqual(signups.map(row=>[row.partyId,row.displayName,row.recordedName,row.eligible]),[[a,'Surviving volunteer','Retained volunteer',true]]);
  const fresh=await w.shift(o);
  await assert.rejects(()=>w.signup(fresh,a),merged(b));
  await assert.rejects(()=>w.q("INSERT INTO volunteer_signups(tenant_id,opportunity_id,shift_id,signup_id,party_id,status,version,created_by_identity_id,created_at) VALUES($1,$2,$3,$4,$5,'confirmed',1,$6,now())",[w.tenantId,o,fresh.shiftId,randomUUID(),a,w.identityId]),refusal('23514',/Volunteer or opportunity is unavailable/));
 });

 await t.test('volunteer access blocks the merged-away record; the survivor\'s access covers earlier signups',async()=>{
  const [a,b]=[await w.person('Access retained'),await w.person('Access survivor')],o=await w.opportunity();
  // Two days ahead, so a seven-day reminder is already due.
  const s=await w.shift(o,{offset:Math.ceil((Date.now()-Date.parse(day(0,0)))/86400000)+2}),earlier=await w.signup(s,a);
  await w.access(o,a,true,0);
  assert.deepEqual(await w.blockers(a,b),ACCESS_BLOCK);
  await w.access(o,a,false,1);await w.merge(a,b);
  await assert.rejects(()=>w.access(o,a,true,2),merged(b));
  await assert.rejects(()=>w.q("INSERT INTO volunteer_self_access(tenant_id,opportunity_id,identity_id,party_id,version,membership_version,assigned,reason,actor_identity_id,request_id,at) VALUES($1,$2,$3,$4,3,$5,true,'Raw insert for the retained record',$6,$7,now())",[w.tenantId,o,w.helperId,a,w.helperAuth.membership.version,w.identityId,randomUUID()]),refusal('23514',/Person is unavailable/));
  await w.access(o,b,true,2);
  const asHelper=fn=>w.run(()=>fn(w.helperAuth),w.helperAuth);
  const view=await asHelper(auth=>w.self.get({auth,opportunityId:o,assignmentVersion:3}));
  assert.equal(view.shifts.find(row=>row.shiftId===s.shiftId).signup.signupId,earlier);
  await w.run(auth=>w.reminders.configure({auth,opportunityId:o,shiftId:s.shiftId,body:{requestId:randomUUID(),expectedVersion:0,enabled:true,leadMinutes:10080}}));
  await asHelper(auth=>w.self.preference({auth,opportunityId:o,body:{requestId:randomUUID(),expectedVersion:0,enabled:true,assignmentVersion:3}}));
  // The reminder for the signup made on the merged-away record reaches the survivor's access.
  assert.equal((await asHelper(auth=>w.self.get({auth,opportunityId:o,assignmentVersion:3}))).shifts.find(row=>row.shiftId===s.shiftId).reminderDue,true);
  const listed=(await asHelper(auth=>w.self.list({auth}))).opportunities;
  assert.equal(listed.length,1);assert.equal(listed[0].reminderCount,1);assert.equal(listed[0].nextReminderAt,s.startsAt);
  const overlapping=await w.shift(o,{offset:Number((new Date(s.startsAt)-new Date(day(0,9)))/86400000),start:10,end:11});
  const selfSignup=(shiftId)=>asHelper(auth=>w.self.mutate({auth,opportunityId:o,shiftId,action:'signup',body:{requestId:randomUUID(),assignmentVersion:3}}));
  await assert.rejects(()=>selfSignup(overlapping.shiftId),hidden);
  const cancelled=await asHelper(auth=>w.self.mutate({auth,opportunityId:o,shiftId:s.shiftId,signupId:earlier,action:'cancel',body:{requestId:randomUUID(),assignmentVersion:3,expectedVersion:1,reason:'Cannot attend'}}));
  assert.equal(cancelled.status,'cancelled');
 });

 await t.test('a chain of three keeps one person',async()=>{
  const [a,b,c]=[await w.person('First'),await w.person('Second'),await w.person('Third')],e=await w.openEvent(),o=await w.opportunity(),s=await w.shift(o);
  const id=await w.register(e,a),signupId=await w.signup(s,a);
  await w.merge(a,b);await w.merge(b,c);
  await assert.rejects(()=>w.register(e,c),error=>error.status===409);
  const next=await w.shift(o);await assert.rejects(()=>w.signup(next,a),merged(c));
  await w.checkIn(e,id);await w.cancelSignup(s,signupId);
  assert.equal((await w.registration(e,id)).displayName,'Third');
 });

 await t.test('another workspace learns nothing from a merged ID',async()=>{
  const [a,b]=[await w.person('Theirs'),await w.person('Theirs too')];await w.merge(a,b);
  const e=await other.openEvent(),o=await other.opportunity(),s=await other.shift(o);
  const absent=error=>error.status===404&&error.detail?.survivorPartyId===undefined;
  await assert.rejects(()=>other.register(e,a),absent);
  await assert.rejects(()=>other.signup(s,a),absent);
  await assert.rejects(()=>other.access(o,a,true,0),absent);
  assert.deepEqual((await other.q('SELECT public.wimblo_crm_party_group($1) g',[a]))[0].g,[a]);
 });

 // Raw volunteer writes: the database holds these rules without the application's help.
 const sql=(s,text,values)=>s.query(text,values);
 const logged=(s,shift,signupId,actor,action)=>sql(s,'INSERT INTO volunteer_activities(tenant_id,opportunity_id,activity_id,shift_id,signup_id,actor_identity_id,action,at) VALUES($1,$2,$3,$4,$5,$6,$7,now())',[w.tenantId,shift.opportunityId,randomUUID(),shift.shiftId,signupId,actor,action]);
 const cancelRaw=async(s,shift,signupId)=>{await sql(s,"UPDATE volunteer_signups SET status='cancelled',version=version+1,cancelled_at=now(),cancellation_reason='Raw cancel' WHERE signup_id=$1",[signupId]);await logged(s,shift,signupId,w.identityId,'cancelled');};
 const promoteRaw=async(s,shift,signupId)=>{await sql(s,"UPDATE volunteer_signups SET status='confirmed',version=version+1 WHERE signup_id=$1",[signupId]);await logged(s,shift,signupId,w.identityId,'promoted');};

 await t.test('raw SQL cannot give the survivor a shift that overlaps one held under an earlier record',async()=>{
  const [a,b]=[await w.person('Held from'),await w.person('Held to')],o=await w.opportunity();
  const held=await w.shift(o,{offset:FUTURE+300}),clash=await w.shift(o,{offset:FUTURE+300,start:10,end:11});
  await w.signup(held,a);await w.merge(a,b);
  await assert.rejects(()=>w.tx(async s=>{
   const id=randomUUID();
   await sql(s,"INSERT INTO volunteer_signups(tenant_id,opportunity_id,shift_id,signup_id,party_id,status,version,created_by_identity_id,created_at) VALUES($1,$2,$3,$4,$5,'confirmed',1,$6,now())",[w.tenantId,o,clash.shiftId,id,b,w.identityId]);
   await logged(s,clash,id,w.identityId,'confirmed');
  }),refusal('23514',/already has an overlapping shift/));
 });

 await t.test('an earlier record\'s volunteer keeps first place in the waiting list',async()=>{
  const [a,b,x,y]=[await w.person('Waiting from'),await w.person('Waiting to'),await w.person('Seated'),await w.person('Second in line')],o=await w.opportunity();
  const only=await w.shift(o,{capacity:1}),queue=await w.shift(o,{capacity:1});
  const seat=await w.signup(only,x);await w.signup(only,a);
  const taken=await w.signup(queue,x);await w.signup(queue,a);const second=await w.signup(queue,y);
  await w.merge(a,b);
  await assert.rejects(()=>w.tx(s=>cancelRaw(s,only,seat)),refusal('23514',/Promote eligible waiting volunteers/));
  await assert.rejects(()=>w.tx(async s=>{await cancelRaw(s,queue,taken);await promoteRaw(s,queue,second);}),refusal('23514',/Promote the first eligible waiting volunteer/));
 });

 await t.test('self-service cannot count an earlier record\'s signup as somebody else\'s promotion',async()=>{
  const [a,b,x]=[await w.person('Own from'),await w.person('Own to'),await w.person('In the seat')],o=await w.opportunity(),only=await w.shift(o,{capacity:1});
  const seat=await w.signup(only,x),mine=await w.signup(only,a);
  await w.merge(a,b);await w.access(o,b,true,0);
  const asSelf=async s=>{for(const [key,value] of [['actor_identity_id',w.helperId],['volunteer_request_id',randomUUID()],['volunteer_assignment_version','1']])await sql(s,'SELECT set_config($1,$2,true)',[`wimblo.${key}`,value]);};
  await assert.rejects(()=>w.tx(async s=>{
   await cancelRaw(s,only,seat);await asSelf(s);
   await sql(s,"UPDATE volunteer_signups SET status='confirmed',version=version+1 WHERE signup_id=$1",[mine]);
  }),refusal('42501',/Own cancellation or queue promotion required/));
  await assert.rejects(()=>w.tx(async s=>{
   await cancelRaw(s,only,seat);
   // Staff promote it in the same transaction, leaving only the activity for self-service to write.
   await sql(s,"UPDATE volunteer_signups SET status='confirmed',version=version+1 WHERE signup_id=$1",[mine]);await asSelf(s);
   await logged(s,only,mine,w.helperId,'promoted');
  }),refusal('42501',/Invalid volunteer activity/));
 });

 await t.test('raw SQL cannot give a second helper access to a person who already has it under an earlier record',async()=>{
  const [a,b]=[await w.person('Held access from'),await w.person('Held access to')],o=await w.opportunity(),second=randomUUID();
  await f.owner.withAdminSession(async s=>{
   await s.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Second helper','fixture')",[second,`${second}@example.invalid`]);
   await s.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,'helper','active')",[randomUUID(),w.tenantId,second]);
  });
  await w.access(o,a,true,0);
  const membership=async status=>f.owner.withAdminSession(s=>s.query('UPDATE wimblo_platform.memberships SET status=$3,version=$4 WHERE tenant_id=$1 AND identity_id=$2',[w.tenantId,w.helperId,status,w.helperAuth.membership.version]));
  // The first helper is suspended while the records are merged, so the grant does not block, then comes back.
  await membership('suspended');await w.merge(a,b);await membership('active');
  const requestId=randomUUID();
  await assert.rejects(()=>w.tx(async s=>{
   const version=(await sql(s,'SELECT public.wimblo_crm_event_helper_version($1) v',[second])).rows[0].v;
   await sql(s,"INSERT INTO volunteer_requests(tenant_id,request_id,actor_identity_id,request_sha256,result,created_at) VALUES($1,$2,$3,$4,jsonb_build_object('requestId',$2::uuid,'identityId',$5::uuid,'opportunityId',$6::uuid,'assigned',true,'version',1,'replayed',false),now())",[w.tenantId,requestId,w.identityId,H,second,o]);
   await sql(s,"INSERT INTO volunteer_self_access(tenant_id,opportunity_id,identity_id,party_id,version,membership_version,assigned,reason,actor_identity_id,request_id,at) VALUES($1,$2,$3,$4,1,$5,true,'Raw second helper',$6,$7,now())",[w.tenantId,o,second,b,version,w.identityId,requestId]);
  }),refusal('23514',/Person already has personal access/));
 });

 // Hold the write gate, queue both writers in a known order, then release.
 const race=async(first,second)=>{
  let release;const held=new Promise(resolve=>{release=resolve;});let ready;const locked=new Promise(resolve=>{ready=resolve;});
  const holder=w.tx(async s=>{await s.query('SELECT public.wimblo_crm_write_gate()');ready();await held;});
  await locked;
  const settle=work=>work.then(value=>({value}),error=>({error}));let one,two;
  // The gate is released even when a wait is not observed, or the pools could never close.
  try{one=settle(first());await f.waitBlocked(1);two=settle(second());await f.waitBlocked(2);}
  finally{release();await holder;}
  return [await one,await two];
 };
 await t.test('a registration or signup waiting behind a merge is refused; a merge waiting behind a new clash is stale',async()=>{
  for(const kind of ['event','volunteer']){
   const target=async()=>{if(kind==='event'){const e=await w.openEvent();return partyId=>w.register(e,partyId);}const s=await w.shift(await w.opportunity());return partyId=>w.signup(s,partyId);};
   const [a,b]=[await w.person('Race from'),await w.person('Race to')],add=await target(),r=await w.review(a,b);
   const [merging,adding]=await race(()=>w.commit(r),()=>add(a));
   assert.ifError(merging.error);assert.ok(merged(b)(adding.error),`${kind}: ${adding.error?.message}`);
   const [c,d]=[await w.person('Clash from'),await w.person('Clash to')],clash=await target();await clash(d);
   const review=await w.review(c,d);
   const [added,stale]=await race(()=>clash(c),()=>w.commit(review));
   assert.ifError(added.error);assert.ok(code('23505','crm_merge_stale_review')(stale.error),`${kind}: ${stale.error?.message}`);
   assert.deepEqual(await w.blockers(c,d),kind==='event'?EVENT_BLOCK:SHIFT_BLOCK);
  }
 });

 await t.test('a restore keeps checked-in pairs, past clashes, cancelled signups and revoked access',async()=>{
  const v=await f.world();
  const [a,b]=[await v.person('Restored from'),await v.person('Restored to')];
  const e=await v.openEvent();await v.checkIn(e,await v.register(e,a));await v.checkIn(e,await v.register(e,b));
  const followed=(await v.eventDetail(e.eventId)).registrations.find(r=>r.partyId===a).registrationId;
  const o=await v.opportunity(),past=await v.shift(o,{offset:PAST}),later=await v.shift(o);
  const served=await v.signup(past,a);await v.signup(past,b);await v.submitHours(past,served);
  await v.cancelSignup(later,await v.signup(later,a));await v.signup(later,b);
  await v.access(o,a,true,0);await v.access(o,a,false,1);
  const money=await funds(f,v),[club,kept]=[await v.organization('Sponsor before'),await v.organization('Sponsor after')];
  const {sponsorshipId}=await v.run(auth=>f.sponsorships.mutate({auth,eventId:e.eventId,action:'create',body:{requestId:randomUUID(),partyId:club,title:'Gold',amountCents:1000,currency:'USD',benefits:['Logo']}}));
  await v.merge(a,b);await v.merge(club,kept);
  const gift=await money.gift(kept,100,'sponsorship');
  await v.run(auth=>f.sponsorships.mutate({auth,eventId:e.eventId,sponsorshipId,action:'link',body:{requestId:randomUUID(),expectedVersion:1,giftId:gift,giftVersion:1}}));
  await v.run(auth=>f.followUps.assign({auth,eventId:e.eventId,registrationId:followed,body:{requestId:randomUUID(),expectedVersion:2,ownerIdentityId:v.identityId,title:'After',dueAt:DUE}}));
  await restoresEqual(await backup(f,v.tenantId));
 });

 await t.test('a receipt names the person of its gift, in the database and in a restore',async()=>{
  const v=await f.world(),money=await funds(f,v),[donor,stranger]=[await v.person('Donor'),await v.person('Not the donor')];
  const gift=await money.gift(donor,500),PERSON=code('23514','fundraising_receipt_person');
  await assert.rejects(()=>money.receipt(gift,stranger,500),PERSON);
  const receipt=await money.receipt(gift,donor,500);
  // The gift's donor is corrected while the receipt is still prepared: it can no longer be issued.
  await v.q('UPDATE fundraising_gifts SET party_id=$2,version=version+1 WHERE gift_id=$1',[gift,stranger]);
  await assert.rejects(()=>v.q("UPDATE fundraising_receipts SET status='issued',receipt_number='R-0',issue_date='2025-03-02',issue_channel='print',printed=true,hand_signed=true,issued_by_identity_id=$2,version=version+1 WHERE receipt_id=$1",[receipt,v.identityId]),PERSON);
  await v.q('UPDATE fundraising_gifts SET party_id=$2,version=version+1 WHERE gift_id=$1',[gift,donor]);
  await v.q("UPDATE fundraising_receipts SET status='issued',receipt_number='R-1',issue_date='2025-03-02',issue_channel='print',printed=true,hand_signed=true,issued_by_identity_id=$2,version=version+1 WHERE receipt_id=$1",[receipt,v.identityId]);
  // A voided receipt keeps the earlier donor after the gift is corrected, and restores.
  await v.q("UPDATE fundraising_receipts SET status='voided',void_reason='wrong donor',voided_by_identity_id=$2,version=version+1 WHERE receipt_id=$1",[receipt,v.identityId]);
  await v.q('UPDATE fundraising_gifts SET party_id=$2,version=version+1 WHERE gift_id=$1',[gift,stranger]);
  const restore=await backup(f,v.tenantId);
  await refusesDamaged(restore,d=>{Object.assign(d.fundraising_receipts[0],{status:'issued',receipt_number:'R-9',issue_date:'2025-03-02',issue_channel:'print',printed:true,hand_signed:true,issued_by_identity_id:v.identityId,void_reason:null,voided_by_identity_id:null});},/A receipt must name the person of its gift/);
  await restoresEqual(restore);
 });

 await t.test('work on a retained lead cannot be moved to another page',async()=>{
  const [s,d,x]=[await w.person('Lead from'),await w.person('Lead to'),await w.person('Bystander')];
  const pipeline=randomUUID(),stage=randomUUID(),lead=randomUUID(),task=randomUUID(),T=w.tenantId;
  await w.q("INSERT INTO pipelines(tenant_id,pipeline_id,name) VALUES($1,$2,'Sales')",[T,pipeline]);
  await w.q("INSERT INTO pipeline_stages(tenant_id,stage_id,pipeline_id,name,kind,position,probability) VALUES($1,$2,$3,'Open','open',1,10)",[T,stage,pipeline]);
  await w.q("INSERT INTO leads(tenant_id,lead_id,party_id,pipeline_id,stage_id,source,expected_value_cents,currency,probability,expected_close_date) VALUES($1,$2,$3,$4,$5,'web',1,'USD',10,'2030-01-01')",[T,lead,s,pipeline,stage]);
  await w.q("INSERT INTO crm_subjects(tenant_id,subject_id,subject_type,lead_id) VALUES($1,$2,'lead',$2)",[T,lead]);
  await w.q("INSERT INTO crm_tasks(tenant_id,task_id,subject_id,title,owner_identity_id) VALUES($1,$2,$3,'Call',$4)",[T,task,lead,w.identityId]);
  await w.merge(s,d);
  for(const page of [x,d])await assert.rejects(()=>w.q('UPDATE crm_tasks SET subject_id=$2,version=version+1 WHERE task_id=$1',[task,page]),TERMINAL);
  await w.q("UPDATE crm_tasks SET title='Called',version=version+1 WHERE task_id=$1",[task]);
 });

 await t.test('a restored merge whose policy label disagrees with its snapshots is refused',async()=>{
  const v=await f.world(),[a,b]=[await v.person('Label from'),await v.person('Label to')];await v.merge(a,b);
  const restore=await backup(f,v.tenantId),mismatch=/Restored merge policy does not match its snapshots/;
  await refusesDamaged(restore,d=>{d.crm_party_merges[0].policy_version='unreferenced-v1';},mismatch);
  await refusesDamaged(restore,d=>{delete d.crm_party_merges[0].source_snapshot.profile;delete d.crm_party_merges[0].target_snapshot.profile;},mismatch);
  await restoresEqual(restore);
 });

 const documents=(beforeStored)=>{
  const repository=createCrmDocumentRepository({tenantPool:f.tenantPool,auditService:f.auditService});
  const scanner=Object.assign(async({sha256})=>({status:'clean',sha256,engine:'synthetic-byte-contract-only'}),{probe:async()=>({status:'ready'})});
  let scans=0;const counted=Object.assign(async input=>{scans++;return scanner(input);},{probe:scanner.probe});
  const service=createCrmDocumentService({repository,moduleService:f.moduleService,scanDocument:counted,objectStoreForTenant:async tenantId=>{
   const store=f.storeFor(tenantId);return {...store,get encryption(){return store.encryption;},put:async input=>{const saved=await store.put(input);await beforeStored?.();return saved;},get:store.get};
  }});
  const upload=(subjectId,extra={})=>w.run(()=>service.upload({...w.input(),subjectId,fileName:'note.txt',contentType:'text/plain;charset=utf-8',bytes:Buffer.from('Private evidence\n'),...extra}));
  return {upload,scans:()=>scans};
 };
 const stored=()=>w.q('SELECT (SELECT count(*)::int FROM object_metadata) AS objects,(SELECT count(*)::int FROM crm_document_scans) AS scans').then(rows=>rows[0]);

 await t.test('a new document on a retained person\'s page is refused and nothing is scanned or stored',async()=>{
  const [a,b]=[await w.person('Document from'),await w.person('Document to')],docs=documents();
  const first=await docs.upload(a),lead=randomUUID(),pipeline=randomUUID(),stage=randomUUID(),T=w.tenantId;
  await w.q("INSERT INTO pipelines(tenant_id,pipeline_id,name) VALUES($1,$2,'Documents')",[T,pipeline]);
  await w.q("INSERT INTO pipeline_stages(tenant_id,stage_id,pipeline_id,name,kind,position,probability) VALUES($1,$2,$3,'Open','open',1,10)",[T,stage,pipeline]);
  await w.q("INSERT INTO leads(tenant_id,lead_id,party_id,pipeline_id,stage_id,source,expected_value_cents,currency,probability,expected_close_date) VALUES($1,$2,$3,$4,$5,'web',1,'USD',10,'2030-01-01')",[T,lead,a,pipeline,stage]);
  await w.q("INSERT INTO crm_subjects(tenant_id,subject_id,subject_type,lead_id) VALUES($1,$2,'lead',$2)",[T,lead]);
  await w.run(()=>f.moduleService.enable({tenantId:T,code:'sales',expectedVersion:0,reason:'Documents on a lead after a merge',actorIdentityId:w.identityId}));
  await w.merge(a,b);
  const before=await stored(),scans=docs.scans();
  await assert.rejects(()=>docs.upload(a),merged(b));
  await assert.rejects(()=>docs.upload(a,{documentId:first.documentId,expectedVersion:first.version}),merged(b));
  assert.deepEqual(await stored(),before);assert.equal(docs.scans(),scans);
  await docs.upload(lead);
  await docs.upload(b);
 });

 await t.test('a merge landing while the file is stored leaves a recorded, unpublished object',async()=>{
  const [a,b]=[await w.person('Late from'),await w.person('Late to')];
  const r=await w.review(a,b),docs=documents(()=>w.commit(r)),before=await stored();
  await assert.rejects(()=>docs.upload(a),error=>[409,403].includes(error.status)||pgCode(error)==='23505');
  assert.equal((await stored()).objects,before.objects+1);
  const rows=await w.q('SELECT status FROM crm_document_scans WHERE subject_id=$1 ORDER BY status',[a]);
  assert.deepEqual(rows.map(row=>row.status),['clean','pending']);
  assert.deepEqual(await w.q('SELECT document_id FROM crm_documents WHERE subject_id=$1',[a]),[]);
 });
});

test('a version 83 database with events, volunteering, receipts, documents and tasks upgrades without rewriting a row',async t=>{
 const f=await fixture(t,{upTo:83}),w=await f.world(),money=await funds(f,w);
 const [person,waiting,donor]=[await w.person('Upgrade volunteer'),await w.person('Upgrade waiting'),await w.person('Upgrade donor')],club=await w.organization('Upgrade sponsor');
 // The events repository reads and writes columns from migration 89, so the event is written directly and nothing here
 // reads it back through the repository.
 const e={eventId:randomUUID(),ticketTypeId:randomUUID()};
 await w.q("INSERT INTO event_sessions(tenant_id,event_id,name,location,starts_at,ends_at,capacity,created_by_identity_id) VALUES($1,$2,'Gala','Hall',$3,$4,10,$5)",[w.tenantId,e.eventId,day(FUTURE,9),day(FUTURE,17),w.identityId]);
 await w.q("INSERT INTO event_ticket_types(tenant_id,event_id,ticket_type_id,name,capacity) VALUES($1,$2,$3,'General',10)",[w.tenantId,e.eventId,e.ticketTypeId]);
 // Registration is written directly too: registering through the repository now counts online places (migration 100).
 const registered=randomUUID();
 await w.q("INSERT INTO event_registrations(tenant_id,event_id,registration_id,ticket_type_id,party_id,status,version,queue_number,created_at) VALUES($1,$2,$3,$4,$5,'confirmed',1,1,now())",[w.tenantId,e.eventId,registered,e.ticketTypeId,person]);
 await w.event('check-in',{expectedVersion:1},{eventId:e.eventId,registrationId:registered});
 await w.run(auth=>f.followUps.assign({auth,eventId:e.eventId,registrationId:registered,body:{requestId:randomUUID(),expectedVersion:2,ownerIdentityId:w.identityId,title:'Task',dueAt:DUE}}));
 const {sponsorshipId}=await w.run(auth=>f.sponsorships.mutate({auth,eventId:e.eventId,action:'create',body:{requestId:randomUUID(),partyId:club,title:'Gold',amountCents:1000,currency:'USD',benefits:['Logo']}}));
 const sponsored=await money.gift(club,100,'sponsorship');
 await w.run(auth=>f.sponsorships.mutate({auth,eventId:e.eventId,sponsorshipId,action:'link',body:{requestId:randomUUID(),expectedVersion:1,giftId:sponsored,giftVersion:1}}));
 const o=await w.opportunity(),past=await w.shift(o,{offset:PAST}),full=await w.shift(o,{capacity:1});
 await w.submitHours(past,await w.signup(past,person));await w.signup(full,person);await w.signup(full,waiting);
 await w.access(o,person,true,0);
 const issue="UPDATE fundraising_receipts SET status='issued',receipt_number=$3,issue_date='2025-03-02',issue_channel='print',printed=true,hand_signed=true,issued_by_identity_id=$2,version=version+1 WHERE receipt_id=$1";
 for(const status of ['prepared','issued','voided']){
  const receipt=await money.receipt(await money.gift(donor,500),donor,500);
  if(status!=='prepared')await w.q(issue,[receipt,w.identityId,`R-${status}`]);
  if(status==='voided')await w.q("UPDATE fundraising_receipts SET status='voided',void_reason='wrong amount',voided_by_identity_id=$2,version=version+1 WHERE receipt_id=$1",[receipt,w.identityId]);
 }
 const repository=createCrmDocumentRepository({tenantPool:f.tenantPool,auditService:f.auditService});
 const documents=createCrmDocumentService({repository,moduleService:f.moduleService,objectStoreForTenant:async tenantId=>f.storeFor(tenantId),
  scanDocument:Object.assign(async({sha256})=>({status:'clean',sha256,engine:'synthetic-byte-contract-only'}),{probe:async()=>({status:'ready'})})});
 await w.run(()=>documents.upload({...w.input(),subjectId:person,fileName:'note.txt',contentType:'text/plain;charset=utf-8',bytes:Buffer.from('Before the upgrade\n')}));
 const snapshot=()=>f.owner.withAdminSession(async s=>{
  const result={},{rows}=await s.query("SELECT c.table_name FROM information_schema.columns c JOIN information_schema.tables t USING(table_schema,table_name) WHERE c.table_schema='public' AND c.column_name='tenant_id' AND t.table_type='BASE TABLE' ORDER BY 1");
  for(const {table_name} of rows)result[table_name]=(await s.query(`SELECT to_jsonb(r) AS row FROM ${identifier(table_name)} r WHERE tenant_id=$1 ORDER BY to_jsonb(r)::text`,[w.tenantId])).rows.map(r=>r.row);
  return result;
 });
 const before=await snapshot();
 for(const table of ['event_sessions','event_registrations','event_sponsorships','event_sponsorship_actions','event_follow_ups','volunteer_signups','volunteer_hour_events','volunteer_self_access','fundraising_receipts','crm_document_scans','crm_documents','crm_tasks'])assert.ok(before[table]?.length,`${table} has data before the upgrade`);
 await f.owner.withAdminSession(async s=>{
  const upgrade=await applyMigrations(s,{list:MIGRATIONS.filter(m=>m.version<=84)});assert.deepEqual(upgrade.applied.map(m=>m.version),[84]);
  for(const grant of applicationRoleGrants(f.runtimeRole))if(!SINCE_86.test(grant)&&!SINCE_87.test(grant)&&!SINCE_88.test(grant)&&!SINCE_89.test(grant)&&!SINCE_90.test(grant)&&!SINCE_94.test(grant)&&!SINCE_95.test(grant)&&!SINCE_96.test(grant)&&!SINCE_97.test(grant)&&!SINCE_98.test(grant)&&!SINCE_100.test(grant)&&!SINCE_101.test(grant)&&!SINCE_102.test(grant)&&!SINCE_105.test(grant)&&!SINCE_107.test(grant)&&!SINCE_108.test(grant)&&!SINCE_109.test(grant)&&!/giving_paypal_apps|wimblo_crm_giving_page_paypal/.test(grant)&&!SINCE_112.test(grant)&&!SINCE_113.test(grant)&&!SINCE_114.test(grant)&&!SINCE_115.test(grant))await s.query(grant);
 });
 assert.deepEqual(await snapshot(),before);
 const again=await f.owner.withAdminSession(s=>applyMigrations(s,{list:MIGRATIONS.filter(m=>m.version<=84)}));
 assert.deepEqual(again.applied,[]);assert.equal(again.currentVersion,84);
 assert.deepEqual(await snapshot(),before);
});
