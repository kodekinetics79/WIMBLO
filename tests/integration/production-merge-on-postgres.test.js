// Merging people with history, through the production HTTP routes and real PostgreSQL.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {canonicalJson} from '../../server/persistence/contract.js';
import {createProductionApp} from '../../server/production/app.js';
import {createControlRepository} from '../../server/production/controlRepository.js';
import {createSessionService} from '../../server/production/sessionService.js';
import {createEventsRepository} from '../../server/production/eventsRepository.js';
import {createVolunteerRepository} from '../../server/production/volunteerRepository.js';
import {createVolunteerSelfService} from '../../server/production/volunteerSelf.js';
import {createMembershipService} from '../../server/production/membershipService.js';
import {createMemberSelfService} from '../../server/production/memberSelf.js';
import {createServiceDesk} from '../../server/production/serviceDesk.js';
import {createPaymentService} from '../../server/production/paymentService.js';
import {createMarketingService} from '../../server/production/marketingService.js';
import {createMarketingDefinitionService} from '../../server/production/marketingDefinitions.js';
import {createMarketingCampaignService} from '../../server/production/marketingCampaigns.js';
import {createTestPaymentProvider} from '../../server/production/providers/paymentProvider.js';
import {H,H2,funds,mergeFixture,reason} from './partyMergeFixture.js';

const ORIGIN='https://crm.example.test';
const today=new Date().toISOString().slice(0,10);
const later=new Date(Date.now()+40*86400000).toISOString().slice(0,10);
const at=(offset,hour)=>new Date(Date.UTC(2027,5,1+offset,hour)).toISOString();
// The merge writes these; every other workspace table must come out of a merge byte for byte as it went in.
const MERGE_WRITES=new Set(['parties','crm_subjects','crm_party_profiles','crm_party_merges','party_events','sensitive_audit']);

async function app(f){
 const controlRepository=createControlRepository({pool:f.owner}),sessions=createSessionService({repository:controlRepository});
 const config={processRole:'web',appOrigin:ORIGIN,cookieName:'wimblo_session',mfaEncryptionKey:'ab'.repeat(32),sessionSecret:'session-secret-at-least-thirty-two-bytes-long',network:{trustedProxyCidrs:['127.0.0.1/32']},limits:{dbPoolMax:4,jobConcurrency:2,jobLeaseMs:30_000},http:{host:'127.0.0.1',port:3000}};
 const server=createProductionApp({config,tenantPool:f.tenantPool,controlPool:f.owner,log:()=>{}}).listen(0,'127.0.0.1');await once(server,'listening');
 const signIn=async(tenantId,role='owner')=>{
  const identityId=randomUUID(),identity=await controlRepository.createIdentity({identityId,email:`synthetic-${identityId}@example.invalid`,displayName:'Synthetic actor',passwordHash:'synthetic-adaptive-hash'});
  const membership=await controlRepository.createMembership({membershipId:randomUUID(),tenantId,identityId,role});
  const session=await sessions.issue({identity,membership,mfaVerifiedAt:new Date(),recentAuthenticatedAt:new Date()});
  return {identityId,headers:{Cookie:`wimblo_session=${session.token}`,'X-CSRF-Token':session.csrfToken}};
 };
 const call=async(actor,path,body,headers={},method=body?'POST':'GET')=>{
  const response=await fetch(`http://127.0.0.1:${server.address().port}/api${path}`,{method,headers:{'X-Forwarded-Proto':'https',Origin:ORIGIN,...actor.headers,...(body?{'Content-Type':'application/json'}:{}),...headers},...(body?{body:JSON.stringify(body)}:{})});
  return {status:response.status,body:await response.json()};
 };
 return {server,signIn,call};
}

