// Online giving records. An owner or administrator connects the charity's account and edits its pages. The public request
// and the provider event have no signed-in person: they never set an actor, and the triggers of migration 94 decide what
// they may write. A provider event must already have passed the connector's signature check and payment read.
import {createHash,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../../persistence/contract.js';
import {salesScale} from '../../../shared/salesMoney.js';
import {createPaymentAccess,insertPayment} from '../paymentRepository.js';
import {refuse} from '../fundraisingRules.js';
import {paypalAccount as paypalAccountOf} from './paypalConnector.js';

// Each repository works with the donations of one provider. What staff see covers them all.
const ACCOUNTS={stripe:/^acct_[A-Za-z0-9]{1,64}$/,paypal:/^pp_[0-9a-f]{32}$/};
const uuid=z.string().uuid().transform(value=>value.toLowerCase());
export const line=(min,max)=>z.string().refine(value=>value.isWellFormed()).regex(/^[^\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]*$/u)
 .trim().refine(value=>[...value].length>=min&&[...value].length<=max);
export const donorEmail=line(3,254).refine(value=>/^[^\s@]+@[^\s@]+$/.test(value));
const slug=z.string().min(3).max(80).regex(/^[a-z0-9]+(-[a-z0-9]+)*$/);
const minor=z.number().int().min(100).max(99999999);
const providerId=z.string().regex(/^[\w-]{1,255}$/);
const pageFields={title:line(1,120),designationId:uuid.nullable(),minimumMinor:minor,maximumMinor:minor,dailyLimit:z.number().int().min(1).max(10000),status:z.enum(['open','closed'])};
const ordered=body=>body.minimumMinor<=body.maximumMinor;
const schemasFor=account=>({
 account:z.object({account}).strict(),
 create:z.object({slug,...pageFields}).strict().refine(ordered),
 update:z.object({expectedVersion:z.number().int().min(1).max(2147483646),...pageFields}).strict().refine(ordered),
 reserve:z.object({tenantId:uuid,slug,donorName:line(1,200),donorEmail,amountMinor:minor}).strict(),
 session:z.object({tenantId:uuid,donationId:uuid,sessionId:providerId}).strict(),
 find:z.union([z.object({tenantId:uuid,account,objectId:providerId}).strict(),z.object({tenantId:uuid,account,donationId:uuid}).strict()]),
 findMonthly:z.union([z.object({tenantId:uuid,account,monthlyId:uuid}).strict(),z.object({tenantId:uuid,account,subscriptionId:providerId}).strict()]),
 after:z.string().regex(/^(failing|active|stopped)\.\d{1,17}\.[0-9a-f-]{36}$/).transform(value=>value.split('.')).pipe(z.tuple([z.string(),z.string(),uuid])),
 monthlyState:z.object({tenantId:uuid,monthlyId:uuid,subscriptionId:providerId,state:z.enum(['active','failing','stopped']),version:z.number().int().positive()}).strict(),
 charge:z.object({tenantId:uuid,account,monthlyId:uuid,invoiceId:providerId,amountMinor:z.number().int().positive()}).strict(),
 event:z.object({tenantId:uuid,event:z.object({eventId:providerId,type:z.string().regex(/^[a-z0-9_.]{1,100}$/),account,objectId:providerId}).strict(),
  body:z.union([z.string().min(1),z.instanceof(Uint8Array).refine(value=>value.length>0)]),outcome:z.enum(['paid','review']),reference:providerId.nullable(),paidAt:z.number().int().positive().nullable()}).strict()
  .refine(input=>(input.outcome==='paid')===(input.reference!==null)&&(input.reference===null)===(input.paidAt===null))
});
const paypalSchema=z.object({account:z.string().regex(ACCOUNTS.paypal),clientId:z.string().min(10).max(200).regex(/^[\w-]+$/),sealed:z.string().max(1000),webhookId:providerId}).strict();
function parse(schema,value){
 const result=schema.safeParse(value);
 if(!result.success)persistenceFail(C.INVALID,'Check the giving details.');
 return result.data;
}
const missing=what=>persistenceFail(C.NOT_FOUND,`The ${what} was not found.`);
const conflict=message=>persistenceFail(C.CONFLICT,message);
// A conflict whose words are for the person who caused it.
const refusal=message=>persistenceFail(C.CONFLICT,message,{refusal:message});
const page=row=>row?{tenantId:row.tenant_id,title:row.title,currency:row.currency,minimumMinor:Number(row.minimum_minor),maximumMinor:Number(row.maximum_minor)}:null;
// The gift of an online donation is the one keyed by its checkout session, so no column links the two and the unique key
// of fundraising_gifts stops a second one. The pay date is when the provider took the money, in the workspace's zone.
const QUEUE=`SELECT d.donation_id,d.session_id,d.status,d.donor_name,d.donor_email,d.amount_minor,d.currency,d.provider_reference,d.reserved_at,d.monthly_id,
  d.reported_by,d.reported_id,d.reported_method,d.provider,p.title,p.designation_id,g.gift_id,g.status AS gift_status,
  (SELECT min(e.provider_paid_at) FROM online_donation_events e WHERE e.tenant_id=d.tenant_id AND e.donation_id=d.donation_id AND e.outcome IN ('paid','reported')) AS paid_at
 FROM online_donations d LEFT JOIN giving_pages p ON p.tenant_id=d.tenant_id AND p.page_id=d.page_id
 LEFT JOIN fundraising_gifts g ON g.tenant_id=d.tenant_id AND g.idempotency_key='online:'||d.session_id
 WHERE d.tenant_id=$1`;
const QUEUE_LIMIT=100;
const dayIn=(zone,at)=>{
 const format=timeZone=>new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(at));
 try{return format(zone||'UTC');}catch(error){if(!(error instanceof RangeError))throw error;return format('UTC');}
};
const queued=(row,zone)=>({donationId:row.donation_id,sessionId:row.session_id,status:row.status,donorName:row.donor_name,donorEmail:row.donor_email,
 amountCents:Number(row.amount_minor),currency:row.currency,reference:row.provider_reference,pageTitle:row.title,designationId:row.designation_id??null,
 paidOn:row.paid_at?dayIn(zone,row.paid_at):null,giftId:row.gift_id??null,giftStatus:row.gift_status??null,monthly:row.monthly_id!==null,provider:row.provider,
 reportedBy:row.reported_by,reportedId:row.reported_id,paymentMethod:row.reported_method});
