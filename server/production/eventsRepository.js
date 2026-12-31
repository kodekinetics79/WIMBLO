import {randomBytes,randomUUID} from 'node:crypto';
import {PERSISTENCE_CODES as C,persistenceFail,recordChecksum} from '../persistence/contract.js';
import {currentName,inGroup,personColumn,recordedColumns,recordedFields,requireUnmerged} from './partyGroup.js';

const denied=()=>persistenceFail(C.ISOLATION,'Active event access is required.');
const missing=()=>persistenceFail(C.NOT_FOUND,'The event, ticket type, person or registration was not found.');
const conflict=message=>persistenceFail(C.CONFLICT,message);
const stale=()=>conflict('This record changed. Reload the event before trying again.');
const iso=value=>value==null?null:new Date(value).toISOString();
const counts=row=>({confirmedCount:Number(row.confirmed_count),waitlistedCount:Number(row.waitlisted_count)});
const totals=`count(*) FILTER (WHERE r.status IN ('confirmed','checked_in')) AS confirmed_count,
 count(*) FILTER (WHERE r.status='waitlisted') AS waitlisted_count`;
// A public registration not yet added to the event holds a place of its own.
const onlineHolds=`registration_id IS NULL AND (status='confirmed' OR status='held' AND (session_id IS NOT NULL OR held_until>transaction_timestamp()))`;
const eligiblePerson=`p.party_type='person' AND p.status='active' AND p.import_retired_at IS NULL AND person.is_deceased=false`;

async function summaries(db,tenantId,eventId){
 const {rows}=await db.query(`/*events:summary*/ SELECT e.event_id,e.name,e.location,e.starts_at,e.ends_at,e.capacity,e.status,e.version,
  ${totals},count(*) FILTER (WHERE r.status='checked_in') AS checked_in_count
  FROM event_sessions e LEFT JOIN event_registrations r ON r.tenant_id=e.tenant_id AND r.event_id=e.event_id
  WHERE e.tenant_id=$1 AND ($2::uuid IS NULL OR e.event_id=$2)
  GROUP BY e.tenant_id,e.event_id,e.name,e.location,e.starts_at,e.ends_at,e.capacity,e.status,e.version
  ORDER BY e.starts_at DESC,e.event_id`,[tenantId,eventId]);
 return rows.map(r=>({eventId:r.event_id,name:r.name,location:r.location,startsAt:iso(r.starts_at),endsAt:iso(r.ends_at),
  capacity:r.capacity,status:r.status,version:r.version,...counts(r),checkedInCount:Number(r.checked_in_count)}));
}