// A workspace whose data is written by the same services the screens use.
async function workspace(f,web){
 const w=await f.world(),deps={...f.deps,controlRepository:w.controlRepository},T=w.tenantId;
 const events=createEventsRepository(f.deps),volunteers=createVolunteerRepository(f.deps),volunteerSelf=createVolunteerSelfService(deps);
 const membership=createMembershipService(f.deps),memberSelf=createMemberSelfService(deps),desk=createServiceDesk(f.deps);
 const payments=createPaymentService({...f.deps,provider:createTestPaymentProvider()});
 const consent=createMarketingService(deps),audiences=createMarketingDefinitionService(deps),campaigns=createMarketingCampaignService(deps);
 const run=fn=>w.run(fn),body=extra=>({requestId:randomUUID(),...extra}),version=id=>w.partyVersion(id);
 const person=(name='Zebulon Quist')=>w.person(name);
 const organization=(name='Zebulon Foundation')=>run(()=>f.repository.createOrganization({...w.input(),displayName:name,legalName:name})).then(p=>p.partyId);
 const event=(action,values,extra={})=>run(auth=>events.mutate({auth,action,body:body(values),...extra}));
 const openEvent=async()=>{
  const {eventId}=await event('create',{name:'Gala',location:'Hall',startsAt:at(0,9),endsAt:at(0,17),capacity:10,ticketTypes:[{name:'General',capacity:10}]});
  return {eventId,ticketTypeId:(await run(auth=>events.get({auth,eventId}))).ticketTypes[0].ticketTypeId};
 };
 const book=(e,partyId)=>event('register',{partyId,ticketTypeId:e.ticketTypeId},{eventId:e.eventId});
 const volunteer=(action,values,extra={})=>run(auth=>volunteers.mutate({auth,action,body:body(values),...extra}));
 let day=0;
 const shift=async()=>{
  const {opportunityId}=await volunteer('create',{name:`Food bank ${++day}`,description:'Sorting',location:'Depot'});
  const {shiftId}=await volunteer('shift',{name:'Morning',startsAt:at(day,9),endsAt:at(day,12),capacity:5},{opportunityId});
  return {opportunityId,shiftId};
 };
 const signUp=(s,partyId)=>volunteer('signup',{partyId},s);
 const volunteerAccess=(s,partyId)=>run(auth=>volunteerSelf.assign({auth,opportunityId:s.opportunityId,body:body({identityId:w.helperId,expectedVersion:0,assigned:true,partyId,reason})}));
 const newPlan=async()=>(await run(auth=>membership.savePlan({auth,body:body({expectedVersion:0,name:`Plan ${randomUUID()}`,description:'Members',active:true,graceDays:0})}))).planId;
 const enroll=async(planId,partyId)=>(await run(async auth=>membership.mutate({auth,action:'enroll',body:body({planId,planVersion:1,partyId,partyVersion:await version(partyId),startsOn:today,endsOn:later,reason})}))).enrollmentId;
 const memberAccess=async enrollmentId=>run(async auth=>memberSelf.assign({auth,enrollmentId,body:body({identityId:w.helperId,assigned:true,expectedVersion:0,expectedTermVersion:(await membership.get({auth,enrollmentId})).enrollment.version,reason})}));
 let queueId;
 const openCase=async partyId=>{
  queueId??=(await run(auth=>desk.saveQueue({auth,body:body({expectedVersion:0,name:'General',description:'Cases',active:true})}))).queueId;
  return run(async auth=>desk.mutate({auth,action:'create',body:body({queueId,queueVersion:1,partyId,partyVersion:await version(partyId),subject:'Question',reason})}));
 };
 const pay=async partyId=>{
  const {intentId}=await run(async auth=>payments.mutate({auth,action:'prepare',body:body({partyId,partyVersion:await version(partyId),amountMinor:5005,currency:'USD',currencyScale:2})}));
  await run(async auth=>payments.mutate({auth,action:'simulate',intentId,body:body({expectedVersion:(await payments.get({auth,intentId})).intent.version})}));
 };
 const contact=async partyId=>{
  const contactId=randomUUID(),email=`${contactId}@example.invalid`;
  await w.q("INSERT INTO contact_points(tenant_id,contact_id,party_id,type,normalized_value,display_value,is_primary) VALUES($1,$2,$3,'email',$4,$4,true)",[T,contactId,partyId,email]);
  return contactId;
 };
 const decide=async(contactId,action)=>run(async auth=>{const current=(await consent.get({auth,contactId})).contact;
  return consent.decide({auth,contactId,body:body({expectedVersion:current.version,contactVersion:current.contactVersion,partyVersion:current.partyVersion,action,reason})});});
 let audience;
 const audienceId=async()=>audience??=(await run(auth=>audiences.saveAudience({auth,body:body({expectedVersion:0,name:'Everyone',partyType:'all',tag:null,list:null})}))).audienceId;
 const mailable=async()=>{const id=await audienceId();return (await run(auth=>audiences.preview({auth,audienceId:id,version:1}))).recipients.map(row=>row.partyId).sort();};
 const approveCampaign=async()=>{
  const id=await audienceId();
  const {templateId}=await run(auth=>audiences.saveTemplate({auth,body:body({expectedVersion:0,name:'News',subject:'Local',body:'Private.'})}));
  await run(auth=>audiences.approve({auth,templateId,body:body({expectedVersion:1})}));
  const {campaignId}=await run(auth=>campaigns.save({auth,body:body({expectedVersion:0,name:'Spring',audienceId:id,audienceVersion:1,templateId,templateVersion:2})}));
  const {eligibleCount,sourceDigest}=await run(auth=>audiences.preview({auth,audienceId:id,version:1}));
  await run(auth=>campaigns.approve({auth,campaignId,body:body({expectedVersion:1,eligibleCount,sourceDigest})}));
 };
 const profile=(partyId,tags)=>w.q('INSERT INTO crm_party_profiles(tenant_id,party_id,tags,updated_by_identity_id) VALUES($1,$2,$3,$4)',[T,partyId,tags,w.identityId]);
 const relate=(from,to)=>w.q("INSERT INTO relationships(tenant_id,relationship_id,from_party_id,to_party_id,type,effective_from) VALUES($1,$2,$3,$4,'other','2025-01-01')",[T,randomUUID(),from,to]);
 const asOwner=(text,values)=>f.owner.withTransaction(T,s=>s.query(text,values));

 const owner=await web.signIn(T);
 const review=async(source,target,actor=owner)=>web.call(actor,'/crm/merges/preview',{sourcePartyId:source,targetPartyId:target,sourceVersion:await version(source),targetVersion:await version(target)});
 const confirm=(token,key=randomUUID(),why=reason,actor=owner)=>web.call(actor,'/crm/merges',{reviewedToken:token,reason:why},{'Idempotency-Key':key});
 const merge=async(source,target)=>{
  const reviewed=await review(source,target);assert.equal(reviewed.status,200);assert.deepEqual(reviewed.body.blockers,[]);
  const done=await confirm(reviewed.body.reviewedToken);assert.equal(done.status,200,JSON.stringify(done.body));return done.body;
 };
 const tables=(await f.owner.withAdminSession(s=>s.query("SELECT c.table_schema||'.'||c.table_name AS name,c.table_name AS bare FROM information_schema.columns c JOIN information_schema.tables t USING(table_schema,table_name) WHERE c.column_name='tenant_id' AND t.table_type='BASE TABLE' AND c.table_schema IN('public','wimblo_platform') ORDER BY 1"))).rows.filter(row=>!MERGE_WRITES.has(row.bare)).map(row=>row.name);
 const rows=async()=>Object.fromEntries(await Promise.all(tables.map(async table=>[table,(await asOwner(`SELECT to_jsonb(x) r FROM ${table} x WHERE tenant_id=$1 ORDER BY to_jsonb(x)::text`,[T])).rows.map(row=>row.r)])));
 const giving=async partyId=>(await web.call(owner,`/fundraising/parties/${partyId}/summary`)).body.summary;
 return {...w,T,web,owner,person,organization,openEvent,book,shift,signUp,volunteerAccess,newPlan,enroll,memberAccess,openCase,pay,contact,decide,mailable,approveCampaign,profile,relate,asOwner,review,confirm,merge,rows,giving,version};
}

