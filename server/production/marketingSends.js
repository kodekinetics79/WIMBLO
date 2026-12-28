// Sending an approved campaign. Starting it only records it; the browser then asks for one batch after another.
// Each message is its own transaction: choose the next person, ask whether they may be emailed, record the attempt.
// Only after that commit is the provider called, and only with the address the permission check returned. The check
// cannot cover the call itself, so an opt-out recorded in between misses that one message (at most the 10-second
// provider timeout). Holding the tenant's write gate during a network call would stop everyone else's work.
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {checkContactPermissions} from './contactPermissionService.js';
import {createMarketingAccess,marketingOnce} from './marketingRepository.js';

const refuse=message=>persistenceFail(C.CONFLICT,message,{refusal:message});
const missing=()=>persistenceFail(C.NOT_FOUND,'The requested campaign was not found.');
const size=25,BATCH=25,BATCH_MS=20_000;
const stderrLog=line=>process.stderr.write(`${JSON.stringify(line)}\n`);
// The row for a message whose provider answer never came back stays "attempted". It may have arrived, so it is shown as unconfirmed.
const shown=status=>({attempted:'unconfirmed',not_sent:'notSent'})[status]??status;

const campaignSql=`SELECT c.campaign_id,c.version,c.status,c.recipient_count,c.source_digest,t.subject,t.body,
 (NOT EXISTS(SELECT 1 FROM marketing_campaigns n WHERE n.tenant_id=c.tenant_id AND n.campaign_id=c.campaign_id AND n.version>c.version)
  AND c.audience_version=(SELECT max(a.version) FROM marketing_audiences a WHERE a.tenant_id=c.tenant_id AND a.audience_id=c.audience_id)
  AND c.template_version=(SELECT max(n.version) FROM marketing_templates n WHERE n.tenant_id=c.tenant_id AND n.template_id=c.template_id)) AS is_current
 FROM marketing_campaigns c JOIN marketing_templates t ON t.tenant_id=c.tenant_id AND t.template_id=c.template_id AND t.version=c.template_version
 WHERE c.tenant_id=$1 AND c.campaign_id=$2 AND c.version=$3`;
async function approved({db,tenantId},campaignId,version){
 const {rows:[row]}=await db.query(`/*send:campaign*/ ${campaignSql}`,[tenantId,campaignId,version]);
 if(!row)missing();
 if(row.status!=='approved')refuse('Approve this campaign first.');
 return row;
}
const sendOf=async({db,tenantId},campaignId)=>(await db.query(`/*send:row*/ SELECT send_id,campaign_version,recipient_count,sender_name,postal_address,reply_to,at
 FROM marketing_sends WHERE tenant_id=$1 AND campaign_id=$2`,[tenantId,campaignId])).rows[0];
const senderView=row=>row?{senderName:row.sender_name,postalAddress:row.postal_address,replyTo:row.reply_to}:null;

async function counts({db,tenantId},send){
 const {rows}=await db.query(`/*send:counts*/ SELECT status,count(*)::int AS total,count(unsubscribed_at)::int AS unsubscribed
  FROM marketing_deliveries WHERE tenant_id=$1 AND send_id=$2 GROUP BY status`,[tenantId,send.send_id]);
 const result={sent:0,skipped:0,refused:0,notSent:0,unconfirmed:0,unsubscribed:0};
 let started=0;
 for(const row of rows){result[shown(row.status)]+=row.total;result.unsubscribed+=row.unsubscribed;started+=row.total;}
 return {...result,remaining:send.recipient_count-started};
}

// Before sending: what would happen now, person by person. The same answers are asked for again as each message leaves.
async function forecast({db,tenantId},campaignId,version){
 const {rows:recipients}=await db.query(`/*send:recipients*/ SELECT position,party_name,contact_id,contact_version FROM marketing_recipients
  WHERE tenant_id=$1 AND campaign_id=$2 AND campaign_version=$3 ORDER BY position`,[tenantId,campaignId,version]);
 const people=[];
 for(let i=0;i<recipients.length;i+=100){
  const chunk=recipients.slice(i,i+100);
  const answers=await checkContactPermissions({db,tenantId},{channel:'email',recipients:chunk.map(row=>({contactId:row.contact_id,contactVersion:row.contact_version}))});
  answers.forEach((answer,index)=>{
   people.push({partyName:chunk[index].party_name,...(answer.allowed?{outcome:'will_receive'}:{outcome:'skipped',reason:answer.reason})});
  });
 }
 return people;
}

