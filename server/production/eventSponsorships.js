import {randomUUID} from 'node:crypto';
import {PERSISTENCE_CODES as C,persistenceFail,recordChecksum} from '../persistence/contract.js';
import {isSalesCurrency} from '../../shared/salesMoney.js';
import {inGroup,recordedColumns,recordedFields,requireUnmerged} from './partyGroup.js';

const denied=()=>persistenceFail(C.ISOLATION,'Current sponsorship access is required.');
const missing=()=>persistenceFail(C.NOT_FOUND,'The event, sponsorship, organization or gift was not found.');
const conflict=message=>persistenceFail(C.CONFLICT,message);
const stale=()=>conflict('The sponsorship or gift changed. Reload and review it.');
const invalidLedger=()=>persistenceFail(C.VERIFICATION,'The sponsorship history could not be reconciled.');
const available=item=>item.balanceCents-item.reservedCents;

async function insert(db,sql,args){
 const result=await db.query(sql,args);
 if(result.rowCount!==1)stale();
}

const activeOrganization=`p.party_type='organization' AND p.status='active' AND p.import_retired_at IS NULL
  AND EXISTS (SELECT 1 FROM organizations org WHERE org.tenant_id=p.tenant_id AND org.party_id=p.party_id)`;

async function requireOrganization({db,tenantId},partyId){
 const {rows:[party]}=await db.query(`/*sponsor:organization*/ SELECT (
  ${activeOrganization}
 ) AS active FROM parties p WHERE p.tenant_id=$1 AND p.party_id=$2 FOR SHARE OF p`,[tenantId,partyId]);
 if(!party)missing();
 if(!party.active)conflict('Select an active organization.');
}

// Derive the current checklist and every attachment from immutable actions.
// The original date and amount survive release. Only an active attachment to
// a currently posted gift can reduce capacity or contribute to receipts.
async function agreements({db,tenantId,eventId,currency,at},sponsorshipId=null){
 const scope=[tenantId,eventId,sponsorshipId];
 const {rows}=await db.query(`/*sponsor:agreements*/ SELECT s.sponsorship_id,s.party_id,p.display_name,s.title,s.currency,s.amount_cents,s.benefits,
  (${activeOrganization}) AS organization_active,${recordedColumns('s')}
  FROM event_sponsorships s JOIN parties p ON p.tenant_id=s.tenant_id AND p.party_id=(public.wimblo_crm_party_group(s.party_id))[1]
  WHERE s.tenant_id=$1 AND s.event_id=$2 AND ($3::uuid IS NULL OR s.sponsorship_id=$3)
  ORDER BY s.at DESC,s.sponsorship_id`,scope);
 if(sponsorshipId&&!rows.length)missing();
 if(!rows.length)return [];
 const items=new Map(),active=new Map();
 for(const row of rows){
  if(row.currency!==currency)invalidLedger();
  const amountCents=Number(row.amount_cents);
  items.set(row.sponsorship_id,{sponsorshipId:row.sponsorship_id,partyId:row.party_id,displayName:row.display_name,organizationActive:row.organization_active===true,
   title:row.title,amountCents,version:1,receivedCents:0,reservedCents:0,balanceCents:amountCents,
   benefits:row.benefits.map(name=>({name,completed:false})),links:[],...recordedFields(row)});
  active.set(row.sponsorship_id,new Map());
 }
 const {rows:history}=await db.query(`/*sponsor:history*/ SELECT a.sponsorship_id,a.version,a.action,a.benefit_index,a.completed,
  a.gift_id,a.amount_cents,a.gift_date::text AS gift_date,g.status AS gift_status,g.version AS current_gift_version
  FROM event_sponsorship_actions a LEFT JOIN fundraising_gifts g ON g.tenant_id=a.tenant_id AND g.gift_id=a.gift_id
  WHERE a.tenant_id=$1 AND a.event_id=$2 AND ($3::uuid IS NULL OR a.sponsorship_id=$3)
  ORDER BY a.sponsorship_id,a.version`,scope);
 for(const row of history){
  const item=items.get(row.sponsorship_id),links=active.get(row.sponsorship_id);
  if(!item||item.version+1!==row.version)invalidLedger();
  item.version=row.version;
  if(row.action==='benefit'){
   if(!item.benefits[row.benefit_index])invalidLedger();
   item.benefits[row.benefit_index].completed=row.completed;
  }else if(row.action==='link'){
   if(links.has(row.gift_id)||!row.current_gift_version||!row.gift_status)invalidLedger();
   const link={giftId:row.gift_id,amountCents:Number(row.amount_cents),giftDate:row.gift_date,
    giftVersion:row.current_gift_version,status:row.gift_status,linked:true};
   item.links.push(link);
   links.set(row.gift_id,link);
  }else if(row.action==='unlink'){
   const link=links.get(row.gift_id);
   if(!link)invalidLedger();
   link.linked=false;
   links.delete(row.gift_id);
  }else invalidLedger();
 }
 const today=at.slice(0,10);
 for(const item of items.values()){
  for(const link of active.get(item.sponsorshipId).values()){
   if(link.status!=='posted')continue;
   if(link.giftDate>today)item.reservedCents+=link.amountCents;
   else item.receivedCents+=link.amountCents;
  }
  item.balanceCents=item.amountCents-item.receivedCents;
  if(!Number.isSafeInteger(available(item))||available(item)<0)invalidLedger();
 }
 return [...items.values()];
}

