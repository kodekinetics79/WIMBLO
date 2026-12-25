import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {volunteerFixture} from './volunteerFixture.js';
import {makeVolunteerToken} from '../../server/production/volunteerService.js';
import {tokenHash} from '../../server/production/volunteerRepository.js';
let f;before(async()=>{f=await volunteerFixture();});after(async()=>{await f?.cleanup();});
const errorCode=code=>error=>error.code===(code==='ISOLATION'?'PERSISTENCE_TENANT_ISOLATION':`PERSISTENCE_${code}`);
async function setup(){
 const w=await f.world(),profile=await w.call('createProfile',{partyId:w.partyId}),other=await w.call('createProfile',{partyId:w.otherPartyId});
 const opportunity=await w.call('createOpportunity',{name:'Pantry sorting',description:'Sort food',status:'open'});
 const shift=await w.call('createShift',{opportunityId:opportunity.opportunityId,startsAt:'2026-12-18T14:00:00Z',endsAt:'2026-12-18T17:00:00Z',capacity:1});
 return {w,profile,other,opportunity,shift};
}
async function link(w,profile,maxUses=20){const token=makeVolunteerToken({tenantId:w.tenantId,secret:randomUUID().replaceAll('-','')+randomUUID().replaceAll('-','')});const access=await w.call('issueAccessLink',{profileId:profile.profileId,rawToken:token,tokenHash:tokenHash(token),expiresInHours:24,maxUses});return {token,access};}

test('real reservation, waitlist, cancellation, promotion, claim approval and sensitive audit persist',async()=>{
 const {w,profile,other,shift}=await setup();
 const reserved=await w.call('reserve',{profileId:profile.profileId,shiftId:shift.shiftId});assert.equal(reserved.status,'reserved');
 const waiting=await w.call('reserve',{profileId:other.profileId,shiftId:shift.shiftId});assert.equal(waiting.status,'waitlisted');
 await w.call('cancelReservation',{reservationId:reserved.reservationId,expectedVersion:1,reason:'Schedule changed'});
 const promoted=await w.call('promoteReservation',{reservationId:waiting.reservationId,expectedVersion:1,reason:'Place released'});assert.equal(promoted.status,'reserved');
 const {token}=await link(w,other);
 const own=await f.service.selfService({token});assert.equal(own.profile.status,'active');assert.equal(own.reservations.length,1);assert.equal(own.usesRemaining,19);
 const claim=await f.service.selfClaim({token,reservationId:promoted.reservationId,startedAt:'2026-12-18T14:05:00Z',endedAt:'2026-12-18T17:00:00Z'});
 const decision={claimId:claim.claimId,expectedVersion:1,status:'approved',startedAt:claim.startedAt.toISOString(),endedAt:claim.endedAt.toISOString()};
 await assert.rejects(()=>w.call('decideClaim',{...decision,expectedVersion:2}),errorCode('CONFLICT'));
 const saved=await w.call('decideClaim',decision);assert.equal(saved.timeEntry.minutes,175);
 await assert.rejects(()=>w.call('decideClaim',decision),errorCode('CONFLICT'));
 const workspace=await w.call('listWorkspace');assert.equal(workspace.claims[0].status,'approved');assert.equal(workspace.timeEntries.length,1);assert.equal(workspace.reservations.find(r=>r.profileId===profile.profileId).profileName,'Volunteer');
 const audits=await f.tenantPool.withTenantSession(w.tenantId,s=>s.query("SELECT action,actor_identity_id FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1",[w.tenantId]));
 assert.equal(audits.rows.length,10);assert.ok(audits.rows.every(row=>row.actor_identity_id===w.actorIdentityId));
});

