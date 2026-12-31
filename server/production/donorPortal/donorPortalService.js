// The donor portal. A donor's session holds one proven email address; the person behind it is worked out again on every
// request and nothing about a person is stored with the session. Staff only open and close the portal.
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {PERSISTENCE_CODES as C,canonicalJson,persistenceFail,sha256} from '../../persistence/contract.js';
import {DONOR_REASON} from '../../persistence/donorPortalMigrations.js';
import {marketingContact,marketingContactSource,marketingOnce,recordMarketingDecision} from '../marketingRepository.js';
import {renderDocumentPdf} from '../fundraisingPdf.js';

export const EMAIL_QUEUE_LIMIT=100;
const LIST_LIMIT=200;
const stderrLog=line=>process.stderr.write(`${JSON.stringify(line)}\n`);
const emailRequest=z.strictObject({email:z.string().trim().toLowerCase().max(254).regex(/^[^\s@]+@[^\s@]+$/)});
const settingsBody=z.strictObject({status:z.enum(['open','closed']),expectedVersion:z.number().int().min(0)});
const SECRET=/^[A-Za-z0-9_-]{43}$/;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const hashOf=value=>createHash('sha256').update(value).digest('hex');
const secret=()=>randomBytes(32).toString('base64url');
const day=value=>value===null?null:String(value);

const DOCUMENTS={
 receipt:{table:'fundraising_receipts',id:'receipt_id'},
 annual:{table:'fundraising_annual_receipts',id:'annual_receipt_id'}
};