const linkable=`${inGroup('g.party_id',2)} AND g.currency=$3 AND g.status='posted' AND g.gift_type='sponsorship'
 AND g.gift_kind='one_time' AND g.pledge_id IS NULL AND g.amount_cents<=$4::bigint
 AND NOT EXISTS (SELECT 1 FROM grant_gift_links l WHERE l.tenant_id=g.tenant_id AND l.gift_id=g.gift_id AND l.unlinked_at IS NULL)
 AND NOT public.wimblo_crm_event_gift_in_use(g.gift_id)`;

async function snapshot(ctx,item,action,body){
 const {db,tenantId,currency}=ctx;
 const {giftId,giftVersion}=body;
 const remaining=available(item);
 const {rows:[gift]}=await db.query(`/*sponsor:gift*/ SELECT g.version,g.amount_cents,g.gift_date::text AS gift_date,
  (${linkable}) AS eligible FROM fundraising_gifts g WHERE g.tenant_id=$1 AND g.gift_id=$5 FOR UPDATE OF g`,
 [tenantId,item.partyId,currency,remaining,giftId]);
 if(!gift)missing();
 if(gift.version!==giftVersion)stale();
 const linked=item.links.find(entry=>entry.giftId===giftId&&entry.linked);
 if(action==='unlink'){
  if(!linked)stale();
  return linked;
 }
 if(linked||!gift.eligible||Number(gift.amount_cents)>remaining)conflict('The gift is unavailable or exceeds the remaining commitment.');
 return {giftId,giftVersion,amountCents:Number(gift.amount_cents),giftDate:gift.gift_date};
}

async function create(ctx,id,body){
 const {db,tenantId,eventId,event,currency,actor,at}=ctx;
 if(event.status!=='open')conflict('A sponsorship can only be added to an open event.');
 if(body.currency!==currency)conflict('The sponsorship must use the configured fundraising currency.');
 await requireUnmerged(db,tenantId,body.partyId);
 await requireOrganization(ctx,body.partyId);
 const {rows:[duplicate]}=await db.query(`/*sponsor:duplicate*/ SELECT 1 FROM event_sponsorships
  WHERE tenant_id=$1 AND event_id=$2 AND ${inGroup('party_id',3)} AND lower(btrim(title))=lower(btrim($4)) LIMIT 1`,
 [tenantId,eventId,body.partyId,body.title]);
 if(duplicate)conflict('This organization already has a sponsorship with that title for the event.');
 await insert(db,`/*sponsor:create*/ INSERT INTO event_sponsorships
  (tenant_id,event_id,sponsorship_id,party_id,title,amount_cents,currency,benefits,actor_identity_id,request_id,at)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11::timestamptz)`,
 [tenantId,eventId,id,body.partyId,body.title,body.amountCents,currency,JSON.stringify(body.benefits),actor,body.requestId,at]);
 return 1;
}

async function append(ctx,id,action,body){
 const {db,tenantId,eventId,actor,at}=ctx;
 const [item]=await agreements(ctx,id);
 if(item.version!==body.expectedVersion)stale();
 // Preserve the ability to correct an old link after a refund or retirement.
 if(action!=='unlink')await requireOrganization(ctx,item.personPartyId??item.partyId);
 const version=item.version+1;
 let gift=null;
 if(action==='benefit'){
  const benefit=item.benefits[body.index];
  if(!benefit||benefit.completed===body.completed)stale();
 }else gift=await snapshot(ctx,item,action,body);
 await insert(db,`/*sponsor:action*/ INSERT INTO event_sponsorship_actions
  (tenant_id,event_id,sponsorship_id,version,action,benefit_index,completed,gift_id,gift_version,amount_cents,gift_date,reason,actor_identity_id,request_id,at)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::date,$12,$13,$14,$15::timestamptz)`,
 [tenantId,eventId,id,version,action,body.index??null,body.completed??null,gift?.giftId??null,gift?.giftVersion??null,
  gift?.amountCents??null,gift?.giftDate??null,body.reason??null,actor,body.requestId,at]);
 return version;
}