async function detail(db,tenantId,eventId,role){
 const [event]=await summaries(db,tenantId,eventId);
 if(!event)missing();
 const scope=[tenantId,eventId];
 const {rows:tickets}=await db.query(`/*events:tickets*/ SELECT t.ticket_type_id,t.name,t.capacity,t.price_minor,t.currency,t.currency_scale,${totals}
  FROM event_ticket_types t LEFT JOIN event_registrations r ON r.tenant_id=t.tenant_id AND r.event_id=t.event_id AND r.ticket_type_id=t.ticket_type_id
  WHERE t.tenant_id=$1 AND t.event_id=$2 GROUP BY t.ticket_type_id,t.name,t.capacity,t.price_minor,t.currency,t.currency_scale ORDER BY t.name,t.ticket_type_id`,scope);
 const {rows:registrations}=await db.query(`/*events:registrations*/ SELECT r.registration_id,r.ticket_type_id,r.party_id,${currentName('r.party_id','display_name')},
  r.status,r.version,r.created_at,r.checked_in_at,r.cancelled_at,${recordedColumns('r')} FROM event_registrations r
  WHERE r.tenant_id=$1 AND r.event_id=$2 ORDER BY r.queue_number`,scope);
 // One grouped read for the whole event. Reasons are never read here: staff and viewers see amounts only.
 const {rows:credits}=await db.query(`/*events:credits*/ SELECT registration_id,max(version) AS version,
  sum(CASE action WHEN 'credit' THEN amount_minor ELSE -amount_minor END) AS credited
  FROM event_registration_credits WHERE tenant_id=$1 AND event_id=$2 GROUP BY registration_id`,scope);
 const credited=new Map(credits.map(c=>[c.registration_id,c]));
 const {rows:[publicPage]}=await db.query(`/*events:public-page*/ SELECT status,public_slug,daily_limit FROM event_public_pages WHERE tenant_id=$1 AND event_id=$2`,scope);
 // What the public asked for and staff still have to do something about: not added yet, added to a record since
 // cancelled, or refunded in full. A hold that ran out before it had a payment page is left out, unless somebody is on
 // the waiting list: releasing it is what lets them in.
 const {rows:online}=await db.query(`/*events:online*/ SELECT online_id,ticket_type_id,name,email,amount_minor,currency,currency_scale,status,
  provider_reference IS NOT NULL AS paid,refunded_minor,disputed,registration_id IS NOT NULL AS added,created_at,
  status='held' AND held_until<=transaction_timestamp() AS overdue FROM event_online_registrations o
  WHERE tenant_id=$1 AND event_id=$2 AND (status='review' OR NOT dismissed AND (registration_id IS NULL OR status='confirmed' AND EXISTS(SELECT 1 FROM event_registrations x
     WHERE x.tenant_id=o.tenant_id AND x.event_id=o.event_id AND x.registration_id=o.registration_id AND x.status='cancelled'))
    AND (status<>'released' OR provider_reference IS NOT NULL AND refunded_minor<amount_minor)
    AND NOT (status='held' AND session_id IS NULL AND held_until<=transaction_timestamp()
     AND NOT EXISTS(SELECT 1 FROM event_registrations w WHERE w.tenant_id=o.tenant_id AND w.event_id=o.event_id AND w.status='waitlisted'))) ORDER BY created_at,online_id`,scope);
 const {rows:paidOnline}=await db.query(`/*events:paid-online*/ SELECT registration_id,
  coalesce(sum(amount_minor-refunded_minor) FILTER (WHERE status IN ('confirmed','review') AND provider_reference IS NOT NULL),0) AS paid
  FROM event_online_registrations WHERE tenant_id=$1 AND event_id=$2 AND registration_id IS NOT NULL GROUP BY registration_id`,scope);
 const onlinePaid=new Map(paidOnline.map(row=>[row.registration_id,Number(row.paid)]));
 const price=new Map(tickets.map(t=>[t.ticket_type_id,Number(t.price_minor)]));
 const owed=r=>{
  const creditMinor=Number(credited.get(r.registration_id)?.credited??0),cost=price.get(r.ticket_type_id);
  const onlineMinor=onlinePaid.get(r.registration_id)??0;
  return {creditMinor,creditVersion:Number(credited.get(r.registration_id)?.version??0),onlineMinor,
   dueMinor:['confirmed','checked_in'].includes(r.status)?Math.max(cost-creditMinor-onlineMinor,0):0};
 };
 const {rows:activities}=await db.query(`/*events:history*/ SELECT activity_id,action,registration_id,actor_identity_id,at
  FROM event_activities WHERE tenant_id=$1 AND event_id=$2 ORDER BY at DESC,(action='promoted') DESC,activity_id`,scope);
 return {event,
  publicPage:publicPage?{status:publicPage.status,slug:publicPage.public_slug,dailyLimit:Number(publicPage.daily_limit)}:null,
  online:online.map(r=>({onlineId:r.online_id,ticketTypeId:r.ticket_type_id,name:r.name,email:role==='viewer'?'':r.email,amountMinor:Number(r.amount_minor),
   currency:r.currency,currencyScale:r.currency_scale==null?null:Number(r.currency_scale),status:r.status,paid:r.paid,refundedMinor:Number(r.refunded_minor),disputed:r.disputed,added:r.added,overdue:r.overdue===true,createdAt:iso(r.created_at)})),
  ticketTypes:tickets.map(t=>({ticketTypeId:t.ticket_type_id,name:t.name,capacity:t.capacity,priceMinor:Number(t.price_minor),
   currency:t.currency,currencyScale:t.currency_scale==null?null:Number(t.currency_scale),...counts(t)})),
  registrations:registrations.map(r=>({registrationId:r.registration_id,ticketTypeId:r.ticket_type_id,partyId:r.party_id,
   displayName:r.display_name,status:r.status,version:r.version,createdAt:iso(r.created_at),checkedInAt:iso(r.checked_in_at),cancelledAt:iso(r.cancelled_at),...owed(r),...(onlinePaid.has(r.registration_id)?{online:true}:{}),...recordedFields(r)})),
  history:activities.map(a=>({activityId:a.activity_id,action:a.action,registrationId:a.registration_id,actorIdentityId:a.actor_identity_id,at:iso(a.at)}))
 };
}

