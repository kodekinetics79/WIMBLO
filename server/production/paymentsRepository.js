import {randomUUID} from 'node:crypto';
import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const FORBIDDEN=/(^|_)(pan|card_number|cvv|cvc|track_data|bank_account|routing_number|iban)($|_)/i;
const fail=m=>persistenceFail(PERSISTENCE_CODES.INVALID,m), conflict=m=>persistenceFail(PERSISTENCE_CODES.CONFLICT,m), notFound=m=>persistenceFail(PERSISTENCE_CODES.NOT_FOUND,m);
const uuid=(v,l)=>{if(typeof v!=='string'||!UUID.test(v))fail(`${l} must be a UUID.`);return v.toLowerCase();};
const text=(v,l,max)=>{const out=typeof v==='string'?v.trim():'';if(!out||out.length>max)fail(`${l} must contain between 1 and ${max} characters.`);return out;};
const cents=v=>{if(!Number.isSafeInteger(v)||v<1||v>1_000_000_000_000)fail('Payment amount must be exact positive integer cents.');return v;};
const currency=v=>{if(typeof v!=='string'||!/^[A-Z]{3}$/.test(v))fail('Currency must be an uppercase ISO code.');return v;};
const noCardData=input=>{for(const key of Object.keys(input||{}))if(FORBIDDEN.test(key))fail('Card and bank credentials cannot be stored by Wimblo.');};

export function createPaymentsRepository({tenantPool,clock=()=>new Date()}={}){
 if(!tenantPool||typeof tenantPool.withSession!=='function'&&typeof tenantPool.withTenantSession!=='function')fail('A tenant PostgreSQL pool is required.');
 const session=(tenant,fn)=>tenantPool.withTenantSession?tenantPool.withTenantSession(tenant,fn):tenantPool.withSession(tenant,fn);
 const tx=(tenant,fn)=>tenantPool.withTransaction(tenant,fn);
 const now=()=>new Date(clock()).toISOString();

 async function connection(tenantId){
  const tenant=uuid(tenantId,'Tenant ID');
  return session(tenant,async s=>{const {rows:[row]}=await s.query('/*pay:connection*/ SELECT connection_id,provider,mode,configured,health,version FROM payment_connections WHERE tenant_id=$1 ORDER BY provider LIMIT 1',[tenant]);return row?{connectionId:row.connection_id,provider:row.provider,mode:row.mode,configured:row.configured,health:row.health,version:Number(row.version)}:{configured:false,mode:'disabled',provider:null,health:'disabled',version:0};});
 }
 async function createIntent(input){
  const tenant=uuid(input.tenantId,'Tenant ID'),actor=uuid(input.actorIdentityId,'Actor identity ID'),key=text(input.idempotencyKey,'Idempotency key',200),amount=cents(input.amountCents),curr=currency(input.currency),targetType=text(input.targetType,'Target type',80),targetId=uuid(input.targetId,'Target ID');
  noCardData(input);
  return tx(tenant,async s=>{
   const {rows:[existing]}=await s.query('/*pay:intent:by-key*/ SELECT intent_id,state,amount_cents::text AS amount_cents,currency,version FROM payment_intents WHERE tenant_id=$1 AND idempotency_key=$2',[tenant,key]);
   if(existing){if(Number(existing.amount_cents)!==amount||existing.currency!==curr)conflict('This idempotency key was used for a different payment.');return {intentId:existing.intent_id,state:existing.state,amountCents:amount,currency:curr,version:Number(existing.version),replayed:true};}
   const {rows:[conn]}=await s.query('/*pay:connection:lock*/ SELECT connection_id,configured,mode FROM payment_connections WHERE tenant_id=$1 AND mode<>$2 FOR UPDATE',[tenant,'disabled']);
   const state=conn?.configured?'pending':'provider_disabled';
   const id=randomUUID(),{rows:[row]}=await s.query('/*pay:intent:insert*/ INSERT INTO payment_intents(tenant_id,intent_id,idempotency_key,target_type,target_id,amount_cents,currency,state,created_by_identity_id,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::timestamptz,$10::timestamptz) RETURNING intent_id,state,amount_cents::text AS amount_cents,currency,version',[tenant,id,key,targetType,targetId,amount,curr,state,actor,now()]);
   await s.query('/*pay:event*/ INSERT INTO payment_events(tenant_id,event_id,target_type,target_id,action,actor_identity_id,details,at) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::timestamptz)',[tenant,randomUUID(),state==='pending'?'payment.intent':'payment.provider_disabled',id,'created',actor,JSON.stringify({amountCents:amount,currency:curr}),now()]);
   return {intentId:row.intent_id,state:row.state,amountCents:Number(row.amount_cents),currency:row.currency,version:Number(row.version),replayed:false};
  });
 }
 // Provider callbacks are written only after signature verification; the database enforces tenant/provider event idempotency.
 async function ingestProviderEvent(input){
  const tenant=uuid(input.tenantId,'Tenant ID'),provider=text(input.provider,'Provider',80),providerEventId=text(input.providerEventId,'Provider event ID',200),digest=text(input.payloadSha256,'Payload digest',64),eventType=text(input.eventType,'Event type',120);
  if(input.signatureVerified!==true)conflict('Provider event signature must be verified before persistence.');
  return tx(tenant,async s=>{const {rows:[row]}=await s.query('/*pay:provider-event:insert*/ INSERT INTO payment_provider_events(tenant_id,event_id,provider,provider_event_id,payload_sha256,event_type,signature_verified,received_at) VALUES($1,$2,$3,$4,$5,$6,true,$7::timestamptz) ON CONFLICT(tenant_id,provider,provider_event_id) DO NOTHING RETURNING event_id,provider_event_id,event_type,payload_sha256,processed_at',[tenant,randomUUID(),provider,providerEventId,digest,eventType,now()]);return row?{eventId:row.event_id,providerEventId:row.provider_event_id,eventType:row.event_type,payloadSha256:row.payload_sha256,processedAt:row.processed_at,replayed:false}:{providerEventId,replayed:true};});
 }
 return Object.freeze({connection,createIntent,ingestProviderEvent,assertNoCardData:noCardData});
}
