import {randomUUID} from 'node:crypto';
import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
import {currentAuditSession} from './auditContext.js';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SECRET_KEY=/password|passwd|secret|token|authorization|cookie|csrf|private[_-]?key|ciphertext/i;
const fail=message=>persistenceFail(PERSISTENCE_CODES.INVALID,message);
const refuse=message=>persistenceFail(PERSISTENCE_CODES.ISOLATION,message,{reason:'audit_context'});
const uuid=(value,label)=>{if(typeof value!=='string'||!UUID.test(value))fail(`${label} must be a UUID.`);return value.toLowerCase();};
const text=(value,label,max=200)=>{const out=typeof value==='string'?value.trim():'';if(!out||out.length>max)fail(`${label} must contain between 1 and ${max} characters.`);return out;};

export function redactAuditDetails(value,seen=new WeakSet()){
 if(value===null||value===undefined)return value;
 if(Array.isArray(value))return value.map(item=>redactAuditDetails(item,seen));
 if(typeof value!=='object')return value;
 if(seen.has(value))return '[REDACTED]';seen.add(value);
 return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,SECRET_KEY.test(key)?'[REDACTED]':redactAuditDetails(item,seen)]));
}

export function createSensitiveAuditService({tenantPool,sessionProvider=currentAuditSession,clock=()=>new Date()}={}){
 if(!tenantPool||typeof tenantPool.withTransaction!=='function')fail('A tenant PostgreSQL pool is required.');
 if(typeof sessionProvider!=='function')fail('A trusted session provider is required.');
 if(typeof clock!=='function')fail('A clock function is required.');
 const now=()=>{const value=new Date(clock());if(Number.isNaN(value.getTime()))fail('Audit clock is invalid.');return value.toISOString();};

 async function trustedActor(requestedTenant,requestedActor=null,auditSession=null){
  const session=auditSession??await sessionProvider();
  if(!session||session.tenant?.status!=='active'||session.membership?.status!=='active'||!session.identityId)refuse('A trusted active tenant session is required.');
  const tenantId=uuid(session.tenantId,'Trusted session tenant ID'),actorId=uuid(session.identityId,'Trusted session identity ID');
  if(tenantId!==uuid(requestedTenant,'Tenant ID'))refuse('Request tenant does not match the trusted session.');
  if(requestedActor!==null&&uuid(requestedActor,'Actor identity ID')!==actorId)refuse('Caller-supplied actor does not match the trusted session.');
  return {tenantId,actorId,...(session.apiKeyId?{apiKeyId:session.apiKeyId}:{})};
 }

 async function insert(session,{tenantId,actorId,apiKeyId,action,targetType,targetId,details={},transactionKey=randomUUID()}){
  await session.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[actorId]);
  await session.query("SELECT set_config('wimblo.audit_transaction_key',$1,true)",[uuid(transactionKey,'Audit transaction key')]);
  const {rows:[row]}=await session.query(
   `/*audit:sensitive:insert*/ SELECT audit_id,transaction_key,tenant_id,actor_identity_id,action,target_type,target_id,details,at FROM wimblo_platform.append_sensitive_audit($1,$2,$3,$4,$5::jsonb)`,
   [uuid(transactionKey,'Audit transaction key'),text(action,'Audit action',120),text(targetType,'Audit target type',80),text(String(targetId),'Audit target ID',200),JSON.stringify(redactAuditDetails(apiKeyId?{...details,apiKeyId}:details))]);
  return row;
 }


 async function list({tenantId,limit=50,cursor=null}={}){
  const tenant=uuid(tenantId,'Audit tenant ID');
  if(!Number.isSafeInteger(limit)||limit<1||limit>100)fail('Audit limit must be between 1 and 100.');
  let afterId=null;
  if(cursor!==null){try{const decoded=Buffer.from(cursor,'base64url').toString('utf8');if(Buffer.from(decoded).toString('base64url')!==cursor)throw new Error();const parsed=JSON.parse(decoded);if(parsed.tenantId!==tenant||!Number.isSafeInteger(parsed.afterId)||parsed.afterId<1)throw new Error();afterId=parsed.afterId;}catch{fail('Audit cursor is invalid.');}}
  return tenantPool.withTenantSession(tenant,async session=>{const {rows}=await session.query(`/*audit:list-safely*/ SELECT audit_id,transaction_key,tenant_id,actor_identity_id,action,target_type,target_id,details,at FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND action<>'volunteer.reminder_preference' AND ($2::bigint IS NULL OR audit_id<$2) ORDER BY audit_id DESC LIMIT $3`,[tenant,afterId,limit+1]);const page=rows.slice(0,limit),last=page.at(-1);return {entries:page.map(row=>({auditId:Number(row.audit_id),transactionKey:row.transaction_key,tenantId:row.tenant_id,actorIdentityId:row.actor_identity_id,action:row.action,targetType:row.target_type,targetId:row.target_id,details:redactAuditDetails(row.details??{}),at:row.at instanceof Date?row.at.toISOString():row.at})),nextCursor:rows.length>limit&&last?Buffer.from(JSON.stringify({tenantId:tenant,afterId:Number(last.audit_id)})).toString('base64url'):null};});
 }

 return Object.freeze({
  list,
  redact:redactAuditDetails,
  trustedActor,
  assertActor:async(session,tenantId,actorIdentityId,auditSession=null)=>{const trusted=await trustedActor(tenantId,actorIdentityId,auditSession);await session.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[trusted.actorId]);return trusted;},
  recordInTransaction:async(session,{tenantId,actorIdentityId,action,targetType,targetId,details,transactionKey,auditSession=null})=>{
   const trusted=await trustedActor(tenantId,actorIdentityId,auditSession);
   return insert(session,{...trusted,action,targetType,targetId,details,transactionKey});
  },
  run:async({tenantId,actorIdentityId=null,action,targetType,targetId,details={},write,auditSession=null})=>{
   const trusted=await trustedActor(tenantId,actorIdentityId,auditSession);
   if(typeof write!=='function')fail('A protected operation is required.');
   return tenantPool.withTransaction(trusted.tenantId,async session=>{
    const transactionKey=randomUUID(),result=await write(session,{transactionKey,actorIdentityId:trusted.actorId});
    const audit=await insert(session,{...trusted,action,targetType,targetId,details:typeof details==='function'?await details(result):details,transactionKey});
    return {result,audit};
   });
  }
 });
}
