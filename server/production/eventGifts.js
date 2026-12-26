// Existing gifts linked to an event. A link is a label on a gift: it never changes the gift, and it is never added to
// ticket charges or sponsorship money. Owners and admins link and unlink; staff read; Events and Fundraising must both be
// on. Migration 90's guard is the backstop for the rules here; this service checks them first so that the person gets a
// sentence.
import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail,recordChecksum} from '../persistence/contract.js';
import {refuse} from './fundraisingRules.js';
import {inGroup} from './partyGroup.js';
import {roleCheck} from './recentSignIn.js';

const denied=()=>persistenceFail(C.ISOLATION,'Current event gift access is required.');
const missing=()=>persistenceFail(C.NOT_FOUND,'The event or gift was not found.');
const conflict=message=>persistenceFail(C.CONFLICT,message);
const stale=()=>refuse('This gift changed. Refresh and check it before trying again.');

const id=z.string().uuid().transform(value=>value.toLowerCase());
const version=z.number().int().min(1).max(2147483646);
// The character rule of the table's reason check.
const reason=z.string().refine(value=>value.isWellFormed()).regex(/^[^\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]*$/u)
 .trim().refine(value=>[...value].length>=3&&[...value].length<=500);
const linking=z.object({requestId:id,giftId:id,giftVersion:version}).strict();
const unlinking=z.object({requestId:id,expectedVersion:version,reason}).strict();
const position=z.number().int().min(1).max(9999999),offsetNumber=z.number().int().min(0).max(999999999);
function parse(schema,input){
 const result=schema.safeParse(input);
 if(!result.success)persistenceFail(C.INVALID,'Check the gift details.');
 return result.data;
}

const counted="g.status='posted' AND g.gift_type NOT IN ('fee_payment','sponsorship')";
// The gifts whose latest link version names event $2.
const linkedHere=`(SELECT DISTINCT ON (l.gift_id) l.gift_id,l.version,l.linked,l.event_id FROM event_gift_links l
  WHERE l.tenant_id=$1 AND l.gift_id IN (SELECT e.gift_id FROM event_gift_links e WHERE e.tenant_id=$1 AND e.event_id=$2)
  ORDER BY l.gift_id,l.version DESC) x
 JOIN fundraising_gifts g ON g.tenant_id=$1 AND g.gift_id=x.gift_id`;

async function requireEvent({db,tenantId},eventId){
 const {rows:[event]}=await db.query('/*gifts:event*/ SELECT event_id FROM event_sessions WHERE tenant_id=$1 AND event_id=$2',[tenantId,eventId]);
 if(!event)missing();
}