async function fixture(t){
 const f=await mergeFixture(t),web=await app(f);
 f.closing.push(()=>{web.server.closeAllConnections();web.server.close();});
 return {f,web,w:await workspace(f,web)};
}

test('a person with history in every module is merged through the route without rewriting it',async t=>{
 const {f,web,w}=await fixture(t),money=await funds(f,w);
 const [a,b,c]=[await w.person('Zebulon Quist'),await w.person('Zebulon Quist'),await w.person('Zebulon Quist')];
 const gift=await money.gift(a,10001);await money.receipt(gift,a,10001);await money.gift(b,2502);
 await w.book(await w.openEvent(),a);
 await w.signUp(await w.shift(),a);
 await w.enroll(await w.newPlan(),a);
 await w.openCase(a);
 await w.pay(a);
 const [mailA,mailB]=[await w.contact(a),await w.contact(b)];
 await w.decide(mailB,'grant');await w.decide(mailA,'grant');
 await w.approveCampaign();
 await w.decide(mailA,'withdraw');
 assert.deepEqual(await w.mailable(),[b],'before the merge only the record that did not say no can be mailed');

 const before=await w.rows(),whole=(await w.web.call(w.owner,'/fundraising/summary?groupBy=designation')).body,[first,second]=[await w.giving(a),await w.giving(b)];
 for(const table of ['public.fundraising_gifts','public.fundraising_receipts','public.event_registrations','public.volunteer_signups','public.membership_terms','public.service_cases','public.payment_intents','public.marketing_recipients','public.marketing_contact_events'])assert.ok(before[table].length,table);
 assert.ok(whole.summary,JSON.stringify(whole));

 const reviewed=await w.review(a,b),key=randomUUID();
 assert.equal(reviewed.status,200);assert.equal(reviewed.body.policy,'history-v2');assert.deepEqual(reviewed.body.blockers,[]);
 const done=await w.confirm(reviewed.body.reviewedToken,key);
 assert.equal(done.status,200,JSON.stringify(done.body));assert.equal(done.body.replayed,false);

 await t.test('every record outside the merge itself is unchanged and totals agree to the cent',async()=>{
  assert.deepEqual(await w.rows(),before);
  // The same money in every row and total; the two records now count as one donor.
  const withoutDonors=value=>JSON.parse(JSON.stringify(value,(key,item)=>key==='donorCount'?undefined:item));
  const summary=(await w.web.call(w.owner,'/fundraising/summary?groupBy=designation')).body;
  assert.deepEqual(withoutDonors(summary),withoutDonors(whole));
  assert.match(JSON.stringify(whole),/"donorCount":2/);assert.doesNotMatch(JSON.stringify(summary),/"donorCount":2/);
  const combined=await w.giving(b);
  assert.equal(combined.lifetimeCents,first.lifetimeCents+second.lifetimeCents);assert.equal(combined.lifetimeCents,12503);
  assert.equal(combined.giftCount,2);
 });
 await t.test('"no" still wins, and the person page leads to the survivor',async()=>{
  assert.deepEqual(await w.mailable(),[]);
  const page=await w.web.call(w.owner,`/crm/parties/${a}/sections`);
  assert.equal(page.status,200);assert.equal(page.body.party.partyId,b);assert.equal(page.body.party.merged,true);
 });
 await t.test('the same request replays; the same key with another request is refused',async()=>{
  const again=await w.confirm(reviewed.body.reviewedToken,key);
  assert.equal(again.status,200);assert.equal(again.body.replayed,true);assert.equal(again.body.merge.mergeId,done.body.merge.mergeId);
  const other=await w.confirm(reviewed.body.reviewedToken,key,'A different reason for the same request key');
  assert.equal(other.status,409,JSON.stringify(other.body));
  assert.equal((await w.q('SELECT count(*)::int n FROM crm_party_merges'))[0].n,1);
 });
 await t.test('two merges at once: exactly one wins and neither deadlocks',async()=>{
  for(const race of [(x,y)=>[[x,y],[y,x]],(x,y,z)=>[[x,y],[x,z]],(x,y,z)=>[[x,z],[y,z]]]){
   const trio=[await w.person(),await w.person(),await w.person()];
   const reviews=await Promise.all(race(...trio).map(([source,target])=>w.review(source,target)));
   const outcomes=await Promise.all(reviews.map(item=>w.confirm(item.body.reviewedToken)));
   assert.deepEqual(outcomes.map(item=>item.status).sort(),[200,409],JSON.stringify(outcomes.map(item=>item.body)));
  }
 });
 await t.test('A into B then B into C carries the whole history to C',async()=>{
  await w.merge(b,c);
  for(const earlier of [a,b])assert.equal((await w.web.call(w.owner,`/crm/parties/${earlier}/sections`)).body.party.partyId,c);
  assert.equal((await w.giving(c)).lifetimeCents,12503);
  const lineage=await w.web.call(w.owner,`/crm/parties/${a}/merge`);
  assert.equal(lineage.status,200);assert.equal(lineage.body.target.partyId,b);
  assert.deepEqual(await w.mailable(),[]);
 });
 await t.test('only the owner or an administrator of this workspace may merge, in the route and in the database',async()=>{
  const [x,y]=[await w.person('Refused'),await w.person('Refused')];
  const reviewed=(await w.q('SELECT public.wimblo_crm_merge_review_v2($1,$2) r',[x,y]))[0].r;
  assert.equal(reviewed.eligible,true);
  const elsewhere=await workspace(f,web),neighbour=(await elsewhere.web.signIn(elsewhere.T,'admin')).identityId;
  const actors={helper:w.helperId,'another workspace admin':neighbour};
  for(const role of ['staff','viewer']){
   const signed=await web.signIn(w.T,role);actors[role]=signed.identityId;
   const refused=await w.review(x,y,signed);assert.equal(refused.status,403,role);
  }
  // A member is a helper login given access to its own membership.
  const member=await workspace(f,web),self=await member.person('Member');
  await member.memberAccess(await member.enroll(await member.newPlan(),self));
  const asRuntime=(workspaceId,actor,text,values)=>f.tenantPool.withTransaction(workspaceId,async s=>{
   const key=randomUUID();
   await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true),set_config('wimblo.audit_transaction_key',$2,true)",[actor,key]);
   return s.query(text,values);
  });
  const attempts=[...Object.entries(actors).map(([who,actor])=>[who,w.T,actor]),['member',member.T,member.helperId]];
  const before=(await w.q('SELECT count(*)::int n FROM crm_party_merges'))[0].n;
  for(const [who,workspaceId,actor] of attempts){
   const denied=error=>(error.detail?.pgCode??error.code)==='42501';
   await assert.rejects(()=>asRuntime(workspaceId,actor,'SELECT public.wimblo_crm_merge_review_v2($1,$2)',[x,y]),denied,`${who}: review`);
   await assert.rejects(()=>asRuntime(workspaceId,actor,'SELECT public.wimblo_crm_merge_commit_v2($1,$2::jsonb,$3,$4,$5,$6)',[randomUUID(),JSON.stringify(reviewed),reason,randomUUID(),H,H2]),denied,`${who}: commit`);
  }
  assert.equal((await w.q('SELECT count(*)::int n FROM crm_party_merges'))[0].n,before);
  assert.equal(await w.version(x),reviewed.source_snapshot.party.version);
  // An administrator of this workspace is accepted by the same call.
  const admin=(await web.signIn(w.T,'admin')).identityId;
  assert.equal((await asRuntime(w.T,admin,'SELECT public.wimblo_crm_merge_review_v2($1,$2) r',[x,y])).rows[0].r.eligible,true);
 });
});

