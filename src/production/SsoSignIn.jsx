// Single sign-on on the sign-in screen: the button, and picking up where the provider's redirect left off.
import React,{useEffect,useState} from 'react';

export const SSO_MESSAGES=Object.freeze({
 expired:'That sign-in took too long or was started in another browser. Start again.',
 changed:'Single sign-on settings changed while you were signing in. Start again.',
 off:'Single sign-on is turned off for your organization. Sign in with your password.',
 provider:'Your provider’s answer could not be verified. Try again, or ask your workspace owner to test the setup.',
 email_unverified:'Your provider did not confirm your email address, so Wimblo could not sign you in.',
 domain:'That account’s email domain is not set up for this workspace.',
 no_account:'There is no active Wimblo account for that email in this workspace. Ask your workspace owner for an invitation.',
 mismatch:'That email is linked to a different account at your provider. Ask your workspace owner to unlink it.',
});

// The redirect leaves what happened in the fragment, which browsers never send to a server. Read once and clear it.
function takeRedirect(){
 if(typeof window==='undefined')return null;
 const found=new URLSearchParams(window.location?.hash?.slice(1));
 const result={challenge:found.get('sso-mfa'),enroll:found.get('sso-enroll'),error:found.get('sso-error')};
 if(!result.challenge&&!result.enroll&&!result.error)return null;
 window.history.replaceState(window.history.state,'',window.location.pathname+(window.location.search||''));
 return result;
}

export default function SsoSignIn({client,step,email,onChallenge,onEnroll,onError}){
 const [busy,setBusy]=useState(false);
 useEffect(()=>{
  const found=takeRedirect();
  if(!found)return;
  if(found.error){onError(SSO_MESSAGES[found.error]||'Single sign-on did not finish. Start again.');return;}
  if(found.challenge){onChallenge(found.challenge);return;}
  client.request('/auth/sso/step').then(result=>{client.setCsrf?.(result.csrfToken);onEnroll();})
   .catch(()=>onError(SSO_MESSAGES.expired));
 },[]);
 async function begin(){
  if(!email.includes('@')){onError('Enter your work email address first, then choose single sign-on.');return;}
  setBusy(true);onError('');
  try{
   const result=await client.request('/auth/sso/start',{method:'POST',body:{email}});
   if(result?.redirect){window.location.assign(result.redirect);return;}
   onError('Single sign-on is not set up for that email domain. Sign in with your password instead.');
  }catch(error){onError(error.message);}
  setBusy(false);
 }
 if(step!=='password')return null;
 return <button type="button" className="prod-secondary signin-sso" disabled={busy} onClick={begin}>{busy?'Opening your provider…':'Sign in with single sign-on'}</button>;
}
