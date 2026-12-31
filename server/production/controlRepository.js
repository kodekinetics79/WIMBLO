import {corePermissions,createCoreTeamRepository} from './coreTeams.js';
import {createHash} from 'node:crypto';
import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
import {redactAuditDetails} from './sensitiveAuditService.js';
import {identitySecurityBinding} from './mfaService.js';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HASH=/^[a-f0-9]{64}$/;
const IDENTITY_STATUSES=new Set(['active','suspended','closed']);
const MEMBERSHIP_STATUSES=new Set(['active','suspended','revoked']);
const ROLES=new Set(['owner','admin','staff','viewer','helper']);
const MFA_STATES=new Set(['required','enrolling','active','recovery_required','disabled']);
const CHALLENGE_PURPOSES=new Set(['enrollment','sign_in','recovery','step_up']);

const fail=(message)=>persistenceFail(PERSISTENCE_CODES.INVALID,message);
const uuid=(value,label)=>{if(typeof value!=='string'||!UUID.test(value))fail(`${label} must be a UUID.`);return value.toLowerCase();};
const version=(value,label='Expected version')=>{if(!Number.isSafeInteger(value)||value<1)fail(`${label} must be a positive integer.`);return value;};
const text=(value,label,max=320)=>{const out=typeof value==='string'?value.trim():'';if(!out||out.length>max)fail(`${label} must contain between 1 and ${max} characters.`);return out;};
const email=value=>{
 const out=text(value,'Email',320).toLowerCase();
 if(!/^[^\s@]+@[^\s@]+$/.test(out))fail('Email must be valid.');
 return out;
};
const oneOf=(value,allowed,label)=>{if(!allowed.has(value))fail(`${label} is invalid.`);return value;};
const date=(value,label)=>{
 const parsed=value instanceof Date?new Date(value):new Date(value);
 if(Number.isNaN(parsed.getTime()))fail(`${label} must be a valid timestamp.`);
 return parsed.toISOString();
};
const nullableDate=value=>value===null||value===undefined?null:date(value,'Timestamp');
const digest=value=>{
 const secret=text(value,'Opaque token',4096);
 return createHash('sha256').update(secret,'utf8').digest('hex');
};
const hash=value=>{if(typeof value!=='string'||!HASH.test(value))fail('Hash must be a lower-case SHA-256 value.');return value;};
const iso=value=>value instanceof Date?value.toISOString():value;
const json=value=>value===undefined?{}:value;

const mapIdentity=row=>row?{
 identityId:row.identity_id,
 normalizedEmail:row.normalized_email,
 displayName:row.display_name,
 passwordHash:row.password_hash,
 status:row.status,
 securityVersion:Number(row.security_version),
 createdAt:iso(row.created_at),
 updatedAt:iso(row.updated_at)
}:null;

const mapMembership=row=>row?{
 ...corePermissions(row),
 membershipId:row.membership_id,
 tenantId:row.tenant_id,
 identityId:row.identity_id,
 role:row.role,
 status:row.status,
 version:Number(row.version),
 createdAt:iso(row.created_at),
 updatedAt:iso(row.updated_at)
}:null;

const mapInvitation=row=>row?{
 invitationId:row.invitation_id,
 tenantId:row.tenant_id,
 normalizedEmail:row.normalized_email,
 role:row.role,
 status:row.status,
 createdBy:row.created_by,
 consumedBy:row.consumed_by,
 expiresAt:iso(row.expires_at),
 consumedAt:iso(row.consumed_at),
 revokedAt:iso(row.revoked_at),
 version:Number(row.version),
 createdAt:iso(row.created_at)
}:null;

const mapMfa=row=>row?{
 identityId:row.identity_id,
 state:row.state,
 secretCiphertext:row.secret_ciphertext,
 enrolledAt:iso(row.enrolled_at),
 version:Number(row.version),
 updatedAt:iso(row.updated_at)
}:null;

const mapChallenge=row=>row?{
 challengeId:row.challenge_id,
 identityId:row.identity_id,
 purpose:row.purpose,
 challengeHash:row.challenge_hash,
 attempts:Number(row.attempts),
 expiresAt:iso(row.expires_at),
 completedAt:iso(row.completed_at),
 createdAt:iso(row.created_at)
}:null;

const mapSession=row=>row?{
 csrfHash:row.csrf_hash,
 tenantId:row.tenant_id,
 identityId:row.identity_id,
 membershipVersion:Number(row.membership_version),
 securityVersion:Number(row.security_version),
 mfaVerifiedAt:iso(row.mfa_verified_at),
 recentAuthenticatedAt:iso(row.recent_authenticated_at),
 createdAt:iso(row.created_at),
 expiresAt:iso(row.expires_at),
 revokedAt:iso(row.revoked_at),
 ssoTenantId:row.sso_tenant_id??null
}:null;

const auditDetails=value=>redactAuditDetails(value);

const mapAudit=row=>row?{
 auditId:Number(row.audit_id),
 tenantId:row.tenant_id,
 identityId:row.identity_id,
 actorIdentityId:row.actor_identity_id,
 action:row.action,
 targetType:row.target_type,
 targetId:row.target_id,
 details:row.details,
 at:iso(row.at)
}:null;