export function createEventSponsorshipService({tenantPool,moduleService,auditService,clock=()=>new Date()}){
 async function access(auth,eventId,action,run){
  const role=auth?.membership?.role,write=!['list','eligible'].includes(action);
  if(!auth?.identityId||!auth.tenantId||auth.tenant?.status!=='active'||auth.membership?.status!=='active'||
     !['owner','admin','staff'].includes(role)||(role==='staff'&&!['list','benefit'].includes(action)))denied();
  const {tenantId,identityId:actor}=auth;
  return tenantPool.withTransaction(tenantId,async db=>{
   // All event and gift mutations use the same tenant writer gate. Hold it
   // through the receipt insert, including competing links across events.
   await db.query('SELECT public.wimblo_crm_write_gate()');
   for(const namespace of ['membership','module']){
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('wimblo:' || $2::text || ':' || $1::text,0))",[tenantId,namespace]);
   }
   await auditService.assertActor(db,tenantId,actor,auth);
   const {rows:[current]}=await db.query(`/*sponsor:actor*/ SELECT public.wimblo_crm_customization_role($2::uuid) AS role
    FROM wimblo_platform.tenant_modules e JOIN wimblo_platform.tenant_modules f ON f.tenant_id=e.tenant_id
    WHERE e.tenant_id=$1 AND e.module_key='events' AND f.module_key='fundraising' AND e.state='enabled' AND f.state='enabled' FOR SHARE OF e,f`,
   [tenantId,actor]);
   if(current?.role!==role)denied();
   for(const code of ['core','events','fundraising']){
    if(!(await moduleService.authorize({tenantId,code,action:'write'},db))?.allowed)denied();
   }
   const {rows:[event]}=await db.query(`/*sponsor:event*/ SELECT status FROM event_sessions
    WHERE tenant_id=$1 AND event_id=$2 ${write?'FOR UPDATE':'FOR SHARE'}`,[tenantId,eventId]);
   if(!event)missing();
   const {rows:[settings]}=await db.query('/*sponsor:settings*/ SELECT base_currency FROM fundraising_settings WHERE tenant_id=$1 FOR SHARE',[tenantId]);
   const currency=isSalesCurrency(settings?.base_currency)?settings.base_currency:null;
   if(!currency&&action!=='list')conflict('Configure a two-decimal fundraising currency before using sponsorships.');
   return run({db,tenantId,eventId,event,currency,actor,at:new Date(clock()).toISOString()});
  });
 }

 function list({auth,eventId}){
  return access(auth,eventId,'list',async ctx=>({currency:ctx.currency,sponsorships:ctx.currency?await agreements(ctx):[]}));
 }

 function eligible({auth,eventId,sponsorshipId,offset=0}){
  return access(auth,eventId,'eligible',async ctx=>{
   const [item]=await agreements(ctx,sponsorshipId);
   await requireOrganization(ctx,item.personPartyId??item.partyId);
   const {rows}=await ctx.db.query(`/*sponsor:eligible*/ SELECT g.gift_id,g.amount_cents,g.gift_date::text AS gift_date,g.version
    FROM fundraising_gifts g WHERE g.tenant_id=$1 AND ${linkable}
    ORDER BY g.gift_date DESC,g.gift_id LIMIT 51 OFFSET $5`,[ctx.tenantId,item.partyId,ctx.currency,available(item),offset]);
   return {gifts:rows.slice(0,50).map(r=>({giftId:r.gift_id,amountCents:Number(r.amount_cents),giftDate:r.gift_date,version:r.version})),
    nextOffset:rows.length>50?offset+50:null};
  });
 }

 function mutate({auth,eventId,sponsorshipId=null,action,body}){
  if(!['create','benefit','link','unlink'].includes(action))persistenceFail(C.INVALID,'Unknown sponsorship action.');
  return access(auth,eventId,action,async ctx=>{
   const {db,tenantId,actor,at}=ctx,{requestId}=body;
   const hash=recordChecksum({action:'event-sponsorship-'+action,eventId,sponsorshipId,body});
   const {rows:[prior]}=await db.query(`/*sponsor:request*/ SELECT actor_identity_id,request_sha256,result
    FROM event_requests WHERE tenant_id=$1 AND request_id=$2`,[tenantId,requestId]);
   if(prior){
    if(prior.actor_identity_id!==actor||prior.request_sha256!==hash)conflict('The event request ID was already used.');
    return {...prior.result,replayed:true};
   }
   const id=action==='create'?randomUUID():sponsorshipId;
   const version=action==='create'?await create(ctx,id,body):await append(ctx,id,action,body);
   await auditService.recordInTransaction(db,{tenantId,actorIdentityId:actor,auditSession:auth,transactionKey:requestId,
    action:'events.sponsorship_'+(action==='create'?'created':action),targetType:'event_sponsorship',targetId:id,details:{eventId,version}});
   const result={requestId,sponsorshipId:id,version,replayed:false};
   await insert(db,`/*sponsor:remember*/ INSERT INTO event_requests
    (tenant_id,request_id,actor_identity_id,request_sha256,result,created_at) VALUES ($1,$2,$3,$4,$5::jsonb,$6::timestamptz)`,
   [tenantId,requestId,actor,hash,JSON.stringify(result),at]);
   return result;
  });
 }

 return Object.freeze({list,eligible,mutate});
}
