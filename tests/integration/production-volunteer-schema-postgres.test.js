import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {volunteerFixture} from './volunteerFixture.js';
const tables=['volunteer_profiles','volunteer_profile_skills','volunteer_opportunities','volunteer_shifts','volunteer_reservations','volunteer_reservation_events','volunteer_access_links','volunteer_attendance_claims','volunteer_claim_decisions','volunteer_time_entries','volunteer_consent_events','volunteer_reminders','volunteer_reminder_outcomes','volunteer_events'];
let f;before(async()=>{f=await volunteerFixture();});after(async()=>{await f?.cleanup();});
async function setup(){const w=await f.world(),profile=await w.call('createProfile',{partyId:w.partyId}),opportunity=await w.call('createOpportunity',{name:'Shift review',description:'Prepare supplies',status:'open'}),shift=await w.call('createShift',{opportunityId:opportunity.opportunityId,startsAt:'2026-12-18T14:00:00Z',endsAt:'2026-12-18T17:00:00Z',capacity:2}),reservation=await w.call('reserve',{shiftId:shift.shiftId,profileId:profile.profileId});return {w,profile,opportunity,shift,reservation};}

test('all Volunteer tables have forced RLS with one tenant policy',async()=>{
 const {rows}=await f.owner.withAdminSession(s=>s.query('SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity,(SELECT count(*)::int FROM pg_policy p WHERE p.polrelid=c.oid) AS policies FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=current_schema() AND c.relname=ANY($1) ORDER BY c.relname',[tables]));
 assert.deepEqual(rows.map(r=>r.relname),[...tables].sort());for(const r of rows){assert.equal(r.relrowsecurity,true,r.relname);assert.equal(r.relforcerowsecurity,true,r.relname);assert.equal(r.policies,1,r.relname);}
});

test('tenant isolation blocks foreign reads, updates and composite references',async()=>{
 const a=await setup(),b=await setup();
 await f.tenantPool.withTenantSession(a.w.tenantId,async s=>{
  assert.equal((await s.query('SELECT * FROM volunteer_profiles WHERE tenant_id=$1',[b.w.tenantId])).rowCount,0);
  assert.equal((await s.query("UPDATE volunteer_profiles SET status='inactive' WHERE tenant_id=$1",[b.w.tenantId])).rowCount,0);
 });
 await assert.rejects(()=>f.tenantPool.withTransaction(a.w.tenantId,s=>s.query("INSERT INTO volunteer_profiles(tenant_id,profile_id,party_id,created_by_identity_id) VALUES($1,$2,$3,$4)",[b.w.tenantId,randomUUID(),b.w.otherPartyId,b.w.actorIdentityId])),/row-level security/);
 await assert.rejects(()=>f.owner.withAdminSession(s=>s.query("INSERT INTO volunteer_profiles(tenant_id,profile_id,party_id,created_by_identity_id) VALUES($1,$2,$3,$4)",[a.w.tenantId,randomUUID(),b.w.otherPartyId,a.w.actorIdentityId])),/foreign key/);
});

test('a claim decision creates exact approved minutes once and requires the reviewed version',async()=>{
 const {w,profile,shift,reservation}=await setup(),claimId=randomUUID();
 await f.owner.withAdminSession(s=>s.query("INSERT INTO volunteer_attendance_claims(tenant_id,claim_id,profile_id,shift_id,reservation_id,started_at,ended_at) VALUES($1,$2,$3,$4,$5,'2026-12-18T14:05:00Z','2026-12-18T17:00:00Z')",[w.tenantId,claimId,profile.profileId,shift.shiftId,reservation.reservationId]));
 const timeSql="INSERT INTO volunteer_time_entries(tenant_id,time_entry_id,profile_id,shift_id,claim_id,starts_at,ends_at,minutes,source,recorded_by_identity_id) VALUES($1,$2,$3,$4,$5,'2026-12-18T14:05:00Z','2026-12-18T17:00:00Z',175,'claim_decision',$6)";
 await assert.rejects(()=>f.tenantPool.withTransaction(w.tenantId,s=>s.query(timeSql,[w.tenantId,randomUUID(),profile.profileId,shift.shiftId,claimId,w.actorIdentityId])),/Approved claim decision not found/);
 const input={claimId,expectedVersion:1,status:'approved',startedAt:'2026-12-18T14:05:00Z',endedAt:'2026-12-18T17:00:00Z'};
 await assert.rejects(()=>w.call('decideClaim',{...input,expectedVersion:2}),e=>e.status===409);
 const result=await w.call('decideClaim',input);assert.equal(result.timeEntry.minutes,175);
 await assert.rejects(()=>w.call('decideClaim',input),e=>e.status===409);
 const persisted=await w.call('listWorkspace');assert.equal(persisted.claims[0].version,2);assert.equal(persisted.timeEntries.length,1);
});

test('audit failure rolls back the write and operational history cannot be deleted or truncated',async()=>{
 const {w,profile}=await setup();
 await assert.rejects(()=>f.service.createProfile({...w,partyId:w.otherPartyId}),/trusted active tenant session/);
 const workspace=await w.call('listWorkspace');assert.equal(workspace.profiles.length,1);
 await assert.rejects(()=>f.tenantPool.withTransaction(w.tenantId,s=>s.query('DELETE FROM volunteer_profiles WHERE tenant_id=$1 AND profile_id=$2',[w.tenantId,profile.profileId])),/permission denied/);
 for(const table of ['volunteer_reservation_events','volunteer_claim_decisions','volunteer_time_entries','volunteer_consent_events','volunteer_reminder_outcomes','volunteer_events']){
  await assert.rejects(()=>f.owner.withAdminSession(s=>s.query(`TRUNCATE ${table} CASCADE`)),/append-only/);
 }
 await assert.rejects(()=>f.owner.withAdminSession(s=>s.query("UPDATE volunteer_events SET action='rewritten' WHERE tenant_id=$1",[w.tenantId])),/append-only/);
 const columns=await f.owner.withAdminSession(s=>s.query("SELECT column_name FROM information_schema.columns WHERE table_name='volunteer_access_links'"));assert.ok(columns.rows.some(r=>r.column_name==='token_hash'));assert.ok(!columns.rows.some(r=>['token','raw_token'].includes(r.column_name)));
});
