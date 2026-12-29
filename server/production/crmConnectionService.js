import {createHash,createHmac,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';

const uuid=z.string().uuid();
const actions=['issue','rotate','revoke','enableNotices','disableNotices','enableDonations','disableDonations'];
const ttl=90*86400000;
// How far the clock of a sender may be from ours, in seconds.
const SIGNED_FOR=300;
const invalid=()=>persistenceFail(C.INVALID,'Invalid connection request.');
const conflict=()=>persistenceFail(C.CONFLICT,'The connection changed or the action is unavailable.');
const denied=()=>persistenceFail(C.ISOLATION,'A recently verified Core owner is required.');
function unauthorized(){
 const error=new Error('A valid connection credential is required.');
 error.status=401;error.code='INVALID_CREDENTIAL';throw error;
}
const hash=value=>createHash('sha256').update(value).digest('hex');
const equal=(actual,expected)=>{
 if(typeof actual!=='string'||actual.length!==expected.length)return false;
 const bytes=Buffer.from(actual);
 return bytes.length===expected.length&&timingSafeEqual(bytes,Buffer.from(expected));
};
const summary=row=>row?{
 credentialId:row.credential_id,version:Number(row.version),enabled:row.enabled,noticesEnabled:row.notices_enabled,donationsEnabled:row.donations_enabled,
 updatedAt:new Date(row.updated_at).toISOString(),expiresAt:new Date(row.expires_at).toISOString()
}:null;
const columns='credential_id,version,enabled,notices_enabled,donations_enabled,updated_at,expires_at';
const read=async(session,tenantId,write=false)=>(await session.query(
 '/*connection:read*/ SELECT '+columns+',key_hash FROM public.crm_connections WHERE tenant_id=$1 FOR '+(write?'UPDATE':'SHARE'),
 [tenantId])).rows[0];

export function requireConnectionOwner(session,now){
 const {identityId,tenantId,identity,tenant,membership,membershipVersion,mfaVerifiedAt,recentAuthenticatedAt}=session??{};
 const fresh=value=>{
  const age=now-Date.parse(value);
  return Number.isFinite(age)&&age>=0&&age<=900_000;
 };
 if(!uuid.safeParse(identityId).success||!uuid.safeParse(tenantId).success||
    identity?.identityId!==identityId||identity.status!=='active'||tenant?.tenantId!==tenantId||tenant.status!=='active'||
    membership?.identityId!==identityId||membership.tenantId!==tenantId||membership.status!=='active'||
    membership.role!=='owner'||!Number.isSafeInteger(membershipVersion)||membershipVersion<1||
    membership.version!==membershipVersion||!fresh(mfaVerifiedAt)||!fresh(recentAuthenticatedAt))denied();
 return tenantId;
}

export function createCrmConnectionService({tenantPool,clock=()=>new Date(),secret,auditService,receiver=null,open=async()=>true}={}){
 if(!tenantPool?.withTransaction||!auditService?.assertActor||!auditService?.recordInTransaction||
    typeof secret!=='string'||Buffer.byteLength(secret)<32||typeof clock!=='function')
  throw new TypeError('Connection transactions, audit, signing secret and clock are required.');
 const receiverAvailable=typeof receiver==='function';
 const now=()=>{
  const time=new Date(clock()).getTime();
  if(!Number.isFinite(time))persistenceFail(C.UNAVAILABLE,'Connection clock unavailable.');
  return time;
 };
 const sign=(purpose,value)=>createHmac('sha256',secret).update('wimblo/connection/v1/'+purpose+'/'+value).digest('base64url');
 function issue(tenantId,id){
  const body=['wmb1',tenantId,id,randomBytes(32).toString('base64url')].join('.');
  return body+'.'+sign('bearer',body);
 }
 function verify(credential){
  if(typeof credential!=='string'||credential.length>200)unauthorized();
  const parts=credential.split('.');
  const [prefix,tenantId,id,nonce,signature]=parts;
  if(parts.length!==5||prefix!=='wmb1'||!uuid.safeParse(tenantId).success||!uuid.safeParse(id).success||
    !/^[A-Za-z0-9_-]{43}$/.test(nonce)||!equal(signature,sign('bearer',parts.slice(0,4).join('.'))))unauthorized();
  return {tenantId,id};
 }

 const ownerTransaction=({tenantId,actorIdentityId,auditSession},write,fn)=>{
  if(requireConnectionOwner(auditSession,now())!==tenantId||auditSession.identityId!==actorIdentityId)denied();
  return tenantPool.withTransaction(tenantId,async session=>{
   await auditService.assertActor(session,tenantId,actorIdentityId,auditSession);
   const {rows:[actor]}=await session.query('SELECT public.wimblo_crm_customization_role($1::uuid) AS role',[actorIdentityId]);
   if(actor?.role!=='owner')denied();
   const row=await read(session,tenantId,write),time=now();
   // Owner authentication may have aged while waiting for delivery or a competing edit.
   requireConnectionOwner(auditSession,time);
   return fn(session,row,time);
  });
 };

 const getConnection=input=>ownerTransaction(input,false,(_,row)=>({connection:summary(row),receiverAvailable}));

 async function changeConnection(input){
  const {tenantId,actorIdentityId,auditSession,action,expectedVersion}=input;
  if(!actions.includes(action)||!Number.isSafeInteger(expectedVersion)||expectedVersion<0)invalid();
  return ownerTransaction(input,true,async(session,current,time)=>{
   if(Number(current?.version??0)!==expectedVersion)conflict();
   if(action==='issue'?current?.enabled:!current?.enabled)conflict();
   if(['enableNotices','enableDonations'].includes(action)&&!(new Date(current.expires_at).getTime()>time))conflict();
   if(action==='enableDonations'?current.donations_enabled:action==='disableDonations'&&!current.donations_enabled)conflict();
   if(action==='enableNotices'){
    if(current.notices_enabled)conflict();
    if(!receiverAvailable)persistenceFail(C.UNAVAILABLE,'Notice delivery is unavailable.');
   }
   if(action==='disableNotices'&&!current.notices_enabled)conflict();
   const fresh=action==='issue'||action==='rotate',enabled=action!=='revoke';
   const id=fresh?randomUUID():current.credential_id;
   const credential=fresh?issue(tenantId,id):null;
   const digest=fresh?hash(credential):enabled?current.key_hash:null;
   const at=new Date(time).toISOString(),expires=fresh?new Date(time+ttl).toISOString():current.expires_at;
   // A new credential starts with neither right; otherwise an action changes only the one that it names.
   const right=(name,on,off)=>action===on||!fresh&&enabled&&action!==off&&current[name];
   const values=[tenantId,id,digest,enabled,right('notices_enabled','enableNotices','disableNotices'),at,expires,expectedVersion,
    right('donations_enabled','enableDonations','disableDonations')];
   const {rows:[saved]}=await session.query(current?
    `/*connection:save*/ UPDATE public.crm_connections SET credential_id=$2,key_hash=$3,enabled=$4,
     notices_enabled=$5,donations_enabled=$9,updated_at=$6,expires_at=$7,version=version+1
     WHERE tenant_id=$1 AND version=$8 RETURNING ${columns}`:
    `/*connection:save*/ INSERT INTO public.crm_connections
     (tenant_id,credential_id,key_hash,enabled,notices_enabled,updated_at,expires_at,version,donations_enabled)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::int+1,$9) ON CONFLICT (tenant_id) DO NOTHING RETURNING ${columns}`,values);
   if(!saved)conflict();
   if(['rotate','revoke','disableNotices'].includes(action)){
    await session.query(
     `UPDATE public.crm_notices SET status='cancelled',next_at=NULL,version=version+1
      WHERE tenant_id=$1 AND credential_id=$2 AND status IN ('pending','failed')`,[tenantId,current.credential_id]);
   }
   await auditService.recordInTransaction(session,{tenantId,actorIdentityId,auditSession,
    action:'crm.connection.'+action,targetType:'crm_connection',targetId:id,
    details:{fromVersion:expectedVersion,toVersion:Number(saved.version),enabled,noticesEnabled:saved.notices_enabled,donationsEnabled:saved.donations_enabled}});
   return {connection:summary(saved),...(credential?{credential}:{})};
  });
 }

 // Runs fn in the workspace of a credential that is current, enabled and not expired. Every refusal reads the same.
 async function withCredential(credential,fn,reading=false){
  const {tenantId,id}=verify(credential);
  try{
   return await tenantPool.withTransaction(tenantId,async session=>{
    const {rows:[state]}=await session.query('SELECT public.wimblo_crm_connection_enabled() AS enabled');
    if(state?.enabled!==true)persistenceFail(C.ISOLATION,'Connection is unavailable.');
    const row=await read(session,tenantId);
    if(!row?.enabled||row.credential_id!==id||!equal(row.key_hash,hash(credential))||
       !(new Date(row.expires_at).getTime()>now())||!await open(tenantId,reading))persistenceFail(C.ISOLATION,'Connection is unavailable.');
    return fn(session,{tenantId,id,donationsEnabled:row.donations_enabled});
   });
  }catch(error){
   if(error?.code===C.ISOLATION||error?.code===C.NOT_FOUND)unauthorized();
   throw error;
  }
 }
 // A request signed with the credential instead of carrying it. The sender names the first four parts; only this server can
 // work out the fifth, so the names alone, or a copy of the database, sign nothing.
 async function withSignedRequest({key,timestamp,signature,body},fn){
  if(typeof key!=='string'||key.length>200||key.split('.').length!==4||!/^\d{10}$/.test(timestamp)||!Buffer.isBuffer(body))unauthorized();
  const credential=key+'.'+sign('bearer',key),time=now();
  if(!equal(signature,createHmac('sha256',credential).update(timestamp+'.').update(body).digest('hex'))||
     Math.abs(Math.floor(time/1000)-Number(timestamp))>SIGNED_FOR)unauthorized();
  return withCredential(credential,(session,{tenantId,donationsEnabled})=>fn(session,{tenantId,time,donationsEnabled}));
 }

 async function listRelationships({credential,limit=25,cursor=null}){
  return withCredential(credential,async(session,{tenantId,id})=>{
    if(!Number.isSafeInteger(limit)||limit<1||limit>100)invalid();
    const pageToken=partyId=>partyId+'.'+sign('cursor',[tenantId,id,partyId].join('.'));
    let after=null;
    if(cursor!==null){
     if(typeof cursor!=='string'||cursor.length>128)invalid();
     after=cursor.split('.')[0];
     if(!uuid.safeParse(after).success||!equal(cursor,pageToken(after)))invalid();
    }
    const {rows}=await session.query(
     `/*connection:relationships*/ SELECT party_id,party_type,display_name,status FROM public.parties
      WHERE tenant_id=$1 AND status='active' AND ($2::uuid IS NULL OR party_id>$2)
      ORDER BY party_id LIMIT $3`,[tenantId,after,limit+1]);
    const relationships=rows.slice(0,limit).map(party=>({
     partyId:party.party_id,partyType:party.party_type,displayName:party.display_name,status:party.status
    }));
    return {relationships,nextCursor:rows.length>limit?pageToken(relationships.at(-1).partyId):null};
  },true);
 }
 return Object.freeze({getConnection,changeConnection,listRelationships,withSignedRequest});
}