export function createEventGiftService({tenantPool,moduleService,auditService}){
 async function access(auth,roles,action,work){
  const role=auth?.membership?.role;
  if(!auth?.identityId||!auth.tenantId||auth.tenant?.status!=='active'||auth.membership?.status!=='active'||!roles.includes(role))denied();
  const {tenantId,identityId:actor}=auth;
  return tenantPool.withTransaction(tenantId,async db=>{
   await db.query('SELECT public.wimblo_crm_write_gate()');
   for(const namespace of ['membership','module']){
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('wimblo:' || $2::text || ':' || $1::text,0))",[tenantId,namespace]);
   }
   await auditService.assertActor(db,tenantId,actor,auth);
   const {rows}=await db.query(`/*gifts:access*/ SELECT public.wimblo_crm_customization_role($2::uuid) AS role
    FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key IN ('events','fundraising') AND state='enabled' FOR SHARE`,
   [tenantId,actor]);
   if(rows.length!==2||rows[0].role!==role)denied();
   for(const code of ['core','events','fundraising']){
    if(!(await moduleService.authorize({tenantId,code,action},db))?.allowed)denied();
   }
   return work({db,tenantId,actor});
  });
 }

 function list({auth,eventId,page=1}){
  const event=parse(id,eventId),number=parse(position,page);
  return access(auth,['owner','admin','staff'],'read',async ctx=>{
   const {db,tenantId}=ctx;
   await requireEvent(ctx,event);
   const {rows:sums}=await db.query(`/*gifts:totals*/ SELECT g.currency,
     coalesce(sum(g.amount_cents) FILTER (WHERE g.gift_type<>'in_kind'),0) AS cash,
     coalesce(sum(g.amount_cents) FILTER (WHERE g.gift_type='in_kind'),0) AS in_kind,count(*) AS gifts
    FROM ${linkedHere} WHERE x.linked AND x.event_id=$2 AND ${counted} GROUP BY g.currency ORDER BY g.currency`,[tenantId,event]);
   const totals=sums.map(row=>({currency:row.currency,cashCents:Number(row.cash),inKindCents:Number(row.in_kind),count:Number(row.gifts)}));
   if(totals.some(item=>!Number.isSafeInteger(item.cashCents)||!Number.isSafeInteger(item.inKindCents))){
    persistenceFail(C.VERIFICATION,'The gift totals are too large to report exactly.');
   }
   const {rows}=await db.query(`/*gifts:list*/ SELECT g.gift_id,g.version,x.version AS link_version,g.gift_type,g.gift_date::text AS gift_date,
     g.amount_cents,g.currency,g.status,(${counted}) AS counted,p.party_id,p.display_name
    FROM ${linkedHere} JOIN parties p ON p.tenant_id=g.tenant_id AND p.party_id=(public.wimblo_crm_party_group(g.party_id))[1]
    WHERE x.linked AND x.event_id=$2 ORDER BY g.gift_date DESC,g.gift_id LIMIT 26 OFFSET $3`,[tenantId,event,(number-1)*25]);
   return {totals,gifts:rows.slice(0,25).map(row=>({giftId:row.gift_id,giftVersion:row.version,linkVersion:row.link_version,
    personPartyId:row.party_id,displayName:row.display_name,giftType:row.gift_type,giftDate:row.gift_date,
    amountCents:Number(row.amount_cents),currency:row.currency,status:row.status,counted:row.counted===true})),
    page:number,hasMore:rows.length>25};
  });
 }

 function eligible({auth,eventId,partyId,offset=0}){
  const event=parse(id,eventId),party=parse(id,partyId),skip=parse(offsetNumber,offset);
  return access(auth,['owner','admin'],'read',async ctx=>{
   const {db,tenantId}=ctx;
   await requireEvent(ctx,event);
   const {rows}=await db.query(`/*gifts:eligible*/ SELECT g.gift_id,g.version,g.gift_type,g.gift_date::text AS gift_date,g.amount_cents,g.currency
    FROM fundraising_gifts g WHERE g.tenant_id=$1 AND ${inGroup('g.party_id',2)} AND g.status='posted'
     AND g.gift_type NOT IN ('fee_payment','sponsorship') AND NOT public.wimblo_crm_event_gift_in_use(g.gift_id)
     AND NOT coalesce((SELECT l.linked FROM event_gift_links l WHERE l.tenant_id=g.tenant_id AND l.gift_id=g.gift_id
      ORDER BY l.version DESC LIMIT 1),false)
    ORDER BY g.gift_date DESC,g.gift_id LIMIT 51 OFFSET $3`,[tenantId,party,skip]);
   return {gifts:rows.slice(0,50).map(row=>({giftId:row.gift_id,version:row.version,giftType:row.gift_type,giftDate:row.gift_date,
    amountCents:Number(row.amount_cents),currency:row.currency})),nextOffset:rows.length>50?skip+50:null};
  });
 }

 // Replay first, then the gift and its latest link, then the rules. Every refusal happens before a write: a receipt the
 // database refuses at commit would read as an unknown outcome.
 function change(auth,linked,event,gift,body){
  return access(auth,['owner','admin'],'write',async ctx=>{
   const {db,tenantId,actor}=ctx,{requestId}=body;
   const hash=recordChecksum({action:linked?'event-gift-link':'event-gift-unlink',eventId:event,giftId:gift,body});
   const {rows:[prior]}=await db.query(`/*gifts:request*/ SELECT actor_identity_id,request_sha256,result
    FROM event_requests WHERE tenant_id=$1 AND request_id=$2`,[tenantId,requestId]);
   if(prior){
    if(prior.actor_identity_id!==actor||prior.request_sha256!==hash)conflict('The event request ID was already used.');
    return {...prior.result,replayed:true};
   }
   await requireEvent(ctx,event);
   const {rows:[found]}=await db.query(`/*gifts:gift*/ SELECT version,status,gift_type,
     public.wimblo_crm_event_gift_in_use(gift_id) AS in_use
    FROM fundraising_gifts WHERE tenant_id=$1 AND gift_id=$2 FOR SHARE`,[tenantId,gift]);
   if(!found)missing();
   const {rows:[latest]}=await db.query(`/*gifts:latest*/ SELECT version,linked,event_id FROM event_gift_links
    WHERE tenant_id=$1 AND gift_id=$2 ORDER BY version DESC LIMIT 1`,[tenantId,gift]);
   if(linked){
    if(latest?.linked)refuse('This gift is already linked to an event.');
    if(found.version!==body.giftVersion)stale();
    if(found.status!=='posted')refuse('Only a posted gift can be linked.');
    if(['fee_payment','sponsorship'].includes(found.gift_type)||found.in_use)refuse('Fee payments and sponsorships cannot be linked here.');
   }else if(!latest?.linked||latest.event_id!==event||latest.version!==body.expectedVersion)stale();
   // The database requires the transaction's own time, and the receipt the same value.
   const {rows:[now]}=await db.query("/*gifts:now*/ SELECT date_trunc('milliseconds',transaction_timestamp()) AS at");
   const at=new Date(now.at).toISOString(),next=(latest?.version??0)+1;
   const added=await db.query(`/*gifts:add*/ INSERT INTO event_gift_links
    (tenant_id,gift_id,version,linked,event_id,reason,actor_identity_id,request_id,at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz)`,[tenantId,gift,next,linked,event,body.reason??null,actor,requestId,at]);
   if(added.rowCount!==1)conflict('The gift link was not saved.');
   await auditService.recordInTransaction(db,{tenantId,actorIdentityId:actor,auditSession:auth,transactionKey:requestId,
    action:linked?'events.gift_linked':'events.gift_unlinked',targetType:'fundraising_gift',targetId:gift,
    details:{eventId:event,giftId:gift,version:next}});
   const result={requestId,eventId:event,giftId:gift,version:next,linked,replayed:false};
   await db.query(`/*gifts:remember*/ INSERT INTO event_requests
    (tenant_id,request_id,actor_identity_id,request_sha256,result,created_at) VALUES ($1,$2,$3,$4,$5::jsonb,$6::timestamptz)`,
   [tenantId,requestId,actor,hash,JSON.stringify(result),at]);
   return result;
  });
 }

 return Object.freeze({
  list,eligible,
  link({auth,eventId,body}){
   const input=parse(linking,body);
   return change(auth,true,parse(id,eventId),input.giftId,input);
  },
  unlink({auth,eventId,giftId,body}){
   return change(auth,false,parse(id,eventId),parse(id,giftId),parse(unlinking,body));
  }
 });
}

