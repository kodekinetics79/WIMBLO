import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import * as rules from '../server/production/eventsRules.js';
import {PERSISTENCE_CODES} from '../server/persistence/contract.js';

const at='2026-12-18T12:00:00.000Z';
const eventInput=(over={})=>({name:'Community benefit',eventType:'gala',timezone:'America/New_York',startsAt:'2027-04-10T23:00:00.000Z',endsAt:'2027-04-11T03:00:00.000Z',capacity:100,
 registrationOpensAt:'2026-12-19T12:00:00.000Z',registrationClosesAt:'2027-04-10T20:00:00.000Z',venue:'Hall',address:'1 Main Street',publicVisibility:false,...over});
const code=expected=>error=>error.code===expected;

test('event input is bounded, timezone-aware, and publication requires a usable registration policy',()=>{
 const normalized=rules.normalizeEventInput(eventInput());
 assert.equal(normalized.capacity,100);assert.equal(normalized.timezone,'America/New_York');
 assert.throws(()=>rules.normalizeEventInput(eventInput({startsAt:'2027-04-11T04:00:00.000Z'})),code(PERSISTENCE_CODES.INVALID));
 assert.throws(()=>rules.normalizeEventInput(eventInput({timezone:'Mars/Olympus'})),code(PERSISTENCE_CODES.INVALID));
 assert.throws(()=>rules.normalizeEventInput(eventInput({registrationOpensAt:'2027-04-11T00:00:00.000Z'})),code(PERSISTENCE_CODES.INVALID));
 assert.equal(rules.assertPublishable(normalized,at),true);
 assert.throws(()=>rules.assertPublishable(normalized,at,{registrationPolicyValid:false}),code(PERSISTENCE_CODES.CONFLICT));
});

test('tickets and attendee rosters use exact cents and require an explicit party or approved guest identity',()=>{
 const ticketType=rules.normalizeTicketTypeInput({name:'Patron table',priceCents:25000,currency:'USD',quantity:20,seatsPerTicket:2,fairMarketValueCents:5000,salesOpenAt:'2027-01-01T00:00:00.000Z',salesCloseAt:'2027-04-01T00:00:00.000Z'});
 assert.equal(ticketType.priceCents,25000);assert.equal(ticketType.fairMarketValueCents,5000);
 assert.throws(()=>rules.normalizeTicketTypeInput({name:'Bad',priceCents:1.5,currency:'USD',quantity:1,seatsPerTicket:1,salesOpenAt:'2027-01-01T00:00:00.000Z',salesCloseAt:'2027-04-01T00:00:00.000Z'}),code(PERSISTENCE_CODES.INVALID));
 const partyId=randomUUID(),ticketTypeId=randomUUID();
 const registration=rules.normalizeRegistrationInput({purchaserPartyId:partyId,attendees:[{partyId,ticketTypeId}],answers:{meal:'vegetarian'},idempotencyKey:'registration-one'});
 assert.equal(registration.attendees.length,1);
 assert.throws(()=>rules.normalizeRegistrationInput({purchaserPartyId:partyId,attendees:[{ticketTypeId}],idempotencyKey:'registration-two'}),code(PERSISTENCE_CODES.INVALID));
 assert.throws(()=>rules.normalizeRegistrationInput({purchaserPartyId:partyId,attendees:[],idempotencyKey:'registration-three'}),code(PERSISTENCE_CODES.INVALID));
});

test('payment links allocate one posted gift once and never exceed the target commitment',()=>{
 const gift={giftId:randomUUID(),partyId:randomUUID(),amountCents:10000,currency:'USD',giftType:'cash',status:'posted',giftDate:'2026-12-01'};
 assert.equal(rules.assertPaymentLinkable({gift,targetType:'registration',targetCents:10000,existingActiveCents:0,alreadyLinked:false}),true);
 assert.throws(()=>rules.assertPaymentLinkable({gift:{...gift,status:'refunded'},targetType:'registration',targetCents:10000,existingActiveCents:0,alreadyLinked:false}),code(PERSISTENCE_CODES.CONFLICT));
 assert.throws(()=>rules.assertPaymentLinkable({gift,targetType:'registration',targetCents:9000,existingActiveCents:1000,alreadyLinked:false}),code(PERSISTENCE_CODES.CONFLICT));
 assert.throws(()=>rules.assertPaymentLinkable({gift,targetType:'sponsorship',targetCents:10000,existingActiveCents:0,alreadyLinked:true}),code(PERSISTENCE_CODES.CONFLICT));
});

test('role and lifecycle helpers preserve helper scope and financial role boundaries',()=>{
 assert.equal(rules.canReadGeneral('viewer'),true);assert.equal(rules.canReadGeneral('helper'),false);
 assert.equal(rules.canWrite('staff'),true);assert.equal(rules.canAdmin('staff'),false);assert.equal(rules.canAdmin('admin'),true);
 assert.equal(rules.assertCheckInAllowed({role:'helper',assigned:true}),true);
 assert.throws(()=>rules.assertCheckInAllowed({role:'helper',assigned:false}),code(PERSISTENCE_CODES.ISOLATION));
 assert.throws(()=>rules.assertCheckInReversalAllowed('staff'),code(PERSISTENCE_CODES.ISOLATION));
 assert.equal(rules.assertCheckInReversalAllowed('owner'),true);
});
