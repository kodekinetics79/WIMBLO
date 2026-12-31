// Households: people who give as a family, their joint greeting and their giving together. Core owns them, so they work
// without Fundraising. A household never owns a gift: its totals are read from its current members' own posted gifts.
import {randomUUID} from 'node:crypto';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {GIFT_FILTER} from './fundraisingSummary.js';
import {createMarketingAccess} from './marketingRepository.js';
import {requireUnmerged,resolveParty} from './partyGroup.js';

const missing=()=>persistenceFail(C.NOT_FOUND,'The requested household record was not found.');
const stale=()=>persistenceFail(C.CONFLICT,'Someone changed this household. Reload and try again.');
const refuse=message=>persistenceFail(C.CONFLICT,message,{refusal:message});
const safe=value=>{
 const number=Number(value);
 if(!Number.isSafeInteger(number)||number<0)persistenceFail(C.VERIFICATION,'A household total is not a safe integer.');
 return number;
};

// The current people of a household: each open row's current record, once, however many of its records are listed.
const PEOPLE_SQL=`SELECT (public.wimblo_crm_party_group(m.party_id))[1] AS person_id,min(m.joined_at) AS joined_at
  FROM crm_household_members m WHERE m.tenant_id=$1 AND m.household_id=$2 AND m.left_at IS NULL GROUP BY 1`;
const MEMBERS_SQL=`/*household:members*/ WITH home AS (${PEOPLE_SQL}) SELECT p.party_id,p.display_name,p.status,home.joined_at,
  coalesce(person.is_deceased,false) AS deceased FROM home JOIN parties p ON p.tenant_id=$1 AND p.party_id=home.person_id
  LEFT JOIN people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id ORDER BY home.joined_at,p.display_name,p.party_id`;
// $1-$5 are the giving summary's gift filter (fees left out, no dates), $6 the household. The people are distinct and a
// record belongs to one person, so no gift can be read twice. Recognition credit is never joined.
const GIVING_SQL=`/*household:giving*/ WITH home AS (${PEOPLE_SQL.replace('$2','$6')}) SELECT home.person_id,COUNT(g.gift_id)::text AS gifts,
  COALESCE(SUM(g.amount_cents) FILTER (WHERE g.gift_type<>'in_kind'),0)::text AS cash,
  COALESCE(SUM(g.amount_cents) FILTER (WHERE g.gift_type='in_kind'),0)::text AS noncash
  FROM home LEFT JOIN fundraising_gifts g ON ${GIFT_FILTER} AND g.party_id=ANY(public.wimblo_crm_party_group(home.person_id))
  GROUP BY home.person_id ORDER BY home.person_id`;

const householdRow=async(db,tenantId,householdId)=>(await db.query(`/*household:row*/ SELECT household_id,name,salutation,version
  FROM crm_households WHERE tenant_id=$1 AND household_id=$2`,[tenantId,householdId])).rows[0];
async function view(db,tenantId,row){
 const {rows}=await db.query(MEMBERS_SQL,[tenantId,row.household_id]);
 return {householdId:row.household_id,name:row.name,salutation:row.salutation,version:row.version,
  members:rows.map(m=>({partyId:m.party_id,displayName:m.display_name,status:m.status,deceased:m.deceased,joinedAt:new Date(m.joined_at).toISOString()}))};
}

