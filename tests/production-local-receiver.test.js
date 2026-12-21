import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac,randomUUID,randomBytes} from 'node:crypto';
import {createLocalReceiver} from './e2e/core-local-receiver.mjs';

test('Local receiver accepts only signed, current, ID-only notices and applies each event once',async()=>{
 const secret=randomBytes(32).toString('hex'),now=Date.now();
 const inbox=createLocalReceiver(secret,()=>now);
 const event={tenantId:randomUUID(),credentialId:randomUUID(),partyId:randomUUID(),eventId:randomUUID()};
 const sign=(value,age=0)=>{
  const body=JSON.stringify(value),timestamp=String(Math.floor(now/1000)-age);
  const signature=createHmac('sha256',secret).update(timestamp+'.'+body).digest('hex');
  return {body,timestamp,signature};
 };
 const message=sign(event);
 for(const rejected of [{...message,signature:'0'.repeat(64)},{...message,body:'{}'},sign(event,301),sign(event,-301),
  sign({...event,description:'private'}),sign({...event,partyId:'not an ID'})]){
  await assert.rejects(inbox.receive(rejected));
 }
 assert.equal(inbox.size(),0);
 assert.deepEqual(await inbox.receive(message),{eventId:event.eventId});
 assert.deepEqual(await inbox.receive(sign(event,1)),{eventId:event.eventId});
 await assert.rejects(inbox.receive(sign({...event,partyId:randomUUID()})));
 assert.equal(inbox.size(),1);
 assert.equal(inbox.has(event.tenantId,event.partyId),true);
});