// Codes only, from the database function, for the registrations that can have money: priced and not waitlisted. The
// function takes 100 at a time.
async function paymentStatus(db,tenantId,eventId){
 const {rows:[event]}=await db.query(`/*events:event-exists*/ SELECT event_id FROM event_sessions WHERE tenant_id=$1 AND event_id=$2`,[tenantId,eventId]);
 if(!event)missing();
 const {rows}=await db.query(`/*events:payable*/ SELECT r.registration_id FROM event_registrations r
  JOIN event_ticket_types t ON t.tenant_id=r.tenant_id AND t.event_id=r.event_id AND t.ticket_type_id=r.ticket_type_id
  WHERE r.tenant_id=$1 AND r.event_id=$2 AND t.price_minor>0 AND r.status<>'waitlisted' ORDER BY r.queue_number`,[tenantId,eventId]);
 const codes={};
 for(let start=0;start<rows.length;start+=100){
  const parts=rows.slice(start,start+100).map(row=>row.registration_id);
  const {rows:found}=await db.query(`/*payment-status:read*/ SELECT id,part,status
   FROM public.wimblo_crm_payment_status($1,$2::uuid[],$3::text[])`,['registration',parts.map(()=>eventId),parts]);
  for(const row of found)codes[row.part]=row.status;
 }
 return {eventId,codes};
}

async function write(db,sql,values){
 const result=await db.query(sql,values);
 if(result.rowCount!==1)stale();
}

