// Credits lower what one priced registration owes; the price itself never changes and no money is returned. Owners and
// admins only, on open and closed events alike. Migration 89's guard is the backstop for the rules here; this service
// checks them first so that the person gets a sentence. A reason stays in its row and in this service's own reply.
import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail,recordChecksum} from '../persistence/contract.js';
import {formatSalesAmount} from '../../shared/salesMoney.js';
import {refuse} from './fundraisingRules.js';

const denied=()=>persistenceFail(C.ISOLATION,'Current event credit access is required.');
const missing=()=>persistenceFail(C.NOT_FOUND,'The event, registration or credit was not found.');
const conflict=message=>persistenceFail(C.CONFLICT,message);

const id=z.string().uuid().transform(value=>value.toLowerCase());
const expectedVersion=z.number().int().min(0).max(2147483646);
// The character rule of the table's reason check.
const reason=z.string().refine(value=>value.isWellFormed()).regex(/^[^\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]*$/u)
 .trim().refine(value=>[...value].length>=3&&[...value].length<=500);
const credit=z.object({requestId:id,expectedVersion,amountMinor:z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),reason}).strict();
const reversal=z.object({requestId:id,expectedVersion,reason}).strict();
const position=z.number().int().min(1).max(9999999);
function parse(schema,input){
 const result=schema.safeParse(input);
 if(!result.success)persistenceFail(C.INVALID,'Check the credit details.');
 return result.data;
}

async function total({db,tenantId},eventId,registrationId){
 const {rows:[row]}=await db.query(`/*credits:total*/ SELECT coalesce(max(version),0) AS version,
  coalesce(sum(CASE action WHEN 'credit' THEN amount_minor ELSE -amount_minor END),0) AS credited
  FROM event_registration_credits WHERE tenant_id=$1 AND event_id=$2 AND registration_id=$3`,[tenantId,eventId,registrationId]);
 return {version:Number(row.version),credited:Number(row.credited)};
}

async function registration({db,tenantId},eventId,registrationId,lock){
 const {rows:[row]}=await db.query(`/*credits:registration*/ SELECT r.status,t.price_minor,t.currency,t.currency_scale FROM event_registrations r
  JOIN event_ticket_types t ON t.tenant_id=r.tenant_id AND t.event_id=r.event_id AND t.ticket_type_id=r.ticket_type_id
  WHERE r.tenant_id=$1 AND r.event_id=$2 AND r.registration_id=$3${lock?' FOR UPDATE OF r':''}`,[tenantId,eventId,registrationId]);
 if(!row)missing();
 return {price:Number(row.price_minor),currency:row.currency,currencyScale:row.currency_scale==null?null:Number(row.currency_scale),
  attending:['confirmed','checked_in'].includes(row.status)};
}

