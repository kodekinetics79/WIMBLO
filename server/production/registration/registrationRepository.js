// Public event registrations. Neither the public request nor the provider event has a signed-in person: they never set an
// actor, and the triggers of migration 100 decide what they may write. A provider event must already have passed the
// connector's signature check and payment read.
import {createHash,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../../persistence/contract.js';
import {insertPayment} from '../paymentRepository.js';

const PROVIDER='stripe';
const uuid=z.string().uuid().transform(value=>value.toLowerCase());
const line=(min,max)=>z.string().refine(value=>value.isWellFormed()).regex(/^[^\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]*$/u)
 .trim().refine(value=>[...value].length>=min&&[...value].length<=max);
const slug=z.string().min(8).max(80).regex(/^[a-z0-9]+(-[a-z0-9]+)*$/);
const account=z.string().regex(/^acct_[A-Za-z0-9]{1,64}$/);
const providerId=z.string().regex(/^\w{1,255}$/);
const sha256=z.string().regex(/^[0-9a-f]{64}$/);
export const registrant={requestKey:uuid,ticketTypeId:uuid,name:line(1,200),email:line(3,254).refine(value=>/^[^\s@]+@[^\s@]+$/.test(value))};
const schemas={
 reserve:z.object({tenantId:uuid,slug,...registrant,confirmationSha256:sha256.optional()}).strict(),
 confirm:z.object({tenantId:uuid,slug,confirmationSha256:sha256}).strict(),
 session:z.object({tenantId:uuid,onlineId:uuid,sessionId:providerId}).strict(),
 find:z.union([z.object({tenantId:uuid,account,objectId:providerId}).strict(),z.object({tenantId:uuid,account,onlineId:uuid}).strict()]),
 stale:z.object({tenantId:uuid,eventId:uuid}).strict(),
 abandon:z.object({tenantId:uuid,onlineId:uuid}).strict(),
 event:z.object({tenantId:uuid,onlineId:uuid,event:z.object({eventId:providerId,type:z.string().regex(/^[a-z0-9_.]{1,100}$/),account,objectId:providerId}).strict(),
  body:z.union([z.string().min(1),z.instanceof(Uint8Array).refine(value=>value.length>0)]),outcome:z.enum(['paid','review']),reference:providerId.nullable(),paidAt:z.number().int().positive().nullable(),
  refundedMinor:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),disputed:z.boolean()}).strict()
  .refine(input=>(input.outcome==='paid')===(input.reference!==null)&&(input.reference===null)===(input.paidAt===null))
};
function parse(schema,value){
 const result=schema.safeParse(value);
 if(!result.success)persistenceFail(C.INVALID,'Check the registration details.');
 return result.data;
}
const missing=what=>persistenceFail(C.NOT_FOUND,`The ${what} was not found.`);
const conflict=message=>persistenceFail(C.CONFLICT,message);
const stored=row=>row?{onlineId:row.online_id,status:row.status,amountMinor:Number(row.amount_minor),currency:row.currency,account:row.provider_account_id,
 email:row.email,heldUntil:row.held_until?new Date(row.held_until).toISOString():null,sessionId:row.session_id,reference:row.provider_reference}:null;

