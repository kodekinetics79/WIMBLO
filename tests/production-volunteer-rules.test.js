import test from 'node:test';
import assert from 'node:assert/strict';
import {PERSISTENCE_CODES} from '../server/persistence/index.js';
import {
 SHIFT_STATUSES,PROFILE_STATUSES,RESERVATION_STATUSES,CLAIM_STATUSES,
 normalizeProfile,normalizeShift,assertShift,assertClaimDecision,assertReminderConsent,volunteerAccessFromToken
} from '../server/production/volunteerRules.js';

const code=value=>error=>{assert.equal(error.code,value,error.message);return true;};

test('shift rules refuse overnight, overlong and inverted local intervals',()=>{
  assert.equal(assertShift({startsAt:'2026-12-18T09:00:00-05:00',endsAt:'2026-12-18T12:00:00-05:00',timezone:'America/New_York',capacity:3}).durationMinutes,180);
  for(const value of [
    {startsAt:'2026-12-18T12:00:00-05:00',endsAt:'2026-12-18T09:00:00-05:00'},
    {startsAt:'2026-12-18T23:30:00-05:00',endsAt:'2026-12-19T00:30:00-05:00'},
    {startsAt:'2026-12-18T09:00:00-05:00',endsAt:'2026-12-20T12:00:00-05:00'}
  ])assert.throws(()=>assertShift({...value,timezone:'America/New_York',capacity:1}),code(PERSISTENCE_CODES.INVALID));
  assert.equal(SHIFT_STATUSES.includes('open'),true);assert.equal(PROFILE_STATUSES.includes('active'),true);assert.equal(RESERVATION_STATUSES.includes('waitlisted'),true);
});

test('claim decisions alone can create approved minutes; self-report remains a claim',()=>{
  assert.deepEqual(assertClaimDecision({status:'approved',startedAt:'2026-12-18T09:05:00-05:00',endedAt:'2026-12-18T12:00:00-05:00',reason:null}).minutes,175);
  assert.throws(()=>assertClaimDecision({status:'rejected',startedAt:'2026-12-18T09:05:00-05:00',endedAt:'2026-12-18T12:00:00-05:00',reason:null}),code(PERSISTENCE_CODES.INVALID));
  assert.equal(CLAIM_STATUSES.includes('approved'),true);
});

test('only the volunteer can grant reminder consent, and a block wins over a grant',()=>{
  assert.equal(assertReminderConsent({granted:true,actorType:'staff',blocked:false}).allowed,false);
  assert.equal(assertReminderConsent({granted:true,actorType:'volunteer',blocked:false}).allowed,true);
  assert.equal(assertReminderConsent({granted:true,actorType:'volunteer',blocked:true}).allowed,false);
  assert.equal(volunteerAccessFromToken({token:'short'}),null);
});

test('route optional defaults normalize and issued tenant-scoped tokens are accepted',()=>{
 assert.deepEqual(normalizeProfile({partyId:'11111111-1111-4111-8111-111111111111'}).availability,{});
 assert.deepEqual(normalizeShift({opportunityId:'11111111-1111-4111-8111-111111111111',startsAt:'2026-12-18T14:00:00Z',endsAt:'2026-12-18T17:00:00Z',capacity:1}).leadMinutes,[1440,120]);
 assert.ok(volunteerAccessFromToken({token:'v1.ERERERERQRGBEREREREREQ.'+'s'.repeat(43)}));
});
