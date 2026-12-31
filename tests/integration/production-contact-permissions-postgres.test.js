// Contact permissions and do-not-contact (migration 86): one history for every contact point, a hold on the whole
// person, and marketing that obeys both in the service and again in the database guards.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {createMarketingService} from '../../server/production/marketingService.js';
import {createMarketingDefinitionService} from '../../server/production/marketingDefinitions.js';
import {createMarketingCampaignService} from '../../server/production/marketingCampaigns.js';
import {createMarketingRunService} from '../../server/production/marketingRuns.js';
import {checkContactPermissions,createContactPermissionService} from '../../server/production/contactPermissionService.js';
import {createTestMarketingProvider} from '../../server/production/providers/marketingProvider.js';
import {CONTACT_PERMISSION_PATCHES} from '../../server/persistence/contactPermissionMigrations.js';
import {HOUSEHOLD_PATCHES} from '../../server/persistence/householdMigrations.js';
import {DONOR_PORTAL_PATCHES} from '../../server/persistence/donorPortalMigrations.js';
import {CAMPAIGN_SEND_PATCHES} from '../../server/persistence/campaignSendMigrations.js';
import {VOLUNTEER_PATCHES} from '../../server/persistence/volunteerApplicationMigrations.js';
import {TEXTING_PATCHES} from '../../server/persistence/textingMigrations.js';
import {H,H2,backup,code,mergeFixture,reason,refusesDamaged,restoresEqual} from './partyMergeFixture.js';

const refused=(status,pattern)=>error=>error.status===status&&(!pattern||pattern.test(error.message));
const why='Told us on the phone';

async function workspace(f,{modules=['core','marketing'],existing}={}){
 const w=existing??await f.world({modules});
 const names=[{identityId:w.identityId,role:'owner',displayName:'Ola Owner'}];
 const members={owner:w.context()};
 for(const [role,displayName] of [['staff','Sam Staff'],['admin','Ada Admin'],['viewer','Vic Viewer']]){
  const id=randomUUID();
  await f.owner.withAdminSession(async s=>{
   await s.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,$3,'fixture')",[id,`${id}@example.invalid`,displayName]);
   await s.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,$4,'active')",[randomUUID(),w.tenantId,id,role]);
  });
  const {rows:[m]}=await f.owner.withAdminSession(s=>s.query('SELECT version FROM wimblo_platform.memberships WHERE tenant_id=$1 AND identity_id=$2',[w.tenantId,id]));
  members[role]=w.context(id,role,m.version);names.push({identityId:id,role,displayName});
 }
 const controlRepository={listAssignmentMembers:async()=>names};
 const deps={...f.deps,controlRepository};
 const permissions=createContactPermissionService(deps),consent=createMarketingService(deps);
 const definitions=createMarketingDefinitionService(deps),campaigns=createMarketingCampaignService(deps);
 const runs=createMarketingRunService({...deps,provider:createTestMarketingProvider()});
 const as=(role,fn)=>w.run(fn,members[role]);
 const body=extra=>({requestId:randomUUID(),...extra});
 const contact=async(partyId,{type='email',primary=true}={})=>{
  const contactId=randomUUID(),text={email:`${contactId}@example.invalid`,phone:'+15550100123',address:'1 High Street',website:'https://example.invalid'}[type];
  await w.q('INSERT INTO contact_points(tenant_id,contact_id,party_id,type,normalized_value,display_value,is_primary) VALUES($1,$2,$3,$4,$5,$5,$6)',[w.tenantId,contactId,partyId,type,text,primary]);
  return contactId;
 };
 const read=(partyId,role='owner')=>as(role,auth=>permissions.read({auth,partyId}));
 const row=async(partyId,contactId)=>(await read(partyId)).contacts.find(c=>c.contactId===contactId);
 const command=async(partyId,contactId,action)=>{
  const shown=await row(partyId,contactId);
  return body({expectedVersion:shown.version,contactVersion:shown.contactVersion,partyVersion:shown.partyVersion,action,reason:why});
 };
 const decide=async(partyId,contactId,action,role='owner')=>{
  const sent=await command(partyId,contactId,action);
  return as(role,auth=>permissions.decide({auth,contactId,body:sent}));
 };
 const holdBody=async(partyId,held)=>body({expectedVersion:(await read(partyId)).hold.version,held,reason:why});
 const hold=async(partyId,held=true,role='owner')=>{
  const sent=await holdBody(partyId,held);
  return as(role,auth=>permissions.setHold({auth,partyId,body:sent}));
 };
 // A person with a primary email that said yes.
 const agreed=async name=>{const partyId=await w.person(name),contactId=await contact(partyId);await decide(partyId,contactId,'grant');return {partyId,contactId};};
 let definition;
 const define=async()=>definition??=await (async()=>{
  const {audienceId}=await as('owner',auth=>definitions.saveAudience({auth,body:body({expectedVersion:0,name:'Everyone',partyType:'all',tag:null,list:null})}));
  const {templateId}=await as('owner',auth=>definitions.saveTemplate({auth,body:body({expectedVersion:0,name:'News',subject:'Local',body:'Private.'})}));
  await as('owner',auth=>definitions.approve({auth,templateId,body:body({expectedVersion:1})}));
  return {audienceId,templateId};
 })();
 const preview=async()=>{const {audienceId}=await define();return as('owner',auth=>definitions.preview({auth,audienceId,version:1}));};
 const reachable=async()=>(await preview()).recipients.map(r=>r.partyId).sort();
 const draft=async()=>{
  const {audienceId,templateId}=await define();
  return (await as('owner',auth=>campaigns.save({auth,body:body({expectedVersion:0,name:`C ${randomUUID()}`,audienceId,audienceVersion:1,templateId,templateVersion:2})}))).campaignId;
 };
 const approval=async()=>{
  const campaignId=await draft(),{eligibleCount,sourceDigest}=await preview();
  const sent=body({expectedVersion:1,eligibleCount,sourceDigest});
  return {campaignId,sourceDigest,send:()=>as('owner',auth=>campaigns.approve({auth,campaignId,body:sent}))};
 };
 const approve=async()=>{const next=await approval();await next.send();return next;};
 const status=campaignId=>as('owner',auth=>runs.status({auth,campaignId,version:2}));
 const simulate=({campaignId,sourceDigest})=>as('owner',auth=>runs.simulate({auth,campaignId,body:body({expectedVersion:2,sourceDigest})}));
 const frozen=campaignId=>as('owner',auth=>campaigns.get({auth,campaignId,version:2})).then(r=>r.recipients.map(r=>r.partyId).sort());
 const record=(actor,fn)=>w.tx(async s=>{await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);return fn(s);});
 return {...w,members,permissions,consent,definitions,campaigns,runs,as,body,contact,read,row,command,decide,holdBody,hold,agreed,preview,reachable,draft,approval,approve,status,simulate,frozen,record};
}