async function create(ctx,body){
 const {db,tenantId,eventId,actor,at,activity}=ctx;
 await write(db,`/*events:create*/ INSERT INTO event_sessions
  (tenant_id,event_id,name,location,starts_at,ends_at,capacity,status,version,created_by_identity_id,created_at)
  VALUES ($1,$2,$3,$4,$5::timestamptz,$6::timestamptz,$7,'open',1,$8,$9::timestamptz)`,
 [tenantId,eventId,body.name,body.location,body.startsAt,body.endsAt,body.capacity,actor,at]);
 for(const ticket of body.ticketTypes){
  // Defaulted here, not when parsed, so that a retry of a request in the old shape still matches its receipt.
  await write(db,`/*events:create-ticket*/ INSERT INTO event_ticket_types(tenant_id,event_id,ticket_type_id,name,capacity,price_minor,currency,currency_scale)
   VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
  [tenantId,eventId,randomUUID(),ticket.name,ticket.capacity,ticket.priceMinor??0,ticket.currency??null,ticket.currencyScale??null]);
 }
 await activity('created');
}

async function requireActivePerson(db,tenantId,partyId){
 const {rows:[party]}=await db.query(`/*events:person*/ SELECT (${eligiblePerson}) AS eligible FROM parties p
  LEFT JOIN people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
  WHERE p.tenant_id=$1 AND p.party_id=$2 FOR SHARE OF p`,[tenantId,partyId]);
 if(!party)missing();
 if(!party.eligible)conflict('An active participant is required.');
}

async function register(ctx,event,{partyId,ticketTypeId}){
 const {db,tenantId,eventId,at,activity}=ctx;
 const {rows:[ticket]}=await db.query(`/*events:ticket*/ SELECT capacity FROM event_ticket_types
  WHERE tenant_id=$1 AND event_id=$2 AND ticket_type_id=$3`,[tenantId,eventId,ticketTypeId]);
 if(!ticket)missing();
 await requireUnmerged(db,tenantId,partyId);
 await requireActivePerson(db,tenantId,partyId);
 // The event row is locked. Preserve queue positions across cancellations and
 // re-registration. Keep the bigint sequence exact all the way back to SQL.
 const {rows:[seats]}=await db.query(`/*events:occupancy*/ SELECT
  count(*) FILTER (WHERE status IN ('confirmed','checked_in'))+(SELECT total FROM public.wimblo_crm_event_online_seats($2,$3,NULL)) AS taken,
  count(*) FILTER (WHERE status IN ('confirmed','checked_in') AND ticket_type_id=$3)+(SELECT ticket FROM public.wimblo_crm_event_online_seats($2,$3,NULL)) AS ticket_taken,
  bool_or(${inGroup('party_id',4)} AND status<>'cancelled') AS duplicate,coalesce(max(queue_number),0)+1 AS next_queue
  FROM event_registrations WHERE tenant_id=$1 AND event_id=$2`,[tenantId,eventId,ticketTypeId,partyId]);
 if(seats.duplicate)conflict('This person already has an active registration.');
 // A previously inactive waiter may now qualify for a seat left vacant
 // after cancellation. Give all eligible earlier arrivals priority.
 const remaining=event.capacity-Number(seats.taken);
 const promoted=await promote(ctx,event,remaining);
 const ticketPromotions=promoted.filter(row=>row.ticket_type_id===ticketTypeId).length;
 const full=promoted.length>=remaining||Number(seats.ticket_taken)+ticketPromotions>=ticket.capacity;
 const registrationId=randomUUID();
 await write(db,`/*events:register*/ INSERT INTO event_registrations
  (tenant_id,event_id,registration_id,ticket_type_id,party_id,status,version,queue_number,created_at)
  VALUES ($1,$2,$3,$4,$5,$6,1,$7::bigint,$8::timestamptz)`,
 [tenantId,eventId,registrationId,ticketTypeId,partyId,full?'waitlisted':'confirmed',seats.next_queue,at]);
 await activity(full?'waitlisted':'registered',registrationId);
 return {registrationId,promotedRegistrationId:promoted[0]?.registration_id??null};
}

async function promote(ctx,event,limit=1){
 if(limit<=0)return [];
 const {db,tenantId,eventId,activity}=ctx;
 // Rank eligible waiters within each ticket pool, then take the globally
 // oldest of those who fit. The event lock spans selection and every update.
 const {rows:waiting}=await db.query(`/*events:waiting*/ WITH occupied AS (
   SELECT ticket_type_id,count(*) AS taken FROM (
    SELECT ticket_type_id FROM event_registrations WHERE tenant_id=$1 AND event_id=$2 AND status IN ('confirmed','checked_in')
    UNION ALL SELECT ticket_type_id FROM event_online_registrations WHERE tenant_id=$1 AND event_id=$2 AND ${onlineHolds}
   ) filled GROUP BY ticket_type_id
  ), ranked AS (
   SELECT r.registration_id,t.capacity-coalesce(o.taken,0) AS seats,
    row_number() OVER (PARTITION BY r.ticket_type_id ORDER BY r.queue_number) AS ticket_position
   FROM event_registrations r
   JOIN event_ticket_types t ON t.tenant_id=r.tenant_id AND t.event_id=r.event_id AND t.ticket_type_id=r.ticket_type_id
   JOIN parties p ON p.tenant_id=r.tenant_id AND p.party_id=(public.wimblo_crm_party_group(r.party_id))[1]
   JOIN people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
   LEFT JOIN occupied o ON o.ticket_type_id=r.ticket_type_id
   WHERE r.tenant_id=$1 AND r.event_id=$2 AND r.status='waitlisted' AND ${eligiblePerson}
    AND coalesce(o.taken,0)<t.capacity
  )
  SELECT r.registration_id,r.ticket_type_id,r.version FROM ranked w JOIN event_registrations r
   ON r.tenant_id=$1 AND r.event_id=$2 AND r.registration_id=w.registration_id
  WHERE w.ticket_position<=w.seats ORDER BY r.queue_number
  LIMIT least($4::integer,greatest($3::integer-coalesce((SELECT sum(taken)::integer FROM occupied),0),0))
  FOR UPDATE OF r`,[tenantId,eventId,event.capacity,limit]);
 for(const row of waiting){
  await write(db,`/*events:promote*/ UPDATE event_registrations SET status='confirmed',version=version+1
   WHERE tenant_id=$1 AND event_id=$2 AND registration_id=$3 AND version=$4 AND status='waitlisted'`,
  [tenantId,eventId,row.registration_id,row.version]);
  await activity('promoted',row.registration_id);
 }
 return waiting;
}

async function setPublicPage(ctx,{status,dailyLimit=null}){
 const {db,tenantId,eventId,actor,at,audit}=ctx;
 const {rows:[page]}=await db.query(`/*events:page*/ SELECT version FROM event_public_pages WHERE tenant_id=$1 AND event_id=$2`,[tenantId,eventId]);
 if(page){
  await write(db,`/*events:page-set*/ UPDATE event_public_pages SET status=$3,version=version+1,actor_identity_id=$4,updated_at=$5::timestamptz,
   daily_limit=coalesce($6,daily_limit) WHERE tenant_id=$1 AND event_id=$2`,[tenantId,eventId,status,actor,at,dailyLimit]);
 }else{
  const {rows:[{name,capacity}]}=await db.query(`/*events:page-name*/ SELECT name,capacity FROM event_sessions WHERE tenant_id=$1 AND event_id=$2`,[tenantId,eventId]);
  // Readable, and not guessable from the name alone. It never changes once printed on a poster.
  const words=name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g,'-').slice(0,60).replace(/^-+|-+$/g,'');
  // Room for every seat to be asked for twice in a day, so that a large launch is not stopped by it.
  await write(db,`/*events:page-create*/ INSERT INTO event_public_pages(tenant_id,event_id,public_slug,status,actor_identity_id,created_at,updated_at,daily_limit)
   VALUES ($1,$2,$3,$4,$5,$6::timestamptz,$6::timestamptz,$7)`,[tenantId,eventId,(words||'event')+'-'+randomBytes(6).toString('hex'),status,actor,at,
    dailyLimit??Math.min(Math.max(200,2*capacity),10000)]);
 }
 await audit('public_page_'+status,'event',eventId);
}

async function onlineRow(db,tenantId,eventId,onlineId){
 const {rows:[row]}=await db.query(`/*events:online-one*/ SELECT ticket_type_id,status,registration_id,session_id,dismissed FROM event_online_registrations
  WHERE tenant_id=$1 AND event_id=$2 AND online_id=$3 FOR UPDATE`,[tenantId,eventId,onlineId]);
 if(!row)missing();
 return row;
}

const linkedCancelled=async(db,tenantId,eventId,registrationId)=>(await db.query(`/*events:online-linked*/ SELECT status FROM event_registrations
  WHERE tenant_id=$1 AND event_id=$2 AND registration_id=$3`,[tenantId,eventId,registrationId])).rows[0]?.status==='cancelled';

// Staff say who the registrant is. The place they already hold becomes an ordinary registration.
async function addOnline(ctx,event,onlineId,{partyId}){
 const {db,tenantId,eventId,at,activity}=ctx;
 const row=await onlineRow(db,tenantId,eventId,onlineId);
 // Added before, to a record since cancelled: it may be linked to the right person.
 const relink=row.registration_id!==null&&await linkedCancelled(db,tenantId,eventId,row.registration_id);
 if(row.registration_id&&!relink||row.dismissed||row.status!=='confirmed')conflict('Only a confirmed public registration that is not yet added can be added.');
 await requireUnmerged(db,tenantId,partyId);
 await requireActivePerson(db,tenantId,partyId);
 const {rows:[seats]}=await db.query(`/*events:online-occupancy*/ SELECT bool_or(${inGroup('party_id',3)} AND status<>'cancelled') AS duplicate,
  coalesce(max(queue_number),0)+1 AS next_queue FROM event_registrations WHERE tenant_id=$1 AND event_id=$2`,[tenantId,eventId,partyId]);
 if(seats.duplicate)conflict('This person already has an active registration.');
 // The cancelled record gave its place up, so there may be none left to take again.
 if(relink){
  const {rows:[free]}=await db.query(`/*events:online-room*/ SELECT
    count(*) FILTER (WHERE status IN ('confirmed','checked_in'))+(SELECT total FROM public.wimblo_crm_event_online_seats($2,$3,NULL))<$4
    AND count(*) FILTER (WHERE status IN ('confirmed','checked_in') AND ticket_type_id=$3)+(SELECT ticket FROM public.wimblo_crm_event_online_seats($2,$3,NULL))
     <(SELECT capacity FROM event_ticket_types WHERE tenant_id=$1 AND event_id=$2 AND ticket_type_id=$3) AS room
    FROM event_registrations WHERE tenant_id=$1 AND event_id=$2`,[tenantId,eventId,row.ticket_type_id,event.capacity]);
  if(!free.room)conflict('No place is left for this registration.');
 }
 const registrationId=randomUUID();
 // Linked first, so that the same place is not counted twice. The link is checked when the transaction ends.
 await write(db,`/*events:online-link*/ UPDATE event_online_registrations SET registration_id=$4
  WHERE tenant_id=$1 AND event_id=$2 AND online_id=$3 AND registration_id IS NOT DISTINCT FROM $5`,[tenantId,eventId,onlineId,registrationId,row.registration_id]);
 await write(db,`/*events:online-register*/ INSERT INTO event_registrations
  (tenant_id,event_id,registration_id,ticket_type_id,party_id,status,version,queue_number,created_at)
  VALUES ($1,$2,$3,$4,$5,'confirmed',1,$6::bigint,$7::timestamptz)`,[tenantId,eventId,registrationId,row.ticket_type_id,partyId,seats.next_queue,at]);
 await activity('registered',registrationId);
 return {registrationId};
}

async function releaseOnline(ctx,event,onlineId){
 const {db,tenantId,eventId,audit}=ctx;
 const row=await onlineRow(db,tenantId,eventId,onlineId);
 // Added, and that attendee since cancelled: it only leaves the list. The link and the money stay on record.
 if(row.status==='confirmed'&&row.registration_id&&!row.dismissed&&await linkedCancelled(db,tenantId,eventId,row.registration_id)){
  await write(db,`/*events:online-dismiss*/ UPDATE event_online_registrations SET dismissed=true
   WHERE tenant_id=$1 AND event_id=$2 AND online_id=$3`,[tenantId,eventId,onlineId]);
  await audit('online_dismissed','event_online_registration',onlineId);
  return {promotedRegistrationId:null};
 }
 // A registration refunded in full is released to close the matter, also when it was added.
 if(row.status!=='review'&&(row.registration_id||!['held','confirmed','full'].includes(row.status)))conflict('This public registration cannot be released.');
 await write(db,`/*events:online-release*/ UPDATE event_online_registrations SET status='released'
  WHERE tenant_id=$1 AND event_id=$2 AND online_id=$3`,[tenantId,eventId,onlineId]);
 await audit('online_released','event_online_registration',onlineId);
 const [promoted]=event.status==='open'?await promote(ctx,event):[];
 return {promotedRegistrationId:promoted?.registration_id??null};
}

async function change(ctx,{action,registrationId,onlineId,body},result){
 const {db,tenantId,eventId,at,activity}=ctx;
 const {rows:[event]}=await db.query(`/*events:event*/ SELECT status,capacity,version FROM event_sessions
  WHERE tenant_id=$1 AND event_id=$2 FOR UPDATE`,[tenantId,eventId]);
 if(!event)missing();
 let registration;
 if(action==='cancel'||action==='check-in'){
  const {rows}=await db.query(`/*events:registration*/ SELECT ${personColumn('party_id','person_party_id')},status,version FROM event_registrations
   WHERE tenant_id=$1 AND event_id=$2 AND registration_id=$3 FOR UPDATE`,[tenantId,eventId,registrationId]);
  registration=rows[0];
  if(!registration)missing();
 }
 // People who registered on the public page are still added or released after closing, and cancelled: the way to
 // undo adding one under the wrong person.
 const online=async()=>action==='add-online'||action==='release-online'||action==='cancel'&&(await db.query(`/*events:cancel-online*/ SELECT online_id
   FROM event_online_registrations WHERE tenant_id=$1 AND event_id=$2 AND registration_id=$3`,[tenantId,eventId,registrationId])).rows.length>0;
 if(event.status!=='open'&&!await online())conflict('The event is closed.');
 if(action==='register'){
  Object.assign(result,await register(ctx,event,body));
  return;
 }
 if(action==='public-page')return setPublicPage(ctx,body);
 if(action==='add-online'){Object.assign(result,await addOnline(ctx,event,onlineId,body));return;}
 if(action==='release-online'){Object.assign(result,await releaseOnline(ctx,event,onlineId));return;}
 if(action==='close'){
  if(event.version!==body.expectedVersion)stale();
  await write(db,`/*events:close*/ UPDATE event_sessions SET status='closed',version=version+1
   WHERE tenant_id=$1 AND event_id=$2 AND version=$3 AND status='open'`,[tenantId,eventId,body.expectedVersion]);
  return activity('closed');
 }
 if(action==='check-in'&&registration.status==='checked_in'&&body.expectedVersion<=registration.version){
  result.alreadyCheckedIn=true;
  return;
 }
 if(registration.version!==body.expectedVersion)stale();
 const values=[tenantId,eventId,registrationId,body.expectedVersion,at];
 if(action==='check-in'){
  if(registration.status!=='confirmed')conflict('Only confirmed registrations can check in.');
  await requireActivePerson(db,tenantId,registration.person_party_id);
  await write(db,`/*events:check-in*/ UPDATE event_registrations SET status='checked_in',checked_in_at=$5::timestamptz,version=version+1
   WHERE tenant_id=$1 AND event_id=$2 AND registration_id=$3 AND version=$4 AND status='confirmed'`,values);
  return activity('checked_in',registrationId);
 }
 if(!['confirmed','waitlisted'].includes(registration.status))conflict('This registration cannot be cancelled.');
 await write(db,`/*events:cancel*/ UPDATE event_registrations SET status='cancelled',cancelled_at=$5::timestamptz,cancel_reason=$6,version=version+1
  WHERE tenant_id=$1 AND event_id=$2 AND registration_id=$3 AND version=$4 AND status IN ('confirmed','waitlisted')`,[...values,body.reason]);
 await activity('cancelled',registrationId);
 const [promoted]=event.status==='open'?await promote(ctx,event):[];
 result.promotedRegistrationId=promoted?.registration_id??null;
}

export function createEventsRepository({tenantPool,moduleService,auditService,clock=()=>new Date()}){
 async function run(auth,operation,work){
  const role=auth?.membership?.role,action=operation==='read'?'read':'write';
  if(!auth?.tenantId||!auth.identityId||auth.tenant?.status!=='active'||auth.membership?.status!=='active'||
     !['owner','admin','staff','viewer'].includes(role)||(role==='viewer'&&action==='write')||(['close','public-page'].includes(operation)&&role==='staff'))denied();
  const {tenantId,identityId}=auth;
  return tenantPool.withTransaction(tenantId,async db=>{
   // Coordinate with Core, membership changes and module transitions before
   // actor or domain row locks. All of these locks are transaction scoped.
   await db.query('SELECT public.wimblo_crm_write_gate()');
   for(const namespace of ['membership','module']){
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('wimblo:' || $2::text || ':' || $1::text,0))",[tenantId,namespace]);
   }
   await auditService.assertActor(db,tenantId,identityId,auth);
   const {rows:[access]}=await db.query(`/*events:access*/ SELECT public.wimblo_crm_customization_role($2::uuid) AS role
    FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key='events'
     AND (state='enabled' OR ($3='read' AND state IN ('suspended','retiring'))) FOR SHARE`,[tenantId,identityId,action]);
   if(access?.role!==role)denied();
   for(const code of ['core','events']){
    if(!(await moduleService.authorize({tenantId,code,action},db))?.allowed)denied();
   }
   return work(db,tenantId);
  });
 }

 async function mutate(input){
  const {auth,action,body,eventId=null,registrationId=null,onlineId=null}=input;
  if(!['create','register','cancel','check-in','close','public-page','add-online','release-online'].includes(action))persistenceFail(C.INVALID,'Unknown event action.');
  return run(auth,action,async(db,tenantId)=>{
   const actor=auth.identityId,requestId=body.requestId,hash=recordChecksum({action,eventId,registrationId,body,...(onlineId?{onlineId}:{})});
   // The tenant writer gate serializes the request lookup with publication.
   // Exact retries must also work if the event has since closed.
   const {rows:[prior]}=await db.query(`/*events:request*/ SELECT actor_identity_id,request_sha256,result
    FROM event_requests WHERE tenant_id=$1 AND request_id=$2`,[tenantId,requestId]);
   if(prior){
    if(prior.actor_identity_id!==actor||prior.request_sha256!==hash)conflict('The event request ID was already used.');
    return {...prior.result,replayed:true};
   }
   const id=action==='create'?randomUUID():eventId,at=new Date(clock()).toISOString();
   const result={requestId,eventId:id,registrationId,promotedRegistrationId:null,alreadyCheckedIn:false,replayed:false};
   async function activity(verb,target=null){
    const activityId=randomUUID();
    await write(db,`/*events:activity*/ INSERT INTO event_activities
     (tenant_id,event_id,activity_id,registration_id,action,actor_identity_id,at)
     VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz)`,[tenantId,id,activityId,target,verb,actor,at]);
    await auditService.recordInTransaction(db,{tenantId,actorIdentityId:actor,auditSession:auth,transactionKey:requestId,
     action:'events.'+verb,targetType:target?'event_registration':'event',targetId:target??id,details:{eventId:id,activityId}});
   }
   // For what changes no attendee, so it has no place in the event's activity list.
   const audit=(verb,targetType,targetId)=>auditService.recordInTransaction(db,{tenantId,actorIdentityId:actor,auditSession:auth,transactionKey:requestId,
    action:'events.'+verb,targetType,targetId,details:{eventId:id}});
   const ctx={db,tenantId,eventId:id,actor,at,activity,audit};
   if(action==='create')await create(ctx,body);
   else await change(ctx,input,result);
   await write(db,`/*events:remember*/ INSERT INTO event_requests
    (tenant_id,request_id,actor_identity_id,request_sha256,result,created_at) VALUES ($1,$2,$3,$4,$5::jsonb,$6::timestamptz)`,
   [tenantId,requestId,actor,hash,JSON.stringify(result),at]);
   return result;
  });
 }
 // What the payment provider has to be asked before a change is made. Read on their own, so that no call to the
 // provider happens inside a transaction.
 const paymentAccount=({auth,eventId})=>run(auth,'read',async(db,tenantId)=>(await db.query(`/*events:payment-account*/ SELECT a.provider_account_id FROM giving_accounts a
   WHERE a.tenant_id=$1 AND a.provider='stripe' AND EXISTS(SELECT 1 FROM event_ticket_types t WHERE t.tenant_id=$1 AND t.event_id=$2 AND t.price_minor>0)`,[tenantId,eventId])).rows[0]?.provider_account_id??null);
 const openPayment=({auth,eventId,onlineId})=>run(auth,'read',async(db,tenantId)=>{
  const {rows:[row]}=await db.query(`/*events:open-payment*/ SELECT session_id,provider_account_id,held_until<=transaction_timestamp() AS overdue FROM event_online_registrations
    WHERE tenant_id=$1 AND event_id=$2 AND online_id=$3 AND status='held' AND session_id IS NOT NULL`,[tenantId,eventId,onlineId]);
  return row?{onlineId,sessionId:row.session_id,account:row.provider_account_id,overdue:row.overdue===true}:null;
 });
 return Object.freeze({
  paymentAccount,openPayment,
  list:({auth})=>run(auth,'read',async(db,tenantId)=>({events:await summaries(db,tenantId,null)})),
  get:({auth,eventId})=>run(auth,'read',(db,tenantId)=>detail(db,tenantId,eventId,auth.membership.role)),
  paymentStatus:({auth,eventId})=>run(auth,'read',(db,tenantId)=>paymentStatus(db,tenantId,eventId)),
  mutate
 });
}