async function claim(ctx,campaignId,sendId){
 const {db,tenantId,at}=ctx,send=await sendOf(ctx,campaignId);
 if(send?.send_id!==sendId)missing();
 // New people first, so one stubborn address cannot hold up the rest.
 const {rows:[next]}=await db.query(`/*send:next*/ SELECT r.position,r.contact_id,r.contact_version,d.status,d.attempts
  FROM marketing_recipients r LEFT JOIN marketing_deliveries d ON d.tenant_id=r.tenant_id AND d.send_id=$4 AND d.position=r.position
  WHERE r.tenant_id=$1 AND r.campaign_id=$2 AND r.campaign_version=$3 AND (d.status IS NULL OR d.status='not_sent')
  ORDER BY d.attempted_at NULLS FIRST,r.position LIMIT 1`,[tenantId,campaignId,send.campaign_version,sendId]);
 if(!next)return {kind:'done'};
 const [answer]=await checkContactPermissions({db,tenantId},{channel:'email',recipients:[{contactId:next.contact_id,contactVersion:next.contact_version}]});
 const reason=answer.allowed?null:answer.reason;
 // Workspace first, so the public page can find the row without a search across workspaces. Only the hash is kept.
 const token=reason?null:`${tenantId}.${randomBytes(32).toString('base64url')}`;
 const hash=token&&createHash('sha256').update(token).digest('hex');
 const attempts=(next.attempts??0)+(reason?0:1);
 const saved=next.status?
  await db.query(reason?
   `/*send:skip-again*/ UPDATE marketing_deliveries SET status='skipped',reason=$4,finished_at=$5::timestamptz WHERE tenant_id=$1 AND send_id=$2 AND position=$3 AND status='not_sent'`:
   `/*send:attempt-again*/ UPDATE marketing_deliveries SET status='attempted',unsubscribe_sha256=$4,attempts=attempts+1,attempted_at=$5::timestamptz,finished_at=NULL
     WHERE tenant_id=$1 AND send_id=$2 AND position=$3 AND status='not_sent'`,[tenantId,sendId,next.position,reason??hash,at]):
  await db.query(`/*send:record*/ INSERT INTO marketing_deliveries(tenant_id,send_id,campaign_id,campaign_version,position,status,reason,unsubscribe_sha256,attempts,attempted_at,finished_at)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::timestamptz,$11::timestamptz)`,
  [tenantId,sendId,campaignId,send.campaign_version,next.position,reason?'skipped':'attempted',reason,hash,attempts,reason?null:at,reason?at:null]);
 if(saved.rowCount!==1)refuse('This campaign changed. Reload before continuing.');
 if(reason)return {kind:'skipped'};
 const campaign=await approved(ctx,campaignId,send.campaign_version);
 return {kind:'attempt',position:next.position,attempts,message:{email:answer.value,token,subject:campaign.subject,body:campaign.body,...senderView(send)}};
}

