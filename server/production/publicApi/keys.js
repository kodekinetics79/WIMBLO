// API keys. A key is shown once; only its hash is kept. A request made with a key acts as the person who made the key,
// so it is revoked for good when that person's role or status changes, their password or authenticator changes, or
// they are signed out everywhere (see wimblo_crm_api_key_stamp).
import {createHash,createHmac,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {PERSISTENCE_CODES as C,persistenceFail} from '../../persistence/contract.js';

const CREDENTIAL=/^wmk1\.([0-9a-f]{8}-[0-9a-f-]{27})\.([0-9a-f]{8}-[0-9a-f-]{27})\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/;
const MANAGERS=['owner','admin'];
const sha256=value=>createHash('sha256').update(value).digest('hex');
const same=(a,b)=>{const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y);};
const iso=value=>value===null||value===undefined?null:new Date(value).toISOString();
const view=row=>({keyId:row.key_id,name:row.name,scopes:row.scopes,createdAt:iso(row.created_at),expiresAt:iso(row.expires_at),
 lastUsedAt:iso(row.last_used_at),revokedAt:iso(row.revoked_at),createdByIdentityId:row.created_by_identity_id,
 ...(row.recent_requests===undefined?{}:{requests30Days:Number(row.recent_requests),refused30Days:Number(row.refused_requests)})});

// One change by a signed-in owner or administrator: their session, their current role, one transaction.
export function managing({tenantPool,auditService}){
 return (auth,run)=>{
  const role=auth?.membership?.role;
  const refuse=()=>persistenceFail(C.ISOLATION,'Only an owner or administrator can manage developer access.');
  if(!auth?.tenantId||!auth.identityId||auth.tenant?.status!=='active'||auth.membership?.status!=='active'||!MANAGERS.includes(role))refuse();
  const {tenantId,identityId:actor}=auth;
  return tenantPool.withTransaction(tenantId,async db=>{
   await auditService.assertActor(db,tenantId,actor,auth);
   const {rows:[current]}=await db.query('/*api:actor*/ SELECT public.wimblo_crm_customization_role($1::uuid) AS role',[actor]);
   if(current?.role!==role)refuse();
   const audit=(action,targetType,targetId,details)=>auditService.recordInTransaction(db,{tenantId,actorIdentityId:actor,auditSession:auth,transactionKey:randomUUID(),action,targetType,targetId,details});
   return run({db,tenantId,actor,audit});
  });
 };
}