// The statements an older server or a hand-written query would send, so the database answers on its own.
async function rawDecide(w,contactId,action,{actor=w.identityId,result}={}){
 return w.tx(async s=>{
  await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
  const {rows:[c]}=await s.query('SELECT c.party_id,c.version AS contact_version,p.version AS party_version FROM contact_points c JOIN parties p USING(tenant_id,party_id) WHERE c.contact_id=$1',[contactId]);
  const {rows:[last]}=await s.query('SELECT max(version) AS version FROM marketing_contact_events WHERE contact_id=$1',[contactId]);
  const requestId=randomUUID(),version=(last.version??0)+1;
  await s.query(`INSERT INTO marketing_contact_events(tenant_id,contact_id,party_id,version,contact_version,party_version,action,consent,suppressed,reason,actor_identity_id,request_id,at)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,false,$9,$10,$11,clock_timestamp())`,[w.tenantId,contactId,c.party_id,version,c.contact_version,c.party_version,action,action==='grant'?'granted':'withdrawn',reason,actor,requestId]);
  await s.query('INSERT INTO marketing_requests(tenant_id,request_id,actor_identity_id,request_sha256,result,at) VALUES($1,$2,$3,$4,$5::jsonb,clock_timestamp())',
   [w.tenantId,requestId,actor,H,JSON.stringify(result??{requestId,contactId,version,action,replayed:false})]);
 });
}
const rawHold=(w,partyId,held,version,{actor=w.identityId,requestId=randomUUID()}={})=>w.record(actor,s=>s.query(
 `INSERT INTO party_contact_holds(tenant_id,party_id,version,held,reason,actor_identity_id,request_id,request_sha256)
  VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[w.tenantId,partyId,version,held,reason,actor,requestId,H2]));

// An approval written without the service's eligibility read: it copies an earlier approval's frozen recipients.
async function rawApprove(w,from,campaignId){
 await w.record(w.identityId,async s=>{
  const requestId=randomUUID(),A=w.identityId,T=w.tenantId;
  const {rows:[m]}=await s.query(`INSERT INTO marketing_campaigns(tenant_id,campaign_id,version,name,audience_id,audience_version,template_id,template_version,status,recipient_count,source_digest,actor_identity_id,request_id,at)
   SELECT d.tenant_id,d.campaign_id,2,d.name,d.audience_id,d.audience_version,d.template_id,d.template_version,'approved',a.recipient_count,a.source_digest,$4,$5,clock_timestamp()
   FROM marketing_campaigns d JOIN marketing_campaigns a ON a.tenant_id=d.tenant_id AND a.campaign_id=$3 AND a.version=2
   WHERE d.tenant_id=$1 AND d.campaign_id=$2 AND d.version=1 RETURNING recipient_count,source_digest`,[T,campaignId,from,A,requestId]);
  await s.query(`INSERT INTO marketing_recipients(tenant_id,campaign_id,campaign_version,position,party_id,party_name,party_version,contact_id,email,contact_version,consent_version,profile_version)
   SELECT tenant_id,$2,2,position,party_id,party_name,party_version,contact_id,email,contact_version,consent_version,profile_version
   FROM marketing_recipients WHERE tenant_id=$1 AND campaign_id=$3 AND campaign_version=2`,[T,campaignId,from]);
  await s.query('INSERT INTO marketing_requests(tenant_id,request_id,actor_identity_id,request_sha256,result,at) VALUES($1,$2,$3,$4,$5::jsonb,clock_timestamp())',
   [T,requestId,A,H,JSON.stringify({requestId,campaignId,version:2,status:'approved',recipientCount:m.recipient_count,sourceDigest:m.source_digest,replayed:false})]);
 });
}
// A test run written straight to the tables, with a digest the run guard accepts.
async function rawRun(w,campaignId){
 await w.record(w.identityId,async s=>{
  const requestId=randomUUID(),runId=randomUUID(),eventId=randomUUID(),at=new Date().toISOString(),A=w.identityId,T=w.tenantId;
  const {rows:[m]}=await s.query('SELECT recipient_count,source_digest FROM marketing_campaigns WHERE campaign_id=$1 AND version=2',[campaignId]);
  const event=`{"at":"${at}","campaignId":"${campaignId}","eventId":"${eventId}","kind":"simulation_completed","runId":"${runId}","simulatedCount":${m.recipient_count},"tenantId":"${T}","version":2}`;
  await s.query('INSERT INTO marketing_test_runs(tenant_id,run_id,campaign_id,campaign_version,simulated_count,source_digest,actor_identity_id,request_id,at) VALUES($1,$2,$3,2,$4,$5,$6,$7,$8)',[T,runId,campaignId,m.recipient_count,m.source_digest,A,requestId,at]);
  await s.query("INSERT INTO marketing_test_events(tenant_id,event_id,run_id,kind,payload_sha256,at) VALUES($1,$2,$3,'simulation_completed',$4,$5)",[T,eventId,runId,createHash('sha256').update(event).digest('hex'),at]);
  await s.query('INSERT INTO marketing_requests(tenant_id,request_id,actor_identity_id,request_sha256,result,at) VALUES($1,$2,$3,$4,$5::jsonb,clock_timestamp())',
   [T,requestId,A,H,JSON.stringify({requestId,campaignId,version:2,runId,simulatedCount:m.recipient_count,sent:0,replayed:false})]);
 });
}

async function definitionOf(f,signature){
 const {rows:[r]}=await f.owner.withAdminSession(s=>s.query('SELECT pg_get_functiondef($1::regprocedure) AS body',[signature]));
 return r.body;
}
const times=(body,part)=>body.split(part).length-1;

test('migration 86 patches each place once and keeps an answer given before the upgrade',async t=>{
 const f=await mergeFixture(t,{upTo:85}),w=await f.world({modules:['core','marketing']});
 const person=await w.person('Asked to stop'),email=randomUUID(),address=`${email}@example.invalid`;
 await w.q("INSERT INTO contact_points(tenant_id,contact_id,party_id,type,normalized_value,display_value,is_primary) VALUES($1,$2,$3,'email',$4,$4,true)",[w.tenantId,email,person,address]);
 await rawDecide(w,email,'grant');await rawDecide(w,email,'withdraw');
 const events=()=>w.q('SELECT * FROM marketing_contact_events ORDER BY contact_id,version');
 const before=await events();

 const bodies=new Map();
 // The upgrade runs to the latest version, and migrations 97, 98, 101, 109 and 113 change functions 86 also patched.
 const later=[...HOUSEHOLD_PATCHES,...CAMPAIGN_SEND_PATCHES,...DONOR_PORTAL_PATCHES,...VOLUNTEER_PATCHES,...TEXTING_PATCHES].filter(([signature])=>CONTACT_PERMISSION_PATCHES.some(patch=>patch[0]===signature));
 for(const [signature,from,to] of [...CONTACT_PERMISSION_PATCHES,...later]){
  const body=bodies.get(signature)??await definitionOf(f,signature);
  assert.equal(times(body,from),1,`${signature} holds exactly one: ${from}`);
  bodies.set(signature,body.replace(from,()=>to));
 }
 assert.equal(bodies.size,5);
 await f.migrate();
 for(const [signature,expected] of bodies)assert.equal(await definitionOf(f,signature),expected,signature);
 for(const guard of ['campaign','run'])assert.equal(times(await definitionOf(f,`public.wimblo_crm_marketing_${guard}_guard()`),'OFFSET 0)'),1);
 assert.deepEqual(await events(),before,'no old row changed');

 const full=await workspace(f,{existing:w});
 await full.agreed('Still mailable');
 assert.ok(!(await full.reachable()).includes(person),'the withdrawal still blocks the campaign');
 assert.equal((await full.row(person,email)).state,'withdrawn');
});

test('a hold blocks preview, approval and run, and the database refuses a written-around campaign',async t=>{
 const f=await mergeFixture(t),w=await workspace(f);
 const held=await w.agreed('Held Person'),free=await w.agreed('Free Person');
 const early=await w.approve(),second=await w.approve(),control=await w.draft(),blocked=await w.draft();
 await rawApprove(w,early.campaignId,control);
 assert.equal((await w.status(control)).eligible,true,'control: the written-around approval is complete before the hold');
 const stale=await w.approval();

 await w.hold(held.partyId,true,'staff');
 assert.deepEqual(await w.reachable(),[free.partyId]);
 await assert.rejects(()=>stale.send(),refused(409));
 // Raised by the deferred check at commit, which carries the message but no constraint name.
 await assert.rejects(()=>rawApprove(w,early.campaignId,blocked),error=>code('23514')(error)&&/exactly the current eligible recipients/.test(error.message));
 assert.equal((await w.status(early.campaignId)).eligible,false);
 await assert.rejects(()=>w.simulate(early),refused(409));
 await assert.rejects(()=>rawRun(w,second.campaignId),code('23514','marketing_run_conflict'));
 assert.deepEqual(await w.frozen((await w.approve()).campaignId),[free.partyId]);
 const listed=await w.as('owner',auth=>w.consent.get({auth,contactId:held.contactId}));
 assert.deepEqual([listed.contact.eligible,listed.contact.held],[false,true]);

 await w.hold(held.partyId,false,'admin');
 assert.deepEqual(await w.reachable(),[held.partyId,free.partyId].sort());
 await w.simulate(second);
});

test('a hold follows merged records and removing it clears every held record',async t=>{
 const f=await mergeFixture(t),w=await workspace(f);
 const pair=async heldSide=>{
  const old=await w.agreed(`Old ${heldSide}`),kept=await w.agreed(`Kept ${heldSide}`);
  if(heldSide!=='kept')await w.hold(old.partyId);
  if(heldSide!=='old')await w.hold(kept.partyId);
  await w.merge(old.partyId,kept.partyId);
  return {old,kept};
 };
 const loser=await pair('old'),winner=await pair('kept'),both=await pair('both');
 const chain=[await w.agreed('First'),await w.agreed('Second'),await w.agreed('Last')];
 await w.hold(chain[0].partyId);
 await w.merge(chain[0].partyId,chain[1].partyId);await w.merge(chain[1].partyId,chain[2].partyId);
 const survivors=[loser.kept,winner.kept,both.kept,chain[2]].map(p=>p.partyId);

 assert.deepEqual(await w.reachable(),[]);
 for(const partyId of survivors){
  const shown=await w.read(partyId);
  assert.equal(shown.hold.held,true);assert.equal(shown.hold.setBy,'Ola Owner');assert.equal(shown.hold.reason,why);
  assert.ok(shown.contacts.length>1&&shown.contacts.every(c=>c.state==='held'));
 }
 const retired=await w.read(loser.old.partyId);
 assert.equal(retired.survivorPartyId,loser.kept.partyId);
 await assert.rejects(()=>w.hold(loser.old.partyId,true),error=>error.status===409&&error.detail?.survivorPartyId===loser.kept.partyId);
 await assert.rejects(()=>rawHold(w,loser.old.partyId,true,2),code('23514','party_contact_hold_conflict'));
 await assert.rejects(()=>w.hold(winner.kept.partyId,true),refused(409),'already held');

 for(const partyId of survivors){
  await w.hold(partyId,false);
  assert.equal((await w.read(partyId)).hold.held,false);
 }
 assert.deepEqual(await w.reachable(),[...survivors].sort());
 const latest=await w.q('SELECT DISTINCT ON (party_id) held FROM party_contact_holds ORDER BY party_id,version DESC');
 assert.ok(latest.length===5&&latest.every(r=>!r.held));
 await assert.rejects(()=>w.hold(survivors[0],false),refused(409),'nothing to remove');
});

test('staff may record a no and set a hold; a yes and allowing again need an owner or admin',async t=>{
 const f=await mergeFixture(t),w=await workspace(f);
 const person=await w.person('Roles'),email=await w.contact(person);
 const staff=w.members.staff.identityId;
 await assert.rejects(()=>w.decide(person,email,'grant','staff'),refused(403));
 await assert.rejects(()=>rawDecide(w,email,'grant',{actor:staff}),code('42501'));
 await w.decide(person,email,'grant','admin');
 await w.decide(person,email,'withdraw','staff');
 await w.hold(person,true,'staff');
 await assert.rejects(()=>w.hold(person,false,'staff'),refused(403));
 await assert.rejects(()=>rawHold(w,person,false,2,{actor:staff}),code('42501'));
 await assert.rejects(()=>w.read(person,'viewer'),refused(403));
 await assert.rejects(()=>w.as('viewer',auth=>w.permissions.setHold({auth,partyId:person,body:w.body({expectedVersion:1,held:true,reason:why})})),refused(403));
 for(const actor of [w.members.viewer.identityId,w.helperId])await assert.rejects(()=>rawHold(w,person,false,2,{actor}),code('42501'));
 const other=await w.contact(await w.person('Staff forgery'));
 await assert.rejects(()=>rawDecide(w,other,'withdraw',{actor:staff,result:{requestId:randomUUID(),campaignId:randomUUID(),action:'withdraw',contactId:other}}),code('23514'));
 assert.equal((await w.read(person,'staff')).contacts[0].state,'held');

 const audit=await f.owner.withAdminSession(s=>s.query("SELECT action,details FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND action LIKE 'contact.%' ORDER BY action",[w.tenantId]));
 assert.deepEqual(audit.rows.map(r=>r.action),['contact.hold_set','contact.permission_granted','contact.permission_withdrawn']);
 assert.ok(!JSON.stringify(audit.rows).includes(why)&&!JSON.stringify(audit.rows).includes('@example'));
});

test('email, phone and address each keep their own answer; a changed value asks again',async t=>{
 const f=await mergeFixture(t),w=await workspace(f,{modules:['core']});
 const person=await w.person('Every way');
 const email=await w.contact(person),second=await w.contact(person,{primary:false}),phone=await w.contact(person,{type:'phone',primary:false});
 const address=await w.contact(person,{type:'address'}),website=await w.contact(person,{type:'website'});
 assert.deepEqual((await w.read(person)).contacts.map(c=>c.contactId).sort(),[email,second,phone,address].sort());
 assert.ok((await w.read(person)).contacts.every(c=>c.state==='unknown'));
 await assert.rejects(()=>w.decide(person,second,'grant'),refused(409),'only the primary email may be agreed');
 for(const contactId of [email,phone,address]){
  await w.decide(person,contactId,'grant');
  assert.equal((await w.row(person,contactId)).state,'allowed');
  await assert.rejects(()=>w.decide(person,contactId,'grant'),refused(409));
 }
 await assert.rejects(()=>w.as('owner',auth=>w.permissions.decide({auth,contactId:website,body:w.body({expectedVersion:0,contactVersion:1,partyVersion:1,action:'withdraw',reason:why})})),refused(404));
 await assert.rejects(()=>rawDecide(w,website,'grant'),code('23514','marketing_consent_conflict'));
 for(const contactId of [phone,address]){
  await assert.rejects(()=>w.q("UPDATE contact_points SET normalized_value='changed',display_value='changed' WHERE contact_id=$1",[contactId]),code('23514','marketing_consent_conflict'));
  await w.q("UPDATE contact_points SET normalized_value='changed',display_value='changed',version=version+1 WHERE contact_id=$1",[contactId]);
  assert.equal((await w.row(person,contactId)).state,'changed');
  await w.decide(person,contactId,'withdraw');
  await w.q("UPDATE contact_points SET normalized_value='again',display_value='again',version=version+1 WHERE contact_id=$1",[contactId]);
  assert.equal((await w.row(person,contactId)).state,'withdrawn','a no survives a new value');
 }
 // A retired record takes no new yes, and can still be told no.
 await w.q("UPDATE contact_points SET status='retired',version=version+1 WHERE contact_id=$1",[second]);
 await assert.rejects(()=>w.decide(person,second,'grant'),refused(409));
 await w.decide(person,second,'withdraw');
 assert.ok((await w.read(person)).history.some(h=>h.action==='grant'&&h.by==='Ola Owner'));
});

test('holds are append only and private to their workspace; a repeat returns the first answer',async t=>{
 const f=await mergeFixture(t),w=await workspace(f),other=await workspace(f);
 const person=await w.person('Append only'),email=await w.contact(person);
 const sent=await w.holdBody(person,true);
 const send=(body,role='owner')=>w.as(role,auth=>w.permissions.setHold({auth,partyId:person,body}));
 const first=await send(sent);
 assert.deepEqual(first,{requestId:sent.requestId,partyId:person,held:true,version:1,replayed:false});
 assert.deepEqual(await send(sent),{...first,replayed:true});
 await assert.rejects(()=>send({...sent,reason:'Another reason'}),refused(409));
 await assert.rejects(()=>send(sent,'admin'),refused(409));
 await assert.rejects(()=>send({...sent,requestId:randomUUID()}),refused(409),'a stale version');
 const no=await w.command(person,email,'withdraw'),answer=body=>w.as('owner',auth=>w.permissions.decide({auth,contactId:email,body}));
 const said=await answer(no);
 assert.equal(said.replayed,false);assert.equal((await answer(no)).replayed,true);
 await assert.rejects(()=>answer({...no,reason:'Another reason'}),refused(409));
 assert.equal((await w.q('SELECT count(*)::int n FROM marketing_contact_events'))[0].n,1);

 for(const statement of ['UPDATE party_contact_holds SET held=false','DELETE FROM party_contact_holds WHERE version=1']){
  await assert.rejects(()=>w.q(statement),code('42501'),statement);
  await assert.rejects(()=>f.owner.withTransaction(w.tenantId,s=>s.query(statement)),code('42501'),`owner: ${statement}`);
 }
 await assert.rejects(()=>rawHold(w,person,true,2),code('23514','party_contact_hold_conflict'),'a hold cannot repeat itself');
 await assert.rejects(()=>rawHold(w,person,false,3),code('23514','party_contact_hold_conflict'),'no gap in the history');

 assert.deepEqual(await other.q('SELECT * FROM party_contact_holds'),[]);
 assert.deepEqual(await other.q('SELECT public.wimblo_crm_held_parties() p'),[]);
 const missing=error=>error.status===404&&!error.message.includes(person)&&error.detail?.survivorPartyId===undefined;
 await assert.rejects(()=>other.read(person),missing);
 await assert.rejects(()=>other.as('owner',auth=>other.permissions.setHold({auth,partyId:person,body:other.body({expectedVersion:0,held:true,reason:why})})),missing);
 await assert.rejects(()=>other.as('owner',auth=>other.permissions.decide({auth,contactId:email,body:other.body({expectedVersion:0,contactVersion:1,partyVersion:1,action:'withdraw',reason:why})})),missing);

 // Core off refuses everything.
 await f.owner.withAdminSession(s=>s.query("UPDATE wimblo_platform.tenant_modules SET state='suspended' WHERE tenant_id=$1 AND module_key='core'",[w.tenantId]));
 await assert.rejects(()=>w.hold(person,false),refused(403));
 await assert.rejects(()=>rawHold(w,person,false,2),code('42501'));
});

// One writer holds the CRM write gate while both commands queue for it, in the given order.
async function race(f,w,first,second){
 let release,entered;const gate=new Promise(resolve=>{release=resolve;}),ready=new Promise(resolve=>{entered=resolve;});
 const holder=w.tx(async s=>{await s.query('/*tenant:write-gate*/ SELECT public.wimblo_crm_write_gate()');entered();await gate;});
 await ready;
 const settle=promise=>promise.then(value=>({value:value??true}),error=>({error}));
 let one,two;
 try{one=settle(first());await f.waitBlocked(1);two=settle(second());await f.waitBlocked(2);}finally{release();}
 await holder;
 return Promise.all([one,two]);
}

test('two writers never leave a held or refused person mailable',async t=>{
 const f=await mergeFixture(t),w=await workspace(f);
 const setting=(partyId,body)=>()=>w.as('owner',auth=>w.permissions.setHold({auth,partyId,body}));
 await t.test('hold then approval',async()=>{
  const p=await w.agreed('Race one'),next=await w.approval(),body=await w.holdBody(p.partyId,true);
  const [held,approved]=await race(f,w,setting(p.partyId,body),next.send);
  assert.ok(held.value,String(held.error));assert.equal(approved.error?.status,409);
 });
 await t.test('approval then hold',async()=>{
  const p=await w.agreed('Race two'),next=await w.approval(),body=await w.holdBody(p.partyId,true);
  const [approved,held]=await race(f,w,next.send,setting(p.partyId,body));
  assert.ok(approved.value,String(approved.error));assert.ok(held.value,String(held.error));
  assert.equal((await w.status(next.campaignId)).eligible,false);
  await assert.rejects(()=>w.simulate(next),refused(409));
 });
 await t.test('two answers at once',async()=>{
  const partyId=await w.person('Race three'),email=await w.contact(partyId);
  const yes=await w.command(partyId,email,'grant'),no=await w.command(partyId,email,'withdraw');
  const send=(body,role)=>()=>w.as(role,auth=>w.permissions.decide({auth,contactId:email,body}));
  const [a,b]=await race(f,w,send(yes,'owner'),send(no,'admin'));
  assert.ok(a.value,String(a.error));assert.equal(b.error?.status,409);
 });
 for(const holdFirst of [true,false])await t.test(holdFirst?'hold then merge':'merge then hold',async()=>{
  const old=await w.agreed(`Race old ${holdFirst}`),kept=await w.agreed(`Race kept ${holdFirst}`);
  const review=await w.review(old.partyId,kept.partyId),body=await w.holdBody(old.partyId,true);
  const merging=()=>w.commit(review),holding=setting(old.partyId,body);
  const [one,two]=holdFirst?await race(f,w,holding,merging):await race(f,w,merging,holding);
  assert.ok(one.value,String(one.error));
  if(holdFirst){
   if(two.error)await w.merge(old.partyId,kept.partyId);
   assert.equal((await w.read(kept.partyId)).hold.held,true);
   assert.ok(!(await w.reachable()).includes(kept.partyId));
  }else{
   assert.equal(two.error?.detail?.survivorPartyId,kept.partyId);
  }
 });
});

// The same decision the Marketing screen sends for the version it shows.
async function marketingDecide(w,contactId,action){
 const {contact}=await w.as('owner',auth=>w.consent.get({auth,contactId}));
 const {version,contactVersion,partyVersion}=contact;
 return w.as('owner',auth=>w.consent.decide({auth,contactId,body:w.body({expectedVersion:version,contactVersion,partyVersion,action,reason:why})}));
}

test('a held person takes no new yes in Marketing, in contact permissions or in the database; a no is still taken',async t=>{
 const f=await mergeFixture(t),w=await workspace(f);
 const sentence=/marked do not contact/;
 const noYes=error=>error.status===409&&sentence.test(error.detail?.refusal);
 const single=await w.person('Held alone'),alone=await w.contact(single);
 const old=await w.person('Held earlier record'),kept=await w.person('Current record');
 const current=await w.contact(kept);
 await w.hold(single);await w.hold(old);await w.merge(old,kept);
 for(const [partyId,contactId] of [[single,alone],[kept,current]]){
  await assert.rejects(()=>marketingDecide(w,contactId,'grant'),noYes,'Marketing');
  await assert.rejects(()=>w.decide(partyId,contactId,'grant'),noYes,'contact permissions');
  await assert.rejects(()=>rawDecide(w,contactId,'grant'),error=>code('23514','marketing_consent_conflict')(error)&&sentence.test(error.message),'database');
  await marketingDecide(w,contactId,'withdraw');
  await w.hold(partyId,false);
  assert.ok(!(await w.reachable()).includes(partyId),'lifting the hold does not turn anything into a yes');
  await marketingDecide(w,contactId,'grant');
  assert.ok((await w.reachable()).includes(partyId));
 }
});

test('an import is not reversed once the person has a hold, even a lifted one',async t=>{
 const f=await mergeFixture(t),w=await workspace(f);
 const person=await w.person('Imported'),batch=randomUUID();
 await w.record(w.identityId,async s=>{
  await s.query("INSERT INTO crm_subjects(tenant_id,subject_id,subject_type,party_id) VALUES($1,$2,'party',$2) ON CONFLICT DO NOTHING",[w.tenantId,person]);
  await s.query(`INSERT INTO crm_import_batches(tenant_id,batch_id,idempotency_key,source_system,entity_type,source_sha256,mapping_sha256,preview_sha256,
   byte_count,row_count,valid_count,invalid_count,inserted_count,status,actor_identity_id,expires_at,committed_at)
   VALUES($1,$2,'hold-import','legacy','people',$3,$3,$3,12,1,1,0,1,'committed',$4,now()+interval '1 day',now())`,[w.tenantId,batch,H,w.identityId]);
  await s.query(`INSERT INTO crm_import_source_mappings(tenant_id,source_system,entity_type,external_key,target_subject_id,source_row_hash,target_version,last_batch_id)
   VALUES($1,'legacy','people','held',$2,$3,1,$4)`,[w.tenantId,person,H,batch]);
 });
 const reversible=()=>w.q('SELECT public.wimblo_crm_import_assert_party_reversible($1,$2)',[w.tenantId,person]);
 await reversible();
 await w.hold(person);await w.hold(person,false);
 await assert.rejects(reversible,error=>code('23514')(error)&&/dependent records/.test(error.message));
});

test('a no on an earlier record offers no yes until a no and then a yes are recorded',async t=>{
 const f=await mergeFixture(t),w=await workspace(f);
 const old=await w.agreed('Said no on the old record'),kept=await w.agreed('Still says yes here');
 await w.decide(old.partyId,old.contactId,'withdraw');
 await w.merge(old.partyId,kept.partyId);
 const shown=()=>w.row(kept.partyId,kept.contactId);
 const before=await shown();
 assert.deepEqual([before.state,before.canAllow,before.canRefuse,before.noThenYes],['withdrawn_earlier',false,true,true]);
 await assert.rejects(()=>w.decide(kept.partyId,kept.contactId,'grant'),refused(409));
 await w.decide(kept.partyId,kept.contactId,'withdraw');
 const after=await shown();
 assert.deepEqual([after.state,after.canAllow,after.noThenYes],['withdrawn',true,undefined]);
 await w.decide(kept.partyId,kept.contactId,'grant');
 assert.equal((await shown()).state,'allowed');
 assert.deepEqual(await w.reachable(),[kept.partyId]);
});

// The question a sender asks inside its own transaction, just before it records that it is sending.
const ask=(w,channel,recipients)=>w.tx(db=>checkContactPermissions({db,tenantId:w.tenantId},{channel,recipients}));

test('one answer says whether each person may be contacted on a channel, in the order asked',async t=>{
 const f=await mergeFixture(t),w=await workspace(f),other=await workspace(f);
 const cases=[];
 const add=async(name,contactId,allowed,reason,contactVersion=1)=>cases.push({name,contactId,allowed,reason,contactVersion});
 const yes=await w.agreed('Said yes');await add('yes',yes.contactId,true,'allowed');
 const none=await w.contact(await w.person('Never asked'));await add('no answer',none,false,'unknown');
 const no=await w.agreed('Said no');await w.decide(no.partyId,no.contactId,'withdraw');await add('no',no.contactId,false,'withdrawn');
 const held=await w.agreed('Held');await w.hold(held.partyId);await add('held',held.contactId,false,'held');
 const blocked=await w.agreed('Blocked in Marketing');await marketingDecide(w,blocked.contactId,'suppress');await add('suppressed',blocked.contactId,false,'suppressed');
 const dead=await w.agreed('Has died');await w.q('UPDATE people SET is_deceased=true WHERE party_id=$1',[dead.partyId]);await add('deceased',dead.contactId,false,'inactive');
 const edited=await w.agreed('New address');
 await w.q("UPDATE contact_points SET normalized_value='new@example.invalid',display_value='new@example.invalid',version=version+1 WHERE contact_id=$1",[edited.contactId]);
 await add('address changed after the yes',edited.contactId,false,'changed',2);
 const old=await w.agreed('Earlier record'),kept=await w.agreed('Current record'),second=await w.agreed('Held earlier'),current=await w.agreed('Current of held');
 await w.decide(old.partyId,old.contactId,'withdraw');await w.merge(old.partyId,kept.partyId);await add('no on an earlier record',kept.contactId,false,'withdrawn_earlier');
 await w.hold(second.partyId);await w.merge(second.partyId,current.partyId);await add('hold on an earlier record',current.contactId,false,'held');
 const gone=await w.agreed('Merged away'),stays=await w.agreed('Stays');await w.merge(gone.partyId,stays.partyId);
 await add('merged away',gone.contactId,false,'unknown');await add('survivor',stays.contactId,true,'allowed');
 const theirs=await other.agreed('Another workspace');
 await add('another workspace',theirs.contactId,false,'unknown');await add('no such contact',randomUUID(),false,'unknown');
 await add('the sender saw an older address',yes.contactId,false,'changed',2);
 const phone=await w.contact(yes.partyId,{type:'phone',primary:false}),post=await w.contact(yes.partyId,{type:'address'});
 await w.decide(yes.partyId,phone,'grant');await w.decide(yes.partyId,post,'grant');
 await add('a yes on the phone is not a yes by email',phone,false,'unknown');

 const recipients=cases.map(({contactId,contactVersion})=>({contactId,contactVersion}));
 const answers=await ask(w,'email',recipients);
 assert.deepEqual(answers.map(({contactId,allowed,reason},i)=>({name:cases[i].name,contactId,allowed,reason})),
  cases.map(({name,contactId,allowed,reason})=>({name,contactId,allowed,reason})));
 assert.deepEqual(answers[0],{contactId:yes.contactId,allowed:true,reason:'allowed',value:`${yes.contactId}@example.invalid`,contactVersion:1,permissionVersion:1});
 for(const answer of answers.filter(a=>!a.allowed))assert.deepEqual(Object.keys(answer),['contactId','allowed','reason'],'a refusal gives no address');
 // The campaign preview and the person's own screen give the same answer.
 assert.deepEqual(await w.reachable(),[yes.partyId,stays.partyId].sort());
 for(const {partyId,contactId} of [yes,no,held,blocked,dead,edited,kept,current,stays]){
  const {reason}=answers[cases.findIndex(c=>c.contactId===contactId)];
  assert.equal((await w.row(partyId,contactId)).state,reason);
 }
 assert.deepEqual((await ask(w,'phone',[{contactId:phone,contactVersion:1}])).map(a=>[a.allowed,a.value]),[[true,'+15550100123']]);
 assert.deepEqual((await ask(w,'post',[{contactId:post,contactVersion:1}])).map(a=>[a.allowed,a.value]),[[true,'1 High Street']]);

 const one=recipients.slice(0,1);
 for(const [channel,list] of [['sms',one],['website',one],['constructor',one],[undefined,one],['email',[]],['email',undefined],
  ['email',Array(101).fill(one[0])],['email',[{contactId:yes.contactId}]],['email',[{contactId:'nope',contactVersion:1}]],['email',[{...one[0],allowed:true}]]])
  await assert.rejects(()=>ask(w,channel,list),refused(400),String(channel));
 await assert.rejects(()=>f.tenantPool.withTransaction(w.tenantId,db=>checkContactPermissions({db,tenantId:w.tenantId},{channel:'email',recipients:one}),{readOnlySnapshot:true}),
  code('42501'),'a snapshot could hold an old answer');
 assert.equal((await ask(w,'email',Array(100).fill(one[0]))).filter(a=>a.allowed).length,100);
});

test('an opt-out and a send never cross: whichever commits first is seen by the other',async t=>{
 const f=await mergeFixture(t),w=await workspace(f);
 const sending=contactId=>()=>ask(w,'email',[{contactId,contactVersion:1}]).then(([answer])=>answer);
 for(const kind of ['a no','a hold'])await t.test(kind,async()=>{
  const p=await w.agreed(`Crossing ${kind}`);
  const stop=kind==='a no'?await w.command(p.partyId,p.contactId,'withdraw'):await w.holdBody(p.partyId,true);
  const stopping=()=>w.as('owner',auth=>kind==='a no'?w.permissions.decide({auth,contactId:p.contactId,body:stop}):w.permissions.setHold({auth,partyId:p.partyId,body:stop}));
  const [stopped,sent]=await race(f,w,stopping,sending(p.contactId));
  assert.ok(stopped.value,String(stopped.error));
  assert.deepEqual([sent.value?.allowed,sent.value?.reason],[false,kind==='a no'?'withdrawn':'held'],String(sent.error));
 });
 await t.test('the answer holds until the sender commits',async()=>{
  const p=await w.agreed('Sender first'),stop=await w.holdBody(p.partyId,true);
  let stopped;
  await w.tx(async db=>{
   const [answer]=await checkContactPermissions({db,tenantId:w.tenantId},{channel:'email',recipients:[{contactId:p.contactId,contactVersion:1}]});
   assert.equal(answer.allowed,true);
   stopped=w.as('owner',auth=>w.permissions.setHold({auth,partyId:p.partyId,body:stop}));
   await f.waitBlocked(1);
  });
  await stopped;
  assert.equal((await sending(p.contactId)()).reason,'held');
 });
});

// Many people who said yes, written as one statement per table. The decision and receipt constraints still apply.
async function seedAgreed(w,count){
 await w.record(w.identityId,async s=>{
  const source=Array.from({length:count},(_,i)=>({party_id:randomUUID(),contact_id:randomUUID(),request_id:randomUUID(),n:i}));
  const items='jsonb_to_recordset($2::jsonb) AS x(party_id uuid,contact_id uuid,request_id uuid,n int)';
  // In batches: with stale statistics one statement for every row can pass the statement timeout on a slow CI runner.
  const insert=async(sql,...more)=>{for(let at=0;at<source.length;at+=500)await s.query(`${sql} FROM ${items}`,[w.tenantId,JSON.stringify(source.slice(at,at+500)),...more]);};
  await insert("INSERT INTO parties(tenant_id,party_id,party_type,display_name) SELECT $1,party_id,'person','Agreed '||n");
  await insert("INSERT INTO people(tenant_id,party_id,first_name,last_name) SELECT $1,party_id,'Local','Person'");
  await insert(`INSERT INTO contact_points(tenant_id,contact_id,party_id,type,normalized_value,display_value,is_primary)
   SELECT $1,contact_id,party_id,'email',contact_id||'@example.invalid',contact_id||'@example.invalid',true`);
  await insert(`INSERT INTO marketing_contact_events(tenant_id,contact_id,party_id,version,contact_version,party_version,action,consent,suppressed,reason,actor_identity_id,request_id)
   SELECT $1,contact_id,party_id,1,1,1,'grant','granted',false,'Local synthetic fixture',$3,request_id`,w.identityId);
  await insert(`INSERT INTO marketing_requests(tenant_id,request_id,actor_identity_id,request_sha256,result)
   SELECT $1,request_id,$3,$4,jsonb_build_object('requestId',request_id,'contactId',contact_id,'version',1,'action','grant','replayed',false)`,w.identityId,H);
 });
}
const seedHolds=(w,count)=>w.record(w.identityId,async s=>{
 await s.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name) SELECT $1,gen_random_uuid(),'person','Held '||g FROM generate_series(1,$2::int) g",[w.tenantId,count]);
 await s.query(`INSERT INTO party_contact_holds(tenant_id,party_id,version,held,reason,actor_identity_id,request_id,request_sha256)
  SELECT tenant_id,party_id,1,true,'Asked us to stop',$2,gen_random_uuid(),$3 FROM parties WHERE tenant_id=$1 AND display_name LIKE 'Held %'`,[w.tenantId,w.identityId,H2]);
});

test('many holds stay quick whatever the table statistics say',async t=>{
 const f=await mergeFixture(t),w=await workspace(f),admin=sql=>f.owner.withAdminSession(s=>s.query(sql));
 await w.agreed('Analysed while small');await w.hold(await w.person('Early hold'));
 // Plan from statistics taken before the people and holds exist, as a busy server does between analyses.
 const tables=['parties','people','contact_points','crm_party_merges','marketing_contact_events','marketing_recipients','party_contact_holds'];
 for(const table of tables){
  await admin(`ALTER TABLE public.${table} SET (autovacuum_enabled=false)`);
  await admin(`ANALYZE public.${table}`);
 }
 await seedAgreed(w,3000);await seedHolds(w,10000);
 const timed=async(label,fn,limit=10000)=>{
  const start=performance.now(),value=await fn(),ms=Math.round(performance.now()-start);
  t.diagnostic(`${label}: ${ms} ms`);
  assert.ok(ms<limit,`${label} took ${ms} ms`);
  return value;
 };
 for(const statistics of ['old','fresh']){
  if(statistics==='fresh')for(const table of tables)await admin(`ANALYZE public.${table}`);
  const next=await w.approval();
  await timed(`${statistics} statistics, approval`,next.send);
  await timed(`${statistics} statistics, run`,()=>w.simulate(next));
  const ids=await w.q("SELECT contact_id FROM contact_points WHERE type='email' ORDER BY contact_id LIMIT 100");
  const answers=await timed(`${statistics} statistics, one batch of 100 answers`,()=>ask(w,'email',ids.map(r=>({contactId:r.contact_id,contactVersion:1}))),1500);
  assert.ok(answers.every(a=>a.allowed));
  await timed(`${statistics} statistics, contact list`,()=>w.as('owner',auth=>w.consent.list({auth})));
  assert.equal((await w.q('SELECT recipient_count FROM marketing_campaigns WHERE campaign_id=$1 AND version=2',[next.campaignId]))[0].recipient_count,3001);
 }
});

test('the hold history backs up and restores whole',async t=>{
 const f=await mergeFixture(t);
 await t.test('a restore of the hold history equals the source and refuses a broken chain',async()=>{
  const w=await workspace(f),person=await w.person('Restored'),email=await w.contact(person);
  await w.decide(person,email,'withdraw');await w.hold(person);await w.hold(person,false);await w.hold(person);
  const copy=await backup(f,w.tenantId);
  await refusesDamaged(copy,data=>{data.party_contact_holds=data.party_contact_holds.filter(r=>r.version!==1);});
  await restoresEqual(copy);
 });
});