export function createCrmHouseholds(options){
 const {tenantPool,moduleService}=options;
 const access=createMarketingAccess({...options,module:'core',staffMay:()=>true});

 async function reading(auth,modules,run){
  if(!auth?.tenantId||auth.tenant?.status!=='active'||auth.membership?.status!=='active'||!['owner','admin','staff','viewer'].includes(auth.membership.role))
   persistenceFail(C.ISOLATION,'Households are unavailable.');
  for(const code of modules)if(!(await moduleService.authorize({tenantId:auth.tenantId,code,action:'read'}))?.allowed)persistenceFail(C.ISOLATION,'Households are unavailable.');
  return tenantPool.withTransaction(auth.tenantId,db=>run(db,auth.tenantId),{readOnlySnapshot:true});
 }
 const read=({auth,partyId})=>reading(auth,['core'],async(db,tenantId)=>{
  const party=await resolveParty(db,tenantId,partyId);
  if(!party)missing();
  const {rows:[row]}=await db.query(`/*household:of*/ SELECT h.household_id,h.name,h.salutation,h.version FROM crm_household_members m
   JOIN crm_households h ON h.tenant_id=m.tenant_id AND h.household_id=m.household_id
   WHERE m.tenant_id=$1 AND m.party_id=ANY($2::uuid[]) AND m.left_at IS NULL LIMIT 1`,[tenantId,party.ids]);
  return {partyId,...(party.merged?{survivorPartyId:party.survivorId}:{}),household:row?await view(db,tenantId,row):null};
 });
 const get=({auth,householdId})=>reading(auth,['core'],async(db,tenantId)=>{
  const row=await householdRow(db,tenantId,householdId);
  if(!row)missing();
  return {household:await view(db,tenantId,row)};
 });
 const giving=({auth,householdId})=>reading(auth,['core','fundraising'],async(db,tenantId)=>{
  if(!await householdRow(db,tenantId,householdId))missing();
  const {rows:[settings]}=await db.query('/*fundraising:settings*/ SELECT base_currency FROM fundraising_settings WHERE tenant_id=$1',[tenantId]);
  const currency=settings?.base_currency??null;
  const rows=currency?(await db.query(GIVING_SQL,[tenantId,currency,false,null,null,householdId])).rows:[];
  const members=rows.map(row=>({partyId:row.person_id,giftCount:safe(row.gifts),cashCents:safe(row.cash),noncashCents:safe(row.noncash)}));
  const sum=key=>safe(members.reduce((total,row)=>total+row[key],0));
  return {householdId,currency,giftCount:sum('giftCount'),cashCents:sum('cashCents'),noncashCents:sum('noncashCents'),members};
 });

 async function join({db,tenantId,actor},householdId,partyId){
  const party=await resolveParty(db,tenantId,partyId);
  if(!party)missing();
  await requireUnmerged(db,tenantId,partyId);
  if(party.partyType!=='person')refuse('Only a person can be in a household.');
  const {rows:[row]}=await db.query(`/*household:joinable*/ SELECT p.display_name,p.status='active' AND p.import_retired_at IS NULL AS active,
    EXISTS(SELECT 1 FROM crm_household_members m WHERE m.tenant_id=$1 AND m.party_id=ANY($3::uuid[]) AND m.left_at IS NULL) AS taken
   FROM parties p WHERE p.tenant_id=$1 AND p.party_id=$2`,[tenantId,partyId,party.ids]);
  if(!row.active)refuse('This record is not active, so it cannot join a household.');
  if(row.taken)refuse(`${row.display_name} is already in a household. Remove them from it first.`);
  await db.query(`/*household:join*/ INSERT INTO crm_household_members(tenant_id,membership_id,household_id,party_id,joined_by_identity_id)
   VALUES($1,$2,$3,$4,$5)`,[tenantId,randomUUID(),householdId,partyId,actor]);
 }
 // Every change to a household or its people moves its version, so a second editor always notices.
 async function changing({db,tenantId},householdId,expectedVersion){
  const row=await householdRow(db,tenantId,householdId);
  if(!row)missing();
  if(row.version!==expectedVersion)stale();
  const {rows}=await db.query('/*household:open*/ SELECT 1 FROM crm_household_members WHERE tenant_id=$1 AND household_id=$2 AND left_at IS NULL LIMIT 1',[tenantId,householdId]);
  if(!rows.length)refuse('This household has ended because nobody is in it. Create a new one.');
  return row;
 }
 async function changed(ctx,row,{name=row.name,salutation=row.salutation}={}){
  const {rows:[next]}=await ctx.db.query(`/*household:change*/ UPDATE crm_households SET name=$3,salutation=$4,version=version+1,
    updated_by_identity_id=$5,updated_at=now() WHERE tenant_id=$1 AND household_id=$2 RETURNING household_id,name,salutation,version`,
   [ctx.tenantId,row.household_id,name,salutation,ctx.actor]);
  return next;
 }

 const create=({auth,partyId,body})=>access(auth,true,async ctx=>{
  const {db,tenantId,actor,audit}=ctx,{householdId,name,salutation}=body;
  const prior=await householdRow(db,tenantId,householdId);
  if(prior){
   // The same request sent again finds what it made, unless the household has moved on since.
   const {rows:[first]}=await db.query(`/*household:first*/ SELECT party_id,joined_by_identity_id FROM crm_household_members
    WHERE tenant_id=$1 AND household_id=$2 ORDER BY joined_at LIMIT 1`,[tenantId,householdId]);
   if(prior.version!==1||prior.name!==name||prior.salutation!==salutation||first?.party_id!==partyId||first.joined_by_identity_id!==actor)
    persistenceFail(C.CONFLICT,'The request was already used.');
   return {household:await view(db,tenantId,prior)};
  }
  await db.query(`/*household:create*/ INSERT INTO crm_households(tenant_id,household_id,name,salutation,created_by_identity_id,updated_by_identity_id)
   VALUES($1,$2,$3,$4,$5,$5)`,[tenantId,householdId,name,salutation,actor]);
  await join(ctx,householdId,partyId);
  await audit(randomUUID(),'household.created','household',householdId,{version:1,partyId});
  return {household:await view(db,tenantId,await householdRow(db,tenantId,householdId))};
 },body);
 const change=(action,{auth,householdId,body},run)=>access(auth,true,async ctx=>{
  const row=await changing(ctx,householdId,body.expectedVersion);
  const {fields,details={}}=await run(ctx)??{};
  const next=await changed(ctx,row,fields);
  await ctx.audit(randomUUID(),action,'household',householdId,{version:next.version,...details});
  return {household:await view(ctx.db,ctx.tenantId,next)};
 },body);
 const update=input=>change('household.updated',input,async()=>({fields:{name:input.body.name,salutation:input.body.salutation}}));
 const add=input=>change('household.member_added',input,async ctx=>{
  await join(ctx,input.householdId,input.body.partyId);
  return {details:{partyId:input.body.partyId}};
 });
 const remove=input=>change('household.member_removed',input,async({db,tenantId,actor})=>{
  const party=await resolveParty(db,tenantId,input.partyId);
  if(!party)missing();
  const {rows}=await db.query(`/*household:leave*/ UPDATE crm_household_members SET left_at=now(),left_by_identity_id=$4
   WHERE tenant_id=$1 AND household_id=$2 AND party_id=ANY($3::uuid[]) AND left_at IS NULL RETURNING membership_id`,[tenantId,input.householdId,party.ids,actor]);
  if(!rows.length)missing();
  return {details:{partyId:party.survivorId,records:rows.length}};
 });
 return Object.freeze({read,get,giving,create,update,add,remove});
}
