// What the provider tells us: a text someone sent, and what became of one we sent. Both are proven by the provider's
// signature over the public address and every field, using that workspace's own token. An opt-out is recorded even
// when texting is switched off, and the token just replaced or disconnected is still believed for an opt-out.
import {randomUUID} from 'node:crypto';
import {keywordOf,segments,toE164} from '../../../shared/sms.js';
import {OPTED_OUT_CODE} from './smsProvider.js';
import {contactsWithNumber,FOLLOWS,recordConsent,settingsOf} from './textingRepository.js';
import {resolveParty} from '../partyGroup.js';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const xml=value=>value.replace(/[<>&]/g,character=>({'<':'&lt;','>':'&gt;','&':'&amp;'})[character]);
export const twiml=reply=>`<?xml version="1.0" encoding="UTF-8"?><Response>${reply?`<Message>${xml(reply)}</Message>`:''}</Response>`;

export function createTextingWebhooks({tenantPool,smsProvider=null,secrets=null,appOrigin,clock=()=>new Date()}){
 // Null unless the request is signed with this workspace's token and names its account.
 async function open(tenantId,path,{params,signature},work){
  if(!smsProvider||!secrets||!UUID.test(tenantId))return null;
  return tenantPool.withTransaction(tenantId,async db=>{
   const settings=await settingsOf({db,tenantId});
   const signedBy=(accountSid,cipher)=>{
    const authToken=cipher&&params.AccountSid===accountSid?secrets.tryOpen(tenantId,cipher):null;
    return Boolean(authToken)&&smsProvider.verify({authToken,url:appOrigin+path,params,signature});
   };
   const current=signedBy(settings.account_sid,settings.token_cipher);
   if(!current&&!signedBy(settings.prior_account_sid,settings.prior_token_cipher))return null;
   await db.query('SELECT public.wimblo_crm_write_gate()');
   return work({db,tenantId,settings,current,at:new Date(clock()).toISOString()});
  });
 }

 const inbound=(tenantId,request)=>open(tenantId,`/sms-hooks/${tenantId}/inbound`,request,async ctx=>{
  const {db,settings,at}=ctx,{params}=request,sid=String(params.MessageSid??'');
  const body=String(params.Body??'').slice(0,1600);
  // The provider's own opt-out handling says what it did, and it has already answered the person.
  const optOut=String(params.OptOutType??'').toLowerCase(),handled=['stop','start','help'].includes(optOut);
  const keyword=handled?optOut:keywordOf(body);
  if(!ctx.current&&keyword!=='stop')return null;
  const phone=toE164(params.From,settings.country_code);
  if(!phone||!/^[A-Za-z0-9]{1,64}$/.test(sid))return {reply:''};
  const {rows:[seen]}=await db.query('/*sms:seen*/ SELECT 1 FROM sms_messages WHERE tenant_id=$1 AND provider_sid=$2',[tenantId,sid]);
  if(seen)return {reply:''};
  const contacts=await contactsWithNumber(ctx,phone,settings.country_code),holders=contacts.filter(c=>c.status==='active');
  // A shared number: the person we last wrote to, otherwise the first match.
  const {rows:[last]}=await db.query(`/*sms:last-out*/ SELECT party_id FROM sms_messages WHERE tenant_id=$1 AND phone=$2 AND direction='out' AND party_id IS NOT NULL
   ORDER BY created_at DESC,message_id LIMIT 1`,[tenantId,phone]);
  const lastParty=last?(await resolveParty(db,tenantId,last.party_id))?.survivorId:null;
  const match=holders.find(c=>c.survivor_id===lastParty)??holders[0]??contacts[0];
  const partyId=match?.survivor_id??null,contactId=match&&match.survivor_id===match.party_id?match.contact_id:null;
  await db.query(`/*sms:inbound*/ INSERT INTO sms_messages(tenant_id,message_id,direction,phone,party_id,contact_id,body,segments,status,provider_sid,created_at,updated_at)
   VALUES($1,$2,'in',$3,$4,$5,$6,$7,'received',$8,$9::timestamptz,$9::timestamptz)`,
  [tenantId,randomUUID(),phone,partyId,contactId,body,segments(body).count,sid,at]);
  const answer={phone,source:'keyword',at};
  if(keyword==='stop')await recordConsent(ctx,{...answer,action:'withdraw',reason:`Replied ${body.trim().slice(0,40)} by text`,partyId,contactId});
  if(keyword==='start'){
   const people=new Map(holders.map(c=>[c.survivor_id,c]));
   if(!people.size)await recordConsent(ctx,{...answer,action:'grant',reason:'Replied START by text'});
   for(const [survivor,c] of people)await recordConsent(ctx,{...answer,action:'grant',reason:'Replied START by text',partyId:survivor,
    contactId:survivor===c.party_id?c.contact_id:null});
  }
  return {reply:keyword==='help'&&!handled?settings.help_reply??'':''};
 });

 const status=(tenantId,messageId,request)=>open(tenantId,`/sms-hooks/${tenantId}/status/${messageId}`,request,async({db,at,current})=>{
  if(!current)return null;
  if(!UUID.test(messageId))return {};
  const {params}=request,reported=String(params.MessageStatus??''),sid=String(params.MessageSid??'');
  const errorCode=/^\d{1,6}$/.test(params.ErrorCode??'')?Number(params.ErrorCode):null;
  if(!FOLLOWS[reported]||!/^[A-Za-z0-9]{1,64}$/.test(sid))return {};
  const {rows:[row]}=await db.query(`/*sms:report*/ UPDATE sms_messages SET status=$3,provider_sid=coalesce(provider_sid,$4),error_code=coalesce($5,error_code),updated_at=$6::timestamptz
   WHERE tenant_id=$1 AND message_id=$2 AND direction='out' AND status=ANY($7::text[]) AND (provider_sid IS NULL OR provider_sid=$4) RETURNING phone`,
  [tenantId,messageId,reported,sid,errorCode,at,FOLLOWS[reported]]);
  if(row&&errorCode===OPTED_OUT_CODE)await recordConsent({db,tenantId},{phone:row.phone,action:'withdraw',source:'provider',reason:'The text provider says this number opted out',at});
  return {};
 });
 return Object.freeze({inbound,status});
}
