// Outgoing webhooks: the owner's controls, the delivery log, and the sender the background worker runs.
// The signing secret is not stored. It is derived from the server secret, so it is shown when made or replaced.
import {createHmac,randomUUID} from 'node:crypto';
import {PERSISTENCE_CODES as C,persistenceFail} from '../../persistence/contract.js';
import {managing} from './keys.js';
import {RefusedAddress,signatureFor,webhookUrl} from './outbound.js';

// Seconds to wait after each failed attempt. The attempt after the last wait is the final one.
export const BACKOFF=Object.freeze([60,300,1800,7200,21600,43200,86400]);
// This many failures in a row turns the webhook off, so a dead address is not tried for ever.
export const PAUSE_AFTER=20;
// Test pings that may wait at once.
const PINGS=3;
const iso=value=>value===null||value===undefined?null:new Date(value).toISOString();
const refuse=message=>persistenceFail(C.CONFLICT,message,{refusal:message});
const view=row=>({webhookId:row.webhook_id,url:row.url,events:row.events,enabled:row.enabled,version:row.version,
 consecutiveFailures:row.consecutive_failures,createdAt:iso(row.created_at),updatedAt:iso(row.updated_at),
 ...(row.waiting===undefined?{}:{waiting:Number(row.waiting),failed:Number(row.failed)})});
const delivery=row=>({deliveryId:row.delivery_id,type:row.event_type,subjectId:row.subject_id,status:row.status,attempts:row.attempts,
 responseStatus:row.response_status,errorCode:row.error_code,createdAt:iso(row.created_at),finishedAt:iso(row.finished_at),nextAt:iso(row.next_at)});

function address(url){
 try{return webhookUrl(url).href;}
 catch(error){
  if(!(error instanceof RefusedAddress))throw error;
  return refuse('Use a public https:// web address with a domain name. Private, local and numeric addresses are not allowed.');
 }
}

