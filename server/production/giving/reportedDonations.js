// Donations that another gateway, form tool or website reports with a signed request. They join the online donations and
// wait for staff as "reported": Wimblo has seen no payment, so no other status can come from here.
import {createHash,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {PERSISTENCE_CODES as C,canonicalJson,persistenceFail} from '../../persistence/contract.js';
import {salesScale} from '../../../shared/salesMoney.js';
import {MAX_MONEY_CENTS} from '../fundraisingRules.js';
import {donorEmail,line} from './givingRepository.js';

const EARLIEST=Date.parse('2000-01-01T00:00:00Z'),AHEAD=300_000;
const schema=z.object({
 // The sender's own ID. With the source it makes a gift reference of at most 200 characters.
 id:z.string().regex(/^[\x21-\x7e]{1,100}$/),
 source:line(1,80).refine(value=>value.length<=80),
 donorName:line(1,200),donorEmail,
 amountMinor:z.number().int().min(1).max(MAX_MONEY_CENTS),
 currency:z.string().regex(/^[A-Z]{3}$/),
 paymentMethod:z.enum(['credit_card','ach','check','cash']),
 donatedAt:z.string().max(40).datetime({offset:true}).transform(value=>new Date(value).toISOString())
}).strict();
const invalid=field=>persistenceFail(C.INVALID,'The donation was refused.',field?{field}:{});
const later=()=>persistenceFail(C.UNAVAILABLE,'The workspace cannot take donations now.');

function read(body,now){
 let value;
 // Whole numbers only: JSON would round 2500.0000000000000001 to 2500 without a word.
 try{value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(body),(key,part,context)=>{
  if(typeof part==='number'&&!/^-?(0|[1-9]\d*)$/.test(context.source))throw new SyntaxError('Expected a whole number.');
  return part;
 });}catch{invalid();}
 const result=schema.safeParse(value);
 if(!result.success)invalid(result.error.issues[0].path[0]);
 const at=Date.parse(result.data.donatedAt);
 if(!(at>=EARLIEST&&at<=now+AHEAD))invalid('donatedAt');
 return result.data;
}

export function createReportedDonationService({connectionService}){
 const digest=value=>createHash('sha256').update(canonicalJson(value)).digest('hex');
 // The same donation again is answered as before, also once staff dismissed it; the same ID with other facts is refused.
 // Every write of a workspace queues at its write gate, so two copies cannot both find nothing.
 async function receive({key,timestamp,signature,body}){
  const saved=await connectionService.withSignedRequest({key,timestamp,signature,body},async(db,{tenantId,time,donationsEnabled})=>{
   if(!donationsEnabled)return null;
   const input=read(body,time),facts=digest(input),reference='custom_'+digest([input.source,input.id]);
   const {rows:[prior]}=await db.query(`/*reported:prior*/ SELECT e.donation_id,e.body_sha256,d.status FROM online_donation_events e JOIN online_donations d USING(tenant_id,donation_id)
    WHERE e.tenant_id=$1 AND e.provider='custom' AND e.provider_event_id=$2`,[tenantId,reference]);
   if(prior){
    if(prior.body_sha256!==facts)persistenceFail(C.CONFLICT,'The donation was already reported with other details.');
    return {donationId:prior.donation_id,status:prior.status,replayed:true};
   }
   const {rows:[ready]}=await db.query(`/*reported:ready*/ SELECT (SELECT count(*)::int FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key IN ('payments','fundraising') AND state='enabled') AS modules,
     (SELECT base_currency::text FROM fundraising_settings WHERE tenant_id=$1) AS base_currency`,[tenantId]);
   if(ready.modules!==2||!ready.base_currency||salesScale(ready.base_currency)!==2)later();
   if(input.currency!==ready.base_currency)invalid('currency');
   const donationId=randomUUID();
   await db.query(`/*reported:reserve*/ INSERT INTO online_donations(tenant_id,donation_id,provider,donor_name,donor_email,amount_minor,currency,session_id,reported_by,reported_id,reported_method)
    VALUES($1,$2,'custom',$3,$4,$5,$6,$7,$8,$9,$10)`,[tenantId,donationId,input.donorName,input.donorEmail,input.amountMinor,input.currency,reference,input.source,input.id,input.paymentMethod]);
   await db.query(`/*reported:event*/ INSERT INTO online_donation_events(tenant_id,provider,provider_event_id,event_type,donation_id,object_id,outcome,body_sha256,provider_paid_at)
    VALUES($1,'custom',$2,'donation.reported',$3,$2,'reported',$4,$5)`,[tenantId,reference,donationId,facts,input.donatedAt]);
   await db.query(`/*reported:mark*/ UPDATE online_donations SET status='reported' WHERE tenant_id=$1 AND donation_id=$2`,[tenantId,donationId]);
   return {donationId,status:'reported',replayed:false};
  });
  if(!saved)throw Object.assign(new Error('The credential may not send donations.'),{status:403,code:'DONATIONS_NOT_ALLOWED'});
  return saved;
 }
 return Object.freeze({receive});
}