export function createRegistrationRepository({tenantPool}){
 const look=async(db,value)=>(await db.query('/*registration:page*/ SELECT * FROM public.wimblo_crm_event_page($1)',[value])).rows[0];
 const queued=async db=>{await db.query('SELECT public.wimblo_crm_write_gate()');};
 return Object.freeze({
  async publicPage(value){
   if(!slug.safeParse(value).success)return null;
   const row=await tenantPool.withAdminSession(db=>look(db,value));
   return row?.tickets?{tenantId:row.tenant_id,eventId:row.event_id,name:row.name,location:row.location,startsAt:new Date(row.starts_at).toISOString(),
    endsAt:new Date(row.ends_at).toISOString(),account:row.account,tickets:row.tickets}:null;
  },
  // The same request key is the same registration, so a repeated click or a retry holds one place.
  async reserve(body){
   const input=parse(schemas.reserve,body),{tenantId}=input;
   return tenantPool.withTransaction(tenantId,async db=>{
    await queued(db);
    const page=await look(db,input.slug);
    if(page?.tenant_id!==tenantId)missing('event');
    const ticket=page.tickets?.find(t=>t.ticketTypeId===input.ticketTypeId);
    if(!ticket)missing('ticket');
    const answer=(row,replayed)=>{const {email,reference,...rest}=stored(row);return {...rest,title:page.name,ticketName:ticket.name,email,replayed};};
    const {rows:[prior]}=await db.query('/*registration:prior*/ SELECT * FROM event_online_registrations WHERE tenant_id=$1 AND request_key=$2',[tenantId,input.requestKey]);
    if(prior){
     if(prior.event_id!==page.event_id||prior.ticket_type_id!==input.ticketTypeId||prior.name!==input.name||prior.email!==input.email)conflict('This request was already used.');
     return answer(prior,true);
    }
    const paid=ticket.priceMinor>0,confirmation=paid?null:input.confirmationSha256??null;
    // The price is copied from the ticket type here, and the guard checks it again. Nothing the browser sends is money.
    const {rows:[row]}=await db.query(`/*registration:reserve*/ INSERT INTO event_online_registrations
      (tenant_id,online_id,event_id,ticket_type_id,name,email,amount_minor,currency,currency_scale,status,held_until,request_key,provider,provider_account_id,confirmation_sha256)
     SELECT t.tenant_id,$3,t.event_id,t.ticket_type_id,$4,$5,t.price_minor,t.currency,t.currency_scale,
      CASE WHEN t.price_minor>0 OR $10::text IS NOT NULL THEN 'held' ELSE 'confirmed' END,
      CASE WHEN t.price_minor>0 THEN transaction_timestamp()+interval '45 minutes' WHEN $10::text IS NOT NULL THEN transaction_timestamp()+interval '30 minutes' END,$6,$7,$8,$10::text
     FROM event_ticket_types t WHERE t.tenant_id=$1 AND t.ticket_type_id=$2 AND t.event_id=$9 RETURNING *`,
     [tenantId,input.ticketTypeId,randomUUID(),input.name,input.email,input.requestKey,paid?PROVIDER:null,paid?page.account:null,page.event_id,confirmation]);
    return answer(row,false);
   });
  },
  // The emailed link of a free place, by the hash of its secret. A link that is unknown, too old, or whose place was
  // given back is one answer. Used again, it says confirmed again.
  async confirm(body){
   const {tenantId,slug:value,confirmationSha256}=parse(schemas.confirm,body);
   return tenantPool.withTransaction(tenantId,async db=>{
    await queued(db);
    const page=await look(db,value);
    if(page?.tenant_id!==tenantId)return {confirmed:false};
    const {rows:[row]}=await db.query(`/*registration:by-link*/ SELECT online_id,status,held_until>transaction_timestamp() AS running FROM event_online_registrations
      WHERE tenant_id=$1 AND event_id=$2 AND confirmation_sha256=$3`,[tenantId,page.event_id,confirmationSha256]);
    if(row?.status==='held'&&row.running)
     await db.query("/*registration:confirm*/ UPDATE event_online_registrations SET status='confirmed' WHERE tenant_id=$1 AND online_id=$2",[tenantId,row.online_id]);
    return {confirmed:row?.status==='confirmed'||row?.status==='held'&&row.running};
   });
  },
  async recordSession(body){
   const input=parse(schemas.session,body);
   return tenantPool.withTransaction(input.tenantId,async db=>{
    await queued(db);
    const {rows:[row]}=await db.query('/*registration:session-of*/ SELECT session_id,status FROM event_online_registrations WHERE tenant_id=$1 AND online_id=$2',[input.tenantId,input.onlineId]);
    if(!row)missing('registration');
    if(row.session_id===input.sessionId)return {replayed:true};
    if(row.session_id!==null)conflict('The registration already has a payment page.');
    await db.query('/*registration:session*/ UPDATE event_online_registrations SET session_id=$3 WHERE tenant_id=$1 AND online_id=$2',[input.tenantId,input.onlineId,input.sessionId]);
    return {replayed:false};
   });
  },
  // By its session, its own ID at the provider or, once paid, its charge. Another account's registration is not found.
  async find(body){
   const {tenantId,account:id,objectId=null,onlineId=null}=parse(schemas.find,body);
   return tenantPool.withTransaction(tenantId,async db=>stored((await db.query(`/*registration:about*/ SELECT * FROM event_online_registrations
     WHERE tenant_id=$1 AND provider=$2 AND provider_account_id=$3 AND (session_id=$4 OR provider_reference=$4 OR online_id=$5)`,[tenantId,PROVIDER,id,objectId,onlineId])).rows[0]));
  },
  // Overdue holds that have a payment page. A few at a time, in no order, so that none waits behind the others.
  async stale(body){
   const {tenantId,eventId}=parse(schemas.stale,body);
   return tenantPool.withTransaction(tenantId,async db=>(await db.query(`/*registration:stale*/ SELECT online_id,session_id,provider_account_id FROM event_online_registrations
     WHERE tenant_id=$1 AND event_id=$2 AND status='held' AND session_id IS NOT NULL AND held_until<=transaction_timestamp() ORDER BY random() LIMIT 5`,[tenantId,eventId])).rows
    .map(row=>({onlineId:row.online_id,sessionId:row.session_id,account:row.provider_account_id})));
  },
  // Gives up a hold that nobody can pay: no payment page was stored, or its time is up and the provider closed the page.
  async abandon(body){
   const {tenantId,onlineId}=parse(schemas.abandon,body);
   return tenantPool.withTransaction(tenantId,async db=>{
    await queued(db);
    const {rowCount}=await db.query(`/*registration:abandon*/ UPDATE event_online_registrations SET status='released'
      WHERE tenant_id=$1 AND online_id=$2 AND status='held' AND (session_id IS NULL OR held_until<=transaction_timestamp())`,[tenantId,onlineId]);
    return {released:rowCount===1};
   });
  },
  async recordEvent(body){
   const input=parse(schemas.event,body),{tenantId,onlineId,event,outcome,reference,paidAt}=input,digest=createHash('sha256').update(input.body).digest('hex');
   return tenantPool.withTransaction(tenantId,async db=>{
    await queued(db);
    const {rows:[row]}=await db.query('/*registration:for-event*/ SELECT * FROM event_online_registrations WHERE tenant_id=$1 AND online_id=$2 AND provider_account_id=$3',[tenantId,onlineId,event.account]);
    if(!row)missing('registration');
    const {rows:[prior]}=await db.query('/*registration:event*/ SELECT online_id,body_sha256 FROM event_online_events WHERE tenant_id=$1 AND provider=$2 AND provider_event_id=$3',[tenantId,PROVIDER,event.eventId]);
    if(prior){
     if(prior.online_id!==onlineId||prior.body_sha256!==digest)conflict('This provider event was already recorded with other content.');
     return {status:row.status,replayed:true};
    }
    await insertPayment(db,`/*registration:record*/ INSERT INTO event_online_events(tenant_id,provider,provider_event_id,event_type,provider_account_id,online_id,object_id,outcome,provider_reference,body_sha256,provider_paid_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,to_timestamp($11))`,[tenantId,PROVIDER,event.eventId,event.type,event.account,onlineId,event.objectId,outcome,reference,digest,paidAt]);
    // What went back to the buyer never comes back, whatever order the news arrives in.
    const amount=Number(row.amount_minor),refunded=Math.min(Math.max(Number(row.refunded_minor),input.refundedMinor),amount);
    let status=row.status;
    if(outcome==='paid'&&row.status==='released')status='full';
    else if(outcome==='paid'&&row.status==='held'){
     // The guard's own count: the hold goes ahead of the waiting list.
     const {rows:[seat]}=await db.query(`/*registration:seat*/ SELECT
       (SELECT count(*) FROM event_registrations x WHERE x.tenant_id=r.tenant_id AND x.event_id=r.event_id AND x.status IN ('confirmed','checked_in'))+o.total<e.capacity
       AND (SELECT count(*) FROM event_registrations x WHERE x.tenant_id=r.tenant_id AND x.event_id=r.event_id AND x.ticket_type_id=r.ticket_type_id AND x.status IN ('confirmed','checked_in'))+o.ticket<t.capacity AS free
      FROM event_online_registrations r JOIN event_sessions e ON e.tenant_id=r.tenant_id AND e.event_id=r.event_id
      JOIN event_ticket_types t ON t.tenant_id=r.tenant_id AND t.event_id=r.event_id AND t.ticket_type_id=r.ticket_type_id
      CROSS JOIN LATERAL public.wimblo_crm_event_online_seats(r.event_id,r.ticket_type_id,r.online_id) o
      WHERE r.tenant_id=$1 AND r.online_id=$2`,[tenantId,onlineId]);
     status=seat.free?'confirmed':'full';
    }
    // A full refund frees the seat and waits for staff.
    if(amount>0&&refunded===amount&&['held','confirmed','full'].includes(status))status='review';
    await db.query('/*registration:apply*/ UPDATE event_online_registrations SET status=$3,provider_reference=coalesce(provider_reference,$4),refunded_minor=$5,disputed=$6 WHERE tenant_id=$1 AND online_id=$2',
     [tenantId,onlineId,status,reference,refunded,input.disputed]);
    return {status,replayed:false};
   });
  }
 });
}