test('every blocker reaches the screen through the route with its sentence and no personal data',async t=>{
 const {f,w}=await fixture(t);
 const blocked=async(source,target,expected)=>{
  const reviewed=await w.review(source,target);
  assert.equal(reviewed.status,200,JSON.stringify(reviewed.body));
  assert.equal(reviewed.body.eligible,false);assert.equal(reviewed.body.reviewedToken,null);
  assert.deepEqual(reviewed.body.blockers.map(item=>item.code),expected);
  for(const {message} of reviewed.body.blockers){
   assert.ok(message.length>20,message);
   for(const secret of [source,target,w.T,'Zebulon','Quist','@example'])assert.ok(!message.includes(secret),message);
  }
 };
 const pair=async()=>[await w.person(),await w.person()];
 const cases={
  NOT_ACTIVE:async()=>{const [a,b]=await pair();await w.run(async()=>f.repository.updateParty({...w.input(),partyId:a,status:'inactive',expectedVersion:await w.version(a)}));return [a,b];},
  TYPE_MISMATCH:async()=>[await w.person(),await w.organization()],
  RECORD_INCOMPLETE:async()=>{const [a,b]=await pair();await w.asOwner('DELETE FROM people WHERE tenant_id=$1 AND party_id=$2',[w.T,a]);return [a,b];},
  DECEASED_MISMATCH:async()=>{const [a,b]=await pair();await w.asOwner('UPDATE people SET is_deceased=true WHERE tenant_id=$1 AND party_id=$2',[w.T,a]);return [a,b];},
  RELATIONSHIP_ACTIVE:async()=>{const [a,b]=await pair();await w.relate(a,b);return [a,b];},
  PROFILE_LIMIT:async()=>{const [a,b]=await pair(),tags=prefix=>Array.from({length:30},(_,i)=>`${prefix}${i}`);await w.profile(a,tags('a'));await w.profile(b,tags('b'));return [a,b];},
  EVENT_REGISTRATION_CONFLICT:async()=>{const [a,b]=await pair(),e=await w.openEvent();await w.book(e,a);await w.book(e,b);return [a,b];},
  VOLUNTEER_SHIFT_CONFLICT:async()=>{const [a,b]=await pair(),s=await w.shift();await w.signUp(s,a);await w.signUp(s,b);return [a,b];},
  VOLUNTEER_ACCESS_ACTIVE:async()=>{const [a,b]=await pair(),s=await w.shift();await w.signUp(s,a);await w.volunteerAccess(s,a);return [a,b];},
  MEMBERSHIP_OVERLAP:async()=>{const [a,b]=await pair(),plan=await w.newPlan();await w.enroll(plan,a);await w.enroll(plan,b);return [a,b];},
  MEMBER_ACCESS_ACTIVE:async()=>{const [a,b]=await pair();await w.memberAccess(await w.enroll(await w.newPlan(),a));return [a,b];}
 };
 for(const [code,arrange] of Object.entries(cases))await t.test(code,async()=>blocked(...await arrange(),[code]));

 await t.test('a database the merge check does not recognize blocks',async()=>{
  const [a,b]=await pair();
  await f.owner.withAdminSession(s=>s.query('CREATE TABLE public.merge_unreviewed_reference(tenant_id uuid NOT NULL,party_id uuid NOT NULL,FOREIGN KEY(tenant_id,party_id) REFERENCES public.parties(tenant_id,party_id))'));
  try{await blocked(a,b,['MERGE_CHECK_INCOMPLETE']);}
  finally{await f.owner.withAdminSession(s=>s.query('DROP TABLE public.merge_unreviewed_reference'));}
 });
 // No module is unready today, so the database function is made to say one is. This changes the database, so it runs last.
 await t.test('a module that is not ready blocks by name',async()=>{
  const [a,b]=await pair();
  await f.owner.withAdminSession(s=>s.query("CREATE OR REPLACE FUNCTION public.wimblo_crm_merge_unready(p_ids uuid[]) RETURNS text[] LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT ARRAY['events'] $$"));
  const reviewed=await w.review(a,b);
  assert.equal(reviewed.body.eligible,false);assert.ok(reviewed.body.blockers.some(item=>item.code==='MODULE_NOT_READY:events'),JSON.stringify(reviewed.body));
 });
});

