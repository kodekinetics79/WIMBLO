import {createWorkspaceInvitations} from './workspaceInvitations.js';
import {z} from 'zod';
import {createHmac,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';

const publicMember=({identityId,displayName,role,status,version})=>({identityId,displayName,role,status,version});
export const memberPage=z.object({limit:z.number().int().min(1).max(100).default(25),cursor:z.string().uuid().nullable().default(null)}).strict();
export const memberChange=z.object({
 expectedVersion:z.number().int().positive(),role:z.enum(['admin','staff','viewer']).optional(),status:z.enum(['active','suspended']).optional()
}).strict().refine(input=>(input.role===undefined)!==(input.status===undefined));

// 15 is the least NIST SP 800-63B-4 allows where a password alone signs someone in, which the two-step option permits.
// It applies to passwords being set. Sign-in does not check length, so older 14-character passwords still work.
// NUL is refused because scrypt pads a short password with it, so it would count without adding anything.
export const passwordRule=z.string().max(256).refine(value=>value.isWellFormed()&&!value.includes('\u0000')&&value.trim().length>0&&[...value].length>=15);

// Control, zero-width and direction characters can hide or reorder a name. Checked before trim, which would drop some silently.
const HIDDEN=/[\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/u;
export const profileName=z.string().refine(value=>value.isWellFormed()&&!HIDDEN.test(value)).trim().min(1).max(200);

const ownerAcceptance=z.strictObject({
 token:z.string().trim().min(1).max(4096),
 email:z.string().trim().toLowerCase().max(320).email(),
 displayName:z.string().trim().min(1).max(120).refine(value=>value.isWellFormed()&&!/[\u0000-\u001f\u007f]/.test(value)),
 password:passwordRule
});
// Provisioning predates typed workspace invitations. Its signature alone does not confer owner authority.
const ownerClaims=z.strictObject({
 invitationId:z.string().uuid(),tenantId:z.string().uuid(),email:z.string().email(),role:z.literal('owner'),
 expiresAt:z.string().datetime(),nonce:z.string().regex(/^[a-zA-Z0-9_-]{43}$/)
});

const ROLES=new Set(['owner','admin','staff','viewer','helper']);
const ADMIN_ROLES=new Set(['owner','admin']);
const genericCredentials=()=>persistenceFail(PERSISTENCE_CODES.INVALID,'Invalid credentials.');
const unavailableInvitation=()=>persistenceFail(PERSISTENCE_CODES.CONFLICT,'Invitation is invalid or unavailable.');
const text=(value,label,max=320)=>{const out=typeof value==='string'?value.trim():'';if(!out||out.length>max)persistenceFail(PERSISTENCE_CODES.INVALID,`${label} is invalid.`);return out;};
const normalizedEmail=value=>text(value,'Email').toLowerCase();
const timestamp=(value,label)=>{const parsed=new Date(value);if(Number.isNaN(parsed.getTime()))persistenceFail(PERSISTENCE_CODES.INVALID,`${label} is invalid.`);return parsed.toISOString();};
const cleanIdentity=identity=>identity&&({identityId:identity.identityId,normalizedEmail:identity.normalizedEmail,displayName:identity.displayName,status:identity.status,securityVersion:identity.securityVersion,createdAt:identity.createdAt,updatedAt:identity.updatedAt});
const cleanMembership=membership=>membership&&({...membership});
const encode=value=>Buffer.from(value,'utf8').toString('base64url');
const decode=value=>Buffer.from(value,'base64url').toString('utf8');

// base64url(claims).hmac, shared by the signed links. open() returns null for anything not signed with this secret.
export function claimSigner(secretText){
 const secret=Buffer.from(secretText,'utf8');
 const sign=payload=>createHmac('sha256',secret).update(payload,'utf8').digest('base64url');
 return Object.freeze({
  sign(claims){const payload=encode(JSON.stringify(claims));return `${payload}.${sign(payload)}`;},
  open(token){
   try{
    const parts=typeof token==='string'?token.split('.'):[];
    if(parts.length!==2)return null;
    const expected=Buffer.from(sign(parts[0]),'base64url'),actual=Buffer.from(parts[1],'base64url');
    if(actual.length!==expected.length||!timingSafeEqual(actual,expected))return null;
    return JSON.parse(decode(parts[0]));
   }catch{return null;}
  }
 });
}

export function createIdentityService({repository,tenantPool,moduleService,deliverInvitation=null,invitationLinkOrigin=null,passwordHash,verifyPassword,invitationSecret,clock=()=>new Date()}={}){
 if(!repository||typeof repository!=='object')persistenceFail(PERSISTENCE_CODES.INVALID,'An identity repository is required.');
 for(const method of ['findIdentityByEmail','getIdentity','getMembership','listMemberships','listTenantMemberships','changeMembership','createInvitation','getInvitation','acceptInvitationMembership','revokeInvitation','changeIdentity'])
  if(typeof repository[method]!=='function')persistenceFail(PERSISTENCE_CODES.INVALID,`Identity repository is missing ${method}.`);
 if(typeof passwordHash!=='function'||typeof verifyPassword!=='function')persistenceFail(PERSISTENCE_CODES.INVALID,'Adaptive password hash and verification functions are required.');
 if(typeof invitationSecret!=='string'||Buffer.byteLength(invitationSecret,'utf8')<32)persistenceFail(PERSISTENCE_CODES.INVALID,'Invitation signing secret must contain at least 32 bytes.');
 if(typeof clock!=='function')persistenceFail(PERSISTENCE_CODES.INVALID,'A clock function is required.');

 const signer=claimSigner(invitationSecret),issueToken=signer.sign;
 const dummyPasswordHash=Promise.resolve(passwordHash(randomBytes(32).toString('base64url')));
 const now=()=>new Date(clock());

 function verifyToken(token,kind=undefined){
  try{
   const claims=signer.open(token);
   if(!claims||claims.kind!==kind||typeof claims!=='object'||typeof claims.invitationId!=='string'||typeof claims.tenantId!=='string'||typeof claims.email!=='string'||!ROLES.has(claims.role)||typeof claims.expiresAt!=='string'||typeof claims.nonce!=='string')return unavailableInvitation();
   if(new Date(claims.expiresAt).getTime()<=now().getTime())return unavailableInvitation();
   return claims;
  }catch(error){
   if(error?.code===PERSISTENCE_CODES.CONFLICT)throw error;
   return unavailableInvitation();
  }
 }

 async function authorizedMembership(actorIdentityId,tenantId){
  const memberships=await repository.listMemberships(actorIdentityId,{status:'active'});
  const authorized=memberships.find(item=>item.tenantId===tenantId&&ADMIN_ROLES.has(item.role));
  if(!authorized)persistenceFail(PERSISTENCE_CODES.ISOLATION,'An active owner or administrator membership is required.');
  return authorized;
 }

 // Only an owner may grant the owner role or change an existing owner; otherwise an admin could promote themselves.
 const requireOwnerFor=(actor,...roles)=>{if(actor.role!=='owner'&&roles.includes('owner'))persistenceFail(PERSISTENCE_CODES.ISOLATION,'Only an owner can grant or change the owner role.');};

 const invitationError=error=>{
  if(error?.code===PERSISTENCE_CODES.NOT_FOUND||error?.code===PERSISTENCE_CODES.CONFLICT)return unavailableInvitation();
  throw error;
 };

 async function issueInvitation({actorIdentityId,tenantId,email,role,expiresAt}){
  const actor=await authorizedMembership(actorIdentityId,tenantId);
  if(!ROLES.has(role))persistenceFail(PERSISTENCE_CODES.INVALID,'Invitation role is invalid.');
  requireOwnerFor(actor,role);
  const expiry=timestamp(expiresAt,'Invitation expiry'),invitationId=randomUUID();
  const claims={invitationId,tenantId,email:normalizedEmail(email),role,expiresAt:expiry,nonce:randomBytes(32).toString('base64url')};
  const token=issueToken(claims);
  const invitation=await repository.createInvitation({invitationId,tenantId,token,email:claims.email,role,createdBy:actorIdentityId,expiresAt:expiry});
  return {invitation,token};
 }

 async function acceptInvitation({token,password,displayName=null}){
  const claims=verifyToken(token);
  let invitation;
  try{invitation=await repository.getInvitation(claims.invitationId);}catch(error){return invitationError(error);}
  if(invitation.status!=='pending'||invitation.tenantId!==claims.tenantId||invitation.normalizedEmail!==claims.email||invitation.role!==claims.role||timestamp(invitation.expiresAt,'Invitation expiry')!==claims.expiresAt||new Date(invitation.expiresAt).getTime()<=now().getTime())return unavailableInvitation();

  let identity=await repository.findIdentityByEmail(claims.email),newIdentity=null;
  if(identity){
   let verified=false;
   try{verified=identity.status==='active'&&await verifyPassword(text(password,'Password',4096),identity.passwordHash);}catch{}
   if(!verified)return genericCredentials();
  }else{
   const suppliedPassword=text(password,'Password',4096);
   const encoded=await passwordHash(suppliedPassword);
   identity={identityId:randomUUID(),normalizedEmail:claims.email};
   newIdentity={email:claims.email,displayName:text(displayName,'Display name',200),passwordHash:text(encoded,'Password hash',4096)};
  }

  let accepted;
  try{accepted=await repository.acceptInvitationMembership({token,identityId:identity.identityId,membershipId:randomUUID(),expectedVersion:invitation.version,newIdentity});}
  catch(error){return invitationError(error);}
  if(accepted.invitation.tenantId!==claims.tenantId||accepted.invitation.role!==claims.role)return unavailableInvitation();
  return {identity:cleanIdentity(accepted.identity),membership:cleanMembership(accepted.membership)};
 }

 async function acceptFirstOwner({body,session=null,sessionToken=null}={}){
  if(session||sessionToken)return unavailableInvitation();
  const parsed=ownerAcceptance.safeParse(body);
  if(!parsed.success)persistenceFail(PERSISTENCE_CODES.INVALID,'Invalid invitation request.');
  const {token,email,password,displayName}=parsed.data;
  const signed=ownerClaims.safeParse(verifyToken(token));
  if(!signed.success||signed.data.email!==email||!/^[-_A-Za-z0-9]+\.[-_A-Za-z0-9]{43}$/.test(token))return unavailableInvitation();
  if(typeof repository.acceptFirstOwner!=='function')persistenceFail(PERSISTENCE_CODES.UNAVAILABLE,'Owner setup is unavailable.');
  const {tenantId,invitationId,role,expiresAt}=signed.data;
  try{
   // Avoid hashing a stale credential. The real authorization is repeated under row locks in the repository.
   const pending=await repository.getInvitation(invitationId);
   if(pending.status!=='pending'||pending.version!==1||pending.tenantId!==tenantId||pending.invitationId!==invitationId||
      pending.role!==role||pending.normalizedEmail!==email||pending.expiresAt!==expiresAt)return unavailableInvitation();
   const {identity,membership}=await repository.acceptFirstOwner({
    token,identityId:randomUUID(),membershipId:randomUUID(),expectedVersion:1,
    expectedInvitation:{tenantId,invitationId,email,role,expiresAt},
    newIdentity:{email,displayName,passwordHash:await passwordHash(password)}
   });
   return {identity:{identityId:identity.identityId,status:identity.status,securityVersion:identity.securityVersion},membership};
  }catch(error){
   if([PERSISTENCE_CODES.INVALID,PERSISTENCE_CODES.ISOLATION].includes(error?.code))return unavailableInvitation();
   return invitationError(error);
  }
 }

 async function revokeInvitation({actorIdentityId,invitationId,expectedVersion}){
  let invitation;
  try{invitation=await repository.getInvitation(invitationId);}catch(error){return invitationError(error);}
  await authorizedMembership(actorIdentityId,invitation.tenantId);
  try{return await repository.revokeInvitation({invitationId,expectedVersion,actorIdentityId});}
  catch(error){return invitationError(error);}
 }

 async function authenticatePassword({email,password}){
  const identity=await repository.findIdentityByEmail(normalizedEmail(email));
  let verified=false;
  const supplied=typeof password==='string'&&password.length>0&&password.length<=4096?password:null;
  try{verified=Boolean(supplied&&await verifyPassword(supplied,identity?.passwordHash??await dummyPasswordHash)&&identity?.status==='active');}catch{}
  if(!verified)return genericCredentials();
  return cleanIdentity(identity);
 }

 // The caller has just proved the current password for this exact identity row; a later change to that row refuses the write.
 async function changeOwnPassword({account,password}){
  return cleanIdentity(await repository.changeIdentity({identityId:account.identityId,passwordHash:await passwordHash(password),expectedSecurityVersion:account.securityVersion,actorIdentityId:account.identityId}));
 }

 // A name is not a credential: no security version change, so sessions stay signed in.
 async function renameSelf({identityId,displayName}){
  return cleanIdentity(await repository.renameIdentity({identityId,displayName,actorIdentityId:identityId}));
 }

 async function listActiveMemberships(identityId){
  const identity=await repository.getIdentity(identityId);
  if(identity.status!=='active')return [];
  return (await repository.listMemberships(identityId,{status:'active'})).map(cleanMembership);
 }

 async function listAssignmentMembers({actorIdentityId,tenantId}){
  const actor=await repository.getIdentity(actorIdentityId),memberships=actor.status==='active'?await repository.listMemberships(actorIdentityId,{status:'active'}):[];
  if(!memberships.some(item=>item.tenantId===tenantId))persistenceFail(PERSISTENCE_CODES.ISOLATION,'An active tenant membership is required.');
  let safe;
  if(typeof repository.listAssignmentMembers==='function')safe=await repository.listAssignmentMembers(tenantId);
  else{const tenantMembers=await repository.listTenantMemberships(tenantId,{status:'active'});safe=[];for(const membership of tenantMembers){const identity=await repository.getIdentity(membership.identityId).catch(()=>null);if(identity?.status==='active')safe.push({identityId:identity.identityId,displayName:identity.displayName,role:membership.role});}}
  return safe.sort((a,b)=>Number(b.identityId===actorIdentityId)-Number(a.identityId===actorIdentityId)||a.displayName.localeCompare(b.displayName)||a.identityId.localeCompare(b.identityId));
 }

 async function withOwner(session,sessionToken,fn){
  const membership=session?.membership,age=now().getTime()-Date.parse(session?.recentAuthenticatedAt);
  if(!sessionToken||session?.token!==sessionToken||!session.mfaVerifiedAt||!Number.isFinite(age)||age<0||age>15*60_000||
     session.tenant?.status!=='active'||session.tenant.tenantId!==session.tenantId||
     session.identity?.status!=='active'||session.identity.identityId!==session.identityId||
     membership?.role!=='owner'||membership.status!=='active'||membership.tenantId!==session.tenantId||
     membership.identityId!==session.identityId||membership.version!==session.membershipVersion){
   persistenceFail(PERSISTENCE_CODES.ISOLATION,'A verified active workspace owner is required.');
  }
  const {tenantId,identityId:actorIdentityId}=session;
  return withCore(tenantId,()=>fn({tenantId,actorIdentityId,actorMembershipVersion:membership.version,sessionToken}));
 }

 async function withCore(tenantId,fn){
  if(!tenantPool?.withTransaction||!moduleService?.authorize)persistenceFail(PERSISTENCE_CODES.UNAVAILABLE,'Membership administration is unavailable.');
  // Hold Core enabled while the control repository rechecks the owner, session and target.
  return tenantPool.withTransaction(tenantId,async connection=>{
   const {rows:[core]}=await connection.query("SELECT state FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key='core' FOR SHARE",[tenantId]);
   if(core?.state!=='enabled'||!(await moduleService.authorize({tenantId,code:'core',action:'admin'},connection))?.allowed){
    persistenceFail(PERSISTENCE_CODES.ISOLATION,'Core administration is unavailable.');
   }
   return fn();
  });
 }

 async function listManageableMembers({session,sessionToken,...input}){
  const page=memberPage.safeParse(input);
  if(!page.success)persistenceFail(PERSISTENCE_CODES.INVALID,'Invalid member list request.');
  return withOwner(session,sessionToken,async actor=>{
   const {members,nextCursor}=await repository.listManageableMembers({...actor,...page.data});
   return {members:members.map(publicMember),nextCursor};
  });
 }

 async function changeManagedMember({session,sessionToken,identityId,...input}){
  const edit=memberChange.safeParse(input);
  if(!edit.success||!z.string().uuid().safeParse(identityId).success)persistenceFail(PERSISTENCE_CODES.INVALID,'Invalid member change.');
  if(identityId.toLowerCase()===session?.identityId?.toLowerCase())persistenceFail(PERSISTENCE_CODES.ISOLATION,'Owners cannot change their own membership.');
  return withOwner(session,sessionToken,async actor=>publicMember(await repository.changeManagedMember({...actor,identityId,...edit.data})));
 }

 async function changeMembership({actorIdentityId,membershipId,role,status,expectedVersion}){
  const target=await repository.getMembership(membershipId);
  const actor=await authorizedMembership(actorIdentityId,target.tenantId);
  requireOwnerFor(actor,role,target.role);
  const removesOwner=target.status==='active'&&target.role==='owner'&&((role!==undefined&&role!=='owner')||(status!==undefined&&status!=='active'));
  if(removesOwner){
   const owners=await repository.listTenantMemberships(target.tenantId,{status:'active',role:'owner'});
   if(owners.length<=1)persistenceFail(PERSISTENCE_CODES.CONFLICT,'The final active owner cannot be removed or demoted.');
  }
  return repository.changeMembership({membershipId,role,status,expectedVersion,actorIdentityId});
 }

 async function suspendIdentity({actorIdentityId,identityId,expectedSecurityVersion}){
  if(actorIdentityId!==identityId)persistenceFail(PERSISTENCE_CODES.ISOLATION,'Global identity suspension is self-service only until platform-operator governance is configured.');
  return cleanIdentity(await repository.changeIdentity({identityId,status:'suspended',expectedSecurityVersion,actorIdentityId}));
 }

 const teamOperation=method=>async({session,sessionToken,body,identityId,teamId,roleId})=>{
  const age=now().getTime()-Date.parse(session?.mfaVerifiedAt);
  if(!Number.isFinite(age)||age<0||age>15*60_000)
   persistenceFail(PERSISTENCE_CODES.ISOLATION,'Recent MFA is required.');
  return withOwner(session,sessionToken,actor=>repository[method]({...actor,body,identityId,teamId,roleId}));
 };
 const teams={
  createCoreRole:teamOperation('createCoreRole'),updateCoreRole:teamOperation('updateCoreRole'),
  listCoreTeams:teamOperation('listCoreTeams'),createCoreTeam:teamOperation('createCoreTeam'),
  updateCoreTeam:teamOperation('updateCoreTeam'),changeCoreAccess:teamOperation('changeCoreAccess')
 };
 const managedInvitations=createWorkspaceInvitations({repository,withOwner,withCore,issueToken,verifyToken,authenticatePassword,passwordHash,deliverInvitation,linkOrigin:invitationLinkOrigin,now});
 return Object.freeze({...teams,...managedInvitations,acceptFirstOwner,issueInvitation,acceptInvitation,revokeInvitation,authenticatePassword,changeOwnPassword,renameSelf,listActiveMemberships,listAssignmentMembers,listManageableMembers,changeManagedMember,changeMembership,suspendIdentity});
}