export function createMarketingSendService({deliverCampaign=null,log=stderrLog,...options}){
 const {tenantPool,clock=()=>new Date()}=options;
 const access=createMarketingAccess(options);
 const on=()=>{if(!deliverCampaign)refuse('Campaign email is turned off.');};

 const status=({auth,campaignId,version,page=1})=>access(auth,false,async ctx=>{
  const {db,tenantId}=ctx,row=await approved(ctx,campaignId,version),send=await sendOf(ctx,campaignId),offset=(page-1)*size;
  const base={campaignId,version,delivery:deliverCampaign?'on':'off',current:row.is_current,sourceDigest:row.source_digest,recipientCount:send?.recipient_count??row.recipient_count,page};
  if(!send){
   const people=await forecast(ctx,campaignId,version);
   const skipped=people.filter(person=>person.reason),reasons=new Map();
   for(const {reason} of skipped)reasons.set(reason,(reasons.get(reason)??0)+1);
   const listed=[...skipped,...people.filter(person=>!person.reason)];
   const {rows:[last]}=await db.query(`/*send:last*/ SELECT sender_name,postal_address,reply_to FROM marketing_sends WHERE tenant_id=$1 ORDER BY at DESC LIMIT 1`,[tenantId]);
   return {...base,send:null,defaults:senderView(last),willReceive:people.length-skipped.length,
    reasons:[...reasons].map(([reason,count])=>({reason,count})),people:listed.slice(offset,offset+size),hasMore:listed.length>offset+size};
  }
  const {rows}=await db.query(`/*send:people*/ SELECT r.party_name,d.status,d.reason,d.unsubscribed_at IS NOT NULL AS unsubscribed
   FROM marketing_recipients r LEFT JOIN marketing_deliveries d ON d.tenant_id=r.tenant_id AND d.send_id=$4 AND d.position=r.position
   WHERE r.tenant_id=$1 AND r.campaign_id=$2 AND r.campaign_version=$3
   ORDER BY coalesce(d.status,'waiting')='sent',coalesce(d.status,'waiting')='waiting',r.position LIMIT 26 OFFSET $5`,
  [tenantId,campaignId,send.campaign_version,send.send_id,offset]);
  return {...base,send:{sendId:send.send_id,version:send.campaign_version,at:new Date(send.at).toISOString(),...senderView(send),counts:await counts(ctx,send)},
   people:rows.slice(0,size).map(r=>({partyName:r.party_name,outcome:r.status?shown(r.status):'waiting',...(r.reason?{reason:r.reason}:{}),...(r.unsubscribed?{unsubscribed:true}:{})})),
   hasMore:rows.length>size};
 });

 const start=({auth,campaignId,body})=>access(auth,true,ctx=>marketingOnce(ctx,{operation:'marketing-campaign-send',campaignId,body},async()=>{
  on();
  const {db,tenantId,actor,at}=ctx,{requestId,expectedVersion,sourceDigest,senderName,postalAddress,replyTo}=body;
  if(await sendOf(ctx,campaignId))refuse('This campaign was already sent. Make a new campaign to write again.');
  const row=await approved(ctx,campaignId,expectedVersion);
  if(!row.is_current||row.source_digest!==sourceDigest)refuse('This campaign, its audience or its template changed. Approve it again before sending.');
  const sendId=randomUUID(),recipientCount=row.recipient_count;
  await db.query(`/*send:start*/ INSERT INTO marketing_sends(tenant_id,send_id,campaign_id,campaign_version,recipient_count,sender_name,postal_address,reply_to,actor_identity_id,request_id,at)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::timestamptz)`,[tenantId,sendId,campaignId,expectedVersion,recipientCount,senderName,postalAddress,replyTo,actor,requestId,at]);
  await ctx.audit(requestId,'marketing.campaign_send_started','marketing_campaign',campaignId,{version:expectedVersion,sendId,recipientCount});
  return {campaignId,version:expectedVersion,sendId,recipientCount};
 }));

 async function deliver(message){
  try{await deliverCampaign(message);return 'sent';}
  catch(error){
   // Only Postmark's own error code proves that nothing was sent; an HTTP error without one may come from something in between.
   // 406: this address bounced, complained or was suppressed there. Asking again cannot help.
   if(error?.refused===true&&Number.isInteger(error.errorCode))return error.errorCode===406?'refused':'not_sent';
   return 'unconfirmed';
  }
 }

 async function next({auth,campaignId,body:{sendId}}){
  on();
  const began=clock().getTime();
  let stopped=null;
  for(let messages=0;messages<BATCH&&clock().getTime()-began<BATCH_MS;){
   const step=await access(auth,true,ctx=>claim(ctx,campaignId,sendId));
   if(step.kind==='done')break;
   if(step.kind==='skipped')continue;
   messages++;
   const outcome=await deliver(step.message);
   try{
    await tenantPool.withTransaction(auth.tenantId,db=>db.query(`/*send:outcome*/ UPDATE marketing_deliveries SET status=$5,finished_at=$6::timestamptz
     WHERE tenant_id=$1 AND send_id=$2 AND position=$3 AND attempts=$4 AND status='attempted'`,
    [auth.tenantId,sendId,step.position,step.attempts,outcome,new Date(clock()).toISOString()]));
   }catch{
    // The attempt stays on disk, so this message is never sent again. IDs only: no name and no address.
    log({level:'error',event:'campaign_outcome_not_saved',tenantId:auth.tenantId,sendId,position:step.position,outcome});
    stopped='unconfirmed';
    break;
   }
   if(outcome==='not_sent'||outcome==='unconfirmed'){stopped=outcome==='not_sent'?'notSent':outcome;break;}
  }
  return access(auth,false,async ctx=>{
   const send=await sendOf(ctx,campaignId);
   if(send?.send_id!==sendId)missing();
   const totals=await counts(ctx,send);
   return {sendId,stopped,done:totals.remaining===0&&totals.notSent===0,counts:totals};
  });
 }
 return Object.freeze({status,start,next});
}