// No migration switches this on, so the upgrade is: a merge made by the older function, then the new code reading it.
test('a merge made before the history merge still replays, shows its lineage and takes further merges',async t=>{
 const {f,w}=await fixture(t),money=await funds(f,w);
 const [a,b,c]=[await w.person('Earlier'),await w.person('Kept'),await w.person('Later')];
 const key=randomUUID(),reviewedToken='signed.under-the-older-policy';
 const requestSha=createHash('sha256').update(canonicalJson({reviewedToken,reason})).digest('hex');
 // The signed-in owner made the merge, so the same person may replay it.
 await w.tx(async s=>{const id=randomUUID();
  await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true),set_config('wimblo.audit_transaction_key',$2,true)",[w.owner.identityId,id]);
  await s.query('SELECT public.wimblo_crm_merge_commit($1,public.wimblo_crm_merge_review($2,$3),$4,$5,$6,$7)',[id,a,b,reason,key,requestSha,H]);});
 await money.gift(b,700);
 const replay=await w.confirm(reviewedToken,key);
 assert.equal(replay.status,200,JSON.stringify(replay.body));assert.equal(replay.body.replayed,true);
 assert.equal((await w.q('SELECT policy_version p FROM crm_party_merges'))[0].p,'unreferenced-v1');
 const lineage=await w.web.call(w.owner,`/crm/parties/${a}/merge`);
 assert.equal(lineage.body.target.partyId,b);assert.equal(lineage.body.unresolved,false);
 await w.merge(b,c);
 for(const earlier of [a,b])assert.equal((await w.web.call(w.owner,`/crm/parties/${earlier}/sections`)).body.party.partyId,c);
 assert.equal((await w.giving(c)).lifetimeCents,700);
 const report=await w.web.call(w.owner,'/crm/reports/execute',{definition:{dataset:'gifts',columns:['partyId','amountCents'],filters:[{field:'partyId',operator:'eq',value:c}]}});
 assert.equal(report.status,200,JSON.stringify(report.body));
 assert.deepEqual(report.body.rows,[{partyId:b,amountCents:700}]);
});