const donation=row=>row?{donationId:row.donation_id,sessionId:row.session_id,account:row.provider_account_id,amountMinor:Number(row.amount_minor),
 currency:row.currency,status:row.status,reference:row.provider_reference}:null;
const monthlyGift=row=>row?{monthlyId:row.monthly_id,account:row.provider_account_id,subscriptionId:row.subscription_id,state:row.state,version:row.version,currency:row.currency,provider:row.provider}:null;

export function createGivingRepository({tenantPool,moduleService,auditService,provider:PROVIDER='stripe'}){
 const account=z.string().regex(ACCOUNTS[PROVIDER]),schemas=schemasFor(account);
 const access=createPaymentAccess({tenantPool,moduleService,auditService});
 const lookup=async(db,value)=>page((await db.query('/*giving:page*/ SELECT * FROM public.wimblo_crm_giving_page($1)',[value])).rows[0]);
 // The donation an event is about, by its session, its own ID at the provider or, once paid, its charge. Another account's donation is not found.
 const about=async(db,{tenantId,account:id,objectId=null,donationId=null})=>donation((await db.query(`/*giving:about*/ SELECT * FROM online_donations
  WHERE tenant_id=$1 AND provider=$2 AND provider_account_id=$3 AND (session_id=$4 OR provider_reference=$4 OR donation_id=$5)`,[tenantId,PROVIDER,id,objectId,donationId])).rows[0]);
 async function designationExists({db,tenantId},id){
  if(id!==null&&!(await db.query("/*giving:designation*/ SELECT 1 FROM fundraising_designations WHERE tenant_id=$1 AND designation_id=$2 AND status='active'",[tenantId,id])).rows.length)
   refuse('Choose an active designation.');
 }

 const zoneOf=async({db,tenantId})=>(await db.query("/*giving:zone*/ SELECT config->>'displayTimezone' AS zone FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key='core'",[tenantId])).rows[0]?.zone;

 async function connectedAccount(auth,operation='write'){
  return access(auth,operation,async ctx=>(await ctx.db.query('/*giving:connected*/ SELECT provider_account_id FROM giving_accounts WHERE tenant_id=$1 AND provider=$2',
   [ctx.tenantId,PROVIDER])).rows[0]?.provider_account_id??null);
 }
 // A route must take the account ID from the provider's own onboarding reply, never from the browser: a typed ID could be
 // another charity's account.
 async function connectAccount(auth,body){
  const input=parse(schemas.account,body);
  return access(auth,'write',async ctx=>{
   await insertPayment(ctx.db,`/*giving:connect*/ INSERT INTO giving_accounts(tenant_id,provider,provider_account_id,actor_identity_id) VALUES($1,$2,$3,$4)`,
    [ctx.tenantId,PROVIDER,input.account,ctx.actor]);
   await ctx.audit(randomUUID(),'giving.account.connect','giving_account',input.account,{provider:PROVIDER});
   return {provider:PROVIDER,account:input.account};
  });
 }
 async function createPage(auth,body){
  const input=parse(schemas.create,body);
  return access(auth,'write',async ctx=>{
   const {rows:[settings]}=await ctx.db.query('/*giving:currency*/ SELECT base_currency FROM fundraising_settings WHERE tenant_id=$1',[ctx.tenantId]);
   if(!settings)refuse('Set up Fundraising before opening a giving page.');
   if(salesScale(settings.base_currency)!==2)refuse('Online giving needs a base currency with two decimals.');
   await designationExists(ctx,input.designationId);
   const pageId=randomUUID();
   await insertPayment(ctx.db,`/*giving:create*/ INSERT INTO giving_pages(tenant_id,page_id,public_slug,title,designation_id,currency,minimum_minor,maximum_minor,daily_limit,status,actor_identity_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [ctx.tenantId,pageId,input.slug,input.title,input.designationId,settings.base_currency,input.minimumMinor,input.maximumMinor,input.dailyLimit,input.status,ctx.actor]);
   await ctx.audit(randomUUID(),'giving.page.create','giving_page',pageId,input);
   return {pageId,slug:input.slug,version:1,status:input.status};
  });
 }
 async function updatePage(auth,id,body){
  const pageId=parse(uuid,id),{expectedVersion,...input}=parse(schemas.update,body);
  return access(auth,'write',async ctx=>{
   const {rows:[current]}=await ctx.db.query('/*giving:current*/ SELECT version,designation_id FROM giving_pages WHERE tenant_id=$1 AND page_id=$2',[ctx.tenantId,pageId]);
   if(!current)missing('giving page');
   if(current.version!==expectedVersion)conflict('The giving page has changed. Reload it and try again.');
   // A page can still be closed after its designation was retired.
   if(input.status==='open'||input.designationId!==current.designation_id)await designationExists(ctx,input.designationId);
   const {rows:[saved]}=await ctx.db.query(`/*giving:update*/ UPDATE giving_pages SET title=$4,designation_id=$5,minimum_minor=$6,maximum_minor=$7,daily_limit=$8,status=$9,
     version=version+1,actor_identity_id=$10,updated_at=now() WHERE tenant_id=$1 AND page_id=$2 AND version=$3 RETURNING public_slug,version,status`,
    [ctx.tenantId,pageId,expectedVersion,input.title,input.designationId,input.minimumMinor,input.maximumMinor,input.dailyLimit,input.status,ctx.actor]);
   if(!saved)conflict('The giving page has changed. Reload it and try again.');
   await ctx.audit(randomUUID(),'giving.page.update','giving_page',pageId,{...input,version:saved.version});
   return {pageId,slug:saved.public_slug,version:saved.version,status:saved.status};
  });
 }

 async function listPages(auth){
  return access(auth,'read',async ctx=>(await ctx.db.query(`/*giving:pages*/ SELECT page_id,public_slug,title,designation_id,currency,minimum_minor,maximum_minor,daily_limit,status,version
    FROM giving_pages WHERE tenant_id=$1 ORDER BY status DESC,created_at DESC,page_id LIMIT 200`,[ctx.tenantId])).rows.map(row=>({pageId:row.page_id,slug:row.public_slug,
    title:row.title,designationId:row.designation_id??null,currency:row.currency,minimumMinor:Number(row.minimum_minor),maximumMinor:Number(row.maximum_minor),
    dailyLimit:row.daily_limit,status:row.status,version:row.version})));
 }
 // Waiting: paid, no gift yet. Reported: another system says it was given, and there is no gift yet. Review: refunded or
 // disputed, recorded or not. Recorded: paid or reported, and in Fundraising. Dismissed: reported, and staff said no.
 async function listDonations(auth){
  return access(auth,'read',async ctx=>{
   const zone=await zoneOf(ctx),list=async(where,order)=>{
    const {rows}=await ctx.db.query(`/*giving:queue*/ ${QUEUE} AND ${where} ORDER BY ${order},d.donation_id LIMIT ${QUEUE_LIMIT+1}`,[ctx.tenantId]);
    // The session ID stays on the server: it is the key the gift is recorded under.
    return {items:rows.slice(0,QUEUE_LIMIT).map(row=>{const {sessionId,...item}=queued(row,zone);return item;}),more:rows.length>QUEUE_LIMIT};
   };
   return {waiting:await list("d.status='paid' AND g.gift_id IS NULL",'d.reserved_at'),reported:await list("d.status='reported' AND g.gift_id IS NULL",'d.reserved_at'),
    dismissed:await list("d.status='dismissed'",'d.reserved_at DESC'),review:await list("d.status='review'",'d.reserved_at DESC'),
    recorded:await list("d.status IN ('paid','reported') AND g.gift_id IS NOT NULL",'d.reserved_at DESC')};
  });
 }
 async function donationToRecord(auth,id){
  const donationId=parse(uuid,id);
  return access(auth,'write',async ctx=>{
   const {rows:[row]}=await ctx.db.query(`/*giving:record*/ ${QUEUE} AND d.donation_id=$2`,[ctx.tenantId,donationId]);
   if(!row)missing('donation');
   return queued(row,await zoneOf(ctx));
  });
 }
 // Staff will not record this report. The row stays, so the same report sent again finds it dismissed. For good: a gift that
 // turns out to be real is entered under Fundraising.
 async function dismissDonation(auth,id){
  const donationId=parse(uuid,id);
  return access(auth,'write',async ctx=>{
   const {rows:[row]}=await ctx.db.query(`/*giving:dismissable*/ ${QUEUE} AND d.donation_id=$2`,[ctx.tenantId,donationId]);
   if(!row)missing('donation');
   if(row.status!=='dismissed'){
    if(row.status!=='reported'||row.gift_id)conflict('Only a reported donation that is not recorded can be dismissed.');
    await ctx.db.query("/*giving:dismiss*/ UPDATE online_donations SET status='dismissed' WHERE tenant_id=$1 AND donation_id=$2",[ctx.tenantId,donationId]);
    await ctx.audit(randomUUID(),'giving.donation.dismiss','online_donation',donationId,{fromStatus:row.status,toStatus:'dismissed'});
   }
   return {donationId,status:'dismissed'};
  });
 }
 // Failing first. One that was never paid is not a monthly gift yet. The next page starts after the place of the last row
 // as it was read, so a gift that changes in between moves nothing else.
 async function listMonthly(auth,after){
  const [state,at,id]=after===undefined?[null,null,null]:parse(schemas.after,after);
  return access(auth,'read',async ctx=>{
   const zone=await zoneOf(ctx),{rows}=await ctx.db.query(`/*giving:monthly*/ SELECT m.monthly_id,m.donor_name,m.donor_email,m.amount_minor,m.currency,m.state,m.state_at,m.provider,p.title,o.at
     FROM online_monthly_gifts m JOIN giving_pages p ON p.tenant_id=m.tenant_id AND p.page_id=m.page_id
     CROSS JOIN LATERAL (SELECT array_position(ARRAY['failing','active','stopped'],m.state) AS place,(extract(epoch FROM m.state_at)*1000000)::bigint AS at) o
     WHERE m.tenant_id=$1 AND m.state<>'started'
      AND ($2::text IS NULL OR (o.place,-o.at,m.monthly_id)>(array_position(ARRAY['failing','active','stopped'],$2::text),-$3::bigint,$4::uuid))
     ORDER BY o.place,-o.at,m.monthly_id LIMIT ${QUEUE_LIMIT+1}`,[ctx.tenantId,state,at,id]);
   const last=rows.length>QUEUE_LIMIT?rows[QUEUE_LIMIT-1]:null;
   return {items:rows.slice(0,QUEUE_LIMIT).map(row=>({monthlyId:row.monthly_id,donorName:row.donor_name,donorEmail:row.donor_email,amountCents:Number(row.amount_minor),
     currency:row.currency,provider:row.provider,pageTitle:row.title,state:row.state,since:dayIn(zone,row.state_at)})),next:last&&[last.state,last.at,last.monthly_id].join('.')};
  });
 }
 // The request to stop is audited here; whether it worked is the provider's to say. Read access is enough: the provider goes
 // on charging while Payments is suspended or retiring, and a workspace must be able to end that.
 async function monthlyToStop(auth,id){
  const monthlyId=parse(uuid,id);
  return access(auth,'read',async ctx=>{
   const {rows:[row]}=await ctx.db.query("/*giving:stop*/ SELECT * FROM online_monthly_gifts WHERE tenant_id=$1 AND monthly_id=$2 AND state<>'started'",[ctx.tenantId,monthlyId]);
   if(!row)missing('monthly gift');
   if(row.state!=='stopped')await ctx.audit(randomUUID(),'giving.monthly.stop','monthly_gift',monthlyId,{state:row.state});
   return monthlyGift(row);
  });
 }

 // Null for every page that cannot take money now, whatever the reason.
 async function publicPage(value){
  return slug.safeParse(value).success?tenantPool.withAdminSession(db=>lookup(db,value)):null;
 }
 // What a supporter is about to pay on an open page: a donation, or the promise of a monthly gift.
 async function begin(value,table,key){
  const input=parse(schemas.reserve,value),{tenantId}=input;
  return tenantPool.withTransaction(tenantId,async db=>{
   const open=await lookup(db,input.slug);
   if(open?.tenantId!==tenantId)missing('giving page');
   if(input.amountMinor<open.minimumMinor||input.amountMinor>open.maximumMinor)persistenceFail(C.INVALID,'The amount is outside the limits of this page.');
   const id=randomUUID();
   const {rows:[saved]}=await db.query(`/*giving:reserve*/ INSERT INTO ${table}(tenant_id,${key},page_id,provider,provider_account_id,donor_name,donor_email,amount_minor,currency)
    SELECT p.tenant_id,$3,p.page_id,a.provider,a.provider_account_id,$5,$6,$7,p.currency FROM giving_pages p JOIN giving_accounts a ON a.tenant_id=p.tenant_id AND a.provider=$4
    WHERE p.tenant_id=$1 AND p.public_slug=$2 RETURNING provider_account_id`,
    [tenantId,input.slug,id,PROVIDER,input.donorName,input.donorEmail,input.amountMinor]);
   if(!saved)missing('giving page');
   return {id,account:saved.provider_account_id,amountMinor:input.amountMinor,currency:open.currency,title:open.title};
  });
 }
 const reserve=async value=>{const {id,...saved}=await begin(value,'online_donations','donation_id');return {donationId:id,...saved};};
 const reserveMonthly=async value=>{const {id,...saved}=await begin(value,'online_monthly_gifts','monthly_id');return {monthlyId:id,...saved};};
 async function recordSession(value){
  const {tenantId,donationId,sessionId}=parse(schemas.session,value);
  return tenantPool.withTransaction(tenantId,async db=>{
   const {rows:[row]}=await db.query('/*giving:session*/ SELECT session_id FROM online_donations WHERE tenant_id=$1 AND donation_id=$2',[tenantId,donationId]);
   if(!row)missing('donation');
   if(row.session_id===sessionId)return {donationId,replayed:true};
   if(row.session_id)conflict('The donation already has another checkout session.');
   await db.query('/*giving:save-session*/ UPDATE online_donations SET session_id=$3 WHERE tenant_id=$1 AND donation_id=$2',[tenantId,donationId,sessionId]);
   return {donationId,replayed:false};
  });
 }

 // The workspace a provider event belongs to, or null. Only its connected account says so.
 async function accountTenant(value){
  if(!account.safeParse(value).success)return null;
  return tenantPool.withAdminSession(async db=>(await db.query('/*giving:tenant*/ SELECT public.wimblo_crm_giving_account_tenant($1,$2) AS id',[PROVIDER,value])).rows[0].id);
 }
 async function findDonation(value){
  const input=parse(schemas.find,value);
  return tenantPool.withTransaction(input.tenantId,db=>about(db,input));
 }
 async function findMonthly(value){
  const {tenantId,account:id,monthlyId=null,subscriptionId=null}=parse(schemas.findMonthly,value);
  return tenantPool.withTransaction(tenantId,async db=>monthlyGift((await db.query(`/*giving:find-monthly*/ SELECT * FROM online_monthly_gifts
   WHERE tenant_id=$1 AND (monthly_id=$2 OR subscription_id=$5) AND provider=$3 AND provider_account_id=$4`,[tenantId,monthlyId,PROVIDER,id,subscriptionId])).rows[0]));
 }
 // False when another event saved first. The state was read from the provider after this version, so it is read again.
 async function saveMonthlyState(value){
  const {tenantId,monthlyId,subscriptionId,state,version}=parse(schemas.monthlyState,value);
  return tenantPool.withTransaction(tenantId,async db=>(await db.query(`/*giving:monthly-state*/ UPDATE online_monthly_gifts SET subscription_id=$3,state=$4,state_at=now(),version=version+1
   WHERE tenant_id=$1 AND monthly_id=$2 AND version=$5 RETURNING version`,[tenantId,monthlyId,subscriptionId,state,version])).rows.length===1);
 }
 // The donation of one month. The invoice ID takes the place of a session ID, so its unique key allows one for each invoice.
 async function reserveCharge(value){
  const {tenantId,account:id,monthlyId,invoiceId,amountMinor}=parse(schemas.charge,value);
  return tenantPool.withTransaction(tenantId,async db=>{
   await db.query(`/*giving:reserve-charge*/ INSERT INTO online_donations(tenant_id,donation_id,page_id,provider,provider_account_id,donor_name,donor_email,amount_minor,currency,session_id,monthly_id)
    SELECT m.tenant_id,$3,m.page_id,m.provider,m.provider_account_id,m.donor_name,m.donor_email,$5,m.currency,$4,m.monthly_id FROM online_monthly_gifts m
    WHERE m.tenant_id=$1 AND m.monthly_id=$2 AND m.provider=$6 AND m.provider_account_id=$7 ON CONFLICT (tenant_id,provider,session_id) DO NOTHING`,
    [tenantId,monthlyId,randomUUID(),invoiceId,amountMinor,PROVIDER,id]);
   return await about(db,{tenantId,account:id,objectId:invoiceId})??missing('monthly gift');
  });
 }
 // The account a supporter's monthly gift is on, also when the page no longer takes money.
 async function manageAccount(value){
  const lookupOf=PROVIDER==='paypal'?'wimblo_crm_giving_page_paypal':'wimblo_crm_giving_page_account';
  return slug.safeParse(value).success?tenantPool.withAdminSession(async db=>(await db.query(`/*giving:manage*/ SELECT public.${lookupOf}($1) AS id`,[value])).rows[0].id):null;
 }
 // Which providers a workspace has connected, for its public page.
 const connectedProviders=tenantId=>tenantPool.withTransaction(parse(uuid,tenantId),async db=>(await db.query(`/*giving:providers*/ SELECT a.provider FROM giving_accounts a WHERE a.tenant_id=$1
   AND (a.provider<>'paypal' OR EXISTS(SELECT 1 FROM giving_paypal_apps p WHERE p.tenant_id=a.tenant_id AND p.client_secret_sealed IS NOT NULL))`,[tenantId])).rows.map(row=>row.provider));

 // The PayPal app of a workspace. The secret is sealed before it gets here.
 const appRow=async(db,tenantId)=>(await db.query('/*giving:paypal-app*/ SELECT client_id,client_secret_sealed,webhook_id,version FROM giving_paypal_apps WHERE tenant_id=$1',[tenantId])).rows[0]??null;
 const paypalApp=auth=>access(auth,'read',ctx=>appRow(ctx.db,ctx.tenantId));
 const paypalCredentials=tenantId=>tenantPool.withTransaction(parse(uuid,tenantId),db=>appRow(db,tenantId));
 // Only after PayPal has accepted the keys. The account is fixed by the workspace.
 async function savePayPalApp(auth,value){
  const input=parse(paypalSchema,value);
  return access(auth,'write',async ctx=>{
   const current=await appRow(ctx.db,ctx.tenantId);
   try{
    if(!current){
     await ctx.db.query("/*giving:paypal-account*/ INSERT INTO giving_accounts(tenant_id,provider,provider_account_id,actor_identity_id) VALUES($1,'paypal',$2,$3) ON CONFLICT (tenant_id,provider) DO NOTHING",[ctx.tenantId,input.account,ctx.actor]);
     await insertPayment(ctx.db,`/*giving:paypal-save*/ INSERT INTO giving_paypal_apps(tenant_id,provider_account_id,client_id,client_secret_sealed,webhook_id,actor_identity_id) VALUES($1,$2,$3,$4,$5,$6)`,
      [ctx.tenantId,input.account,input.clientId,input.sealed,input.webhookId,ctx.actor]);
    }else await insertPayment(ctx.db,`/*giving:paypal-replace*/ UPDATE giving_paypal_apps SET client_id=$2,client_secret_sealed=$3,webhook_id=$4,version=version+1,actor_identity_id=$5,updated_at=now() WHERE tenant_id=$1 AND version=$6`,
     [ctx.tenantId,input.clientId,input.sealed,input.webhookId,ctx.actor,current.version]);
   }catch(error){
    if(error.detail?.constraint==='giving_paypal_apps_client_id_key')refusal('These PayPal keys are already used by another workspace.');
    if(error.detail?.constraint==='giving_paypal_pending')refusal('A supporter started paying through PayPal in the last six hours and may still finish. Try again later.');
    if(error.detail?.constraint==='online_giving_conflict')refusal('The PayPal app cannot be replaced once money has been taken through it. Enter the keys of the same app.');
    throw error;
   }
   await ctx.audit(randomUUID(),'giving.paypal.connect','giving_account',input.account,{provider:'paypal',clientId:input.clientId});
  });
 }
 // Forgets the secret and the webhook. The client ID stays, as what money already taken belongs to.
 async function disconnectPayPal(auth){
  return access(auth,'write',async ctx=>{
   const current=await appRow(ctx.db,ctx.tenantId);
   if(!current?.client_secret_sealed)return;
   try{await insertPayment(ctx.db,`/*giving:paypal-disconnect*/ UPDATE giving_paypal_apps SET client_secret_sealed=NULL,webhook_id=NULL,version=version+1,actor_identity_id=$2,updated_at=now() WHERE tenant_id=$1 AND version=$3`,
    [ctx.tenantId,ctx.actor,current.version]);}
   catch(error){
    if(error.detail?.constraint==='giving_paypal_pending')refusal('A supporter started paying through PayPal in the last six hours and may still finish. Try again later.');
    if(error.detail?.constraint==='giving_paypal_running')refusal('Stop the monthly gifts paid through PayPal before disconnecting it.');
    throw error;
   }
   await ctx.audit(randomUUID(),'giving.paypal.disconnect','giving_account',paypalAccountOf(ctx.tenantId),{provider:'paypal'});
  });
 }
 async function recordEvent(value){
  const {tenantId,event,body,outcome,reference,paidAt}=parse(schemas.event,value),digest=createHash('sha256').update(body).digest('hex');
  return tenantPool.withTransaction(tenantId,async db=>{
   const {rows:[prior]}=await db.query(`/*giving:prior*/ SELECT e.body_sha256,d.donation_id,d.status FROM online_donation_events e JOIN online_donations d USING(tenant_id,donation_id)
    WHERE e.tenant_id=$1 AND e.provider=$2 AND e.provider_event_id=$3`,[tenantId,PROVIDER,event.eventId]);
   if(prior){
    if(prior.body_sha256!==digest)conflict('That provider event was already recorded with other content.');
    return {donationId:prior.donation_id,status:prior.status,replayed:true};
   }
   const found=await about(db,{tenantId,...event});
   if(!found)missing('donation');
   await insertPayment(db,`/*giving:event*/ INSERT INTO online_donation_events(tenant_id,provider,provider_event_id,event_type,provider_account_id,donation_id,object_id,outcome,provider_reference,body_sha256,provider_paid_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,to_timestamp($11))`,[tenantId,PROVIDER,event.eventId,event.type,event.account,found.donationId,event.objectId,outcome,reference,digest,paidAt]);
   // A donation under review stays there until staff deal with it, also when its payment is confirmed late.
   const status=found.status==='review'?'review':outcome;
   await db.query('/*giving:mark*/ UPDATE online_donations SET status=$3,provider_reference=coalesce(provider_reference,$4) WHERE tenant_id=$1 AND donation_id=$2',
    [tenantId,found.donationId,status,reference]);
   return {donationId:found.donationId,status,replayed:false};
  });
 }
 return Object.freeze({connectedAccount,connectAccount,createPage,updatePage,listPages,listDonations,donationToRecord,dismissDonation,publicPage,reserve,recordSession,accountTenant,findDonation,recordEvent,
  reserveMonthly,findMonthly,saveMonthlyState,reserveCharge,listMonthly,monthlyToStop,manageAccount,
  connectedProviders,paypalApp,paypalCredentials,savePayPalApp,disconnectPayPal});
}