const empty=z.object({}).strict();
const digits=pattern=>z.string().regex(pattern).transform(Number);
const pageQuery=z.object({page:digits(/^[1-9]\d{0,6}$/).optional()}).strict();
const eligibleQuery=z.object({partyId:id,offset:digits(/^(0|[1-9]\d{0,8})$/).optional()}).strict();

export function installEventGiftRoutes(app,{service,requireTenantSession,requireCsrf,requireRecentAuthentication}){
 const allow=(...roles)=>roleCheck((req,res,next)=>{
  if(!roles.includes(req.productionSession?.membership?.role))persistenceFail(C.ISOLATION,'Event gifts are unavailable.');
  next();
 });
 const admin=allow('owner','admin'),staff=allow('owner','admin','staff');
 const base='/api/events/:eventId/gifts';
 const context=req=>({auth:req.productionSession,eventId:req.params.eventId});
 app.get(base,requireTenantSession,staff,async(req,res)=>{
  res.json(await service.list({...context(req),...parse(pageQuery,req.query)}));
 });
 app.get(base+'/eligible',requireTenantSession,admin,async(req,res)=>{
  res.json(await service.eligible({...context(req),...parse(eligibleQuery,req.query)}));
 });
 app.post(base,requireTenantSession,requireCsrf,requireRecentAuthentication,admin,async(req,res)=>{
  parse(empty,req.query);
  res.json(await service.link({...context(req),body:req.body}));
 });
 app.post(base+'/:giftId/unlink',requireTenantSession,requireCsrf,requireRecentAuthentication,admin,async(req,res)=>{
  parse(empty,req.query);
  res.json(await service.unlink({...context(req),giftId:req.params.giftId,body:req.body}));
 });
}