export function createDonorPortalService({tenantPool,moduleService,auditService,appOrigin,deliver=null,stopMonthly=null,log=stderrLog,open=async()=>true}){
 const emailEnabled=Boolean(deliver);
 const addressOf=slug=>`${appOrigin}/donor/${slug}`;

 // Staff.
 const administer=async(auth,mode,work)=>{
  const role=auth?.membership?.role;
  if(!auth?.tenantId||!auth.identityId||auth.tenant?.status!=='active'||auth.membership?.status!=='active'||!['owner','admin'].includes(role))
   persistenceFail(C.ISOLATION,'Only an owner or administrator can manage the donor portal.');
  const {tenantId,identityId:actor}=auth;
  return tenantPool.withTransaction(tenantId,async db=>{
   await db.query('SELECT public.wimblo_crm_write_gate()');
   await auditService.assertActor(db,tenantId,actor,auth);
   if(!(await moduleService.authorize({tenantId,code:'fundraising',action:mode},db))?.allowed)persistenceFail(C.ISOLATION,'Capability is unavailable for this action.');
   return work({db,tenantId,actor});
  });
 };
 const read=async({db,tenantId})=>(await db.query('/*donor:settings*/ SELECT public_slug,status,version FROM donor_portals WHERE tenant_id=$1',[tenantId])).rows[0];
 const shown=row=>({status:row?.status??'closed',version:row?.version??0,url:row?addressOf(row.public_slug):null,emailReady:emailEnabled});
 const settings=auth=>administer(auth,'read',async ctx=>shown(await read(ctx)));
 async function saveSettings(auth,body){
  const parsed=settingsBody.safeParse(body);
  if(!parsed.success)persistenceFail(C.INVALID,'Choose open or closed.');
  const {status,expectedVersion}=parsed.data;
  return administer(auth,'write',async ctx=>{
   const {db,tenantId,actor}=ctx,current=await read(ctx);
   if((current?.version??0)!==expectedVersion)persistenceFail(C.CONFLICT,'The donor portal has changed. Reload it and try again.');
   if(status==='open'&&!emailEnabled)persistenceFail(C.CONFLICT,'Donors sign in with an emailed link, and email delivery is not set up.');
   if(current)await db.query(`/*donor:settings-save*/ UPDATE donor_portals SET status=$2,version=version+1,actor_identity_id=$3,updated_at=now() WHERE tenant_id=$1`,[tenantId,status,actor]);
   else{
    const {rows:[tenant]}=await db.query('/*donor:name*/ SELECT name FROM tenants WHERE tenant_id=$1',[tenantId]);
    const base=tenant.name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,40).replace(/-+$/,'')||'organization';
    await db.query('/*donor:settings-create*/ INSERT INTO donor_portals(tenant_id,public_slug,status,actor_identity_id) VALUES($1,$2,$3,$4)',
     [tenantId,`${base}-${randomBytes(4).toString('hex')}`,status,actor]);
   }
   await auditService.recordInTransaction(db,{tenantId,actorIdentityId:actor,auditSession:auth,transactionKey:randomUUID(),
    action:'donor.portal.'+status,targetType:'donor_portal',targetId:tenantId,details:{status}});
   return shown(await read(ctx));
  });
 }

 // Public.
 const portal=async slug=>{
  if(typeof slug!=='string'||!/^[a-z0-9-]{8,80}$/.test(slug))return null;
  const row=await tenantPool.withAdminSession(async db=>(await db.query('/*donor:portal*/ SELECT * FROM public.wimblo_crm_donor_portal($1)',[slug])).rows[0]);
  return row&&await open(row.tenant_id)?{tenantId:row.tenant_id,name:row.name,slug}:null;
 };

 // One at a time, so a flood of requests cannot take the connection that signing in needs.
 let waiting=0,turn=Promise.resolve(),dropping=false;
 const pending=new Set();
 function queued(work){
  if(waiting>=EMAIL_QUEUE_LIMIT){
   if(!dropping)log({level:'error',event:'donor_link_requests_dropped'});
   dropping=true;
   return Promise.resolve(null);
  }
  waiting++;
  const done=turn.then(work);
  turn=done.catch(()=>{}).then(()=>{if(--waiting===0)dropping=false;});
  return done;
 }
 // A link goes only to an address the organization already holds: a contact, or the address of a monthly gift.
 async function prepare({tenantId,name,slug},email){
  const token=secret();
  try{
   return await tenantPool.withTransaction(tenantId,async db=>{
    const {rows:[found]}=await db.query(`/*donor:known*/ SELECT
      EXISTS(SELECT 1 FROM contact_points WHERE tenant_id=$1 AND type='email' AND status='active' AND import_retired_at IS NULL AND lower(normalized_value)=$2)
      OR EXISTS(SELECT 1 FROM online_monthly_gifts WHERE tenant_id=$1 AND lower(donor_email)=$2 AND state<>'started') AS known`,[tenantId,email]);
    if(!found.known)return null;
    const {rows:[link]}=await db.query(`/*donor:link*/ INSERT INTO donor_sign_ins(tenant_id,link_id,email,token_sha256,expires_at)
      VALUES($1,$2,$3,$4,transaction_timestamp()+interval '15 minutes') RETURNING expires_at`,[tenantId,randomUUID(),email,hashOf(token)]);
    return {email,token,expiresAt:new Date(link.expires_at).toISOString(),organizationName:name,slug};
   });
  }catch(error){
   if(error.detail?.constraint==='donor_link_limit')return null;
   throw error;
  }
 }
 // Refuses a malformed address at once. The rest runs after the caller has answered, so neither the reply nor its timing
 // says whether the address is known.
 function requestLink(found,body){
  const parsed=emailRequest.safeParse(body);
  if(!parsed.success)persistenceFail(C.INVALID,'Enter your email address.');
  if(!emailEnabled)return;
  const work=(async()=>{
   const message=await queued(()=>prepare(found,parsed.data.email));
   // Sending is outside the queue: a slow provider must not hold up the next person.
   if(message)await deliver(message);
  })().catch(()=>log({level:'error',event:'donor_link_request_failed'}));
  pending.add(work);
  work.finally(()=>pending.delete(work));
 }
 const settled=()=>Promise.all([...pending]);

 async function signIn(found,token){
  if(typeof token!=='string'||!SECRET.test(token))return null;
  const session=secret();
  return tenantPool.withTransaction(found.tenantId,async db=>{
   const {rows:[link]}=await db.query(`/*donor:use*/ UPDATE donor_sign_ins SET used_at=transaction_timestamp()
     WHERE tenant_id=$1 AND token_sha256=$2 AND used_at IS NULL AND expires_at>transaction_timestamp() RETURNING link_id,email`,[found.tenantId,hashOf(token)]);
   if(!link)return null;
   await db.query(`/*donor:start*/ INSERT INTO donor_sessions(tenant_id,session_id,link_id,email,token_sha256,expires_at)
     VALUES($1,$2,$3,$4,$5,transaction_timestamp()+interval '1 hour')`,[found.tenantId,randomUUID(),link.link_id,link.email,hashOf(session)]);
   return session;
  });
 }

 // Runs work for a live session; null for anything else. The database reads the session secret itself.
 async function withSession(found,session,work,options){
  if(typeof session!=='string'||!SECRET.test(session))return null;
  return tenantPool.withTransaction(found.tenantId,async db=>{
   await db.query("SELECT set_config('wimblo.donor_session',$1,true)",[session]);
   const {rows:[row]}=await db.query(`/*donor:session*/ SELECT session_id,email,public.wimblo_crm_donor_email() AS live FROM donor_sessions
     WHERE tenant_id=$1 AND token_sha256=$2`,[found.tenantId,hashOf(session)]);
   if(!row?.live)return null;
   const {rows:[who]}=await db.query('/*donor:party*/ SELECT public.wimblo_crm_donor_party($1) AS party_id',[row.live]);
   return work({db,tenantId:found.tenantId,sessionId:row.session_id,email:row.live,partyId:who?.party_id??null});
  },options);
 }
 // Looking takes no write gate, so a donor's page never waits behind staff changes, or makes them wait.
 const viewing={readOnlySnapshot:true};
 const recordAction=({db,tenantId,sessionId},action,targetId)=>db.query(
  '/*donor:event*/ INSERT INTO donor_portal_events(tenant_id,event_id,session_id,action,record_id) VALUES($1,$2,$3,$4,$5)',[tenantId,randomUUID(),sessionId,action,targetId]);

 // The answer campaigns would use for this person, and which of their email addresses a choice can change.
 async function preference({db,tenantId,email,partyId}){
  if(!partyId)return null;
  const {rows}=await db.query(`/*donor:contacts*/ ${marketingContactSource} AND c.party_id=ANY(public.wimblo_crm_party_group($2))
    ORDER BY c.contact_id`,[tenantId,partyId]);
  const all=rows.map(marketingContact);
  if(!all.length)return null;
  // Campaigns write to the primary address of the current record.
  const primary=all.filter(c=>c.primary&&c.partyId===partyId);
  const own=primary.find(c=>c.active&&c.email.toLowerCase()===email);
  const held=all.some(c=>c.held),allowed=primary.some(c=>c.eligible);
  const refused=c=>c.suppressed||c.consent==='withdrawn'||Boolean(c.earlierWithdrawal);
  // A malformed address takes no answer, and nothing can be sent to it.
  const toStop=all.filter(c=>c.consent!=='withdrawn'&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c.email));
  return {allowed,held,stopped:!allowed&&(primary.length?primary:all).some(refused),own,toStop,
   canAllow:Boolean(own)&&!allowed&&!held&&!own.suppressed,canStop:toStop.length>0};
 }

 function dashboard(found,session){
  return withSession(found,session,async ctx=>{
   const {db,tenantId,email,partyId}=ctx;
   const {rows:monthly}=await db.query(`/*donor:monthly*/ SELECT m.monthly_id,m.amount_minor,m.currency,m.state,p.title FROM online_monthly_gifts m
     JOIN giving_pages p ON p.tenant_id=m.tenant_id AND p.page_id=m.page_id
     WHERE m.tenant_id=$1 AND lower(m.donor_email)=$2 AND m.state<>'started' ORDER BY m.state='stopped',m.state_at DESC,m.monthly_id LIMIT ${LIST_LIMIT}`,[tenantId,email]);
   let gifts=[],receipts=[];
   if(partyId){
    gifts=(await db.query(`/*donor:gifts*/ SELECT gift_date::text AS gift_date,amount_cents,currency,status,gift_type FROM fundraising_gifts
      WHERE tenant_id=$1 AND party_id=ANY(public.wimblo_crm_party_group($2)) AND status<>'voided' AND gift_type<>'fee_payment'
      ORDER BY fundraising_gifts.gift_date DESC,gift_id LIMIT ${LIST_LIMIT}`,[tenantId,partyId])).rows;
    receipts=(await db.query(`/*donor:receipts*/ SELECT * FROM (
       SELECT 'receipt' AS kind,receipt_id AS id,receipt_number,issue_date::text AS issued_on,NULL::integer AS year,monetary_cents,currency FROM fundraising_receipts
        WHERE tenant_id=$1 AND party_id=ANY(public.wimblo_crm_party_group($2)) AND status='issued'
       UNION ALL SELECT 'annual',annual_receipt_id,receipt_number,issue_date::text,calendar_year,monetary_cents,currency FROM fundraising_annual_receipts
        WHERE tenant_id=$1 AND party_id=ANY(public.wimblo_crm_party_group($2)) AND status='issued') r
      ORDER BY issued_on DESC,id LIMIT ${LIST_LIMIT}`,[tenantId,partyId])).rows;
   }
   const choices=await preference(ctx);
   return {email,known:Boolean(partyId),canStopMonthly:Boolean(stopMonthly),
    monthly:monthly.map(row=>({monthlyId:row.monthly_id,title:row.title,amountMinor:Number(row.amount_minor),currency:row.currency,state:row.state})),
    gifts:gifts.map(row=>({date:day(row.gift_date),amountMinor:Number(row.amount_cents),currency:row.currency,refunded:row.status==='refunded'})),
    receipts:receipts.map(row=>({kind:row.kind,id:row.id,number:row.receipt_number,issuedOn:day(row.issued_on),year:row.year,amountMinor:Number(row.monetary_cents),currency:row.currency})),
    emails:choices&&{allowed:choices.allowed,stopped:choices.stopped,held:choices.held,canAllow:choices.canAllow,canStop:choices.canStop}};
  },viewing);
 }

 // The bytes staff downloaded, when there are any; otherwise the same renderer on the same snapshot, stored nowhere.
 async function receipt(found,session,kind,id){
  if(!Object.hasOwn(DOCUMENTS,kind)||!UUID.test(String(id)))return null;
  const {table,id:column}=DOCUMENTS[kind],documentKind=kind==='annual'?'annual_receipt':'receipt';
  const document=await withSession(found,session,async({db,tenantId,partyId})=>{
   if(!partyId)return null;
   const {rows:[row]}=await db.query(`/*donor:receipt*/ SELECT receipt_number,snapshot,snapshot_sha256,issue_date::text AS issued_on FROM ${table}
     WHERE tenant_id=$1 AND ${column}=$2 AND party_id=ANY(public.wimblo_crm_party_group($3)) AND status='issued'`,[tenantId,id,partyId]);
   if(!row)return null;
   const snapshot=typeof row.snapshot==='string'?JSON.parse(row.snapshot):row.snapshot;
   if(sha256(canonicalJson(snapshot))!==row.snapshot_sha256)persistenceFail(C.UNAVAILABLE,'Document integrity check failed.');
   const {rows:[file]}=await db.query(`/*donor:file*/ SELECT encode(content,'base64') AS content,content_sha256,snapshot_sha256 FROM fundraising_document_files
     WHERE tenant_id=$1 AND document_kind=$2 AND document_id=$3`,[tenantId,documentKind,id]);
   if(!file)return {row,snapshot};
   const content=Buffer.from(file.content,'base64');
   if(sha256(content)!==file.content_sha256||file.snapshot_sha256!==row.snapshot_sha256)persistenceFail(C.UNAVAILABLE,'Document integrity check failed.');
   return {row,content};
  },viewing);
  if(!document)return null;
  const {row}=document,content=document.content??await renderDocumentPdf({kind:documentKind,snapshot:document.snapshot,snapshotSha256:row.snapshot_sha256,
   issuedOn:new Date(`${row.issued_on}T00:00:00Z`).toISOString(),receiptNumber:row.receipt_number});
  // The session is checked again: it may have ended while the PDF was drawn.
  return withSession(found,session,async ctx=>{
   await recordAction(ctx,'receipt_download',id);
   return {content,filename:`receipt-${String(row.receipt_number).replace(/[^A-Za-z0-9_-]+/g,'-')}.pdf`};
  });
 }

 // Resolves to null when the session is over, false when the gift is not this donor's, true once the provider says stopped.
 async function cancelMonthly(found,session,id){
  if(!UUID.test(String(id))||!stopMonthly)return false;
  const gift=await withSession(found,session,async ctx=>{
   const {rows:[row]}=await ctx.db.query(`/*donor:stop*/ SELECT provider,provider_account_id,subscription_id,state FROM online_monthly_gifts
     WHERE tenant_id=$1 AND monthly_id=$2 AND lower(donor_email)=$3 AND state<>'started'`,[ctx.tenantId,id,ctx.email]);
   if(row&&row.state!=='stopped')await recordAction(ctx,'monthly_stop',id);
   return row??false;
  });
  if(!gift)return gift;
  if(gift.state!=='stopped')await stopMonthly({tenantId:found.tenantId,monthlyId:id,provider:gift.provider,account:gift.provider_account_id,subscriptionId:gift.subscription_id});
  return true;
 }

 // The same history as staff answers, marked as the donor's own. A history row needs a member, so it carries whoever
 // last opened or closed the portal; the database checks the donor's session before it takes the row.
 function chooseEmail(found,session,choice){
  if(!['allow','stop'].includes(choice))persistenceFail(C.INVALID,'Choose yes or stop.');
  return withSession(found,session,async ctx=>{
   const {db,tenantId}=ctx,emails=await preference(ctx);
   if(!emails||!(choice==='allow'?emails.canAllow:emails.canStop))return true;
   const {rows:[portalRow]}=await db.query('/*donor:actor*/ SELECT actor_identity_id FROM donor_portals WHERE tenant_id=$1',[tenantId]);
   const actor=portalRow.actor_identity_id;
   await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actor]);
   const answer={db,tenantId,actor,at:new Date().toISOString()};
   const record=async(contact,action,version)=>{
    const {contactId}=contact,body={requestId:randomUUID(),action,reason:DONOR_REASON};
    await marketingOnce(answer,{operation:'donor-portal-email',contactId,body},async()=>{
     await recordMarketingDecision(answer,contact,body,version);
     return {contactId,version,action};
    });
   };
   if(choice==='stop')for(const contact of emails.toStop){
    await record(contact,'withdraw',contact.version+1);
    await recordAction(ctx,'email_stopped',contact.contactId);
   }else{
    const {own}=emails;
    let version=own.version;
    // A yes that an earlier record's no still overrides is withdrawn first: a yes is never recorded over a yes.
    if(own.consent==='granted')await record(own,'withdraw',++version);
    await record(own,'grant',++version);
    await recordAction(ctx,'email_allowed',own.contactId);
   }
   return true;
  });
 }

 async function signOut(found,session){
  if(typeof session!=='string'||!SECRET.test(session))return;
  await tenantPool.withTransaction(found.tenantId,db=>db.query(
   '/*donor:sign-out*/ UPDATE donor_sessions SET ended_at=transaction_timestamp() WHERE tenant_id=$1 AND token_sha256=$2 AND ended_at IS NULL',[found.tenantId,hashOf(session)]));
 }

 return Object.freeze({settings,saveSettings,portal,requestLink,settled,signIn,dashboard,receipt,cancelMonthly,chooseEmail,signOut});
}
