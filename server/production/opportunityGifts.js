// Major gifts, asked against given. A posted gift or a pledge from the same donor is linked to one opportunity. A link
// never changes the gift, the pledge or the opportunity. Owners and admins link and unlink; staff read; Sales and
// Fundraising must both be on. Migration 106's guard is the backstop; this service checks first so that the person gets a
// sentence.
//
// The money, all in hundredths and in the opportunity's own currency:
//  received = posted money gifts linked here, plus posted money payments on pledges linked here that are not themselves
//             linked anywhere. A voided or refunded gift counts nothing, a part refund counts what is left, and fee
//             payments and in-kind gifts are not money toward an ask. No gift is in both halves.
//  pledged  = still to come: each linked pledge less all its payments, never below nothing. A cancelled pledge has
//             nothing to come. So received and pledged never overlap.
import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail,recordChecksum} from '../persistence/contract.js';
import {refuse} from './fundraisingRules.js';
import {inGroup} from './partyGroup.js';
import {isSalesCurrency} from '../../shared/salesMoney.js';
import {roleCheck} from './recentSignIn.js';

const denied=()=>persistenceFail(C.ISOLATION,'Current opportunity gift access is required.');
const missing=()=>persistenceFail(C.NOT_FOUND,'The opportunity, gift or pledge was not found.');
const conflict=message=>persistenceFail(C.CONFLICT,message);
const stale=()=>refuse('This record changed. Refresh and check it before trying again.');

const id=z.string().uuid().transform(value=>value.toLowerCase());
const version=z.number().int().min(1).max(2147483646);
// The character rule of the table's reason check.
const reason=z.string().refine(value=>value.isWellFormed()).regex(/^[^\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]*$/u)
 .trim().refine(value=>[...value].length>=3&&[...value].length<=500);
const linking=z.object({requestId:id,kind:z.enum(['gift','pledge']),recordId:id,recordVersion:version}).strict();
const unlinking=z.object({requestId:id,expectedVersion:version,reason}).strict();
const offsetNumber=z.number().int().min(0).max(999999999);
function parse(schema,input){
 const result=schema.safeParse(input);
 if(!result.success)persistenceFail(C.INVALID,'Check the gift details.');
 return result.data;
}
function cents(value){
 const number=Number(value);
 if(!Number.isSafeInteger(number))persistenceFail(C.VERIFICATION,'The amounts are too large to report exactly.');
 return number;
}

// An opportunity in an ordinary currency stores no scale. null means the amount's unit was never confirmed.
const unit=asked=>isSalesCurrency(asked.currency,asked.currency_scale)?asked.currency_scale??2:null;

const money=alias=>`${alias}.status='posted' AND ${alias}.gift_type NOT IN ('fee_payment','in_kind')`;
// $3 is the opportunity's currency and $4 its donor. A gift or pledge corrected to someone else stops counting.
const same=alias=>`${alias}.currency=$3 AND public.wimblo_crm_same_person(${alias}.party_id,$4::uuid)`;
// Whether a record's latest link version still links it.
const isLinked=record=>`coalesce((SELECT k.linked FROM opportunity_gift_links k WHERE k.tenant_id=$1 AND k.record_id=${record}
 ORDER BY k.version DESC LIMIT 1),false)`;
// The records whose latest link version names opportunity $2.
const linkedHere=`(SELECT * FROM (SELECT DISTINCT ON (l.record_id) l.record_id,l.version,l.linked,l.opportunity_id,l.gift_id,l.pledge_id
  FROM opportunity_gift_links l WHERE l.tenant_id=$1
   AND l.record_id IN (SELECT e.record_id FROM opportunity_gift_links e WHERE e.tenant_id=$1 AND e.opportunity_id=$2)
  ORDER BY l.record_id,l.version DESC) latest WHERE latest.linked AND latest.opportunity_id=$2) x`;

async function requireOpportunity({db,tenantId},opportunityId){
 const {rows:[found]}=await db.query(`/*asks:opportunity*/ SELECT party_id,amount_cents,currency,currency_scale
  FROM opportunities WHERE tenant_id=$1 AND opportunity_id=$2`,[tenantId,opportunityId]);
 if(!found)missing();
 return found;
}

