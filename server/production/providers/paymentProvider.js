import {createHmac,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {z} from 'zod';
import {canonicalJson,PERSISTENCE_CODES as C,persistenceFail} from '../../persistence/contract.js';
import {isSalesCurrency} from '../../../shared/salesMoney.js';

const id=z.string().uuid();
const request=z.object({
 tenantId:id,intentId:id,requestId:id,
 amountMinor:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
 currency:z.string().regex(/^[A-Z]{3}$/),currencyScale:z.union([z.literal(0),z.literal(2),z.literal(3)])
}).strict();
const precise=row=>isSalesCurrency(row.currency,row.currencyScale);
// Historical captures have an implicit resulting version of 2. Only subsequent
// events require the exact prior version and action in the signed payload.
const adjustment=request.extend({
 type:z.enum(['refund','dispute','release','loss']),expectedVersion:z.number().int().min(2).max(2147483646)
});
const stamp={eventId:id,at:z.iso.datetime({precision:3})};
const simulation=z.union([request,adjustment]).refine(precise);
const evidence=z.union([request.extend({...stamp,type:z.literal('capture')}),adjustment.extend(stamp)]).refine(precise);
const envelope=z.object({payload:z.string().max(1024),signature:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
const disabled=()=>persistenceFail(C.CONFLICT,'Payment simulation is disabled.');
const invalid=()=>persistenceFail(C.ISOLATION,'Unrecognized payment simulation evidence.');
export const disabledPaymentProvider=Object.freeze({mode:'disabled',simulate:disabled,verify:invalid});

function eventFrom(value,payload){
 const event=evidence.safeParse(value);
 if(!event.success||canonicalJson(event.data)!==payload)invalid();
 return event.data;
}

// The isolated harness supplies this capability directly. Its ephemeral
// signatures identify test events only and do not establish a payment.
export function createTestPaymentProvider(){
 const key=randomBytes(32);
 const mac=payload=>createHmac('sha256',key).update('wimblo/payments/test-only/v1\n').update(payload).digest();
 function simulate(input){
  const parsed=simulation.safeParse(input);
  if(!parsed.success)persistenceFail(C.INVALID,'Invalid simulation details.');
  const payload=canonicalJson({...parsed.data,eventId:randomUUID(),type:parsed.data.type??'capture',at:new Date().toISOString()});
  return {payload,signature:mac(payload).toString('hex')};
 }
 function verify(input){
  const parsed=envelope.safeParse(input);
  if(!parsed.success)invalid();
  const {payload,signature}=parsed.data;
  if(!timingSafeEqual(mac(payload),Buffer.from(signature,'hex')))invalid();
  let value;
  try{value=JSON.parse(payload);}catch{invalid();}
  return eventFrom(value,payload);
 }
 return Object.freeze({mode:'test',simulate,verify});
}

// Enforce the same closed schema and payload correspondence even when
// supplied a wrapped or asynchronous verifier.
export async function verifyPaymentEvent(provider,input){
 const parsed=envelope.safeParse(input);
 if(provider.mode!=='test'||!parsed.success)invalid();
 const {payload}=parsed.data;
 let proof;
 try{proof=await provider.verify(parsed.data);}catch{invalid();}
 return eventFrom(proof,payload);
}
