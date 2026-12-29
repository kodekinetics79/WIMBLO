import {randomBytes,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {exactOrigin} from './runtimeConfig.js';

const kind='workspace-invitation-v1';
const email=z.string().trim().toLowerCase().max(320).email();
const role=z.enum(['admin','staff','viewer']);
const issue=z.object({email,role}).strict();
const revoke=z.object({expectedVersion:z.number().int().positive()}).strict();
const accept=z.object({
 email,token:z.string().trim().min(1).max(4096),
 password:z.string().refine(value=>value.isWellFormed()&&value.length>0&&value.length<=4096),
 displayName:z.string().trim().refine(value=>value.isWellFormed()&&value.length>0&&value.length<=120&&!/[\u0000-\u001f\u007f]/.test(value)).optional()
}).strict();
const unavailable=()=>persistenceFail(C.CONFLICT,'Invitation is invalid or unavailable.');
const invalid=()=>persistenceFail(C.INVALID,'Invalid invitation request.');
const parse=(schema,input)=>{
 const result=schema.safeParse(input);
 if(!result.success)invalid();
 return result.data;
};
const summary=({invitationId,normalizedEmail,role,status,expiresAt,version,createdAt})=>({
 invitationId,normalizedEmail,role,status,expiresAt,version,createdAt
});

export function createWorkspaceInvitations({repository,withOwner,withCore,issueToken,verifyToken,authenticatePassword,passwordHash,deliverInvitation,linkOrigin=null,now}){
 if(linkOrigin!==null&&!exactOrigin(linkOrigin))throw new TypeError('Invitation links require an exact HTTPS origin.');
 // A deliverer wins: once mail can be sent, the response stops carrying the token.
 const delivers=typeof deliverInvitation==='function',showsLink=!delivers&&linkOrigin!==null;
 const deliveryAvailable=delivers||showsLink;

 function requireFreshMfa(session,detail){
  const age=now().getTime()-Date.parse(session?.mfaVerifiedAt);
  if(!Number.isFinite(age)||age<0||age>15*60_000)persistenceFail(C.ISOLATION,'Recent MFA is required.',detail);
 }

 async function listManagedInvitations({session,sessionToken,page={}}){
  requireFreshMfa(session);
  return withOwner(session,sessionToken,async actor=>{
   const {invitations,nextCursor}=await repository.listManagedInvitations({...actor,limit:page.limit,cursor:page.cursor});
   return {invitations:invitations.map(summary),nextCursor,deliveryAvailable,...(showsLink&&{linkDelivery:true})};
  });
 }

 async function issueManagedInvitation({session,sessionToken,body}){
  requireFreshMfa(session);
  const {email,role}=parse(issue,body);
  const invitationId=randomUUID(),expiresAt=new Date(now().getTime()+72*3600000).toISOString();
  const invitation=await withOwner(session,sessionToken,async actor=>{
   if(!deliveryAvailable)persistenceFail(C.UNAVAILABLE,'Invitation delivery is unavailable.',{delivery:'disabled'});
   const token=issueToken({kind,invitationId,tenantId:actor.tenantId,email,role,expiresAt,nonce:randomBytes(32).toString('base64url')});
   const saved=await repository.createManagedInvitation({...actor,invitationId,email,role,expiresAt,token});
   return {saved,token};
  });
  // The only copy of the link: the token is not stored, so it cannot be shown again. The fragment is never sent to a server.
  if(showsLink)return {invitation:summary(invitation.saved),link:linkOrigin+'/#invitation='+invitation.token};
  // The pending row is durable before delivery. A lost acknowledgement must never trigger a resend.
  try{await deliverInvitation({email,token:invitation.token,expiresAt});}
  catch{persistenceFail(C.UNAVAILABLE,'Delivery could not be confirmed. Check pending invitations.',{delivery:'unconfirmed'});}
  return {invitation:summary(invitation.saved)};
 }

 async function revokeManagedInvitation({session,sessionToken,invitationId,body}){
  requireFreshMfa(session);
  const {expectedVersion}=parse(revoke,body);
  parse(z.string().uuid(),invitationId);
  return withOwner(session,sessionToken,async actor=>{
   const saved=await repository.revokeManagedInvitation({...actor,invitationId,expectedVersion});
   return {invitation:summary(saved)};
  });
 }

 async function acceptManagedInvitation({session,sessionToken,body}){
  if(session)requireFreshMfa(session,{signInAgain:true});
  const {email,token,password,displayName}=parse(accept,body);
  if(!session&&(!displayName||!password.trim()||password.length>256||password.includes('\u0000')||[...password].length<15))invalid();
  const claims=verifyToken(token,kind);
  if(claims.email!==email||!role.safeParse(claims.role).success)unavailable();
  const {invitationId,tenantId,expiresAt}=claims;
  const expectedInvitation={invitationId,tenantId,email,role:claims.role,expiresAt};
  try{
   const invitation=await repository.getInvitation(invitationId);
   if(invitation.status!=='pending'||invitation.tenantId!==tenantId||invitation.normalizedEmail!==email||
      invitation.role!==claims.role||new Date(invitation.expiresAt).toISOString()!==expiresAt)unavailable();
   const input={token,expectedInvitation,expectedVersion:invitation.version,membershipId:randomUUID()};
   if(session){
    const age=now().getTime()-Date.parse(session.recentAuthenticatedAt);
    if(!sessionToken||session.token!==sessionToken||session.identity?.normalizedEmail!==email||
       !Number.isFinite(age)||age<0||age>15*60_000)unavailable();
    const identity=await authenticatePassword({email,password});
    if(identity.identityId!==session.identityId||identity.securityVersion!==session.securityVersion)unavailable();
    Object.assign(input,{identityId:identity.identityId,expectedSecurityVersion:identity.securityVersion,sessionToken});
   }else{
    // Never infer account ownership from an invitation. The insert is new-only, including during races.
    input.identityId=randomUUID();
    input.newIdentity={email,displayName,passwordHash:await passwordHash(password)};
   }
   const accepted=await withCore(tenantId,()=>repository.acceptManagedInvitation(input));
   const {identityId,status,securityVersion}=accepted.identity;
   return {membership:accepted.membership,identity:{identityId,status,securityVersion}};
  }catch(error){
   if([C.NOT_FOUND,C.CONFLICT,C.INVALID,C.ISOLATION].includes(error?.code))unavailable();
   throw error;
  }
 }
 return {listManagedInvitations,issueManagedInvitation,revokeManagedInvitation,acceptManagedInvitation};
}
