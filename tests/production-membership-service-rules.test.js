import test from 'node:test';
import assert from 'node:assert/strict';
import {membershipAccess,membershipStatus,renewalDecision,membershipTermWindow} from '../src/production/membershipRules.js';
import {serviceAccess,caseTransitions,nextCaseActions,serviceSlaDue,serviceTerminal} from '../src/production/serviceRules.js';

const core={code:'core',state:'enabled',capabilities:['read','write','export']};
const pack=(code,state='enabled',capabilities=['read','write','export'])=>({code,state,capabilities});

test('membership and service access require core plus their own enabled/readable module',()=>{
  assert.equal(membershipAccess([core,pack('membership')],'staff').visible,true);
  assert.equal(membershipAccess([pack('membership')],'owner').visible,false);
  assert.equal(serviceAccess([core,pack('service')],'viewer').readOnly,true);
  assert.equal(serviceAccess([core,pack('service','suspended')],'admin').readOnly,true);
  assert.equal(serviceAccess([core,pack('service','disabled')],'owner').visible,false);
});

test('membership status is effective-dated and grace follows the pinned grace days',()=>{
  const term={startsOn:'2026-01-01',endsOn:'2026-12-31',graceDays:30,status:'current'};
  assert.equal(membershipStatus(term,'2026-06-01'),'current');
  assert.equal(membershipStatus(term,'2027-01-15'),'grace');
  assert.equal(membershipStatus(term,'2027-02-01'),'lapsed');
  assert.equal(membershipStatus(term,'2026-06-01','cancelled'),'cancelled');
});

test('renewal requires explicit acceptance and a settled payment cannot accept by itself',()=>{
  assert.deepEqual(renewalDecision({offerStatus:'accepted',paymentStatus:'settled',acceptedBy:'owner'}),{renew:true,reason:null});
  assert.deepEqual(renewalDecision({offerStatus:'offered',paymentStatus:'settled',acceptedBy:null}),{renew:false,reason:'acceptance_required'});
  assert.deepEqual(renewalDecision({offerStatus:'accepted',paymentStatus:'pending',acceptedBy:'owner'}),{renew:false,reason:'settlement_required'});
  assert.equal(membershipTermWindow({startsOn:'2026-01-01',endsOn:'2025-12-31'}).valid,false);
});

test('service transition graph requires waiting/closure evidence and preserves reopen history',()=>{
  assert.equal(caseTransitions.open.includes('in_progress'),true);
  assert.equal(caseTransitions.waiting.includes('resolved'),true);
  assert.equal(caseTransitions.resolved.includes('closed'),true);
  assert.equal(caseTransitions.closed.includes('open'),true);
  assert.deepEqual(nextCaseActions({status:'waiting'}).map(item=>item.to),['resolved','closed','open']);
  assert.equal(serviceTerminal('closed'),true);
  assert.equal(serviceTerminal('resolved'),false);
});

test('SLA due date uses the pinned policy and business minutes, never current policy',()=>{
  const policy={firstResponseMinutes:60,resolutionMinutes:240,businessStart:'09:00',businessEnd:'17:00',timezone:'UTC',businessDays:[1,2,3,4,5]};
  assert.equal(serviceSlaDue({startsAt:'2026-12-21T16:30:00Z',policy,kind:'first_response'}),'2026-12-22T09:30:00.000Z');
  assert.equal(serviceSlaDue({startsAt:'2026-12-21T16:30:00Z',policy,kind:'resolution'}),'2026-12-22T12:30:00.000Z');
});