test('bearer scope cannot cancel another profile and revocation/exhaustion refuse all access',async()=>{
 const {w,profile,other,shift}=await setup(),a=await link(w,profile),b=await link(w,other);
 const reserved=await f.service.selfReserve({token:a.token,shiftId:shift.shiftId,idempotencyKey:'self-reservation-1'});
 await assert.rejects(()=>f.service.selfCancel({token:b.token,reservationId:reserved.reservationId,expectedVersion:1,reason:'Forged request'}),errorCode('NOT_FOUND'));
 const cancelled=await f.service.selfCancel({token:a.token,reservationId:reserved.reservationId,expectedVersion:1,reason:'Plans changed'});assert.equal(cancelled.status,'cancelled');
 const one=await link(w,other,1);await f.service.selfService({token:one.token});await assert.rejects(()=>f.service.selfService({token:one.token}),errorCode('ISOLATION'));
 const revoke=await link(w,profile);await w.call('revokeAccessLink',{accessLinkId:revoke.access.accessLinkId,expectedVersion:1,reason:'Access removed'});await assert.rejects(()=>f.service.selfService({token:revoke.token}),errorCode('ISOLATION'));
 const foreign=makeVolunteerToken({tenantId:randomUUID(),secret:a.token.split('.')[2]});await assert.rejects(()=>f.service.selfService({token:foreign}),errorCode('NOT_FOUND'));
});

test('concurrent capacity and idempotency preserve one seat and one reservation per request',async()=>{
 const {w,profile,other,shift}=await setup();
 const results=await Promise.all([profile,other].map(p=>w.call('reserve',{shiftId:shift.shiftId,profileId:p.profileId,idempotencyKey:`reserve-${p.profileId}`})));
 assert.deepEqual(results.map(r=>r.status).sort(),['reserved','waitlisted']);
 const replay=await w.call('reserve',{shiftId:shift.shiftId,profileId:profile.profileId,idempotencyKey:`reserve-${profile.profileId}`});assert.equal(replay.reservationId,results[0].reservationId);
 await assert.rejects(()=>w.call('reserve',{shiftId:shift.shiftId,profileId:other.profileId,idempotencyKey:`reserve-${profile.profileId}`}),errorCode('CONFLICT'));
 const {rows}=await f.tenantPool.withTenantSession(w.tenantId,s=>s.query('SELECT count(*)::int n FROM volunteer_reservations WHERE tenant_id=$1',[w.tenantId]));assert.equal(rows[0].n,2);
});

test('cross-shift overlapping signup is serialized on the profile',async()=>{
 const {w,profile,opportunity,shift}=await setup();const second=await w.call('createShift',{opportunityId:opportunity.opportunityId,startsAt:'2026-12-18T15:00:00Z',endsAt:'2026-12-18T16:00:00Z',capacity:2});
 const results=await Promise.allSettled([shift,second].map(s=>w.call('reserve',{profileId:profile.profileId,shiftId:s.shiftId})));
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.match(results.find(r=>r.status==='rejected').reason.message,/overlapping/);
});

test('future claims, consent, and unsupported correction chains fail without writing success facts',async()=>{
 const {w,profile,shift}=await setup(),{token}=await link(w,profile);const r=await f.service.selfReserve({token,shiftId:shift.shiftId});
 await assert.rejects(()=>f.service.selfClaim({token,reservationId:r.reservationId,startedAt:'2026-12-19T14:00:00Z',endedAt:'2026-12-19T17:00:00Z'}),errorCode('INVALID'));
 await assert.rejects(()=>f.service.selfConsent({token,granted:true}),errorCode('ISOLATION'));
 await assert.rejects(()=>w.call('recordTime',{profileId:profile.profileId,startsAt:'2026-12-18T14:00:00Z',endsAt:'2026-12-18T17:00:00Z',reason:'Correction',supersedesTimeEntryId:randomUUID()}),errorCode('INVALID'));
 const workspace=await w.call('listWorkspace');assert.equal(workspace.claims.length,0);assert.equal(workspace.timeEntries.length,0);
 const reminder=await w.call('configureReminders',{shiftId:shift.shiftId,expectedVersion:1,enabled:true,leadMinutes:[1440]});assert.equal(reminder.provider.status,'disabled');assert.ok(reminder.reminders.every(r=>r.status==='pending'));
});

test('completed manual time refuses future intervals and records one exact retained fact',async()=>{
 const {w,profile}=await setup();
 await assert.rejects(()=>w.call('recordTime',{profileId:profile.profileId,startsAt:'2026-12-19T14:00:00Z',endsAt:'2026-12-19T17:00:00Z',reason:'Not completed'}),errorCode('INVALID'));
 const saved=await w.call('recordTime',{profileId:profile.profileId,startsAt:'2026-12-18T14:00:00Z',endsAt:'2026-12-18T17:00:00Z',reason:'Completed support'});assert.equal(saved.minutes,180);
 assert.equal((await w.call('listWorkspace')).timeEntries.length,1);
});
