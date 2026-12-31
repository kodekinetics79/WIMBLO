// Texting: settings, consent, single texts and replies, the inbox and text campaigns. A message is recorded as
// attempted, and committed, before the provider is called, so a lost answer can never cause a second send.
import {randomUUID} from 'node:crypto';
import {PERSISTENCE_CODES as C,persistenceFail} from '../../persistence/contract.js';
import {estimate,MAX_SMS,quietAt,segments,toE164,withStopNotice} from '../../../shared/sms.js';
import {activeMarketingParty,createMarketingAccess} from '../marketingRepository.js';
import {currentAudience} from '../marketingDefinitions.js';
import {resolveParty} from '../partyGroup.js';
import {OPTED_OUT_CODE} from './smsProvider.js';
import {
 attemptedSince,blockReason,BLOCKED,contactsWithNumber,DEFAULT_SETTINGS,iso,messageView,missing,recordConsent,refuse,settingsOf,stoppedByThem,timeZoneOf
} from './textingRepository.js';

const BATCH=25,BATCH_MS=20_000,MAX_RECIPIENTS=5000,PAGE=25;
const stderrLog=line=>process.stderr.write(`${JSON.stringify(line)}\n`);
const invalid=message=>persistenceFail(C.INVALID,message);
const clock12=minutes=>`${String(Math.floor(minutes/60)).padStart(2,'0')}:${String(minutes%60).padStart(2,'0')}`;

