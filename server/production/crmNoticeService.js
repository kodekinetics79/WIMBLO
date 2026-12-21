import {requireConnectionOwner} from './crmConnectionService.js';
import {createHmac} from 'node:crypto';
import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail,assertTenantId} from '../persistence/contract.js';
import {createSensitiveAuditService} from './sensitiveAuditService.js';

const uuid=z.string().uuid();
const history=z.object({cursor:uuid.optional()}).strict();
const retryBody=z.object({expectedVersion:z.number().int().min(1).max(2147483647)}).strict();
const denied=()=>persistenceFail(C.ISOLATION,'Notice access requires a current owner session and recent MFA.');
const conflict=()=>persistenceFail(C.CONFLICT,'Notice delivery changed or is unavailable. Reload before retrying.');
const iso=value=>new Date(value).toISOString();
const fields='event_id,party_id,status,attempts,version,occurred_at,next_at';
const notice=row=>({
 eventId:row.event_id,partyId:row.party_id,status:row.status,attempts:row.attempts,
 version:row.version,occurredAt:iso(row.occurred_at),nextAt:row.next_at?iso(row.next_at):null
});
const delays=[60_000,300_000];

export function createCrmNoticeService({tenantPool,clock=()=>new Date(),secret,auditService,receiver=null}={}){
 if(typeof tenantPool?.withTransaction!=='function')throw new TypeError('Notice delivery requires tenant transactions.');
 if(receiver!==null&&(typeof receiver!=='function'||typeof secret!=='string'||Buffer.byteLength(secret.trim())<32)){
  throw new TypeError('A local receiver and signing secret are required together.');
 }
 const now=()=>new Date(clock()).getTime();
 const audit=auditService??createSensitiveAuditService({tenantPool,clock});
 const active=connection=>connection?.enabled===true&&connection.notices_enabled===true&&new Date(connection.expires_at).getTime()>now();
 const requireDelivery=connection=>{
  if(!receiver)persistenceFail(C.UNAVAILABLE,'Local notice delivery is unavailable.');
  if(!active(connection))conflict();
 };
 // Credential changes and sends take the same lock before touching notices.
 // Recheck the credential under that lock and hold it through acknowledgement.
 async function connectionFor(db,tenantId,session,send){
  if(session){
   await audit.assertActor(db,tenantId,session.identityId,session);
   const {rows:[actor]}=await db.query('SELECT public.wimblo_crm_customization_role($1::uuid) AS role',[session.identityId]);
   if(actor?.role!=='owner')denied();
  }else{
   const {rows:[core]}=await db.query('SELECT public.wimblo_crm_connection_enabled() AS enabled');
   if(core?.enabled!==true)return null;
  }
  const {rows:[connection]}=await db.query(`/*notice:connection*/ SELECT credential_id,enabled,notices_enabled,expires_at
   FROM public.crm_connections WHERE tenant_id=$1 FOR ${send?'UPDATE':'SHARE'}`,[tenantId]);
  if(session)requireConnectionOwner(session,now());
  return connection;
 }
 function record(db,session,action,targetId,details){
  return audit.recordInTransaction(db,{tenantId:session.tenantId,actorIdentityId:session.identityId,auditSession:session,
   action,targetType:'crm_notice',targetId,details});
 }
 async function list(session,input={}){
  const tenantId=requireConnectionOwner(session,now());
  const parsed=history.safeParse(input);
  const invalidPage=()=>persistenceFail(C.INVALID,'Invalid notice page. Refresh the connection.');
  if(!parsed.success)invalidPage();
  const {cursor}=parsed.data;
  return tenantPool.withTransaction(tenantId,async db=>{
   const connection=await connectionFor(db,tenantId,session,false);
   if(!connection){
    if(cursor)invalidPage();
    return {notices:[],nextCursor:null};
   }
   // Resolve the event under the current credential in SQL to preserve microsecond precision.
   const before=cursor?`AND (occurred_at,event_id)<(
    SELECT occurred_at,event_id FROM public.crm_notices
    WHERE tenant_id=$1 AND credential_id=$2 AND event_id=$3)`:'';
   const args=[tenantId,connection.credential_id];
   if(cursor)args.push(cursor);
   const {rows}=await db.query(`/*notice:history*/ SELECT ${fields} FROM public.crm_notices
    WHERE tenant_id=$1 AND credential_id=$2 ${before}
    ORDER BY occurred_at DESC,event_id DESC LIMIT 51`,args);
   // A cursor is issued only when another row exists. Rotation invalidates the old page.
   if(cursor&&!rows.length)invalidPage();
   const notices=rows.slice(0,50).map(notice);
   return {notices,nextCursor:rows.length>50?notices.at(-1).eventId:null};
  });
 }
 async function retry(session,eventId,input){
  const tenantId=requireConnectionOwner(session,now());
  if(!uuid.safeParse(eventId).success||!retryBody.safeParse(input).success)persistenceFail(C.INVALID,'Invalid notice retry.');
  return tenantPool.withTransaction(tenantId,async db=>{
   const connection=await connectionFor(db,tenantId,session,false);
   requireDelivery(connection);
   const {rows:[row]}=await db.query(`/*notice:retry*/ UPDATE public.crm_notices
    SET status='pending',attempts=0,next_at=$5,version=version+1
    WHERE tenant_id=$1 AND credential_id=$2 AND event_id=$3 AND version=$4 AND status='failed'
    RETURNING ${fields}`,[tenantId,connection.credential_id,eventId,input.expectedVersion,iso(now())]);
   if(!row)conflict();
   await record(db,session,'crm.connection.notice_retried',eventId,{version:row.version});
   return {notice:notice(row)};
  });
 }

 // Delivery is at least once. A local sink deduplicates eventId if a transaction
 // fails after acknowledgement. No receiver error, payload or signature is persisted.
 async function deliver(tenantId,credentialId,row){
  const eventId=row.event_id,partyId=row.party_id,timestamp=String(Math.floor(now()/1000));
  const body=JSON.stringify({tenantId,credentialId,eventId,partyId});
  const signature=createHmac('sha256',secret).update(timestamp+'.'+body).digest('hex');
  let timer;
  try{
   const timeout=new Promise(resolve=>{timer=setTimeout(resolve,1000);});
   const ack=await Promise.race([receiver({body,timestamp,signature}),timeout]);
   return ack?.eventId===eventId;
  }catch{return false;}
  finally{clearTimeout(timer);}
 }
 async function run(tenantId,session){
  if(!session&&!receiver)return {processed:0};
  return tenantPool.withTransaction(tenantId,async db=>{
   const connection=await connectionFor(db,tenantId,session,true);
   if(session)requireDelivery(connection);
   if(!active(connection))return {processed:0};
   const credentialId=connection.credential_id;
   const {rows}=await db.query(`/*notice:due*/ SELECT event_id,party_id,attempts,version FROM public.crm_notices
    WHERE tenant_id=$1 AND credential_id=$2 AND status='pending' AND next_at<=$3
    ORDER BY next_at,occurred_at,event_id LIMIT 10 FOR UPDATE`,[tenantId,credentialId,iso(now())]);
   let processed=0;
   for(const row of rows){
    if(!active(connection))break;
    const sent=await deliver(tenantId,credentialId,row);
    const delay=delays[row.attempts],status=sent?'sent':delay?'pending':'failed';
    const nextAt=status==='pending'?iso(now()+delay):null;
    const {rows:[saved]}=await db.query(`/*notice:result*/ UPDATE public.crm_notices
     SET status=$5,attempts=attempts+1,next_at=$6,version=version+1
     WHERE tenant_id=$1 AND credential_id=$2 AND event_id=$3 AND version=$4 AND status='pending'
     RETURNING event_id`,[tenantId,credentialId,row.event_id,row.version,status,nextAt]);
    if(!saved)conflict();
    processed++;
   }
   if(session)await record(db,session,'crm.connection.notices_dispatched',credentialId,{processed});
   return {processed};
  });
 }
 const dispatch=async session=>run(requireConnectionOwner(session,now()),session);
 const dispatchDue=async tenantId=>run(assertTenantId(tenantId),null);
 return Object.freeze({list,dispatch,retry,dispatchDue});
}
