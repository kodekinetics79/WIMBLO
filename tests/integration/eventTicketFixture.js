// One workspace with priced events, written straight to the database as the runtime role, for the ticket schema tests.
import {randomUUID} from 'node:crypto';

export const today=new Date().toISOString().slice(0,10);
export const reason='Recorded for the event ticket tests';
export const STATUS='SELECT id,part,status FROM public.wimblo_crm_payment_status($1,$2::uuid[],$3::text[])';
export const DUE='SELECT * FROM public.wimblo_crm_payment_due($1,$2,$3)';
const NOW="SELECT date_trunc('milliseconds',transaction_timestamp()) AS at";
export const COLUMNS=['tenant_id','payment_id','version','action','status','kind','enrollment_id','term_version','dues_version','event_id','registration_id',
 'amount_minor','returned_minor','currency','currency_scale','method','reference','received_on','returned_on','reason','actor_identity_id','request_id','at'];
export const insertInto=(table,row)=>{const names=Object.keys(row);
 return [`INSERT INTO ${table}(${names.join(',')}) VALUES(${names.map((_,i)=>`$${i+1}`).join(',')})`,names.map(name=>row[name])];};

export const member=async(f,w,role)=>{
 const id=randomUUID();
 await f.owner.withAdminSession(async s=>{
  await s.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Second actor','fixture')",[id,`${id}@example.invalid`]);
  await s.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,$4,'active')",[randomUUID(),w.tenantId,id,role]);
 });
 return id;
};

export function ticketTools(f,w){
 const T=w.tenantId;
 const asActor=(actor,fn)=>w.tx(async db=>{if(actor)await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);return fn(db);});
 const free={priceMinor:0,currency:null,currencyScale:null},usd=priceMinor=>({priceMinor,currency:'USD',currencyScale:2});
 const event=async(tickets=[usd(5000)],{capacity=50}={})=>{
  const eventId=randomUUID(),made=tickets.map((ticket,i)=>({ticketTypeId:randomUUID(),name:`Ticket ${i}`,capacity:ticket.capacity??capacity,...ticket}));
  await w.tx(async db=>{
   await db.query(`INSERT INTO event_sessions(tenant_id,event_id,name,location,starts_at,ends_at,capacity,created_by_identity_id)
    VALUES($1,$2,'Gala','Hall','2027-01-01','2027-01-02',$3,$4)`,[T,eventId,capacity,w.identityId]);
   for(const t of made)await db.query('INSERT INTO event_ticket_types(tenant_id,event_id,ticket_type_id,name,capacity,price_minor,currency,currency_scale) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
    [T,eventId,t.ticketTypeId,t.name,t.capacity,t.priceMinor,t.currency,t.currencyScale]);
  });
  return {eventId,tickets:made};
 };
 const register=async(ev,{ticket=ev.tickets[0],status='confirmed',partyId}={})=>{
  const registrationId=randomUUID(),party=partyId??await w.person(`Guest ${registrationId.slice(0,8)}`);
  await w.q(`INSERT INTO event_registrations(tenant_id,event_id,registration_id,ticket_type_id,party_id,status,queue_number)
   SELECT $1,$2,$3,$4,$5,$6,coalesce(max(queue_number),0)+1 FROM event_registrations WHERE tenant_id=$1 AND event_id=$2`,
   [T,ev.eventId,registrationId,ticket.ticketTypeId,party,status]);
  return {eventId:ev.eventId,registrationId,partyId:party,ticket,kind:'registration',id:ev.eventId,part:registrationId};
 };
 const change=(reg,set,values=[])=>w.q(`UPDATE event_registrations SET version=version+1,${set} WHERE event_id=$1 AND registration_id=$2`,[reg.eventId,reg.registrationId,...values]);
 const cancel=reg=>change(reg,"status='cancelled',cancelled_at=now(),cancel_reason=$3",[reason]);
 const checkIn=reg=>change(reg,"status='checked_in',checked_in_at=now()");
 const close=ev=>w.q("UPDATE event_sessions SET status='closed',version=2 WHERE event_id=$1",[ev.eventId]);

 // One credit version with the receipt the service would write.
 const credit=(reg,amount,{version=1,reverses=null,actor,receipt=true,result,row:changes}={})=>asActor(actor,async db=>{
  const {rows:[now]}=await db.query(NOW);
  const row={tenant_id:T,event_id:reg.eventId,registration_id:reg.registrationId,version,action:reverses===null?'credit':'reverse',reverses_version:reverses,
   amount_minor:amount,reason,actor_identity_id:actor??w.identityId,request_id:randomUUID(),at:now.at,...changes};
  await db.query(...insertInto('event_registration_credits',row));
  if(receipt)await db.query('INSERT INTO event_requests(tenant_id,request_id,actor_identity_id,request_sha256,result,created_at) VALUES($1,$2,$3,$4,$5::jsonb,$6)',
   [T,row.request_id,row.actor_identity_id,'c'.repeat(64),JSON.stringify(result??{requestId:row.request_id,eventId:row.event_id,registrationId:row.registration_id,version,action:row.action,replayed:false}),row.at]);
  return row;
 });

 // One hand-recorded payment version with its receipt.
 const payment=(reg,amount=5000,changes={},{actor}={})=>asActor(actor,async db=>{
  const {rows:[now]}=await db.query(NOW);
  const row={tenant_id:T,payment_id:randomUUID(),version:1,action:'record',status:'received',kind:'registration',enrollment_id:null,term_version:null,dues_version:null,
   event_id:reg.eventId,registration_id:reg.registrationId,amount_minor:amount,returned_minor:0,currency:'USD',currency_scale:2,method:'cash',reference:null,
   received_on:today,returned_on:null,reason:null,actor_identity_id:actor??w.identityId,request_id:randomUUID(),at:now.at,...changes};
  await db.query(...insertInto('payment_offline_events',row));
  await db.query('INSERT INTO payment_requests(tenant_id,request_id,actor_identity_id,request_sha256,result,at) VALUES($1,$2,$3,$4,$5::jsonb,$6)',
   [T,row.request_id,row.actor_identity_id,'d'.repeat(64),JSON.stringify({requestId:row.request_id,paymentId:row.payment_id,version:row.version,status:row.status,replayed:false}),row.at]);
  return row;
 });
 const next=(prior,changes)=>({...prior,version:prior.version+1,action:'correct',reason,request_id:randomUUID(),at:undefined,...changes});
 // A later version of a payment: everything not changed is carried over.
 const revise=(prior,changes)=>{const {at,request_id,...rest}=next(prior,changes);
  return payment({eventId:prior.event_id,registrationId:prior.registration_id},rest.amount_minor,rest);};

 const owed=reg=>w.q(DUE,['registration',reg.eventId,reg.registrationId]).then(rows=>rows[0]&&{...rows[0],due_minor:Number(rows[0].due_minor)});
 const statuses=(regs,actor)=>asActor(actor,async db=>(await db.query(STATUS,['registration',regs.map(r=>r.id),regs.map(r=>r.part)])).rows)
  .then(rows=>regs.map(r=>rows.find(x=>x.id===r.id&&x.part===r.part)?.status));
 const moduleState=(module,state)=>f.owner.withTransaction(T,s=>s.query('UPDATE wimblo_platform.tenant_modules SET state=$3 WHERE tenant_id=$1 AND module_key=$2',[T,module,state]));
 return {free,usd,event,register,cancel,checkIn,close,credit,payment,revise,owed,statuses,moduleState,asActor};
}