export function createOpportunityGiftService({tenantPool,moduleService,auditService}){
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
   const {rows}=await db.query(`/*asks:access*/ SELECT public.wimblo_crm_customization_role($2::uuid) AS role
    FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key IN ('sales','fundraising') AND state='enabled' FOR SHARE`,
   [tenantId,actor]);
   if(rows.length!==2||rows[0].role!==role)denied();
   for(const code of ['core','sales','fundraising']){
    if(!(await moduleService.authorize({tenantId,code,action},db))?.allowed)denied();
   }
   return work({db,tenantId,actor});
  });
 }

 function list({auth,opportunityId}){
  const opportunity=parse(id,opportunityId);
  return access(auth,['owner','admin','staff'],'read',async ctx=>{
   const {db,tenantId}=ctx;
   const asked=await requireOpportunity(ctx,opportunity),params=[tenantId,opportunity,asked.currency,asked.party_id];
   const {rows:gifts}=await db.query(`/*asks:gifts*/ SELECT g.gift_id,x.version AS link_version,g.gift_type,g.gift_date::text AS gift_date,
     g.amount_cents,g.currency,g.status,(${money('g')} AND ${same('g')}) AS counted
    FROM ${linkedHere} JOIN fundraising_gifts g ON g.tenant_id=$1 AND g.gift_id=x.gift_id ORDER BY g.gift_date DESC,g.gift_id`,params);
   const {rows:pledges}=await db.query(`/*asks:pledges*/ SELECT p.pledge_id,x.version AS link_version,p.name,p.amount_cents,p.currency,p.status,
     (${same('p')}) AS counted,
     (SELECT coalesce(sum(g.amount_cents),0) FROM fundraising_gifts g
       WHERE g.tenant_id=$1 AND g.pledge_id=p.pledge_id AND ${money('g')}) AS paid,
     (SELECT coalesce(sum(g.amount_cents),0) FROM fundraising_gifts g
       WHERE g.tenant_id=$1 AND g.pledge_id=p.pledge_id AND ${money('g')} AND ${same('g')} AND NOT ${isLinked('g.gift_id')}) AS received,
     (SELECT coalesce(sum(g.amount_cents),0) FROM fundraising_gifts g
       WHERE g.tenant_id=$1 AND g.pledge_id=p.pledge_id AND ${money('g')} AND ${same('g')} AND ${isLinked('g.gift_id')}
        AND (SELECT k.opportunity_id FROM opportunity_gift_links k WHERE k.tenant_id=$1 AND k.record_id=g.gift_id
         ORDER BY k.version DESC LIMIT 1)<>$2) AS elsewhere
    FROM ${linkedHere} JOIN fundraising_pledges p ON p.tenant_id=$1 AND p.pledge_id=x.pledge_id ORDER BY p.start_date DESC,p.pledge_id`,params);
   const shownGifts=gifts.map(row=>({recordId:row.gift_id,linkVersion:row.link_version,giftType:row.gift_type,giftDate:row.gift_date,
    amountCents:cents(row.amount_cents),currency:row.currency,status:row.status,counted:row.counted===true}));
   const shownPledges=pledges.map(row=>{
    const counted=row.counted===true,amount=cents(row.amount_cents);
    return {recordId:row.pledge_id,linkVersion:row.link_version,name:row.name,amountCents:amount,currency:row.currency,status:row.status,counted,
     receivedCents:counted?cents(row.received):0,elsewhereCents:counted?cents(row.elsewhere):0,
     toComeCents:counted&&row.status!=='cancelled'?Math.max(0,amount-cents(row.paid)):0};
   });
   return {currency:asked.currency,currencyScale:unit(asked),linkable:unit(asked)===2,askedCents:cents(asked.amount_cents),
    receivedCents:cents(shownGifts.reduce((sum,gift)=>sum+(gift.counted?gift.amountCents:0),0)+shownPledges.reduce((sum,pledge)=>sum+pledge.receivedCents,0)),
    pledgedCents:cents(shownPledges.reduce((sum,pledge)=>sum+pledge.toComeCents,0)),
    gifts:shownGifts,pledges:shownPledges};
  });
 }

 function eligible({auth,opportunityId,offset=0}){
  const opportunity=parse(id,opportunityId),skip=parse(offsetNumber,offset);
  return access(auth,['owner','admin'],'read',async ctx=>{
   const {db,tenantId}=ctx;
   const asked=await requireOpportunity(ctx,opportunity);
   if(unit(asked)!==2)return {gifts:[],pledges:[],nextOffset:null};
   const params=[tenantId,asked.party_id,asked.currency,skip];
   const {rows:gifts}=await db.query(`/*asks:eligible-gifts*/ SELECT g.gift_id,g.version,g.gift_type,g.gift_date::text AS gift_date,g.amount_cents,g.currency
    FROM fundraising_gifts g WHERE g.tenant_id=$1 AND ${inGroup('g.party_id',2)} AND g.currency=$3 AND ${money('g')}
     AND NOT ${isLinked('g.gift_id')} AND NOT ${isLinked('g.pledge_id')}
    ORDER BY g.gift_date DESC,g.gift_id LIMIT 51 OFFSET $4`,params);
   const {rows:pledges}=await db.query(`/*asks:eligible-pledges*/ SELECT p.pledge_id,p.version,p.name,p.amount_cents,p.currency,p.status,
     p.start_date::text AS start_date
    FROM fundraising_pledges p WHERE p.tenant_id=$1 AND ${inGroup('p.party_id',2)} AND p.currency=$3 AND NOT ${isLinked('p.pledge_id')}
    ORDER BY p.start_date DESC,p.pledge_id LIMIT 51 OFFSET $4`,params);
   return {
    gifts:gifts.slice(0,50).map(row=>({giftId:row.gift_id,version:row.version,giftType:row.gift_type,giftDate:row.gift_date,
     amountCents:cents(row.amount_cents),currency:row.currency})),
    pledges:pledges.slice(0,50).map(row=>({pledgeId:row.pledge_id,version:row.version,name:row.name,amountCents:cents(row.amount_cents),
     currency:row.currency,status:row.status,startDate:row.start_date})),
    nextOffset:gifts.length>50||pledges.length>50?skip+50:null};
  });
 }

 async function checkLink({db,tenantId},asked,body){
  const {recordId,recordVersion,kind}=body;
  const {rows:[found]}=await db.query(kind==='gift'
   ?`/*asks:gift*/ SELECT version,currency,status,gift_type,public.wimblo_crm_same_person(party_id,$3::uuid) AS same_donor,
      (SELECT k.linked FROM opportunity_gift_links k WHERE k.tenant_id=$1 AND k.record_id=fundraising_gifts.pledge_id
        ORDER BY k.version DESC LIMIT 1) AS covered
     FROM fundraising_gifts WHERE tenant_id=$1 AND gift_id=$2 FOR SHARE`
   :`/*asks:pledge*/ SELECT version,currency,public.wimblo_crm_same_person(party_id,$3::uuid) AS same_donor
     FROM fundraising_pledges WHERE tenant_id=$1 AND pledge_id=$2 FOR SHARE`,[tenantId,recordId,asked.party_id]);
  if(!found)missing();
  if(found.version!==recordVersion)stale();
  if(kind==='gift'){
   if(found.status!=='posted')refuse('Only a posted gift can be linked.');
   if(['fee_payment','in_kind'].includes(found.gift_type))refuse('Fee payments and in-kind gifts are not money toward an ask.');
  }
  if(found.same_donor!==true)refuse('This belongs to a different donor.');
  if(unit(asked)!==2)refuse(`Gifts and pledges cannot be linked to an opportunity in ${asked.currency} yet.`);
  if(found.currency!==asked.currency)refuse('The currency does not match this opportunity.');
  if(found.covered===true)refuse('This gift pays a linked pledge, so it is already counted there.');
 }

 // Replay first, then the record and its latest link, then the rules. Every refusal happens before a write.
 function change(auth,linked,opportunity,recordId,body){
  return access(auth,['owner','admin'],'write',async ctx=>{
   const {db,tenantId,actor}=ctx,{requestId}=body;
   const hash=recordChecksum({action:linked?'opportunity-gift-link':'opportunity-gift-unlink',opportunityId:opportunity,recordId,body});
   const {rows:[prior]}=await db.query(`/*asks:request*/ SELECT actor_identity_id,request_sha256,version,linked,gift_id
    FROM opportunity_gift_links WHERE tenant_id=$1 AND request_id=$2`,[tenantId,requestId]);
   const result=(kind,number,replayed)=>({requestId,opportunityId:opportunity,kind,recordId,version:number,linked,replayed});
   if(prior){
    if(prior.actor_identity_id!==actor||prior.request_sha256!==hash)conflict('The request ID was already used.');
    return result(prior.gift_id?'gift':'pledge',prior.version,true);
   }
   const asked=await requireOpportunity(ctx,opportunity);
   const {rows:[latest]}=await db.query(`/*asks:latest*/ SELECT version,linked,opportunity_id,gift_id FROM opportunity_gift_links
    WHERE tenant_id=$1 AND record_id=$2 ORDER BY version DESC LIMIT 1`,[tenantId,recordId]);
   let kind=body.kind;
   if(linked){
    if(latest?.linked)refuse('This is already linked to an opportunity.');
    await checkLink(ctx,asked,body);
   }else{
    if(!latest?.linked||latest.opportunity_id!==opportunity||latest.version!==body.expectedVersion)stale();
    kind=latest.gift_id?'gift':'pledge';
   }
   const next=(latest?.version??0)+1;
   // The database requires the transaction's own time.
   const added=await db.query(`/*asks:add*/ INSERT INTO opportunity_gift_links
    (tenant_id,record_id,version,linked,opportunity_id,gift_id,pledge_id,reason,actor_identity_id,request_id,request_sha256,at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,date_trunc('milliseconds',transaction_timestamp()))`,
   [tenantId,recordId,next,linked,opportunity,kind==='gift'?recordId:null,kind==='pledge'?recordId:null,body.reason??null,actor,requestId,hash]);
   if(added.rowCount!==1)conflict('The gift link was not saved.');
   await auditService.recordInTransaction(db,{tenantId,actorIdentityId:actor,auditSession:auth,transactionKey:requestId,
    action:linked?'sales.gift_linked':'sales.gift_unlinked',targetType:'opportunity',targetId:opportunity,
    details:{opportunityId:opportunity,kind,recordId,version:next}});
   return result(kind,next,false);
  });
 }

 return Object.freeze({
  list,eligible,
  link({auth,opportunityId,body}){
   const input=parse(linking,body);
   return change(auth,true,parse(id,opportunityId),input.recordId,input);
  },
  unlink({auth,opportunityId,recordId,body}){
   return change(auth,false,parse(id,opportunityId),parse(id,recordId),parse(unlinking,body));
  }
 });
}

