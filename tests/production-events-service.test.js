import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createEventsService} from '../server/production/eventsService.js';
import {PERSISTENCE_CODES} from '../server/persistence/contract.js';

const tenantId=randomUUID(),staffId=randomUUID(),adminId=randomUUID(),viewerId=randomUUID(),helperId=randomUUID(),eventId=randomUUID();
const modules={authorize:async({code,action,tenantId:tenant})=>({allowed:code==='events'||code==='core',state:'enabled',tenantId:tenant,action})};
const repository=()=>{const calls=[];const result=name=>(...args)=>{calls.push([name,...args]);return {name,eventId};};return {calls,repository:new Proxy({}, {get:(_,name)=>result(name)})};};
const service=(repo,extra={})=>createEventsService({repository:repo,moduleService:modules,clock:()=>new Date('2026-12-18T12:00:00.000Z'),...extra});
const input=(role='staff',actorIdentityId=staffId)=>({tenantId,actorRole:role,actorIdentityId});

test('every workflow checks Events and Core before repository work',async()=>{
 const f=repository(),calls=[],svc=service(f.repository,{moduleService:{authorize:async input=>{calls.push(input);return {allowed:true,state:'enabled'};}}});
 await svc.listEvents({...input('viewer'),limit:10});
 assert.deepEqual(calls.map(item=>item.code),['events','core']);
});

test('viewers read but never write, staff manage operations, and only owner/admin reverse check-in',async()=>{
 const f=repository(),svc=service(f.repository);
 assert.equal((await svc.listEvents({...input('viewer'),limit:10})).name,'listEvents');
 for(const method of ['createEvent','createTicketType','createRegistration','createWaitlistEntry','issueTicket','checkIn','createSponsorship','createPaymentLink','createTask'])await assert.rejects(()=>svc[method]({...input('viewer'),eventId}),error=>[PERSISTENCE_CODES.ISOLATION,PERSISTENCE_CODES.INVALID].includes(error.code),method);
 await assert.rejects(()=>svc.reverseCheckIn({...input('staff'),eventId,checkInId:randomUUID(),reason:'wrong ticket',expectedVersion:1}),error=>error.code===PERSISTENCE_CODES.ISOLATION);
 assert.equal((await svc.reverseCheckIn({...input('admin',adminId),eventId,checkInId:randomUUID(),reason:'wrong ticket',expectedVersion:1})).name,'reverseCheckIn');
 assert.equal(f.calls.length,2);
});

test('helper receives assigned-event check-in only and cannot browse Events',async()=>{
 const f=repository(),svc=service(f.repository);
 await assert.rejects(()=>svc.listEvents({...input('helper',helperId),limit:10}),error=>error.code===PERSISTENCE_CODES.ISOLATION);
 await assert.rejects(()=>svc.issueTicket({...input('helper',helperId),eventId}),error=>error.code===PERSISTENCE_CODES.ISOLATION);
 assert.equal((await svc.listAssignedEvents({...input('helper',helperId)})).name,'listAssignedEvents');
 assert.equal((await svc.helperCheckIn({...input('helper',helperId),eventId,credential:'credential',expectedEventVersion:1})).name,'helperCheckIn');
});

test('payment link goes through the fundraising public contract and unavailable gift access fails closed',async()=>{
 const f=repository(),gift={giftId:randomUUID(),partyId:randomUUID(),amountCents:10000,currency:'USD',giftType:'cash',status:'posted',giftDate:'2026-12-01'};
 const giftReader={getGift:async input=>{assert.equal(input.giftId,gift.giftId);return gift;}};
 const svc=service(f.repository,{giftReader});
 assert.equal((await svc.createPaymentLink({...input('admin',adminId),eventId,targetType:'registration',targetId:randomUUID(),giftId:gift.giftId,expectedVersion:1})).name,'createPaymentLink');
 const unavailable=service(f.repository);
 await assert.rejects(()=>unavailable.createPaymentLink({...input('admin',adminId),eventId,targetType:'registration',targetId:randomUUID(),giftId:gift.giftId,expectedVersion:1}),error=>error.code===PERSISTENCE_CODES.UNAVAILABLE);
});
