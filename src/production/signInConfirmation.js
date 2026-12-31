// Confirming a sign-in without leaving the page: the same proof as signing in (password, then the authenticator or a
// recovery code), for the same person only, ending in the workspace that was open.
export function createSignInConfirmation(client,{identity,membership}){
 const expected={identityId:identity.identityId,membershipId:membership.membershipId,email:identity.normalizedEmail};
 let challengeToken='',held=null;
 const ask=(path,options={})=>client.request(path,{...options,proof:true});
 const hold=()=>{held??=client.holdRequests?.()??(()=>{});};
 const release=proceed=>{held?.(proceed);held=null;};
 // The other requests of the page stay held until the new session is this person's, in the open workspace.
 async function settle(){
  try{
   const current=await ask('/auth/me');
   if(current?.identity?.identityId!==expected.identityId)return {step:'other-account'};
   client.setCsrf?.(current.csrfToken);
   // Sending what waits would only be refused again. It stays held, and the person is told.
   if(current.recentSignIn!==true)return {step:'not-recent'};
   if(current.membership?.membershipId!==expected.membershipId){
    const switched=await ask('/auth/tenant',{method:'POST',body:{membershipId:expected.membershipId}});
    client.setCsrf?.(switched.csrfToken);
   }
  }catch(error){return {step:'unfinished',error};}
  release(true);client.confirmed?.();
  return {step:'done'};
 }
 async function prove(path,body){
  hold();
  try{return {result:await ask(path,{method:'POST',body})};}
  catch(error){
   // A reply that arrived but could not be read may already have replaced the session, so it is checked.
   if(error?.code==='UNREADABLE_RESPONSE'&&error.status>=200&&error.status<300)return {unread:true};
   release(true);throw error;
  }
 }
 return {
  async password(password){
   const {result,unread}=await prove('/auth/login',{email:expected.email,password});
   if(unread)return settle();
   if(result?.mfaRequired){challengeToken=result.challengeToken;release(true);return {step:'code'};}
   // The session is now unverified: only the sign-in screen can set two-step verification up again.
   if(result?.mfaEnrollmentRequired)return {step:'setup'};
   client.setCsrf?.(result?.csrfToken);return settle();
  },
  async code(code){
   const {result}=await prove('/auth/mfa/verify',{challengeToken,code:code.trim()});
   client.setCsrf?.(result?.csrfToken);return settle();
  },
  resume:settle,
  // What single sign-on offers this person here; null if it cannot be asked.
  ssoOptions:()=>ask('/auth/sso/confirm').catch(()=>null),
  // What the other tab brought back from the provider, finished the same way as a password.
  async sso({challengeToken:token}){
   if(token){challengeToken=token;return {step:'code'};}
   hold();
   return settle();
  },
  // Requests held for this page are dropped, never sent: used when the page is about to be left or read again.
  abandon:()=>release(false)
 };
}

export function confirmFailureMessage(error,step){
 if(error?.status===429)return 'Too many attempts. Wait a few minutes before trying again.';
 if(step==='password'&&error?.code==='REQUEST_REFUSED'&&[401,403].includes(error.status))return 'That password was not accepted.';
 return error?.message||'Your sign-in could not be confirmed. Try again.';
}
