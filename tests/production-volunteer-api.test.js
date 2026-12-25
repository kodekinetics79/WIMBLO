import test from 'node:test';
import assert from 'node:assert/strict';
import {createVolunteerApi,volunteerAccess,describeVolunteerError} from '../src/production/volunteerApi.js';
test('client paths preserve optimistic versions and bearer tokens stay in headers',async()=>{
 const calls=[],api=createVolunteerApi({request:async(path,options)=>{calls.push({path,...options});return {reservation:{version:2},decision:{status:'approved'},claim:{claimId:'claim',status:'claimed'}};}});
 await api.cancelReservation('reservation',{expectedVersion:1,reason:'Changed plans'});
 await api.selfClaim('private-token',{reservationId:'reservation',startedAt:'2026-12-18T14:00:00Z',endedAt:'2026-12-18T17:00:00Z'});
 assert.equal(calls[0].path,'/volunteer/reservations/reservation/cancel');assert.equal(calls[0].body.expectedVersion,1);
 assert.equal(calls[1].headers['X-Volunteer-Token'],'private-token');assert.equal(calls[1].path,'/volunteer/self/claims');assert.equal(calls[1].body.token,undefined);
});
test('malformed successful reads and malformed writes cannot become empty or saved success',async()=>{
 const api=createVolunteerApi({request:async()=>({})});
 await assert.rejects(()=>api.workspace(),/incomplete/i);
 await assert.rejects(()=>api.createProfile({partyId:'x'}),/incomplete/i);
 assert.equal(describeVolunteerError({code:'PERSISTENCE_CONFLICT'}).kind,'conflict');
 assert.equal(volunteerAccess([{code:'core',state:'enabled',capabilities:['read']},{code:'volunteer',state:'enabled',capabilities:['read','write']}],'owner').writable,false);
});