test('the surviving record lists every earlier record of its chain, to its own workspace only',async t=>{
 const {f,w}=await fixture(t);
 const [a,b,c,alone]=[await w.person('First'),await w.person('Second'),await w.person('Third'),await w.person('Alone')];
 await w.merge(a,b);await w.merge(b,c);
 const read=(id,actor=w.owner)=>w.web.call(actor,`/crm/parties/${id}/earlier`);
 const [staff,viewer,revoked,removed]=[await w.web.signIn(w.T,'staff'),await w.web.signIn(w.T,'viewer'),await w.web.signIn(w.T,'viewer'),await w.web.signIn(w.T,'viewer')];
 for(const actor of [w.owner,staff,viewer]){
  const {status,body}=await read(c,actor);
  assert.equal(status,200,JSON.stringify(body));
  assert.deepEqual(body.earlier.map(row=>[row.partyId,row.displayName]),[[b,'Second'],[a,'First']]);
  assert.ok(Date.parse(body.earlier[0].mergedAt)>=Date.parse(body.earlier[1].mergedAt));
  assert.equal(body.earlierMore,false);
 }
 assert.deepEqual((await read(alone)).body.earlier,[]);
 // A record that was merged away lists nothing; its lineage leads to the survivor.
 assert.deepEqual((await read(b)).body.earlier,[]);
 assert.equal((await w.web.call(w.owner,`/crm/parties/${b}/merge`)).body.target.partyId,c);
 // A long import holds the workspace's write gate. Opening a person must not wait for it.
 let release,locked;
 const held=new Promise(resolve=>{release=resolve;}),taken=new Promise(resolve=>{locked=resolve;});
 const holder=f.tenantPool.withTransaction(w.T,async s=>{await s.query('SELECT public.wimblo_crm_write_gate()');locked();await held;});
 await taken;
 let timer;
 const answered=await Promise.race([read(c,viewer),new Promise(resolve=>{timer=setTimeout(()=>resolve({status:'still waiting on the gate'}),5000);})]);
 clearTimeout(timer);release();await holder;
 assert.equal(answered.status,200);assert.equal(answered.body.earlier.length,2);
 const refused=async(actor,expected)=>{
  const {status,body}=await read(c,actor);
  assert.equal(status,expected,JSON.stringify(body));
  assert.doesNotMatch(JSON.stringify(body),/First|Second|Third/);
 };
 await refused(await w.web.signIn((await f.world()).tenantId),404);
 await f.owner.withAdminSession(s=>s.query('UPDATE wimblo_platform.opaque_sessions SET revoked_at=now() WHERE identity_id=$1',[revoked.identityId]));
 await refused(revoked,401);
 await f.owner.withAdminSession(s=>s.query("UPDATE wimblo_platform.memberships SET status='revoked' WHERE identity_id=$1",[removed.identityId]));
 await refused(removed,401);
 await f.owner.withAdminSession(s=>s.query("UPDATE wimblo_platform.tenant_modules SET state='suspended' WHERE tenant_id=$1 AND module_key='core'",[w.T]));
 await refused(viewer,403);
});