export function createEventCreditService({tenantPool,moduleService,auditService}){
 async function access(auth,action,work){
  const role=auth?.membership?.role;
  if(!auth?.identityId||!auth.tenantId||auth.tenant?.status!=='active'||auth.membership?.status!=='active'||!['owner','admin'].includes(role))denied();
  const {tenantId,identityId:actor}=auth;
  return tenantPool.withTransaction(tenantId,async db=>{
   await db.query('SELECT public.wimblo_crm_write_gate()');
   for(const namespace of ['membership','module']){
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('wimblo:' || $2::text || ':' || $1::text,0))",[tenantId,namespace]);
   }
   await auditService.assertActor(db,tenantId,actor,auth);
   const {rows:[current]}=await db.query(`/*credits:access*/ SELECT public.wimblo_crm_customization_role($2::uuid) AS role,state
    FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key='events'
     AND (state='enabled' OR ($3='read' AND state IN ('suspended','retiring'))) FOR SHARE`,[tenantId,actor,action]);
   if(current?.role!==role)denied();
   for(const code of ['core','events']){
    if(!(await moduleService.authorize({tenantId,code,action},db))?.allowed)denied();
   }
   return work({db,tenantId,actor,enabled:current.state==='enabled'});
  });
 }

 function list({auth,eventId,registrationId,page=1}){
  const event=parse(id,eventId),target=parse(id,registrationId),number=parse(position,page);
  return access(auth,'read',async ctx=>{
   const {db,tenantId,enabled}=ctx;
   const ticket=await registration(ctx,event,target,false);
   const {version,credited}=await total(ctx,event,target);
   const {rows}=await db.query(`/*credits:list*/ SELECT c.version,c.action,c.reverses_version,c.amount_minor,c.reason,c.actor_identity_id,c.at,
     EXISTS(SELECT 1 FROM event_registration_credits x WHERE x.tenant_id=c.tenant_id AND x.event_id=c.event_id
      AND x.registration_id=c.registration_id AND x.reverses_version=c.version) AS reversed
    FROM event_registration_credits c WHERE c.tenant_id=$1 AND c.event_id=$2 AND c.registration_id=$3
    ORDER BY c.version DESC LIMIT 26 OFFSET $4`,[tenantId,event,target,(number-1)*25]);
   return {eventId:event,registrationId:target,priceMinor:ticket.price,currency:ticket.currency,currencyScale:ticket.currencyScale,
    creditMinor:credited,dueMinor:ticket.attending?ticket.price-credited:0,creditVersion:version,
    canCredit:enabled&&ticket.attending&&credited<ticket.price,
    credits:rows.slice(0,25).map(row=>({version:Number(row.version),action:row.action,
     reversesVersion:row.reverses_version==null?null:Number(row.reverses_version),reversed:row.reversed===true,amountMinor:Number(row.amount_minor),
     reason:row.reason,actorIdentityId:row.actor_identity_id,at:new Date(row.at).toISOString()})),
    page:number,hasMore:rows.length>25};
  });
 }

 // Replay first, then the registration, then the version the person saw, then the rules for the action. Every refusal
 // happens before a write: a receipt the database refuses at commit would read as an unknown outcome.
 function change(auth,action,event,target,body,creditVersion){
  return access(auth,'write',async ctx=>{
   const {db,tenantId,actor}=ctx,{requestId}=body;
   const hash=recordChecksum({action:'event-credit-'+action,eventId:event,registrationId:target,creditVersion,body});
   const {rows:[prior]}=await db.query(`/*credits:request*/ SELECT actor_identity_id,request_sha256,result
    FROM event_requests WHERE tenant_id=$1 AND request_id=$2`,[tenantId,requestId]);
   if(prior){
    if(prior.actor_identity_id!==actor||prior.request_sha256!==hash)conflict('The event request ID was already used.');
    return {...prior.result,replayed:true};
   }
   const ticket=await registration(ctx,event,target,true);
   if(!ticket.price)refuse('This ticket is free, so there is nothing to credit.');
   if(!ticket.attending)refuse('Only a confirmed or checked-in registration can be credited.');
   const {version,credited}=await total(ctx,event,target);
   if(body.expectedVersion!==version)refuse('The credits changed. Refresh and check them before trying again.');
   let amount=body.amountMinor;
   if(action==='credit'){
    const left=ticket.price-credited;
    if(amount>left)refuse(`Only ${ticket.currency} ${formatSalesAmount(left,ticket.currency)} of this ticket is left to credit.`);
   }else{
    const {rows:[found]}=await db.query(`/*credits:target*/ SELECT c.action,c.amount_minor,
      EXISTS(SELECT 1 FROM event_registration_credits x WHERE x.tenant_id=c.tenant_id AND x.event_id=c.event_id
       AND x.registration_id=c.registration_id AND x.reverses_version=c.version) AS reversed
     FROM event_registration_credits c WHERE c.tenant_id=$1 AND c.event_id=$2 AND c.registration_id=$3 AND c.version=$4`,
    [tenantId,event,target,creditVersion]);
    if(found?.action!=='credit')missing();
    if(found.reversed)refuse('This credit was already reversed.');
    amount=Number(found.amount_minor);
   }
   // The database requires the transaction's own time, and the receipt the same value.
   const {rows:[now]}=await db.query("/*credits:now*/ SELECT date_trunc('milliseconds',transaction_timestamp()) AS at");
   const at=new Date(now.at).toISOString(),next=version+1;
   const added=await db.query(`/*credits:add*/ INSERT INTO event_registration_credits
    (tenant_id,event_id,registration_id,version,action,reverses_version,amount_minor,reason,actor_identity_id,request_id,at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::timestamptz)`,
   [tenantId,event,target,next,action,creditVersion,amount,body.reason,actor,requestId,at]);
   if(added.rowCount!==1)conflict('The credit was not saved.');
   await auditService.recordInTransaction(db,{tenantId,actorIdentityId:actor,auditSession:auth,transactionKey:requestId,
    action:action==='credit'?'events.credit_added':'events.credit_reversed',targetType:'event_registration',targetId:target,
    details:{eventId:event,registrationId:target,version:next,amountMinor:amount,currency:ticket.currency}});
   const result={requestId,eventId:event,registrationId:target,version:next,action,replayed:false};
   await db.query(`/*credits:remember*/ INSERT INTO event_requests
    (tenant_id,request_id,actor_identity_id,request_sha256,result,created_at) VALUES ($1,$2,$3,$4,$5::jsonb,$6::timestamptz)`,
   [tenantId,requestId,actor,hash,JSON.stringify(result),at]);
   return result;
  });
 }

 return Object.freeze({
  list,
  add({auth,eventId,registrationId,body}){
   return change(auth,'credit',parse(id,eventId),parse(id,registrationId),parse(credit,body),null);
  },
  reverse({auth,eventId,registrationId,version,body}){
   return change(auth,'reverse',parse(id,eventId),parse(id,registrationId),parse(reversal,body),parse(position,version));
  }
 });
}