export function createTextingService({smsProvider=null,secrets=null,appOrigin,log=stderrLog,...options}){
 const {tenantPool,clock=()=>new Date()}=options;
 const staffMay=command=>command==='staff';
 const core=createMarketingAccess({...options,module:'core',staffMay}),campaign=createMarketingAccess({...options,module:'marketing'});
 const now=()=>new Date(clock()).toISOString();
 const hooks=(tenantId,messageId)=>`${appOrigin}/sms-hooks/${tenantId}/status/${messageId}`;

 // Everything that must be true of the workspace before any message leaves it.
 async function ready(ctx){
  const settings=await settingsOf(ctx);
  if(!smsProvider||!secrets||!settings.enabled)refuse('Texting is turned off. An owner or administrator can set it up in Texting settings.');
  return settings;
 }
 const NO_ZONE='Set your workspace time zone in Workspace settings before turning texting on. Quiet hours follow it.';
 async function zoneRefusal(ctx,settings){
  const zone=await timeZoneOf(ctx);
  if(!zone)return NO_ZONE;
  return quietAt(new Date(ctx.at),zone,{start:settings.quiet_start,end:settings.quiet_end})
   ?`It is quiet hours in your workspace. Texts can be sent after ${clock12(settings.quiet_end)}.`:null;
 }
 const credentials=(tenantId,settings)=>({accountSid:settings.account_sid,authToken:secrets.open(tenantId,settings.token_cipher),
  from:settings.from_number,messagingServiceSid:settings.messaging_service_sid});

 function settingsView(tenantId,row,{timeZone,used,role}){
  const secret=role!=='staff';
  return {enabled:row.enabled,available:Boolean(smsProvider&&secrets),countryCode:row.country_code,quietStart:row.quiet_start,quietEnd:row.quiet_end,
   dailyLimit:row.daily_limit,priceMicros:row.price_micros,helpReply:row.help_reply??'',version:row.version,timeZone,usedToday:used,
   ...(secret?{accountSid:row.account_sid??'',fromNumber:row.from_number??'',messagingServiceSid:row.messaging_service_sid??'',
    hasToken:Boolean(row.token_cipher),inboundUrl:`${appOrigin}/sms-hooks/${tenantId}/inbound`}:{})};
 }
 const readSettings=async(ctx,role)=>settingsView(ctx.tenantId,await settingsOf(ctx),
  {timeZone:await timeZoneOf(ctx),used:await attemptedSince(ctx,ctx.at),role});

 const settings=({auth})=>core(auth,false,ctx=>readSettings(ctx,auth.membership.role));

 const saveSettings=({auth,body})=>core(auth,true,async ctx=>{
  const {db,tenantId,actor,at}=ctx,row=await settingsOf(ctx);
  if(!secrets)refuse('Texting cannot be set up until the server has its encryption key.');
  if(body.expectedVersion!==row.version)persistenceFail(C.CONFLICT,'These settings changed. Reload before saving.');
  const token=body.authToken?secrets.seal(tenantId,body.authToken):row.token_cipher;
  const from=body.fromNumber?toE164(body.fromNumber,body.countryCode):null;
  if(body.fromNumber&&!from)invalid('Enter the sending number with its country code, like +15550101234.');
  const accountSid=body.accountSid||null,service=body.messagingServiceSid||null;
  if(body.enabled&&!(accountSid&&token&&(from||service)))refuse('Add the account SID, auth token and a sending number or messaging service first.');
  if(body.enabled&&!await timeZoneOf(ctx))refuse(NO_ZONE);
  // Keep the account being replaced, so a STOP it signs is still believed.
  const old=row.account_sid&&row.token_cipher?secrets.tryOpen(tenantId,row.token_cipher):null;
  // Correcting the token of a newly entered account must not push out the account before it.
  const correcting=accountSid===row.account_sid&&row.prior_account_sid&&row.prior_account_sid!==accountSid;
  const replaced=old&&!correcting&&(accountSid!==row.account_sid||body.authToken&&body.authToken!==old);
  const prior=replaced?[row.account_sid,row.token_cipher]:[row.prior_account_sid??null,row.prior_token_cipher??null];
  const version=row.version+1;
  const values=[tenantId,body.enabled,accountSid,token,from,service,body.countryCode,body.quietStart,body.quietEnd,body.dailyLimit,
   body.priceMicros,body.helpReply||null,version,actor,at];
  if(row!==DEFAULT_SETTINGS)values.push(...prior);
  await db.query(row===DEFAULT_SETTINGS?
   `/*sms:settings-new*/ INSERT INTO sms_settings(tenant_id,enabled,account_sid,token_cipher,from_number,messaging_service_sid,country_code,quiet_start,
     quiet_end,daily_limit,price_micros,help_reply,version,actor_identity_id,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::timestamptz)`:
   `/*sms:settings-save*/ UPDATE sms_settings SET enabled=$2,account_sid=$3,token_cipher=$4,from_number=$5,messaging_service_sid=$6,country_code=$7,
     quiet_start=$8,quiet_end=$9,daily_limit=$10,price_micros=$11,help_reply=$12,version=$13,actor_identity_id=$14,updated_at=$15::timestamptz,
     prior_account_sid=$16,prior_token_cipher=$17 WHERE tenant_id=$1`,values);
  // Which settings changed, never their values.
  await ctx.audit(randomUUID(),'texting.settings_saved','texting_settings',tenantId,{version,enabled:body.enabled,tokenChanged:Boolean(body.authToken)});
  return readSettings(ctx,auth.membership.role);
 });

 // A person's numbers, whether each may be texted, and the messages with them.
 async function numbersOf(ctx,ids,countryCode){
  const {db,tenantId}=ctx;
  const {rows}=await db.query(`/*sms:numbers*/ SELECT contact_id,party_id,display_value,normalized_value,is_primary FROM contact_points
   WHERE tenant_id=$1 AND party_id=ANY($2::uuid[]) AND type='phone' AND status='active' AND import_retired_at IS NULL ORDER BY is_primary DESC,contact_id`,[tenantId,ids]);
  const numbers=[];
  for(const row of rows){
   const phone=toE164(row.normalized_value,countryCode);
   const reason=phone?await blockReason(ctx,phone,row.party_id,row.contact_id):'no_phone';
   const stopped=Boolean(reason&&phone&&await stoppedByThem(ctx,phone));
   numbers.push({contactId:row.contact_id,partyId:row.party_id,display:row.display_value,phone,allowed:!reason,...(reason?{reason}:{}),...(stopped?{stopped}:{})});
  }
  return numbers;
 }
 const person=({auth,partyId})=>core(auth,false,async ctx=>{
  const {db,tenantId}=ctx,party=await resolveParty(db,tenantId,partyId);
  if(!party)missing();
  const row=await settingsOf(ctx),numbers=await numbersOf(ctx,party.ids,row.country_code);
  const phones=numbers.map(number=>number.phone).filter(Boolean);
  const {rows:messages}=await db.query(`/*sms:person*/ SELECT * FROM sms_messages WHERE tenant_id=$1 AND (party_id=ANY($2::uuid[]) OR party_id IS NULL AND phone=ANY($3::text[]))
   ORDER BY created_at DESC,message_id LIMIT 50`,[tenantId,party.ids,phones]);
  const {rows:history}=await db.query(`/*sms:answers*/ SELECT phone,version,action,source,reason,at FROM sms_consent_events
   WHERE tenant_id=$1 AND (party_id=ANY($2::uuid[]) OR phone=ANY($3::text[])) ORDER BY at DESC,version DESC LIMIT 50`,[tenantId,party.ids,phones]);
  return {enabled:Boolean(smsProvider&&secrets&&row.enabled),priceMicros:row.price_micros,numbers,
   messages:messages.map(messageView).reverse(),history:history.map(event=>({phone:event.phone,action:event.action,source:event.source,reason:event.reason,at:iso(event.at)}))};
 });

 const consent=({auth,body:{contactId,action,reason}})=>core(auth,true,async ctx=>{
  const {db,tenantId,actor,at}=ctx;
  const {rows:[contact]}=await db.query(`/*sms:contact*/ SELECT contact_id,party_id,normalized_value,status FROM contact_points
   WHERE tenant_id=$1 AND contact_id=$2 AND type='phone' AND import_retired_at IS NULL`,[tenantId,contactId]);
  if(!contact)missing();
  const phone=toE164(contact.normalized_value,(await settingsOf(ctx)).country_code);
  if(!phone)refuse('This number cannot receive texts. Add it with its country code.');
  if(action==='grant'){
   const block=await blockReason(ctx,phone,contact.party_id,contact.contact_id);
   if(block==='held'||block==='inactive')refuse(BLOCKED[block]);
   if(await stoppedByThem(ctx,phone))refuse('They sent STOP. Only they can turn texts back on, by texting START to your number.');
  }
  await recordConsent(ctx,{phone,action,source:'staff',reason,partyId:contact.party_id,contactId,actor,at});
  await ctx.audit(randomUUID(),`texting.consent_${action==='grant'?'granted':'withdrawn'}`,'party',contact.party_id,{contactId});
  return {contactId,phone,action};
 },'staff');

 async function deliver(message){
  try{const {sid}=await smsProvider.send(message);return {status:'sent',sid};}
  catch(error){
   if(error?.refused===true)return {status:'failed',errorCode:error.errorCode};
   if(error?.retry===true)return {status:'not_sent',errorCode:error.errorCode};
   return {status:'unconfirmed'};
  }
 }
 // What the provider said. A status report may already have arrived, so only a message still attempted is changed.
 async function record(tenantId,messageId,phone,outcome){
  await tenantPool.withTransaction(tenantId,async db=>{
   await db.query('SELECT public.wimblo_crm_write_gate()');
   const at=now();
   await db.query(`/*sms:outcome*/ UPDATE sms_messages SET status=$3,provider_sid=coalesce(provider_sid,$4),error_code=$5,updated_at=$6::timestamptz
    WHERE tenant_id=$1 AND message_id=$2 AND status='attempted'`,[tenantId,messageId,outcome.status,outcome.sid??null,outcome.errorCode??null,at]);
   if(outcome.errorCode===OPTED_OUT_CODE)await recordConsent({db,tenantId},{phone,action:'withdraw',source:'provider',reason:'The text provider says this number opted out',at});
  });
 }
 async function dispatch(tenantId,messageId,message){
  const outcome=await deliver({...message,statusCallback:hooks(tenantId,messageId)});
  try{await record(tenantId,messageId,message.to,outcome);}
  // The row stays attempted, so it is never sent again. IDs only.
  catch{log({level:'error',event:'sms_outcome_not_saved',tenantId,messageId,outcome:outcome.status});return {status:'unconfirmed'};}
  return outcome;
 }
 const readMessage=async(ctx,messageId)=>messageView((await ctx.db.query('/*sms:message*/ SELECT * FROM sms_messages WHERE tenant_id=$1 AND message_id=$2',[ctx.tenantId,messageId])).rows[0]);

 // Who a reply to this number would reach: the person last in the conversation, only while they still hold it.
 async function replyTarget(ctx,phone,countryCode){
  const {db,tenantId}=ctx;
  const {rows:[last]}=await db.query(`/*sms:last*/ SELECT party_id FROM sms_messages WHERE tenant_id=$1 AND phone=$2 AND status NOT IN ('queued','skipped')
    ORDER BY created_at DESC,message_id LIMIT 1`,[tenantId,phone]);
  if(!last)missing();
  if(!last.party_id)return {phone,partyId:null,contactId:null};
  // After a merge the reply belongs to the record the person is now.
  const {survivorId}=await resolveParty(db,tenantId,last.party_id);
  const holders=(await contactsWithNumber(ctx,phone,countryCode)).filter(c=>c.status==='active'&&c.survivor_id===survivorId);
  return {phone,partyId:survivorId,contactId:holders.find(c=>c.party_id===survivorId)?.contact_id??null,moved:!holders.length};
 }

 // To a person's number (contactId), or a reply to a number that wrote in (phone). requestId makes a repeat harmless.
 async function send({auth,body:{requestId,contactId=null,phone=null,body}}){
  const step=await core(auth,true,async ctx=>{
   const {db,tenantId,actor,at}=ctx;
   const {rows:[prior]}=await db.query('/*sms:replay*/ SELECT * FROM sms_messages WHERE tenant_id=$1 AND request_id=$2',[tenantId,requestId]);
   if(prior){
    if(prior.actor_identity_id!==actor||prior.body!==body||phone&&prior.phone!==phone||contactId&&prior.contact_id!==contactId)
     persistenceFail(C.CONFLICT,'This request was already used.');
    return {replay:{...messageView(prior),replayed:true}};
   }
   const row=await ready(ctx);
   let target;
   if(contactId){
    const {rows:[contact]}=await db.query(`/*sms:send-contact*/ SELECT contact_id,party_id,normalized_value FROM contact_points
     WHERE tenant_id=$1 AND contact_id=$2 AND type='phone'`,[tenantId,contactId]);
    if(!contact)missing();
    target={phone:toE164(contact.normalized_value,row.country_code),partyId:contact.party_id,contactId:contact.contact_id};
    if(!target.phone)refuse('This number cannot receive texts. Add it with its country code.');
   }else{
    target=await replyTarget(ctx,phone,row.country_code);
    if(target.moved)refuse(BLOCKED.moved);
   }
   const quiet=await zoneRefusal(ctx,row);
   if(quiet)refuse(quiet);
   const block=await blockReason(ctx,target.phone,target.partyId,target.contactId);
   if(block)refuse(BLOCKED[block]);
   if(await attemptedSince(ctx,at)>=row.daily_limit)refuse('The daily text limit is reached. Try again tomorrow.');
   const messageId=randomUUID();
   await db.query(`/*sms:send*/ INSERT INTO sms_messages(tenant_id,message_id,direction,phone,party_id,contact_id,body,segments,status,actor_identity_id,request_id,created_at,attempted_at,updated_at)
    VALUES($1,$2,'out',$3,$4,$5,$6,$7,'attempted',$8,$9,$10::timestamptz,$10::timestamptz,$10::timestamptz)`,
   [tenantId,messageId,target.phone,target.partyId,target.contactId,body,segments(body).count,actor,requestId,at]);
   await ctx.audit(requestId,'texting.message_sent','sms_message',messageId,{partyId:target.partyId,segments:segments(body).count});
   return {messageId,message:{...credentials(tenantId,row),to:target.phone,body}};
  },'staff');
  if(step.replay)return step.replay;
  await dispatch(auth.tenantId,step.messageId,step.message);
  return core(auth,false,async ctx=>({...await readMessage(ctx,step.messageId),replayed:false}));
 }

 const inbox=({auth,page=1})=>core(auth,false,async ctx=>{
  const {db,tenantId}=ctx;
  const {rows}=await db.query(`/*sms:inbox*/ SELECT l.*,u.unread,
     (public.wimblo_crm_party_group(l.party_id))[1] AS survivor_id,
     (SELECT p.display_name FROM parties p WHERE p.tenant_id=$1 AND p.party_id=(public.wimblo_crm_party_group(l.party_id))[1]) AS party_name
    FROM (SELECT DISTINCT ON (phone) * FROM sms_messages WHERE tenant_id=$1 AND status NOT IN ('queued','skipped') ORDER BY phone,created_at DESC,message_id) l
    JOIN LATERAL (SELECT count(*)::int AS unread FROM sms_messages m WHERE m.tenant_id=$1 AND m.phone=l.phone AND m.direction='in' AND m.read_at IS NULL) u ON true
    -- Only conversations where someone wrote back.
    WHERE EXISTS(SELECT 1 FROM sms_messages i WHERE i.tenant_id=$1 AND i.phone=l.phone AND i.direction='in')
    ORDER BY u.unread>0 DESC,l.created_at DESC,l.phone LIMIT ${PAGE+1} OFFSET $2`,[tenantId,(page-1)*PAGE]);
  return {page,hasMore:rows.length>PAGE,conversations:rows.slice(0,PAGE).map(row=>({phone:row.phone,partyId:row.survivor_id??null,
   partyName:row.party_name??null,unread:row.unread,last:messageView(row)}))};
 });

 // Opening a conversation marks what the other side wrote as read.
 const thread=({auth,body:{phone}})=>core(auth,true,async ctx=>{
  const {db,tenantId,at}=ctx;
  const {rows}=await db.query(`/*sms:thread*/ SELECT * FROM sms_messages WHERE tenant_id=$1 AND phone=$2 AND status NOT IN ('queued','skipped')
   ORDER BY created_at DESC,message_id LIMIT 100`,[tenantId,phone]);
  if(!rows.length)missing();
  await db.query(`/*sms:read*/ UPDATE sms_messages SET read_at=$3::timestamptz WHERE tenant_id=$1 AND phone=$2 AND direction='in' AND read_at IS NULL`,[tenantId,phone,at]);
  const target=await replyTarget(ctx,phone,(await settingsOf(ctx)).country_code),partyId=target.partyId;
  const reason=target.moved?'moved':await blockReason(ctx,phone,partyId,target.contactId);
  return {phone,partyId,allowed:!reason,...(reason?{reason}:{}),messages:rows.map(messageView).reverse()};
 },'staff');

 // Everyone the saved audience matches now, with their main phone number and whether it may be texted.
 async function audienceRecipients(ctx,audienceId,version,countryCode){
  const {db,tenantId}=ctx,audience=await currentAudience(ctx,audienceId,version);
  if(audience.giving&&!await ctx.allows('fundraising','read'))refuse('A giving filter needs Fundraising to be on.');
  const {rows}=await db.query(`/*sms:audience*/ SELECT p.party_id,c.contact_id,c.normalized_value
    FROM parties p
    LEFT JOIN organizations org ON org.tenant_id=p.tenant_id AND org.party_id=p.party_id
    LEFT JOIN people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
    LEFT JOIN crm_party_profiles profile ON profile.tenant_id=p.tenant_id AND profile.party_id=p.party_id
    LEFT JOIN LATERAL (SELECT contact_id,normalized_value FROM contact_points WHERE tenant_id=p.tenant_id AND party_id=p.party_id
      AND type='phone' AND status='active' AND import_retired_at IS NULL ORDER BY is_primary DESC,contact_id LIMIT 1) c ON true
    WHERE p.tenant_id=$1 AND ${activeMarketingParty} AND ($2::text='all' OR p.party_type=$2)
     AND ($3::text IS NULL OR $3=ANY(profile.tags)) AND ($4::text IS NULL OR $4=ANY(profile.lists))
     AND public.wimblo_crm_giving_match(p.party_id,$5::text,$6::date,$7::bigint)
    ORDER BY p.party_id LIMIT ${MAX_RECIPIENTS+1}`,
  [tenantId,audience.partyType,audience.tag,audience.list,audience.giving?.rule??null,audience.giving?.since??null,audience.giving?.minimumCents??null]);
  if(rows.length>MAX_RECIPIENTS)refuse(`This audience is larger than ${MAX_RECIPIENTS} records. Narrow it first.`);
  const reasons=new Map(),skip=reason=>reasons.set(reason,(reasons.get(reason)??0)+1);
  const numbered=[],seen=new Set();
  for(const row of rows){
   const phone=row.contact_id?toE164(row.normalized_value,countryCode):null;
   if(!phone)skip('no_phone');
   else if(seen.has(phone))skip('shared_number');
   else{seen.add(phone);numbered.push({partyId:row.party_id,contactId:row.contact_id,phone});}
  }
  const recipients=[];
  if(numbered.length){
   const {rows:answers}=await db.query(`/*sms:audience-consent*/ SELECT ordinality::int AS n,public.wimblo_crm_sms_block(phone,party,contact) AS reason
    FROM unnest($1::text[],$2::uuid[],$3::uuid[]) WITH ORDINALITY AS r(phone,party,contact,ordinality) ORDER BY ordinality`,
   [numbered.map(r=>r.phone),numbered.map(r=>r.partyId),numbered.map(r=>r.contactId)]);
   answers.forEach((answer,index)=>answer.reason?skip(answer.reason):recipients.push(numbered[index]));
  }
  return {recipients,matched:rows.length,reasons:[...reasons].map(([reason,count])=>({reason,count}))};
 }

 const preview=({auth,body:{audienceId,version,body}})=>campaign(auth,true,async ctx=>{
  const row=await settingsOf(ctx),message=withStopNotice(body);
  if(message.length>MAX_SMS)invalid('Shorten the message.');
  const {recipients,matched,reasons}=await audienceRecipients(ctx,audienceId,version,row.country_code);
  return {body:message,matched,willReceive:recipients.length,reasons,estimate:estimate(message,recipients.length,row.price_micros),
   quiet:await zoneRefusal(ctx,row),remainingToday:Math.max(0,row.daily_limit-await attemptedSince(ctx,ctx.at)),
   enabled:Boolean(smsProvider&&secrets&&row.enabled)};
 });

 const campaignView=async(ctx,campaignId)=>{
  const {db,tenantId}=ctx;
  const {rows:[row]}=await db.query('/*sms:campaign*/ SELECT * FROM sms_campaigns WHERE tenant_id=$1 AND campaign_id=$2',[tenantId,campaignId]);
  if(!row)missing();
  const {rows}=await db.query(`/*sms:campaign-counts*/ SELECT status,count(*)::int AS total FROM sms_messages WHERE tenant_id=$1 AND campaign_id=$2 GROUP BY status`,[tenantId,campaignId]);
  const counts={queued:0,sent:0,delivered:0,undelivered:0,failed:0,notSent:0,unconfirmed:0,skipped:0};
  for(const {status,total} of rows)counts[{attempted:'unconfirmed',not_sent:'notSent'}[status]??status]+=total;
  return {campaignId,name:row.name,body:row.body,recipientCount:row.recipient_count,at:iso(row.at),counts,done:counts.queued===0&&counts.notSent===0};
 };
 const campaigns=({auth,page=1})=>campaign(auth,false,async ctx=>{
  const {rows}=await ctx.db.query(`/*sms:campaigns*/ SELECT campaign_id FROM sms_campaigns WHERE tenant_id=$1 ORDER BY at DESC,campaign_id LIMIT 11 OFFSET $2`,
   [ctx.tenantId,(page-1)*10]);
  const list=[];
  for(const row of rows.slice(0,10))list.push(await campaignView(ctx,row.campaign_id));
  return {page,hasMore:rows.length>10,campaigns:list};
 });

 const start=({auth,body:{requestId,name,audienceId,version,body,expectedCount}})=>campaign(auth,true,async ctx=>{
  const {db,tenantId,actor,at}=ctx,message=withStopNotice(body);
  const {rows:[prior]}=await db.query('/*sms:campaign-replay*/ SELECT campaign_id,name,body,actor_identity_id FROM sms_campaigns WHERE tenant_id=$1 AND request_id=$2',[tenantId,requestId]);
  if(prior){
   if(prior.actor_identity_id!==actor||prior.name!==name||prior.body!==message)persistenceFail(C.CONFLICT,'This request was already used.');
   return {...await campaignView(ctx,prior.campaign_id),replayed:true};
  }
  const row=await ready(ctx);
  if(message.length>MAX_SMS)invalid('Shorten the message.');
  const {recipients}=await audienceRecipients(ctx,audienceId,version,row.country_code);
  if(!recipients.length)refuse('No one in this audience has agreed to be texted.');
  if(recipients.length!==expectedCount)refuse('Who would receive this changed. Check the preview again.');
  const campaignId=randomUUID(),count=segments(message).count;
  await db.query(`/*sms:campaign-new*/ INSERT INTO sms_campaigns(tenant_id,campaign_id,name,audience_id,audience_version,body,recipient_count,actor_identity_id,request_id,at)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::timestamptz)`,[tenantId,campaignId,name,audienceId,version,message,recipients.length,actor,requestId,at]);
  await db.query(`/*sms:campaign-queue*/ INSERT INTO sms_messages(tenant_id,message_id,direction,phone,party_id,contact_id,campaign_id,body,segments,status,actor_identity_id,created_at,updated_at)
   SELECT $1,gen_random_uuid(),'out',phone,party,contact,$2,$3,$4,'queued',$5,$6::timestamptz,$6::timestamptz
   FROM unnest($7::text[],$8::uuid[],$9::uuid[]) AS r(phone,party,contact)`,
  [tenantId,campaignId,message,count,actor,at,recipients.map(r=>r.phone),recipients.map(r=>r.partyId),recipients.map(r=>r.contactId)]);
  await ctx.audit(requestId,'texting.campaign_started','sms_campaign',campaignId,{recipientCount:recipients.length,segments:count});
  return {...await campaignView(ctx,campaignId),replayed:false};
 });

 // Claims the next waiting message and asks again whether it may go. Quiet hours and the limit stop the run.
 async function claim(ctx,campaignId){
  const {db,tenantId,at}=ctx,row=await ready(ctx);
  const {rows:[next]}=await db.query(`/*sms:next*/ SELECT message_id,phone,party_id,contact_id,body,status FROM sms_messages
   WHERE tenant_id=$1 AND campaign_id=$2 AND status IN ('queued','not_sent') ORDER BY attempted_at NULLS FIRST,message_id LIMIT 1`,[tenantId,campaignId]);
  if(!next)return {kind:'done'};
  let block=await blockReason(ctx,next.phone,next.party_id,next.contact_id);
  if(!block){
   const {rows:[contact]}=await db.query('/*sms:current*/ SELECT normalized_value FROM contact_points WHERE tenant_id=$1 AND contact_id=$2',[tenantId,next.contact_id]);
   if(toE164(contact?.normalized_value,row.country_code)!==next.phone)block='inactive';
  }
  if(block){
   await db.query(`/*sms:skip*/ UPDATE sms_messages SET status='skipped',reason=$3,updated_at=$4::timestamptz WHERE tenant_id=$1 AND message_id=$2`,[tenantId,next.message_id,block,at]);
   return {kind:'skipped'};
  }
  // Skipping sends nothing, so it happens even when quiet hours or the limit hold the rest back.
  if(await zoneRefusal(ctx,row))return {kind:'stop',stopped:'quietHours'};
  if(await attemptedSince(ctx,at)>=row.daily_limit)return {kind:'stop',stopped:'dailyLimit'};
  await db.query(`/*sms:claim*/ UPDATE sms_messages SET status='attempted',attempted_at=$3::timestamptz,updated_at=$3::timestamptz WHERE tenant_id=$1 AND message_id=$2`,[tenantId,next.message_id,at]);
  return {kind:'attempt',messageId:next.message_id,message:{...credentials(tenantId,row),to:next.phone,body:next.body}};
 }

 async function next({auth,campaignId}){
  const began=clock().getTime();
  let stopped=null;
  for(let messages=0;messages<BATCH&&clock().getTime()-began<BATCH_MS;){
   const step=await campaign(auth,true,ctx=>claim(ctx,campaignId));
   if(step.kind==='done')break;
   if(step.kind==='stop'){stopped=step.stopped;break;}
   if(step.kind==='skipped')continue;
   messages++;
   const {status}=await dispatch(auth.tenantId,step.messageId,step.message);
   if(status==='not_sent'||status==='unconfirmed'){stopped=status==='not_sent'?'notSent':status;break;}
  }
  return campaign(auth,false,async ctx=>({...await campaignView(ctx,campaignId),stopped}));
 }

 return Object.freeze({settings,saveSettings,person,consent,send,inbox,thread,preview,campaigns,start,next});
}
