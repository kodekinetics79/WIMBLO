import {createHmac,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {z} from 'zod';
import {canonicalJson,PERSISTENCE_CODES as C,persistenceFail} from '../../persistence/contract.js';

const id=z.string().uuid();
const request=z.object({
 tenantId:id,campaignId:id,version:z.number().int().positive().max(2147483647),
 runId:id,simulatedCount:z.number().int().positive().max(2147483647)
}).strict();
const receipt=request.extend({eventId:id,kind:z.literal('simulation_completed'),at:z.string().datetime()});
const envelope=z.object({payload:z.string().max(1024),signature:z.string().regex(/^[a-f0-9]{64}$/)}).strict();

const disabled=()=>persistenceFail(C.CONFLICT,'Email delivery is disabled. Nothing was sent.');
const invalid=()=>persistenceFail(C.ISOLATION,'Unrecognized simulation receipt.');
export const disabledMarketingProvider=Object.freeze({mode:'disabled',simulate:disabled,verify:disabled});

// The isolated test harness passes this capability directly. There is no
// transport selection from the environment, request body, or tenant settings.
// Proofs belong to one in-memory simulation and never establish delivery.
export function createTestMarketingProvider({clock=()=>new Date()}={}){
 const key=randomBytes(32);
 const mac=payload=>createHmac('sha256',key).update('wimblo/marketing/test-only/v1\n').update(payload).digest();
 function simulate(input){
  const parsed=request.safeParse(input);
  if(!parsed.success)persistenceFail(C.INVALID,'Invalid simulation details.');
  const event={...parsed.data,kind:'simulation_completed',eventId:randomUUID(),at:new Date(clock()).toISOString()};
  const payload=canonicalJson(event);
  return {payload,signature:mac(payload).toString('hex')};
 }
 function verify(input){
  const parsed=envelope.safeParse(input);
  if(!parsed.success)invalid();
  const {payload,signature}=parsed.data;
  if(!timingSafeEqual(mac(payload),Buffer.from(signature,'hex')))invalid();
  let value;
  try{value=JSON.parse(payload);}catch{invalid();}
  const event=receipt.safeParse(value);
  if(!event.success||canonicalJson(event.data)!==payload)invalid();
  return event.data;
 }
 return Object.freeze({mode:'test_only',simulate,verify});
}