test('a refused merge commit says nothing was merged only when that is proven, and the deceased mark alone makes a review stale',async t=>{
 const {w}=await fixture(t);
 const [a,b]=[await w.person(),await w.person()];
 const reviewed=await w.review(a,b),key=randomUUID();
 assert.deepEqual(reviewed.body.blockers,[]);
 // Both records are marked, so nothing blocks and no version moves: only the reviewed facts differ.
 await w.asOwner('UPDATE people SET is_deceased=true WHERE tenant_id=$1 AND party_id=ANY($2::uuid[])',[w.T,[a,b]]);
 const stale=await w.confirm(reviewed.body.reviewedToken,key);
 assert.equal(stale.status,409,JSON.stringify(stale.body));assert.equal(stale.body.code,'MERGE_NOT_SAVED');
 assert.equal((await w.q('SELECT count(*)::int n FROM crm_party_merges'))[0].n,0);
 const fresh=await w.review(a,b);
 assert.deepEqual(fresh.body.blockers,[]);
 const done=await w.confirm(fresh.body.reviewedToken,key);
 assert.equal(done.status,200,JSON.stringify(done.body));
 assert.equal((await w.confirm(fresh.body.reviewedToken,key)).body.replayed,true);
 // The same key with another request proves nothing about that other request.
 const other=await w.confirm(fresh.body.reviewedToken,key,'A different reason for the same request key');
 assert.equal(other.status,409);assert.equal(other.body.code,'REQUEST_REFUSED');
});

test('a name, status or new contact refused on a merged record says where the person went',async t=>{
 const {w}=await fixture(t);
 const [a,b]=[await w.person(),await w.person()];
 await w.merge(a,b);
 const refused=response=>{assert.equal(response.status,409,JSON.stringify(response.body));assert.equal(response.body.code,'PARTY_MERGED');assert.equal(response.body.survivorPartyId,b);};
 refused(await w.web.call(w.owner,`/crm/parties/${a}`,{displayName:'Another name',status:'active',expectedVersion:await w.version(a)},{},'PATCH'));
 refused(await w.web.call(w.owner,`/crm/parties/${a}/contacts`,{type:'email',value:'late@example.invalid'}));
});