export function createControlRepository({pool,clock=()=>new Date()}={}){
 if(!pool||typeof pool.withAdminSession!=='function')fail('A control-plane PostgreSQL pool is required.');
 if(typeof clock!=='function')fail('A clock function is required.');

 const currentTime=()=>date(clock(),'Clock value');
 const read=fn=>pool.withAdminSession(fn);
 const transaction=fn=>pool.withAdminSession(async session=>{
  await session.query('BEGIN');
  try{
   const result=await fn(session);
   await session.query('COMMIT');
   return result;
  }catch(error){
   await session.query('ROLLBACK').catch(()=>{});
   throw error;
  }
 });

 async function appendAuditWith(session,{tenantId=null,identityId=null,actorIdentityId=null,action,targetType,targetId,details={},at=currentTime()}){
  const values=[
   tenantId===null?null:uuid(tenantId,'Audit tenant ID'),
   identityId===null?null:uuid(identityId,'Audit identity ID'),
   actorIdentityId===null?null:uuid(actorIdentityId,'Audit actor identity ID'),
   text(action,'Audit action',120),text(targetType,'Audit target type',80),text(String(targetId),'Audit target ID',200),JSON.stringify(json(details)),date(at,'Audit timestamp')
  ];
  const {rows}=await session.query(
   `INSERT INTO wimblo_platform.control_audit(tenant_id,identity_id,actor_identity_id,action,target_type,target_id,details,at)
    VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::timestamptz)
    RETURNING audit_id,tenant_id,identity_id,actor_identity_id,action,target_type,target_id,details,at`,values);
  return mapAudit(rows[0]);
 }

 async function appendAudit(entry){return transaction(session=>appendAuditWith(session,entry));}

 async function listTenantAudit({tenantId,limit=50,cursor=null}={}){
  const tenant=uuid(tenantId,'Audit tenant ID');
  if(!Number.isSafeInteger(limit)||limit<1||limit>100)fail('Audit limit must be between 1 and 100.');
  let afterId=null;
  if(cursor!==null){try{const decoded=Buffer.from(cursor,'base64url').toString('utf8');if(Buffer.from(decoded).toString('base64url')!==cursor)throw new Error();const parsed=JSON.parse(decoded);if(parsed.tenantId!==tenant||!Number.isSafeInteger(parsed.afterId)||parsed.afterId<1)throw new Error();afterId=parsed.afterId;}catch{fail('Audit cursor is invalid.');}}
  return read(async session=>{const {rows}=await session.query(`/*audit:list-safely*/ SELECT audit_id,tenant_id,identity_id,actor_identity_id,action,target_type,target_id,details,at FROM wimblo_platform.sensitive_audit WHERE tenant_id=$1 AND action<>'volunteer.reminder_preference' AND ($2::bigint IS NULL OR audit_id<$2) ORDER BY audit_id DESC LIMIT $3`,[tenant,afterId,limit+1]);const page=rows.slice(0,limit),last=page.at(-1);return {entries:page.map(row=>({...mapAudit(row),details:auditDetails(row.details??{})})),nextCursor:rows.length>limit&&last?Buffer.from(JSON.stringify({tenantId:tenant,afterId:Number(last.audit_id)})).toString('base64url'):null};});
 }


 async function createIdentity({identityId,email:rawEmail,displayName,passwordHash,status='active',actorIdentityId=null}){
  const id=uuid(identityId,'Identity ID'),normalizedEmail=email(rawEmail),createdAt=currentTime();
  return transaction(async session=>{
   const {rows}=await session.query(
    `INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash,status,created_at,updated_at)
     VALUES($1,$2,$3,$4,$5,$6::timestamptz,$6::timestamptz)
     RETURNING identity_id,normalized_email,display_name,password_hash,status,security_version,created_at,updated_at`,
    [id,normalizedEmail,text(displayName,'Display name',200),text(passwordHash,'Password hash',4096),oneOf(status,IDENTITY_STATUSES,'Identity status'),createdAt]);
   await appendAuditWith(session,{identityId:id,actorIdentityId,action:'identity.created',targetType:'identity',targetId:id,at:createdAt});
   return mapIdentity(rows[0]);
  });
 }

 async function findIdentityByEmail(rawEmail){
  const {rows}=await read(session=>session.query(
   `SELECT identity_id,normalized_email,display_name,password_hash,status,security_version,created_at,updated_at
    FROM wimblo_platform.global_identities WHERE normalized_email=$1`,[email(rawEmail)]));
  return mapIdentity(rows[0]);
 }

 async function getIdentity(identityId){
  const id=uuid(identityId,'Identity ID');
  const {rows}=await read(session=>session.query(
   `SELECT identity_id,normalized_email,display_name,password_hash,status,security_version,created_at,updated_at
    FROM wimblo_platform.global_identities WHERE identity_id=$1`,[id]));
  if(!rows[0])persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Identity was not found.');
  return mapIdentity(rows[0]);
 }

 async function changeIdentity({identityId,status=null,displayName=null,passwordHash=null,expectedSecurityVersion,actorIdentityId=null}){
  const id=uuid(identityId,'Identity ID'),expected=version(expectedSecurityVersion,'Expected security version'),at=currentTime();
  if(status===null&&displayName===null&&passwordHash===null)fail('Identity change requires at least one changed field.');
  const {identity,securityVersion}=await transaction(session=>changeIdentityWith(session,{id,status,displayName,passwordHash,expected,actorIdentityId,at}));
  return {...identity,securityVersion};
 }

 // One identity change inside the caller's transaction: it ends every session of the identity and is audited.
 async function changeIdentityWith(session,{id,status=null,displayName=null,passwordHash=null,expected,actorIdentityId,at}){
  const {rows}=await session.query(
   `UPDATE wimblo_platform.global_identities
    SET status=COALESCE($2,status),display_name=COALESCE($3,display_name),password_hash=COALESCE($4,password_hash),security_version=security_version+1,updated_at=$5::timestamptz
    WHERE identity_id=$1 AND security_version=$6
    RETURNING identity_id,normalized_email,display_name,password_hash,status,security_version,created_at,updated_at`,
   [id,status===null?null:oneOf(status,IDENTITY_STATUSES,'Identity status'),displayName===null?null:text(displayName,'Display name',200),passwordHash===null?null:text(passwordHash,'Password hash',4096),at,expected]);
  if(!rows[0])persistenceFail(PERSISTENCE_CODES.CONFLICT,'Identity security version conflict. Reload before retrying.');
  await session.query('UPDATE wimblo_platform.opaque_sessions SET revoked_at=$2::timestamptz WHERE identity_id=$1 AND revoked_at IS NULL',[id,at]);
  await appendAuditWith(session,{identityId:id,actorIdentityId,action:passwordHash===null?'identity.changed':'identity.password.changed',targetType:'identity',targetId:id,at});
  const mapped=mapIdentity(rows[0]);
  return {identity:mapped,securityVersion:mapped.securityVersion};
 }

 // Password reset. Every step locks the identity row first, so issue, cancel and completion run one at a time for a person.
 async function lockIdentity(session,id){
  const {rows}=await session.query(
   `SELECT identity_id,normalized_email,display_name,password_hash,status,security_version,created_at,updated_at
    FROM wimblo_platform.global_identities WHERE identity_id=$1 FOR UPDATE`,[id]);
  return mapIdentity(rows[0]);
 }
 // Still the active account, with the same password and security version, that the link was issued for.
 async function lockUnchanged(session,id,binding){
  const identity=await lockIdentity(session,id);
  if(identity?.status!=='active'||identitySecurityBinding(identity)!==binding)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Reset link is invalid or unavailable.');
  return identity;
 }
 // control_audit is append only, so the newest reset row is the state of this person's reset.
 async function latestReset(session,id){
  const {rows}=await session.query(
   `SELECT action,target_id,details FROM wimblo_platform.control_audit
    WHERE identity_id=$1 AND target_type='password_reset' ORDER BY audit_id DESC LIMIT 1`,[id]);
  return rows[0];
 }
 const resetAudit=(session,id,resetId,action,{actorIdentityId,details={},at})=>
  appendAuditWith(session,{identityId:id,actorIdentityId,action:`identity.password_reset.${action}`,targetType:'password_reset',targetId:resetId,details,at});

 async function issuePasswordReset({identityId,resetId,token,binding,expiresAt,withoutTwoStep,actorIdentityId=null,operator,dailyLimit=null}){
  const id=uuid(identityId,'Identity ID'),reset=uuid(resetId,'Reset ID'),at=currentTime();
  const details={operator:text(operator,'Operator label',200),tokenDigest:digest(token),expiresAt:date(expiresAt,'Reset expiry'),withoutTwoStep:withoutTwoStep===true};
  return transaction(async session=>{
   await lockUnchanged(session,id,hash(binding));
   // Counted under the identity lock, so requests arriving together cannot pass the limit.
   if(dailyLimit!==null){
    // A request from the sign-in page must not cancel a link an operator has handed over and that still works.
    const latest=await latestReset(session,id);
    if(latest?.action==='identity.password_reset.issued'&&latest.details.operator!==details.operator&&latest.details.expiresAt>at)return false;
    // shortcut: no index for this count, add one on control_audit(identity_id,action,at) when the table is large.
    const {rows}=await session.query(
     `SELECT count(*)::int AS count FROM wimblo_platform.control_audit
      WHERE identity_id=$1 AND action='identity.password_reset.issued' AND details->>'operator'=$2 AND at>$3::timestamptz-interval '24 hours'`,
     [id,details.operator,at]);
    if(rows[0].count>=dailyLimit)return false;
   }
   await resetAudit(session,id,reset,'issued',{actorIdentityId,details,at});
   return true;
  });
 }

 async function cancelPasswordReset({identityId,actorIdentityId=null,operator}){
  const id=uuid(identityId,'Identity ID'),label=text(operator,'Operator label',200),at=currentTime();
  return transaction(async session=>{
   await lockIdentity(session,id);
   const latest=await latestReset(session,id);
   if(latest?.action!=='identity.password_reset.issued')return {cancelled:false};
   await resetAudit(session,id,latest.target_id,'cancelled',{actorIdentityId,details:{operator:label},at});
   return {cancelled:true};
  });
 }

 async function completePasswordReset({identityId,resetId,token,binding,passwordHash}){
  const id=uuid(identityId,'Identity ID'),reset=uuid(resetId,'Reset ID'),tokenDigest=digest(token),at=currentTime();
  await transaction(async session=>{
   const identity=await lockUnchanged(session,id,hash(binding));
   const latest=await latestReset(session,id);
   if(latest?.action!=='identity.password_reset.issued'||latest.target_id!==reset||latest.details.tokenDigest!==tokenDigest)
    persistenceFail(PERSISTENCE_CODES.CONFLICT,'Reset link is invalid or unavailable.');
   await changeIdentityWith(session,{id,passwordHash,expected:identity.securityVersion,actorIdentityId:id,at});
   await resetAudit(session,id,reset,'completed',{actorIdentityId:id,at});
  });
 }

 async function createMembership({membershipId,tenantId,identityId,role,status='active',actorIdentityId=null}){
  const member=uuid(membershipId,'Membership ID'),tenant=uuid(tenantId,'Tenant ID'),identity=uuid(identityId,'Identity ID'),at=currentTime();
  return transaction(async session=>{
   const {rows}=await session.query(
    `INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status,created_at,updated_at)
     VALUES($1,$2,$3,$4,$5,$6::timestamptz,$6::timestamptz)
     RETURNING membership_id,tenant_id,identity_id,role,status,version,created_at,updated_at`,
    [member,tenant,identity,oneOf(role,ROLES,'Membership role'),oneOf(status,MEMBERSHIP_STATUSES,'Membership status'),at]);
   await appendAuditWith(session,{tenantId:tenant,identityId:identity,actorIdentityId,action:'membership.created',targetType:'membership',targetId:member,at});
   return mapMembership(rows[0]);
  });
 }

 async function getMembership(membershipId){
  const {rows}=await read(session=>session.query(
   `SELECT membership_id,tenant_id,identity_id,role,status,version,created_at,updated_at
    FROM wimblo_platform.memberships WHERE membership_id=$1`,[uuid(membershipId,'Membership ID')]));
  if(!rows[0])persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Membership was not found.');
  return mapMembership(rows[0]);
 }

 async function listMemberships(identityId,{status=null}={}){
  if(status!==null)oneOf(status,MEMBERSHIP_STATUSES,'Membership status');
  const {rows}=await read(session=>session.query(
   `SELECT membership_id,tenant_id,identity_id,role,status,version,created_at,updated_at,core_profile,core_export,core_bulk,core_title
    FROM wimblo_platform.memberships WHERE identity_id=$1 AND ($2::text IS NULL OR status=$2) ORDER BY created_at,membership_id`,
   [uuid(identityId,'Identity ID'),status]));
  return rows.map(mapMembership);
 }

 async function listTenantMemberships(tenantId,{status=null,role=null}={}){
  const tenant=uuid(tenantId,'Tenant ID');
  if(status!==null)oneOf(status,MEMBERSHIP_STATUSES,'Membership status');
  if(role!==null)oneOf(role,ROLES,'Membership role');
  const {rows}=await read(session=>session.query(
   `SELECT membership_id,tenant_id,identity_id,role,status,version,created_at,updated_at
    FROM wimblo_platform.memberships
    WHERE tenant_id=$1 AND ($2::text IS NULL OR status=$2) AND ($3::text IS NULL OR role=$3)
    ORDER BY created_at,membership_id`,[tenant,status,role]));
  return rows.map(mapMembership);
 }

 async function listAssignmentMembers(tenantId){
  const {rows}=await read(session=>session.query(
   `SELECT m.identity_id,i.display_name,m.role
    FROM wimblo_platform.memberships m
    JOIN wimblo_platform.global_identities i ON i.identity_id=m.identity_id
    WHERE m.tenant_id=$1 AND m.status='active' AND i.status='active'
    ORDER BY i.display_name,m.identity_id`,[uuid(tenantId,'Tenant ID')]));
  return rows.map(row=>({identityId:row.identity_id,displayName:row.display_name,role:row.role}));
 }

 const managedRoles=new Set(['admin','staff','viewer']);
 const managedStatuses=new Set(['active','suspended']);
 const mapMember=row=>({identityId:row.identity_id,displayName:row.display_name,role:row.role,status:row.status,version:Number(row.version)});
 const lockMemberships=(session,tenant)=>session.query("/*membership:lock*/ SELECT pg_advisory_xact_lock(hashtextextended('wimblo:membership:' || $1::text,0))",[tenant]);

 // The control role has no direct access to tenant data. Core authorization is held
 // by the caller, and tenant_state supplies the current lifecycle status here.
 async function withOwnerSession(input,write,fn){
  const tenant=uuid(input.tenantId,'Tenant ID'),actor=uuid(input.actorIdentityId,'Actor identity ID');
  const actorVersion=version(input.actorMembershipVersion,'Actor membership version'),tokenHash=digest(input.sessionToken);
  return transaction(async session=>{
   if(write)await lockMemberships(session,tenant);
   const {rows:[verified]}=await session.query(
    `/*membership:verify-owner*/ SELECT s.expires_at,s.mfa_verified_at,s.recent_authenticated_at
     FROM wimblo_platform.memberships m
     JOIN wimblo_platform.global_identities i ON i.identity_id=m.identity_id
     JOIN wimblo_platform.opaque_sessions s ON s.identity_id=m.identity_id AND s.tenant_id=m.tenant_id
     WHERE m.tenant_id=$1 AND m.identity_id=$2 AND m.version=$3 AND m.role='owner' AND m.status='active'
       AND s.token_hash=$4 AND s.membership_version=m.version AND s.security_version=i.security_version
       AND s.revoked_at IS NULL AND s.mfa_verified_at IS NOT NULL AND i.status='active'
       AND EXISTS(SELECT 1 FROM wimblo_platform.tenant_state($1) WHERE status='active')
     FOR SHARE OF m,i,s`,[tenant,actor,actorVersion,tokenHash]);
   if(!verified||!(Date.parse(iso(verified.expires_at))>Date.parse(currentTime())))
    persistenceFail(PERSISTENCE_CODES.ISOLATION,'A current verified owner session is required.');
   return fn(session,{tenant,actor,expiresAt:verified.expires_at,verified});
  });
 }

 async function listManageableMembers({limit=25,cursor=null,...input}={}){
  if(!Number.isSafeInteger(limit)||limit<1||limit>100)fail('Member limit must be between 1 and 100.');
  const after=cursor===null?null:uuid(cursor,'Member cursor');
  return withOwnerSession(input,false,async(session,{tenant})=>{
   const {rows}=await session.query(
    `/*membership:manageable*/ SELECT m.identity_id,i.display_name,m.role,m.status,m.version
     FROM wimblo_platform.memberships m
     JOIN wimblo_platform.global_identities i ON i.identity_id=m.identity_id
     WHERE m.tenant_id=$1 AND ($2::uuid IS NULL OR m.identity_id>$2) AND i.status='active'
       AND m.role IN ('admin','staff','viewer') AND m.status IN ('active','suspended')
     ORDER BY m.identity_id LIMIT $3`,[tenant,after,limit+1]);
   const members=rows.slice(0,limit).map(mapMember);
   return {members,nextCursor:rows.length>limit?members.at(-1).identityId:null};
  });
 }

 async function changeManagedMember({identityId,role,status,expectedVersion,...input}={}){
  const target=uuid(identityId,'Member identity ID'),expected=version(expectedVersion);
  if((role===undefined)===(status===undefined))fail('Change exactly one membership role or status.');
  const nextRole=role===undefined?null:oneOf(role,managedRoles,'Membership role');
  const nextStatus=status===undefined?null:oneOf(status,managedStatuses,'Membership status');
  return withOwnerSession(input,true,async(session,{tenant,actor,expiresAt})=>{
   if(actor===target)persistenceFail(PERSISTENCE_CODES.ISOLATION,'Self changes are unavailable.');
   const {rows:[current]}=await session.query(
    `/*membership:managed-target*/ SELECT m.membership_id,m.tenant_id,m.identity_id,i.display_name,m.role,m.status,m.version
     FROM wimblo_platform.memberships m
     JOIN wimblo_platform.global_identities i ON i.identity_id=m.identity_id
     WHERE m.tenant_id=$1 AND m.identity_id=$2 AND i.status='active'
       AND m.role IN ('admin','staff','viewer') AND m.status IN ('active','suspended')
     FOR UPDATE OF m FOR SHARE OF i`,[tenant,target]);
   if(!current)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Manageable member was not found.');
   if(Number(current.version)!==expected)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Membership version conflict. Reload before retrying.');
   if(nextRole===current.role||nextStatus===current.status)fail('Membership has not changed.');
   const at=currentTime();
   if(Date.parse(iso(expiresAt))<=Date.parse(at))persistenceFail(PERSISTENCE_CODES.ISOLATION,'The owner session has expired.');
   const changed=await changeMembershipWith(session,{current,nextRole,nextStatus,expected,actorIdentityId:actor,at,managed:true});
   return {identityId:changed.identityId,displayName:current.display_name,role:changed.role,status:changed.status,version:changed.version};
  });
 }

 async function changeMembershipWith(session,{current,nextRole,nextStatus,expected,actorIdentityId,at,managed=false}){
  const values=[current.membership_id,nextRole,nextStatus,at,expected];
  if(managed)values.push(current.tenant_id,current.identity_id);
  const {rows}=await session.query(
   `/*membership:update*/ UPDATE wimblo_platform.memberships
    SET role=COALESCE($2,role),status=COALESCE($3,status),version=version+1,updated_at=$4::timestamptz
    WHERE membership_id=$1 AND version=$5
    ${managed?"AND tenant_id=$6 AND identity_id=$7 AND EXISTS(SELECT 1 FROM wimblo_platform.tenant_state($6) WHERE status='active')":''}
    RETURNING membership_id,tenant_id,identity_id,role,status,version,created_at,updated_at`,values);
  if(!rows[0])persistenceFail(PERSISTENCE_CODES.CONFLICT,'Membership version conflict. Reload before retrying.');
  const mapped=mapMembership(rows[0]);
  await session.query('UPDATE wimblo_platform.opaque_sessions SET revoked_at=$3::timestamptz WHERE tenant_id=$1 AND identity_id=$2 AND revoked_at IS NULL',[mapped.tenantId,mapped.identityId,at]);
  const details=managed?{fromRole:current.role,toRole:mapped.role,fromStatus:current.status,toStatus:mapped.status,fromVersion:expected,toVersion:mapped.version}:{};
  await appendAuditWith(session,{tenantId:mapped.tenantId,identityId:mapped.identityId,actorIdentityId,action:'membership.changed',targetType:'membership',targetId:mapped.membershipId,at,details});
  return mapped;
 }

 async function changeMembership({membershipId,role,status,expectedVersion,actorIdentityId=null}){
  const member=uuid(membershipId,'Membership ID'),expected=version(expectedVersion),at=currentTime();
  if(role===undefined&&status===undefined)fail('Membership change requires role or status.');
  const nextRole=role===undefined?null:oneOf(role,ROLES,'Membership role'),nextStatus=status===undefined?null:oneOf(status,MEMBERSHIP_STATUSES,'Membership status');
  return transaction(async session=>{
   const {rows:[located]}=await session.query('/*membership:tenant*/ SELECT tenant_id FROM wimblo_platform.memberships WHERE membership_id=$1',[member]);
   if(!located)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Membership version conflict. Reload before retrying.');
   await lockMemberships(session,located.tenant_id);
   const {rows:[current]}=await session.query('/*membership:current*/ SELECT membership_id,tenant_id,identity_id,role,status,version FROM wimblo_platform.memberships WHERE membership_id=$1 FOR UPDATE',[member]);
   if(!current||Number(current.version)!==expected)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Membership version conflict. Reload before retrying.');
   const proposedRole=nextRole??current.role,proposedStatus=nextStatus??current.status,removesOwner=current.role==='owner'&&current.status==='active'&&(proposedRole!=='owner'||proposedStatus!=='active');
   if(removesOwner){const {rows:[owners]}=await session.query("/*membership:owner-count*/ SELECT count(*)::int AS count FROM wimblo_platform.memberships WHERE tenant_id=$1 AND role='owner' AND status='active'",[current.tenant_id]);if(Number(owners?.count)<=1)persistenceFail(PERSISTENCE_CODES.CONFLICT,'The final active owner cannot be removed or demoted.');}
   return changeMembershipWith(session,{current,nextRole,nextStatus,expected,actorIdentityId,at});
  });
 }

 const recentlyVerified=(row,at)=>{
  const now=Date.parse(at);
  return row&&Date.parse(iso(row.expires_at))>now&&[row.mfa_verified_at,row.recent_authenticated_at].every(value=>{
   const age=now-Date.parse(iso(value));
   return age>=0&&age<=15*60*1000;
  });
 };
 const withRecentOwnerSession=(input,write,fn)=>withOwnerSession(input,write,(session,context)=>{
  if(!recentlyVerified(context.verified,currentTime()))
   persistenceFail(PERSISTENCE_CODES.ISOLATION,'Recent owner authentication and MFA are required.');
  return fn(session,context);
 });

 const unavailableInvitation=()=>persistenceFail(PERSISTENCE_CODES.CONFLICT,'Invitation is invalid or unavailable.');
 const invitationSummary=(row,at)=>{
  const {invitationId,normalizedEmail,role,status,version,expiresAt,createdAt}=mapInvitation(row);
  const expired=status==='pending'&&Date.parse(expiresAt)<=Date.parse(at);
  return {invitationId,normalizedEmail,role,status:expired?'expired':status,version,expiresAt,createdAt};
 };

 async function listManagedInvitations({limit=25,cursor=null,...input}={}){
  if(!Number.isSafeInteger(limit)||limit<1||limit>100)fail('Invitation limit must be between 1 and 100.');
  const after=cursor===null?null:uuid(cursor,'Invitation cursor');
  return withRecentOwnerSession(input,false,async(session,{tenant})=>{
   const {rows}=await session.query(
    `SELECT invitation_id,normalized_email,role,status,version,expires_at,created_at
     FROM wimblo_platform.invitations
     WHERE tenant_id=$1 AND role=ANY($2::text[]) AND ($3::uuid IS NULL OR invitation_id>$3)
     ORDER BY invitation_id LIMIT $4`,[tenant,[...managedRoles],after,limit+1]);
   const at=currentTime(),invitations=rows.slice(0,limit).map(row=>invitationSummary(row,at));
   return {invitations,nextCursor:rows.length>limit?invitations.at(-1).invitationId:null};
  });
 }

 async function createManagedInvitation(input){
  const id=uuid(input.invitationId,'Invitation ID'),normalizedEmail=email(input.email);
  const role=oneOf(input.role,managedRoles,'Invitation role'),expiresAt=date(input.expiresAt,'Invitation expiry');
  const tokenHash=digest(input.token);
  return withRecentOwnerSession(input,true,async(session,{tenant,actor})=>{
   // The tenant membership lock serializes issue, revocation and acceptance.
   // Do not reveal whether this address already belongs to an account.
   const at=currentTime();
   if(Date.parse(expiresAt)<=Date.parse(at))fail('Invitation must expire in the future.');
   // Each invitation can send an email, and every workspace shares one sender. Revoked ones count too.
   const {rows:[day]}=await session.query(
    `SELECT count(*)::int AS workspace,(count(*) FILTER (WHERE normalized_email=$2))::int AS address
     FROM wimblo_platform.invitations WHERE tenant_id=$1 AND created_at>$3::timestamptz-interval '24 hours'`,[tenant,normalizedEmail,at]);
   if(day.address>=3||day.workspace>=50)persistenceFail(PERSISTENCE_CODES.UNAVAILABLE,'Invitation limit reached.',{delivery:'limit'});
   const {rows}=await session.query(
    `INSERT INTO wimblo_platform.invitations(invitation_id,tenant_id,token_hash,normalized_email,role,created_by,expires_at,created_at)
     SELECT $1,$2,$3,$4,$5,$6,$7::timestamptz,$8::timestamptz
     WHERE NOT EXISTS(SELECT 1 FROM wimblo_platform.invitations
                      WHERE tenant_id=$2 AND normalized_email=$4 AND status='pending' AND expires_at>$8::timestamptz)
     RETURNING invitation_id,normalized_email,role,status,version,expires_at,created_at`,
    [id,tenant,tokenHash,normalizedEmail,role,actor,expiresAt,at]);
   if(!rows[0])unavailableInvitation();
   await appendAuditWith(session,{tenantId:tenant,actorIdentityId:actor,action:'invitation.created',targetType:'invitation',targetId:id,at});
   return invitationSummary(rows[0],at);
  });
 }

 async function revokeManagedInvitation(input){
  const id=uuid(input.invitationId,'Invitation ID'),expected=version(input.expectedVersion);
  return withRecentOwnerSession(input,true,async(session,{tenant,actor})=>{
   const at=currentTime();
   const {rows}=await session.query(
    `UPDATE wimblo_platform.invitations SET status='revoked',revoked_at=$3::timestamptz,version=version+1
     WHERE invitation_id=$1 AND tenant_id=$2 AND status='pending' AND expires_at>$3::timestamptz
      AND version=$4 AND role=ANY($5::text[])
     RETURNING invitation_id,normalized_email,role,status,version,expires_at,created_at`,
    [id,tenant,at,expected,[...managedRoles]]);
   if(!rows[0])unavailableInvitation();
   await appendAuditWith(session,{tenantId:tenant,actorIdentityId:actor,action:'invitation.revoked',targetType:'invitation',targetId:id,at});
   return invitationSummary(rows[0],at);
  });
 }

 async function createInvitation({invitationId,tenantId,token,email:rawEmail,role,createdBy,expiresAt}){
  const id=uuid(invitationId,'Invitation ID'),tenant=uuid(tenantId,'Tenant ID'),creator=uuid(createdBy,'Invitation creator ID'),at=currentTime();
  return transaction(async session=>{
   const {rows}=await session.query(
    `INSERT INTO wimblo_platform.invitations(invitation_id,tenant_id,token_hash,normalized_email,role,created_by,expires_at,created_at)
     VALUES($1,$2,$3,$4,$5,$6,$7::timestamptz,$8::timestamptz)
     RETURNING invitation_id,tenant_id,normalized_email,role,status,created_by,consumed_by,expires_at,consumed_at,revoked_at,version,created_at`,
    [id,tenant,digest(token),email(rawEmail),oneOf(role,ROLES,'Invitation role'),creator,date(expiresAt,'Invitation expiry'),at]);
   await appendAuditWith(session,{tenantId:tenant,actorIdentityId:creator,action:'invitation.created',targetType:'invitation',targetId:id,at});
   return mapInvitation(rows[0]);
  });
 }

 async function getInvitation(invitationId){
  const {rows}=await read(session=>session.query(
   `SELECT invitation_id,tenant_id,normalized_email,role,status,created_by,consumed_by,expires_at,consumed_at,revoked_at,version,created_at
    FROM wimblo_platform.invitations WHERE invitation_id=$1`,[uuid(invitationId,'Invitation ID')]));
  if(!rows[0])persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Invitation was not found.');
  return mapInvitation(rows[0]);
 }

 async function consumeInvitation({token,identityId,expectedVersion}){
  const identity=uuid(identityId,'Identity ID'),expected=version(expectedVersion),at=currentTime();
  return transaction(async session=>{
   const {rows}=await session.query(
    `UPDATE wimblo_platform.invitations SET status='consumed',consumed_by=$2,consumed_at=$3::timestamptz,version=version+1
     WHERE token_hash=$1 AND status='pending' AND expires_at>$3::timestamptz AND version=$4
     RETURNING invitation_id,tenant_id,normalized_email,role,status,created_by,consumed_by,expires_at,consumed_at,revoked_at,version,created_at`,
    [digest(token),identity,at,expected]);
   if(!rows[0])persistenceFail(PERSISTENCE_CODES.CONFLICT,'Invitation is expired, consumed, revoked or changed.');
   const mapped=mapInvitation(rows[0]);
   await appendAuditWith(session,{tenantId:mapped.tenantId,identityId:identity,actorIdentityId:identity,action:'invitation.consumed',targetType:'invitation',targetId:mapped.invitationId,at});
   return mapped;
  });
 }

 async function verifyManagedInvitation(session,claims,invitation,identity){
  if(!managedRoles.has(invitation.role)||invitation.role!==claims.role||
    invitation.invitationId!==claims.invitationId||invitation.tenantId!==claims.tenantId||
    invitation.normalizedEmail!==claims.email||invitation.expiresAt!==claims.expiresAt)unavailableInvitation();
  const {rows}=await session.query(
   `SELECT 1 FROM wimblo_platform.memberships m
    JOIN wimblo_platform.global_identities i ON i.identity_id=m.identity_id
    WHERE m.tenant_id=$1 AND m.identity_id=$2 AND m.role='owner' AND m.status='active' AND i.status='active'
     AND EXISTS(SELECT 1 FROM wimblo_platform.tenant_state($1) WHERE status='active')
     AND NOT EXISTS(SELECT 1 FROM wimblo_platform.memberships WHERE tenant_id=$1 AND identity_id=$3)
    FOR SHARE OF m,i`,[invitation.tenantId,invitation.createdBy,identity]);
  if(!rows.length)unavailableInvitation();
 }

 async function verifyInvitationRecipient(session,{sessionToken,expectedSecurityVersion,accountProven},identityRow){
  if(Number(identityRow.security_version)!==expectedSecurityVersion)unavailableInvitation();
  // The service has just checked the password and any second step. Changing either one changes the security version.
  if(accountProven===true&&!sessionToken)return;
  if(!sessionToken||accountProven!==undefined)unavailableInvitation();
  const {rows:[verified]}=await session.query(
   `SELECT s.expires_at,s.mfa_verified_at,s.recent_authenticated_at
    FROM wimblo_platform.opaque_sessions s
    JOIN wimblo_platform.memberships m ON m.tenant_id=s.tenant_id AND m.identity_id=s.identity_id
    WHERE s.token_hash=$1 AND s.identity_id=$2 AND s.security_version=$3 AND s.revoked_at IS NULL
     AND m.status='active' AND m.version=s.membership_version
     AND EXISTS(SELECT 1 FROM wimblo_platform.tenant_state(s.tenant_id) WHERE status='active')
    FOR SHARE OF s,m`,[digest(sessionToken),identityRow.identity_id,expectedSecurityVersion]);
  if(!recentlyVerified(verified,currentTime()))unavailableInvitation();
 }

 async function verifyFirstOwner(session,claims,invitation){
  if(claims.role!=='owner'||invitation.role!=='owner'||invitation.status!=='pending'||invitation.version!==1||
     invitation.consumedBy||invitation.consumedAt||invitation.revokedAt||
     invitation.invitationId!==claims.invitationId||invitation.tenantId!==claims.tenantId||
     invitation.normalizedEmail!==claims.email||invitation.expiresAt!==claims.expiresAt)unavailableInvitation();
  // Control audit is append-only. Require one unambiguous provisioning event, and hold the issuer active.
  const {rows}=await session.query(
   `/*first-owner:proof*/ SELECT a.actor_identity_id,a.identity_id,a.target_type,a.target_id,a.details
    FROM wimblo_platform.control_audit a
    JOIN wimblo_platform.global_identities i ON i.identity_id=$2 AND i.status='active'
    WHERE a.tenant_id=$1 AND a.action='tenant.provisioned'
     AND NOT EXISTS(SELECT 1 FROM wimblo_platform.memberships m WHERE m.tenant_id=$1 AND m.role='owner')
    FOR SHARE OF i`,[invitation.tenantId,invitation.createdBy]);
  const proof=rows[0],details=proof?.details;
  if(rows.length!==1||proof.target_type!=='tenant'||proof.target_id!==invitation.tenantId||
     proof.identity_id!==null||proof.actor_identity_id!==invitation.createdBy||
     details?.ownerMode!=='invitation'||details.invitationId!==invitation.invitationId||
     details.ownerIdentityId!==null||details.ownerMembershipId!==null||
     !Array.isArray(details.modules)||!details.modules.includes('core'))unavailableInvitation();
 }

 async function verifyOrdinaryOwnerIssuer(session,invitation){
  // An operator's provisioning token must never enter the ordinary invitation path.
  const {rows}=await session.query(
   `/*invitation:owner-issuer*/ SELECT 1 FROM wimblo_platform.memberships m
    JOIN wimblo_platform.global_identities i ON i.identity_id=m.identity_id
    WHERE m.tenant_id=$1 AND m.identity_id=$2 AND i.status='active' AND m.role='owner' AND m.status='active'
     AND NOT EXISTS(SELECT 1 FROM wimblo_platform.control_audit a WHERE a.tenant_id=$1
      AND a.action='tenant.provisioned' AND a.details->>'invitationId'=$3)
    FOR SHARE OF m,i`,[invitation.tenantId,invitation.createdBy,invitation.invitationId]);
  if(!rows.length)unavailableInvitation();
 }

 // Select the acceptance policy here, never from a field supplied by the caller.
 const acceptFirstOwner=input=>acceptMembership(input,'first-owner');
 const acceptInvitationMembership=input=>acceptMembership(input);
 const acceptManagedInvitation=input=>acceptMembership(input,'managed');

 async function acceptMembership(input,policy='ordinary'){
  const {token,expectedVersion,identityId,membershipId,newIdentity=null,expectedInvitation}=input;
  const managed=policy==='managed',firstOwner=policy==='first-owner';
  const identity=uuid(identityId,'Identity ID'),member=uuid(membershipId,'Membership ID'),expected=version(expectedVersion);
  return transaction(async session=>{
   if(managed||firstOwner){
    if(!expectedInvitation?.tenantId)unavailableInvitation();
    const tenant=uuid(expectedInvitation.tenantId,'Tenant ID');
    await lockMemberships(session,tenant);
    if(firstOwner){
     if(!newIdentity||expected!==1)unavailableInvitation();
     // Lock active tenant and enabled Core in this transaction before looking for existing owners.
     const {rows:[workspace]}=await session.query('SELECT wimblo_platform.lock_first_owner_workspace($1) AS ready',[tenant]);
     if(workspace?.ready!==true)unavailableInvitation();
    }
   }
   let at=currentTime();
   const invitationResult=await session.query(
    `SELECT invitation_id,tenant_id,normalized_email,role,status,created_by,consumed_by,expires_at,consumed_at,revoked_at,version,created_at
     FROM wimblo_platform.invitations
     WHERE token_hash=$1 AND status='pending' AND expires_at>$2::timestamptz AND version=$3 FOR UPDATE`,
    [digest(token),at,expected]);
   if(!invitationResult.rows[0])persistenceFail(PERSISTENCE_CODES.CONFLICT,'Invitation is expired, consumed, revoked or changed.');
   let invitation=mapInvitation(invitationResult.rows[0]);
   if(firstOwner)await verifyFirstOwner(session,expectedInvitation,invitation);
   else if(managed)await verifyManagedInvitation(session,expectedInvitation,invitation,identity);
   else if(invitation.role==='owner')await verifyOrdinaryOwnerIssuer(session,invitation);
   let identityRow;
   if(newIdentity){
    if(email(newIdentity.email)!==invitation.normalizedEmail)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Invitation email no longer matches the new identity.');
    const created=await session.query(
     `INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash,status,created_at,updated_at)
      VALUES($1,$2,$3,$4,'active',$5::timestamptz,$5::timestamptz)
      ON CONFLICT (normalized_email) DO NOTHING
      RETURNING identity_id,normalized_email,display_name,password_hash,status,security_version,created_at,updated_at`,
     [identity,invitation.normalizedEmail,text(newIdentity.displayName,'Display name',200),text(newIdentity.passwordHash,'Password hash',4096),at]);
    identityRow=created.rows[0];
    if(!identityRow)unavailableInvitation();
   }else{
    // Two owners can accept invitations into one another's workspaces concurrently.
    // Match the shared issuer lock here so neither acceptance upgrades the other's lock.
    const existing=await session.query(
     `SELECT identity_id,normalized_email,display_name,password_hash,status,security_version,created_at,updated_at
      FROM wimblo_platform.global_identities WHERE identity_id=$1 FOR ${managed?'SHARE':'UPDATE'}`,[identity]);
    identityRow=existing.rows[0];
    if(!identityRow||identityRow.status!=='active'||identityRow.normalized_email!==invitation.normalizedEmail)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Invitation identity no longer matches an active account.');
    if(managed)await verifyInvitationRecipient(session,input,identityRow);
   }
   if(managed||firstOwner)at=currentTime();
   const consumed=await session.query(
    `UPDATE wimblo_platform.invitations SET status='consumed',consumed_by=$2,consumed_at=$3::timestamptz,version=version+1
     WHERE invitation_id=$1 AND status='pending' AND version=$4 AND expires_at>$3::timestamptz
     RETURNING invitation_id,tenant_id,normalized_email,role,status,created_by,consumed_by,expires_at,consumed_at,revoked_at,version,created_at`,
    [invitation.invitationId,identity,at,expected]);
   if(!consumed.rows[0])persistenceFail(PERSISTENCE_CODES.CONFLICT,'Invitation changed during acceptance.');
   invitation=mapInvitation(consumed.rows[0]);
   const membershipResult=await session.query(
    `INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status,created_at,updated_at)
     VALUES($1,$2,$3,$4,'active',$5::timestamptz,$5::timestamptz)
     RETURNING membership_id,tenant_id,identity_id,role,status,version,created_at,updated_at`,
    [member,invitation.tenantId,identity,invitation.role,at]);
   if(newIdentity)await appendAuditWith(session,{identityId:identity,actorIdentityId:identity,action:'identity.created',targetType:'identity',targetId:identity,at});
   await appendAuditWith(session,{tenantId:invitation.tenantId,identityId:identity,actorIdentityId:identity,action:'invitation.consumed',targetType:'invitation',targetId:invitation.invitationId,at});
   await appendAuditWith(session,{tenantId:invitation.tenantId,identityId:identity,actorIdentityId:identity,action:'membership.created',targetType:'membership',targetId:member,at});
   const acceptedIdentity=mapIdentity(identityRow);
   if(managed||firstOwner)delete acceptedIdentity.passwordHash;
   return {identity:acceptedIdentity,membership:mapMembership(membershipResult.rows[0]),invitation};
  });
 }

 async function revokeInvitation({invitationId,expectedVersion,actorIdentityId}){
  const id=uuid(invitationId,'Invitation ID'),actor=uuid(actorIdentityId,'Invitation actor ID'),expected=version(expectedVersion),at=currentTime();
  return transaction(async session=>{
   const {rows}=await session.query(
    `UPDATE wimblo_platform.invitations SET status='revoked',revoked_at=$2::timestamptz,version=version+1
     WHERE invitation_id=$1 AND status='pending' AND version=$3
     RETURNING invitation_id,tenant_id,normalized_email,role,status,created_by,consumed_by,expires_at,consumed_at,revoked_at,version,created_at`,[id,at,expected]);
   if(!rows[0])persistenceFail(PERSISTENCE_CODES.CONFLICT,'Invitation cannot be revoked in its current version or state.');
   const mapped=mapInvitation(rows[0]);
   await appendAuditWith(session,{tenantId:mapped.tenantId,actorIdentityId:actor,action:'invitation.revoked',targetType:'invitation',targetId:id,at});
   return mapped;
  });
 }

 async function getMfaState(identityId){
  const {rows}=await read(session=>session.query(
   `SELECT identity_id,state,secret_ciphertext,enrolled_at,version,updated_at FROM wimblo_platform.mfa_settings WHERE identity_id=$1`,[uuid(identityId,'Identity ID')]));
  return mapMfa(rows[0]);
 }

 async function putMfaState({identityId,state,secretCiphertext=null,enrolledAt=null,expectedVersion=null,actorIdentityId=null,rotateSecurity=false}){
  const identity=uuid(identityId,'Identity ID'),nextState=oneOf(state,MFA_STATES,'MFA state'),at=currentTime();
  return transaction(async session=>{
   let result;
   if(expectedVersion===null){
    result=await session.query(
     `INSERT INTO wimblo_platform.mfa_settings(identity_id,state,secret_ciphertext,enrolled_at,updated_at)
      VALUES($1,$2,$3,$4::timestamptz,$5::timestamptz) ON CONFLICT (identity_id) DO NOTHING
      RETURNING identity_id,state,secret_ciphertext,enrolled_at,version,updated_at`,[identity,nextState,secretCiphertext,nullableDate(enrolledAt),at]);
   }else{
    result=await session.query(
     `UPDATE wimblo_platform.mfa_settings SET state=$2,secret_ciphertext=$3,enrolled_at=$4::timestamptz,version=version+1,updated_at=$5::timestamptz
      WHERE identity_id=$1 AND version=$6 RETURNING identity_id,state,secret_ciphertext,enrolled_at,version,updated_at`,[identity,nextState,secretCiphertext,nullableDate(enrolledAt),at,version(expectedVersion)]);
   }
   if(!result.rows[0])persistenceFail(PERSISTENCE_CODES.CONFLICT,'MFA state version conflict. Reload before retrying.');
   let securityVersion=null;
   if(rotateSecurity){
    const changed=await session.query('UPDATE wimblo_platform.global_identities SET security_version=security_version+1,updated_at=$2::timestamptz WHERE identity_id=$1 RETURNING security_version',[identity,at]);
    if(!changed.rows[0])persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Identity was not found for MFA security rotation.');
    securityVersion=Number(changed.rows[0].security_version);
    await session.query('UPDATE wimblo_platform.opaque_sessions SET revoked_at=$2::timestamptz WHERE identity_id=$1 AND revoked_at IS NULL',[identity,at]);
   }
   await appendAuditWith(session,{identityId:identity,actorIdentityId,action:'mfa.state.changed',targetType:'mfa',targetId:identity,at,details:{state:nextState,securityRotated:rotateSecurity}});
   return {...mapMfa(result.rows[0]),securityVersion};
  });
 }

 async function replaceRecoveryCodes({identityId,codeHashes,actorIdentityId=null,mfaState=null,preserveSessionToken=null}){
  const identity=uuid(identityId,'Identity ID'),codes=Array.isArray(codeHashes)?[...new Set(codeHashes.map(hash))]:fail('Recovery codes must be an array of hashes.'),at=currentTime();
  // Turning two-step verification off is the one rotation that leaves no codes behind.
  if(codes.length>20||(codes.length<1&&mfaState?.state!=='disabled'))fail('Recovery codes must contain between 1 and 20 unique hashes.');
  return transaction(async session=>{
   let savedMfa=null;
   if(mfaState){
    const nextState=oneOf(mfaState.state,MFA_STATES,'MFA state'),expected=version(mfaState.expectedVersion),result=await session.query(
     `UPDATE wimblo_platform.mfa_settings SET state=$2,secret_ciphertext=$3,enrolled_at=$4::timestamptz,version=version+1,updated_at=$5::timestamptz
      WHERE identity_id=$1 AND version=$6 RETURNING identity_id,state,secret_ciphertext,enrolled_at,version,updated_at`,
     [identity,nextState,mfaState.secretCiphertext??null,nullableDate(mfaState.enrolledAt),at,expected]);
    if(!result.rows[0])persistenceFail(PERSISTENCE_CODES.CONFLICT,'MFA state version conflict. Reload before retrying.');
    savedMfa=mapMfa(result.rows[0]);
   }
   await session.query('DELETE FROM wimblo_platform.mfa_recovery_codes WHERE identity_id=$1',[identity]);
   for(const codeHash of codes)await session.query('INSERT INTO wimblo_platform.mfa_recovery_codes(identity_id,code_hash,created_at) VALUES($1,$2,$3::timestamptz)',[identity,codeHash,at]);
   const changed=await session.query('UPDATE wimblo_platform.global_identities SET security_version=security_version+1,updated_at=$2::timestamptz WHERE identity_id=$1 RETURNING security_version',[identity,at]);
   if(!changed.rows[0])persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Identity was not found for recovery-code rotation.');
   const preservedHash=preserveSessionToken===null?null:digest(text(preserveSessionToken,'Preserved session token',4096));
   await session.query('UPDATE wimblo_platform.opaque_sessions SET revoked_at=$2::timestamptz WHERE identity_id=$1 AND revoked_at IS NULL AND ($3::char(64) IS NULL OR token_hash<>$3)',[identity,at,preservedHash]);
   if(preservedHash!==null){
    const preserved=await session.query('UPDATE wimblo_platform.opaque_sessions SET security_version=$2 WHERE identity_id=$1 AND token_hash=$3 AND revoked_at IS NULL',[identity,Number(changed.rows[0].security_version),preservedHash]);
    if(preserved.rowCount!==1)persistenceFail(PERSISTENCE_CODES.CONFLICT,'The recovery-code delivery session is no longer active.');
   }
   if(savedMfa)await appendAuditWith(session,{identityId:identity,actorIdentityId,action:'mfa.state.changed',targetType:'mfa',targetId:identity,at,details:{state:savedMfa.state,securityRotated:true}});
   await appendAuditWith(session,{identityId:identity,actorIdentityId,action:'mfa.recovery.replaced',targetType:'mfa',targetId:identity,at,details:{count:codes.length}});
   return {identityId:identity,count:codes.length,securityVersion:Number(changed.rows[0].security_version),mfaState:savedMfa};
  });
 }

 async function acknowledgeRecoveryCodeDelivery({identityId,secretCiphertext,enrolledAt,expectedVersion,sessionToken,actorIdentityId=null}){
  const identity=uuid(identityId,'Identity ID'),tokenHash=digest(text(sessionToken,'Recovery delivery session token',4096)),at=currentTime();
  return transaction(async session=>{
   const result=await session.query(
    `UPDATE wimblo_platform.mfa_settings SET state='active',secret_ciphertext=$2,enrolled_at=$3::timestamptz,version=version+1,updated_at=$4::timestamptz
     WHERE identity_id=$1 AND version=$5 AND state='active' RETURNING identity_id,state,secret_ciphertext,enrolled_at,version,updated_at`,
    [identity,text(secretCiphertext,'Protected MFA state',65536),date(enrolledAt,'MFA enrollment timestamp'),at,version(expectedVersion)]);
   if(!result.rows[0])persistenceFail(PERSISTENCE_CODES.CONFLICT,'Recovery-code delivery state changed. Reload before retrying.');
   const revoked=await session.query('UPDATE wimblo_platform.opaque_sessions SET revoked_at=$3::timestamptz WHERE identity_id=$1 AND token_hash=$2 AND revoked_at IS NULL',[identity,tokenHash,at]);
   if(revoked.rowCount!==1)persistenceFail(PERSISTENCE_CODES.CONFLICT,'The recovery-code delivery session is no longer active.');
   await appendAuditWith(session,{identityId:identity,actorIdentityId,action:'mfa.recovery.delivered',targetType:'mfa',targetId:identity,at});
   return mapMfa(result.rows[0]);
  });
 }

 async function consumeRecoveryCode({identityId,codeHash,at=currentTime()}){
  const identity=uuid(identityId,'Identity ID'),usedAt=date(at,'Recovery use timestamp');
  return transaction(async session=>{
   const {rows}=await session.query(
    `UPDATE wimblo_platform.mfa_recovery_codes SET used_at=$3::timestamptz
     WHERE identity_id=$1 AND code_hash=$2 AND used_at IS NULL RETURNING identity_id,code_hash,used_at`,[identity,hash(codeHash),usedAt]);
   if(!rows[0])persistenceFail(PERSISTENCE_CODES.CONFLICT,'Recovery code is invalid or already used.');
   await appendAuditWith(session,{identityId:identity,actorIdentityId:identity,action:'mfa.recovery.used',targetType:'mfa',targetId:identity,at:usedAt});
   return {identityId:identity,usedAt:iso(rows[0].used_at)};
  });
 }

 async function countRecoveryCodes(identityId){
  const {rows}=await read(session=>session.query(
   `SELECT COUNT(*)::integer AS count FROM wimblo_platform.mfa_recovery_codes WHERE identity_id=$1 AND used_at IS NULL`,
   [uuid(identityId,'Identity ID')]));
  return Number(rows[0]?.count??0);
 }

 async function createMfaChallenge({challengeId,identityId,purpose,challengeHash,expiresAt}){
  const challenge=uuid(challengeId,'Challenge ID'),identity=uuid(identityId,'Identity ID'),at=currentTime();
  const {rows}=await read(session=>session.query(
   `INSERT INTO wimblo_platform.mfa_challenges(challenge_id,identity_id,purpose,challenge_hash,expires_at,created_at)
    VALUES($1,$2,$3,$4,$5::timestamptz,$6::timestamptz)
    RETURNING challenge_id,identity_id,purpose,challenge_hash,attempts,expires_at,completed_at,created_at`,
   [challenge,identity,oneOf(purpose,CHALLENGE_PURPOSES,'Challenge purpose'),hash(challengeHash),date(expiresAt,'Challenge expiry'),at]));
  return mapChallenge(rows[0]);
 }

 async function getMfaChallenge(challengeId){
  const {rows}=await read(session=>session.query(
   `SELECT challenge_id,identity_id,purpose,challenge_hash,attempts,expires_at,completed_at,created_at
    FROM wimblo_platform.mfa_challenges WHERE challenge_id=$1`,[uuid(challengeId,'Challenge ID')]));
  return mapChallenge(rows[0]);
 }

 async function updateMfaChallenge({challengeId,expectedAttempts,attempts,completedAt=null}){
  const challenge=uuid(challengeId,'Challenge ID');
  if(!Number.isSafeInteger(expectedAttempts)||expectedAttempts<0||!Number.isSafeInteger(attempts)||attempts<0||attempts>10)fail('Challenge attempts are invalid.');
  const {rows}=await read(session=>session.query(
   `UPDATE wimblo_platform.mfa_challenges SET attempts=$2,completed_at=$3::timestamptz
    WHERE challenge_id=$1 AND attempts=$4 AND completed_at IS NULL
    RETURNING challenge_id,identity_id,purpose,challenge_hash,attempts,expires_at,completed_at,created_at`,[challenge,attempts,nullableDate(completedAt),expectedAttempts]));
  if(!rows[0])persistenceFail(PERSISTENCE_CODES.CONFLICT,'MFA challenge changed or was already completed.');
  return mapChallenge(rows[0]);
 }

 async function createSession({token,csrfHash,tenantId,identityId,membershipVersion,securityVersion,mfaVerifiedAt,recentAuthenticatedAt,expiresAt,ssoTenantId=null}){
  const tenant=uuid(tenantId,'Tenant ID'),identity=uuid(identityId,'Identity ID'),at=currentTime();
  return transaction(async session=>{
   if(ssoTenantId!==null){
    // Under the lock that turning single sign-on off or unlinking takes: the session is either refused here or ended by them.
    await session.query('SELECT pg_advisory_xact_lock(hashtextextended($1,110))',[tenant]);
    const held=await session.query(
     `SELECT 1 FROM wimblo_platform.sso_connections c JOIN wimblo_platform.sso_identity_links l ON l.tenant_id=c.tenant_id
      WHERE c.tenant_id=$1 AND c.enabled AND l.identity_id=$2`,[tenant,identity]);
    if(!held.rows.length)persistenceFail(PERSISTENCE_CODES.ISOLATION,'Single sign-on changed. Sign in again.');
   }
   const {rows}=await session.query(
    `INSERT INTO wimblo_platform.opaque_sessions(token_hash,csrf_hash,tenant_id,identity_id,membership_version,security_version,mfa_verified_at,recent_authenticated_at,created_at,expires_at,sso_tenant_id)
     VALUES($1,$2,$3,$4,$5,$6,$7::timestamptz,$8::timestamptz,$9::timestamptz,$10::timestamptz,$11)
     RETURNING token_hash,csrf_hash,tenant_id,identity_id,membership_version,security_version,mfa_verified_at,recent_authenticated_at,created_at,expires_at,revoked_at,sso_tenant_id`,
    [digest(token),hash(csrfHash),tenant,identity,version(membershipVersion,'Membership version'),version(securityVersion,'Security version'),nullableDate(mfaVerifiedAt),date(recentAuthenticatedAt,'Recent authentication timestamp'),at,date(expiresAt,'Session expiry'),ssoTenantId===null?null:uuid(ssoTenantId,'Sign-on tenant ID')]);
   await appendAuditWith(session,{tenantId:tenant,identityId:identity,actorIdentityId:identity,action:'session.created',targetType:'session',targetId:rows[0].token_hash.slice(0,12),at});
   return mapSession(rows[0]);
  });
 }

 async function getSession(token){
  const {rows}=await read(session=>session.query(
   `SELECT token_hash,csrf_hash,tenant_id,identity_id,membership_version,security_version,mfa_verified_at,recent_authenticated_at,created_at,expires_at,revoked_at,sso_tenant_id
    FROM wimblo_platform.opaque_sessions WHERE token_hash=$1`,[digest(token)]));
  return mapSession(rows[0]);
 }

 async function revokeSessions({identityId,tenantId=null,token=null,actorIdentityId=null}){
  const identity=uuid(identityId,'Identity ID'),tenant=tenantId===null?null:uuid(tenantId,'Tenant ID'),tokenHash=token===null?null:digest(token),at=currentTime();
  return transaction(async session=>{
   const result=await session.query(
    `UPDATE wimblo_platform.opaque_sessions SET revoked_at=$4::timestamptz
     WHERE identity_id=$1 AND ($2::uuid IS NULL OR tenant_id=$2) AND ($3::char(64) IS NULL OR token_hash=$3) AND revoked_at IS NULL`,[identity,tenant,tokenHash,at]);
   await appendAuditWith(session,{tenantId:tenant,identityId:identity,actorIdentityId,action:'session.revoked',targetType:'identity',targetId:identity,at,details:{count:result.rowCount}});
   return {identityId:identity,tenantId:tenant,revoked:Number(result.rowCount),at};
  });
 }

 // The person proved who they are again: the session stays as it is and counts as recent from that moment. The second
 // step is recorded as done now, as a sign-in records it, because owner actions ask for both.
 async function refreshRecentAuthentication({token,identityId,tenantId,at}){
  const tokenHash=digest(text(token,'Current session token',4096)),identity=uuid(identityId,'Identity ID'),tenant=uuid(tenantId,'Tenant ID'),now=currentTime();
  return transaction(async session=>{
   const result=await session.query(
    `UPDATE wimblo_platform.opaque_sessions SET recent_authenticated_at=GREATEST(recent_authenticated_at,$4::timestamptz),mfa_verified_at=GREATEST(mfa_verified_at,$5::timestamptz)
     WHERE token_hash=$1 AND identity_id=$2 AND tenant_id=$3 AND revoked_at IS NULL`,[tokenHash,identity,tenant,date(at,'Sign-in time'),now]);
   if(result.rowCount)await appendAuditWith(session,{tenantId:tenant,identityId:identity,action:'session.confirmed',targetType:'identity',targetId:identity,at:now});
   return result.rowCount===1;
  });
 }

 // Every session of the identity, in any workspace, except the one presented.
 async function revokeOtherSessions({identityId,keepToken,actorIdentityId=null}){
  const identity=uuid(identityId,'Identity ID'),keep=digest(text(keepToken,'Current session token',4096)),at=currentTime();
  return transaction(async session=>{
   const result=await session.query('UPDATE wimblo_platform.opaque_sessions SET revoked_at=$3::timestamptz WHERE identity_id=$1 AND token_hash<>$2 AND revoked_at IS NULL',[identity,keep,at]);
   await appendAuditWith(session,{identityId:identity,actorIdentityId,action:'session.revoked_others',targetType:'identity',targetId:identity,at,details:{count:result.rowCount}});
   return {identityId:identity,revoked:Number(result.rowCount)};
  });
 }

 async function renameIdentity({identityId,displayName,actorIdentityId}){
  const identity=uuid(identityId,'Identity ID'),name=text(displayName,'Display name',200),at=currentTime();
  return transaction(async session=>{
   const {rows}=await session.query(
    `UPDATE wimblo_platform.global_identities SET display_name=$2,updated_at=$3::timestamptz WHERE identity_id=$1 AND status='active'
     RETURNING identity_id,normalized_email,display_name,password_hash,status,security_version,created_at,updated_at`,[identity,name,at]);
   if(!rows[0])persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Identity was not found.');
   await appendAuditWith(session,{identityId:identity,actorIdentityId,action:'identity.profile.changed',targetType:'identity',targetId:identity,at});
   return mapIdentity(rows[0]);
  });
 }

 // The person's own sessions that would still be accepted. Token hashes are compared here and never returned.
 async function listSessions({identityId,currentToken}){
  const identity=uuid(identityId,'Identity ID'),current=digest(text(currentToken,'Current session token',4096)),at=currentTime();
  const {rows}=await read(session=>session.query(
   `SELECT s.created_at,s.expires_at,s.token_hash=$2 AS current
    FROM wimblo_platform.opaque_sessions s
    JOIN wimblo_platform.global_identities i ON i.identity_id=s.identity_id AND i.security_version=s.security_version
    JOIN wimblo_platform.memberships m ON m.tenant_id=s.tenant_id AND m.identity_id=s.identity_id AND m.version=s.membership_version AND m.status='active'
    WHERE s.identity_id=$1 AND s.revoked_at IS NULL AND s.mfa_verified_at IS NOT NULL AND s.expires_at>$3::timestamptz
     AND EXISTS(SELECT 1 FROM wimblo_platform.tenant_state(s.tenant_id) WHERE status='active')
    ORDER BY s.created_at DESC LIMIT 100`,[identity,current,at]));
  return rows.map(row=>({signedInAt:iso(row.created_at),expiresAt:iso(row.expires_at),current:row.current===true}));
 }

 async function getTenantState(tenantId){
  const {rows}=await read(session=>session.query('SELECT tenant_id,status,lifecycle_version FROM wimblo_platform.tenant_state($1)',[uuid(tenantId,'Tenant ID')]));
  return rows[0]?{tenantId:rows[0].tenant_id,status:rows[0].status,lifecycleVersion:Number(rows[0].lifecycle_version)}:null;
 }

 return Object.freeze({
  ...createCoreTeamRepository({withRecentOwnerSession,currentTime,recentlyVerified,appendAuditWith}),
  createIdentity,findIdentityByEmail,getIdentity,changeIdentity,issuePasswordReset,cancelPasswordReset,completePasswordReset,
  createMembership,getMembership,listMemberships,listTenantMemberships,listAssignmentMembers,changeMembership,listManageableMembers,changeManagedMember,
  createInvitation,getInvitation,consumeInvitation,acceptInvitationMembership,acceptFirstOwner,revokeInvitation,
  createManagedInvitation,listManagedInvitations,revokeManagedInvitation,acceptManagedInvitation,
  getMfaState,putMfaState,replaceRecoveryCodes,acknowledgeRecoveryCodeDelivery,consumeRecoveryCode,countRecoveryCodes,createMfaChallenge,getMfaChallenge,updateMfaChallenge,
  createSession,getSession,revokeSessions,revokeOtherSessions,refreshRecentAuthentication,renameIdentity,listSessions,getTenantState,appendAudit,listTenantAudit
 });
}
