import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {PERSISTENCE_CODES as C} from '../server/persistence/contract.js';
import {disabledMarketingProvider,createTestMarketingProvider} from '../server/production/providers/marketingProvider.js';

const input={tenantId:randomUUID(),campaignId:randomUUID(),runId:randomUUID(),version:2,simulatedCount:42};

test('the default transport refuses simulation and event ingestion, regardless of the supplied object',()=>{
 const provider=disabledMarketingProvider;
 assert.equal(provider.mode,'disabled');
 assert.ok(Object.isFrozen(provider));
 for(const fn of [provider.simulate,provider.verify])assert.throws(()=>fn({...input,mode:'test_only'}),{code:C.CONFLICT});
});

test('test-only provider accepts identifiers and counts without addresses, content or delivery claims',()=>{
 const at='2026-12-20T18:10:00.000Z';
 const provider=createTestMarketingProvider({clock:()=>new Date(at)});
 const envelope=provider.simulate(input);
 const event=provider.verify(envelope);
 assert.deepEqual(event,{...input,eventId:event.eventId,kind:'simulation_completed',at});
 assert.deepEqual(provider.verify(envelope),event);
 assert.match(event.eventId,/^[0-9a-f-]{36}$/);
 assert.notEqual(provider.verify(provider.simulate(input)).eventId,event.eventId);
 for(const fields of [{verified:true},{email:'user@example.invalid'},{subject:'Example'},{body:'Message'},{simulatedCount:0},{tenantId:null},{kind:'delivered'}])
  assert.throws(()=>provider.simulate({...input,...fields}),{code:C.INVALID});
});

test('event verification binds exact bytes and rejects untrusted receipts and cross-simulation replay',()=>{
 const provider=createTestMarketingProvider(),envelope=provider.simulate(input);
 const {payload,signature}=envelope;
 for(const bad of [{payload:payload+' '},{payload:payload.replace(input.tenantId,randomUUID())},{payload:payload.replace('simulation_completed','delivered')},
  {signature:'00'},{signature:signature.toUpperCase()},{signature:'0'.repeat(64)},{verified:true},{eventId:randomUUID()}])
  assert.throws(()=>provider.verify({...envelope,...bad}),{code:C.ISOLATION});
 assert.throws(()=>createTestMarketingProvider().verify(envelope),{code:C.ISOLATION});
});
