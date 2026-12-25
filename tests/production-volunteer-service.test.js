import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {PERSISTENCE_CODES} from '../server/persistence/index.js';
import {createVolunteerService,makeVolunteerToken} from '../server/production/volunteerService.js';

const tenantId=randomUUID(),identityId=randomUUID(),profileId=randomUUID(),shiftId=randomUUID();
const allowed={authorize:async({action})=>({allowed:action!=='admin',state:'enabled'})};
const repo=()=>({
 listWorkspace:async()=>({profiles:[],opportunities:[],shifts:[],reservations:[],claims:[],timeEntries:[],reminders:[],events:[]}),
 createProfile:async input=>({profileId:profileId,...input}),
 createOpportunity:async input=>({opportunityId:randomUUID(),...input}),
 createShift:async input=>({shiftId,...input}),
 reserve:async input=>({reservationId:randomUUID(),...input}),
 cancelReservation:async input=>({reservationId:input.reservationId,status:'cancelled'}),
 promoteReservation:async input=>({reservationId:input.reservationId,status:'reserved'}),
 issueAccessLink:async input=>({accessLinkId:randomUUID(),...input}),
 revokeAccessLink:async input=>({accessLinkId:input.accessLinkId,revokedAt:'2026-12-18T00:00:00.000Z'}),
 recordClaim:async input=>({claimId:randomUUID(),status:'claimed',...input}),
 decideClaim:async input=>({claimId:input.claimId,status:input.status}),
 recordTime:async input=>({timeEntryId:randomUUID(),...input}),
 configureReminders:async input=>({shiftId:input.shiftId,reminders:[]}),
 selfService:async input=>({own:true,profileId:input.profileId,reservations:[],shifts:[]}),
 selfReserve:async input=>({reservationId:randomUUID(),status:'reserved'}),
 selfCancel:async input=>({reservationId:input.reservationId,status:'cancelled'}),
 selfClaim:async input=>({claimId:randomUUID(),status:'claimed'}),
 selfConsent:async input=>({granted:input.granted})
});
const base={tenantId,actorIdentityId:identityId,actorRole:'staff'};
const expect=code=>error=>{assert.equal(error.code,code,error.message);return true;};

test('staff workspace reads and writes require both core and volunteer gates and a non-helper role',async()=>{
 const calls=[];const gate={authorize:async value=>{calls.push(value);return {allowed:true,state:'enabled'};}},service=createVolunteerService({repository:repo(),moduleService:gate});
 await service.listWorkspace(base);
 assert.deepEqual(calls.map(item=>item.code),['core','volunteer']);
 await assert.rejects(()=>service.createProfile({...base,actorRole:'viewer',partyId:randomUUID(),status:'active'}),expect(PERSISTENCE_CODES.ISOLATION));
 await assert.rejects(()=>service.listWorkspace({...base,actorRole:'helper'}),expect(PERSISTENCE_CODES.ISOLATION));
 const denied={authorize:async({code})=>({allowed:code==='core',state:'suspended'})};
 const blocked=createVolunteerService({repository:repo(),moduleService:denied});
 await assert.rejects(()=>blocked.listWorkspace(base),expect(PERSISTENCE_CODES.ISOLATION));
});

test('admin-only policy operations do not become staff operations',async()=>{
 const service=createVolunteerService({repository:repo(),moduleService:allowed});
 await assert.rejects(()=>service.issueAccessLink({...base,profileId,expiresInHours:24,maxUses:3}),expect(PERSISTENCE_CODES.ISOLATION));
 await assert.rejects(()=>service.revokeAccessLink({...base,accessLinkId:randomUUID(),expectedVersion:1,reason:'Stop'}),expect(PERSISTENCE_CODES.ISOLATION));
 await assert.rejects(()=>service.recordTime({...base,actorRole:'viewer',profileId,startsAt:'2026-12-18T09:00:00-05:00',endsAt:'2026-12-18T12:00:00-05:00',reason:'Manual'}),expect(PERSISTENCE_CODES.ISOLATION));
});

test('self-service passes only the validated link scope, never a body tenant or actor',async()=>{
 const calls=[];const fake=repo();fake.selfService=async input=>{calls.push(input);return {own:true,profileId:input.profileId,reservations:[],shifts:[]};};
 const token=makeVolunteerToken({tenantId,secret:'s'.repeat(48)});
 const seen=[];const service=createVolunteerService({repository:fake,moduleService:{authorize:async value=>{seen.push(value);return {allowed:true,state:'enabled'};}},tokenHash:token=>({tokenHash:'a'.repeat(64),token})});
 const view=await service.selfService({token,tenantId:'forged',actorIdentityId:'forged'});
 assert.equal(view.own,true);
 assert.equal(calls[0].tenantId,tenantId);assert.equal(calls[0].actorIdentityId,undefined);
 assert.deepEqual(seen.map(item=>item.tenantId),[tenantId,tenantId]);
 assert.equal(calls[0].token,token);
});

test('claim approval is a separate staff decision and provider-disabled reminder delivery is explicit',async()=>{
 const service=createVolunteerService({repository:repo(),moduleService:allowed,reminderProviderAvailable:false});
 const decided=await service.decideClaim({...base,claimId:randomUUID(),expectedVersion:1,status:'approved',startedAt:'2026-12-18T09:00:00-05:00',endedAt:'2026-12-18T12:00:00-05:00',reason:null});
 assert.equal(decided.status,'approved');
 const result=await service.configureReminders({...base,shiftId,expectedVersion:1,leadMinutes:[1440,120],enabled:true});
 assert.equal(result.provider.status,'disabled');
});

test('a boolean cannot advertise a configured reminder provider without a delivery adapter',async()=>{
 const service=createVolunteerService({repository:repo(),moduleService:allowed,reminderProviderAvailable:true});
 const result=await service.configureReminders({...base,shiftId,expectedVersion:1,leadMinutes:[1440],enabled:true});
 assert.equal(result.provider.status,'disabled');assert.match(result.provider.message,/pending/);
});
