// The link in every campaign email. It needs no sign-in and keeps working when Marketing or delivery is off, or the
// sender has left. Opening it changes nothing, because mail scanners open links; the button or the mail program's POST does.
import express from 'express';
import {createHash,randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {UNSUBSCRIBE_REASON} from '../persistence/campaignSendMigrations.js';
import {marketingOnce,recordMarketingDecision} from './marketingRepository.js';
import {unsubscribePage,unsubscribedPage,unsubscribeMissingPage} from './giving/givingPage.js';

const assets=fileURLToPath(new URL('./giving/assets',import.meta.url));
const TOKEN=/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.[A-Za-z0-9_-]{43}$/;
const find=async(db,tenantId,token)=>(await db.query(`/*unsubscribe:find*/ SELECT d.send_id,d.position,s.sender_name,s.actor_identity_id,r.contact_id,r.email
 FROM marketing_deliveries d JOIN marketing_sends s ON s.tenant_id=d.tenant_id AND s.send_id=d.send_id
 JOIN marketing_recipients r ON r.tenant_id=d.tenant_id AND r.campaign_id=d.campaign_id AND r.campaign_version=d.campaign_version AND r.position=d.position
 WHERE d.tenant_id=$1 AND d.unsubscribe_sha256=$2`,[tenantId,createHash('sha256').update(token).digest('hex')])).rows[0];

export function createCampaignUnsubscribeService({tenantPool,clock=()=>new Date()}){
 async function lookup({token}){
  const tenantId=TOKEN.exec(token)?.[1];
  if(!tenantId)return null;
  const row=await tenantPool.withTransaction(tenantId,db=>find(db,tenantId,token),{readOnlySnapshot:true});
  return row?{senderName:row.sender_name}:null;
 }
 async function confirm({token}){
  const tenantId=TOKEN.exec(token)?.[1];
  if(!tenantId)return null;
  return tenantPool.withTransaction(tenantId,async db=>{
   const row=await find(db,tenantId,token);
   if(!row)return null;
   // The database checks the secret itself. A history row needs a member, so it carries the sender; its fixed reason marks it as the recipient's.
   await db.query("SELECT set_config('wimblo.unsubscribe_token',$1,true),set_config('wimblo.actor_identity_id',$2,true)",[token,row.actor_identity_id]);
   const at=new Date(clock()).toISOString();
   await db.query(`/*unsubscribe:mark*/ UPDATE marketing_deliveries SET unsubscribed_at=$4::timestamptz
    WHERE tenant_id=$1 AND send_id=$2 AND position=$3 AND unsubscribed_at IS NULL`,[tenantId,row.send_id,row.position,at]);
   // This contact, and whoever has the address now if it moved to another record: the person reading that mailbox said stop.
   const {rows:contacts}=await db.query(`/*unsubscribe:contacts*/ SELECT c.contact_id,c.party_id,c.version AS contact_version,p.version AS party_version,coalesce(d.version,0) AS version
    FROM contact_points c JOIN parties p ON p.tenant_id=c.tenant_id AND p.party_id=c.party_id
    LEFT JOIN LATERAL (SELECT e.version,e.consent FROM marketing_contact_events e WHERE e.tenant_id=c.tenant_id AND e.contact_id=c.contact_id
     ORDER BY e.version DESC LIMIT 1) d ON true
    WHERE c.tenant_id=$1 AND c.type='email' AND d.consent IS DISTINCT FROM 'withdrawn' AND (c.contact_id=$2 OR c.normalized_value=$3 AND d.consent='granted')
    ORDER BY c.contact_id`,[tenantId,row.contact_id,row.email]);
   const ctx={db,tenantId,actor:row.actor_identity_id,at};
   for(const contact of contacts){
    const body={requestId:randomUUID(),action:'withdraw',reason:UNSUBSCRIBE_REASON},contactId=contact.contact_id;
    await marketingOnce(ctx,{operation:'marketing-unsubscribe',contactId,body},async()=>{
     await recordMarketingDecision(ctx,{contactId,partyId:contact.party_id,contactVersion:contact.contact_version,partyVersion:contact.party_version},body,contact.version+1);
     return {contactId,version:contact.version+1,action:'withdraw'};
    });
   }
   return {senderName:row.sender_name};
  });
 }
 return Object.freeze({lookup,confirm});
}

export function installCampaignUnsubscribeRoutes(app,{service,pageLimit,submitLimit}){
 const path='/unsubscribe/:token';
 app.use('/unsubscribe/assets',express.static(assets,{index:false,dotfiles:'deny'}));
 const page=(res,status,html)=>res.status(status).set({'Cache-Control':'no-store','X-Robots-Tag':'noindex',
  // The default, no-referrer, makes browsers send "Origin: null" with the form, which the origin check refuses.
  'Referrer-Policy':'same-origin'}).type('html').send(html);
 app.get(path,pageLimit,async(req,res)=>{
  const found=await service.lookup({token:req.params.token});
  return found?page(res,200,unsubscribePage(found)):page(res,404,unsubscribeMissingPage());
 });
 // The body is ignored: a form post and a one-click post (RFC 8058) both mean stop.
 app.post(path,submitLimit,async(req,res)=>{
  const done=await service.confirm({token:req.params.token});
  return done?page(res,200,unsubscribedPage(done)):page(res,404,unsubscribeMissingPage());
 });
}