// `open` says whether the workspace's outside connections are switched on; while they are off, events wait.
// `deadlineMs` bounds one round of sending; it has to stay well under the two minutes a claimed delivery is held for.
export function createWebhooks({tenantPool,auditService,secret,sender,open=()=>true,clock=()=>new Date(),deadlineMs=30_000}){
 const access=managing({tenantPool,auditService});
 const secretFor=(tenantId,webhookId,version)=>'whsec_'+createHmac('sha256',secret).update(`${tenantId}|${webhookId}|${version}`).digest('base64url');

 const locked=async(db,tenantId,webhookId)=>{
  const {rows:[row]}=await db.query('/*hook:lock*/ SELECT * FROM crm_webhooks WHERE tenant_id=$1 AND webhook_id=$2 AND removed_at IS NULL FOR UPDATE',[tenantId,webhookId]);
  if(!row)persistenceFail(C.NOT_FOUND,'That webhook was not found.');
  return row;
 };

 const list=({auth})=>access(auth,async({db,tenantId})=>{
  const {rows}=await db.query(`/*hook:list*/ SELECT w.*,count(d.delivery_id) FILTER (WHERE d.status='pending') AS waiting,
    count(d.delivery_id) FILTER (WHERE d.status='failed') AS failed
   FROM crm_webhooks w LEFT JOIN crm_webhook_deliveries d ON d.tenant_id=w.tenant_id AND d.webhook_id=w.webhook_id
   WHERE w.tenant_id=$1 AND w.removed_at IS NULL GROUP BY w.tenant_id,w.webhook_id ORDER BY w.created_at,w.webhook_id`,[tenantId]);
  return {webhooks:rows.map(view)};
 });

 const create=({auth,body:{webhookId,url,events}})=>access(auth,async({db,tenantId,actor,audit})=>{
  const {rows:[{open}]}=await db.query('/*hook:count*/ SELECT count(*)::int AS open FROM crm_webhooks WHERE tenant_id=$1 AND removed_at IS NULL',[tenantId]);
  if(open>=10)refuse('Remove a webhook you no longer use before adding another.');
  const id=webhookId.toLowerCase();
  const {rows:[row]}=await db.query(`/*hook:create*/ INSERT INTO crm_webhooks(tenant_id,webhook_id,url,events,created_by_identity_id,updated_by_identity_id)
   VALUES($1,$2,$3,$4,$5,$5) ON CONFLICT (tenant_id,webhook_id) DO NOTHING RETURNING *`,[tenantId,id,address(url),[...new Set(events)],actor]);
  if(!row)refuse('That webhook was already added. Reload the list.');
  // The host is enough to say where data goes; a path or query can carry a token.
  await audit('api.webhook_created','webhook',id,{host:new URL(row.url).hostname,events:row.events});
  return {webhook:view(row),secret:secretFor(tenantId,id,row.secret_version)};
 });

 const change=({auth,webhookId,body})=>access(auth,async({db,tenantId,actor,audit})=>{
  const row=await locked(db,tenantId,webhookId),{action}=body;
  if(action==='test'){
   if(!row.enabled)refuse('Turn the webhook on before sending a test.');
   if(await pings(db,tenantId,webhookId)>=PINGS)tooMany();
   await db.query(`/*hook:ping*/ INSERT INTO crm_webhook_deliveries(tenant_id,delivery_id,webhook_id,event_type,subject_id) VALUES($1,$2,$3,'ping',$3)`,[tenantId,randomUUID(),webhookId]);
   await audit('api.webhook_test','webhook',webhookId,{host:new URL(row.url).hostname});
   return {webhook:view(row)};
  }
  if(row.version!==body.expectedVersion)refuse('Someone changed this webhook. Reload and try again.');
  const next={url:action==='update'&&body.url?address(body.url):row.url,events:action==='update'&&body.events?[...new Set(body.events)]:row.events,
   enabled:action==='enable'?true:['disable','remove'].includes(action)?false:row.enabled,
   secretVersion:action==='rotate'?row.secret_version+1:row.secret_version,
   failures:action==='enable'?0:row.consecutive_failures};
  const {rows:[saved]}=await db.query(`/*hook:change*/ UPDATE crm_webhooks SET url=$3,events=$4,enabled=$5,secret_version=$6,consecutive_failures=$7,
    updated_by_identity_id=$8,version=version+1,updated_at=now(),removed_at=CASE WHEN $9 THEN now() END WHERE tenant_id=$1 AND webhook_id=$2 RETURNING *`,
   [tenantId,webhookId,next.url,next.events,next.enabled,next.secretVersion,next.failures,actor,action==='remove']);
  if(action==='remove')await db.query("/*hook:cancel*/ UPDATE crm_webhook_deliveries SET status='cancelled',next_at=NULL,finished_at=now() WHERE tenant_id=$1 AND webhook_id=$2 AND status='pending'",[tenantId,webhookId]);
  await audit(`api.webhook_${action}`,'webhook',webhookId,{host:new URL(saved.url).hostname});
  return {webhook:view(saved),...(action==='rotate'?{secret:secretFor(tenantId,webhookId,saved.secret_version)}:{})};
 });

 const pings=async(db,tenantId,webhookId)=>(await db.query("/*hook:pings*/ SELECT count(*)::int AS waiting FROM crm_webhook_deliveries WHERE tenant_id=$1 AND webhook_id=$2 AND event_type='ping' AND status='pending'",[tenantId,webhookId])).rows[0].waiting;
 const tooMany=()=>refuse('Test messages are already waiting to be sent. Check the delivery log before sending more.');
 const deliveries=({auth,webhookId})=>access(auth,async({db,tenantId})=>{
  await locked(db,tenantId,webhookId);
  const {rows}=await db.query('/*hook:deliveries*/ SELECT * FROM crm_webhook_deliveries WHERE tenant_id=$1 AND webhook_id=$2 ORDER BY created_at DESC,delivery_id LIMIT 50',[tenantId,webhookId]);
  return {deliveries:rows.map(delivery)};
 });

 const retry=({auth,webhookId,deliveryId})=>access(auth,async({db,tenantId,audit})=>{
  const hook=await locked(db,tenantId,webhookId);
  if(!hook.enabled)refuse('Turn the webhook on before sending again.');
  const {rows:[row]}=await db.query(`/*hook:retry*/ UPDATE crm_webhook_deliveries SET status='pending',next_at=now(),finished_at=NULL,attempts=0
   WHERE tenant_id=$1 AND webhook_id=$2 AND delivery_id=$3 AND status IN ('failed','cancelled','delivered') RETURNING *`,[tenantId,webhookId,deliveryId]);
  if(!row)refuse('That delivery is already waiting to be sent.');
  // An old test sent again waits like a new one. Refusing here undoes the update above.
  if(row.event_type==='ping'&&await pings(db,tenantId,webhookId)>PINGS)tooMany();
  await audit('api.webhook_resent','webhook',webhookId,{deliveryId});
  return {delivery:delivery(row)};
 });

 // Claim a few due events (other workers skip them), send them side by side with no transaction open, then record
 // what happened. Old log lines are cleared first, so that happens even while sending is switched off.
 async function dispatchDue(tenantId,{limit=10}={}){
  const sendingOn=await open(tenantId);
  const claimed=await tenantPool.withTransaction(tenantId,async db=>{
   await db.query("/*hook:prune*/ DELETE FROM crm_webhook_deliveries WHERE tenant_id=$1 AND status<>'pending' AND created_at<now()-interval '30 days'",[tenantId]);
   await db.query("/*hook:prune-log*/ DELETE FROM crm_api_requests WHERE tenant_id=$1 AND at<now()-interval '30 days'",[tenantId]);
   if(!sendingOn)return [];
   const {rows}=await db.query(`/*hook:claim*/ UPDATE crm_webhook_deliveries d SET attempts=d.attempts+1,next_at=now()+interval '2 minutes'
    FROM crm_webhooks w WHERE d.tenant_id=$1 AND w.tenant_id=d.tenant_id AND w.webhook_id=d.webhook_id AND d.delivery_id IN (
     SELECT p.delivery_id FROM crm_webhook_deliveries p JOIN crm_webhooks h ON h.tenant_id=p.tenant_id AND h.webhook_id=p.webhook_id AND h.enabled
     WHERE p.tenant_id=$1 AND p.status='pending' AND p.next_at<=now() ORDER BY p.next_at,p.delivery_id LIMIT $2 FOR UPDATE OF p SKIP LOCKED)
    RETURNING d.delivery_id,d.webhook_id,d.event_type,d.subject_id,d.data,d.created_at,d.attempts,w.url,w.secret_version`,[tenantId,limit]);
   return rows;
  });
  let expired;
  const deadline=new Promise(resolve=>{expired=setTimeout(()=>resolve({ok:false,code:'TIMEOUT'}),deadlineMs);});
  const send=async item=>{
   const body=JSON.stringify({id:item.delivery_id,type:item.event_type,createdAt:iso(item.created_at),workspaceId:tenantId,data:{id:item.subject_id,...item.data}});
   const outcome=await Promise.race([sender({url:item.url,body,headers:{'Content-Type':'application/json','User-Agent':'Wimblo-Webhooks/1',
    'Wimblo-Event':item.event_type,'Wimblo-Delivery':item.delivery_id,'Wimblo-Signature':signatureFor(secretFor(tenantId,item.webhook_id,item.secret_version),body,Math.floor(new Date(clock()).getTime()/1000))}}),deadline]);
   return {item,outcome};
  };
  let outcomes;
  try{outcomes=await Promise.all(claimed.map(send));}finally{clearTimeout(expired);}
  for(const {item,outcome} of outcomes){
   await tenantPool.withTransaction(tenantId,async db=>{
    const wait=BACKOFF[item.attempts-1];
    const status=outcome.ok?'delivered':wait===undefined?'failed':'pending';
    await db.query(`/*hook:result*/ UPDATE crm_webhook_deliveries SET status=$3,next_at=CASE WHEN $3='pending' THEN now()+make_interval(secs=>$4) END,
      response_status=$5,error_code=$6,finished_at=CASE WHEN $3='pending' THEN NULL ELSE now() END
     WHERE tenant_id=$1 AND delivery_id=$2 AND status='pending'`,[tenantId,item.delivery_id,status,wait??0,outcome.status??null,outcome.ok?null:outcome.code]);
    await db.query(`/*hook:health*/ UPDATE crm_webhooks SET consecutive_failures=CASE WHEN $3 THEN 0 ELSE consecutive_failures+1 END,
      enabled=enabled AND ($3 OR consecutive_failures+1<$4),version=version+CASE WHEN enabled AND NOT $3 AND consecutive_failures+1>=$4 THEN 1 ELSE 0 END
     WHERE tenant_id=$1 AND webhook_id=$2`,[tenantId,item.webhook_id,outcome.ok,PAUSE_AFTER]);
   });
  }
  return claimed.length;
 }

 return Object.freeze({list,create,change,deliveries,retry,dispatchDue,secretFor});
}