export function createApiKeys({tenantPool,auditService,secret,clock=()=>new Date()}){
 const access=managing({tenantPool,auditService});
 const sign=body=>createHmac('sha256',secret).update(body).digest('base64url');
 // Revokes, so that nothing brings them back, every key whose maker has changed since they made it.
 const stop=(db,tenantId,keyId=null)=>db.query(`/*api:stale*/ UPDATE crm_api_keys SET revoked_at=now(),revoked_by_identity_id=created_by_identity_id,key_hash=NULL
  WHERE tenant_id=$1 AND ($2::uuid IS NULL OR key_id=$2) AND revoked_at IS NULL AND creator_stamp IS DISTINCT FROM public.wimblo_crm_api_key_stamp(created_by_identity_id)`,[tenantId,keyId]);
 const prune=(db,tenantId)=>db.query("/*api:prune*/ DELETE FROM crm_api_requests WHERE tenant_id=$1 AND at<now()-interval '30 days'",[tenantId]);

 const list=({auth})=>access(auth,async({db,tenantId})=>{
  await prune(db,tenantId);
  await stop(db,tenantId);
  const {rows:keys}=await db.query(`/*api:keys*/ SELECT k.*,count(r.request_id) AS recent_requests,count(r.request_id) FILTER (WHERE r.status>=400) AS refused_requests
   FROM crm_api_keys k LEFT JOIN crm_api_requests r ON r.tenant_id=k.tenant_id AND r.key_id=k.key_id
   WHERE k.tenant_id=$1 GROUP BY k.tenant_id,k.key_id ORDER BY k.created_at DESC,k.key_id LIMIT 200`,[tenantId]);
  const {rows:log}=await db.query('/*api:log*/ SELECT key_id,at,method,route,status FROM crm_api_requests WHERE tenant_id=$1 ORDER BY at DESC,request_id LIMIT 50',[tenantId]);
  return {keys:keys.map(view),requests:log.map(row=>({keyId:row.key_id,at:iso(row.at),method:row.method,route:row.route,status:row.status}))};
 });

 const create=({auth,body:{keyId,name,scopes,expiresInDays=null}})=>access(auth,async({db,tenantId,actor,audit})=>{
  await stop(db,tenantId);
  const {rows:[{open}]}=await db.query('/*api:open-count*/ SELECT count(*)::int AS open FROM crm_api_keys WHERE tenant_id=$1 AND revoked_at IS NULL',[tenantId]);
  if(open>=25)persistenceFail(C.CONFLICT,'Turn off a key you no longer use before making another.',{refusal:'Turn off a key you no longer use before making another.'});
  const id=keyId.toLowerCase(),body=`wmk1.${tenantId}.${id}.${randomBytes(32).toString('base64url')}`,key=`${body}.${sign(body)}`;
  const expiresAt=expiresInDays===null?null:new Date(new Date(clock()).getTime()+expiresInDays*86400000).toISOString();
  // The key was shown only to the request that made it, so asking again with the same ID cannot show it again.
  const {rows:[row]}=await db.query(`/*api:create*/ INSERT INTO crm_api_keys(tenant_id,key_id,name,scopes,key_hash,created_by_identity_id,creator_stamp,expires_at)
   VALUES($1,$2,$3,$4,$5,$6,public.wimblo_crm_api_key_stamp($6),$7) ON CONFLICT (tenant_id,key_id) DO NOTHING RETURNING *`,[tenantId,id,name,[...new Set(scopes)],sha256(key),actor,expiresAt]);
  if(!row)persistenceFail(C.CONFLICT,'That key was already made. Reload the list.',{refusal:'That key was already made. Reload the list.'});
  await audit('api.key_created','api_key',id,{scopes:row.scopes,expiresAt});
  return {key,record:view(row)};
 });

 const revoke=({auth,keyId})=>access(auth,async({db,tenantId,actor,audit})=>{
  const {rows:[row]}=await db.query(`/*api:revoke*/ UPDATE crm_api_keys SET revoked_at=now(),revoked_by_identity_id=$3,key_hash=NULL
   WHERE tenant_id=$1 AND key_id=$2 AND revoked_at IS NULL RETURNING *`,[tenantId,keyId,actor]);
  if(!row)persistenceFail(C.NOT_FOUND,'That key was not found or is already turned off.');
  await audit('api.key_revoked','api_key',keyId,{});
  return {record:view(row)};
 });

 // Nothing reaches the database unless this server signed the credential. Every failure looks the same.
 async function authenticate(credential){
  const match=CREDENTIAL.exec(credential??'');
  if(!match)return null;
  const [,tenantId,keyId,random,signature]=match;
  if(!same(sign(`wmk1.${tenantId}.${keyId}.${random}`),signature))return null;
  return tenantPool.withTransaction(tenantId,async db=>{
   const {rows:[row]}=await db.query(`/*api:key*/ SELECT key_hash,scopes,created_by_identity_id,public.wimblo_crm_customization_role(created_by_identity_id) AS role,
     creator_stamp IS DISTINCT FROM public.wimblo_crm_api_key_stamp(created_by_identity_id) AS stale
    FROM crm_api_keys WHERE tenant_id=$1 AND key_id=$2 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>now())`,[tenantId,keyId]);
   if(!row?.key_hash||!same(row.key_hash,sha256(credential)))return null;
   if(row.stale){await stop(db,tenantId,keyId);return null;}
   if(!MANAGERS.includes(row.role))return null;
   await db.query("/*api:used*/ UPDATE crm_api_keys SET last_used_at=now() WHERE tenant_id=$1 AND key_id=$2 AND (last_used_at IS NULL OR last_used_at<now()-interval '1 minute')",[tenantId,keyId]);
   const auth=Object.freeze({tenantId,identityId:row.created_by_identity_id,tenant:{status:'active'},
    membership:{status:'active',role:row.role},apiKeyId:keyId,recentAuthenticatedAt:new Date(clock()).toISOString()});
   return {auth,keyId,scopes:row.scopes};
  });
 }

 const record=({tenantId,keyId,method,route,status})=>tenantPool.withTransaction(tenantId,db=>db.query(
  '/*api:record*/ INSERT INTO crm_api_requests(tenant_id,request_id,key_id,method,route,status) VALUES($1,$2,$3,$4,$5,$6)',
  [tenantId,randomUUID(),keyId,method,route,status]));

 return Object.freeze({list,create,revoke,authenticate,record});
}