const empty=z.object({}).strict();
const eligibleQuery=z.object({offset:z.string().regex(/^(0|[1-9]\d{0,8})$/).transform(Number).optional()}).strict();

export function installOpportunityGiftRoutes(app,{service,requireTenantSession,requireCsrf,requireRecentAuthentication}){
 const allow=(...roles)=>roleCheck((req,res,next)=>{
  if(!roles.includes(req.productionSession?.membership?.role))persistenceFail(C.ISOLATION,'Opportunity gifts are unavailable.');
  next();
 });
 const admin=allow('owner','admin'),staff=allow('owner','admin','staff');
 const base='/api/crm/opportunities/:opportunityId/gifts';
 const context=req=>({auth:req.productionSession,opportunityId:req.params.opportunityId});
 app.get(base,requireTenantSession,staff,async(req,res)=>{
  parse(empty,req.query);
  res.set('Cache-Control','no-store').json(await service.list(context(req)));
 });
 app.get(base+'/eligible',requireTenantSession,admin,async(req,res)=>{
  res.set('Cache-Control','no-store').json(await service.eligible({...context(req),...parse(eligibleQuery,req.query)}));
 });
 app.post(base,requireTenantSession,requireCsrf,requireRecentAuthentication,admin,async(req,res)=>{
  parse(empty,req.query);
  res.json(await service.link({...context(req),body:req.body}));
 });
 app.post(base+'/:recordId/unlink',requireTenantSession,requireCsrf,requireRecentAuthentication,admin,async(req,res)=>{
  parse(empty,req.query);
  res.json(await service.unlink({...context(req),recordId:req.params.recordId,body:req.body}));
 });
}
