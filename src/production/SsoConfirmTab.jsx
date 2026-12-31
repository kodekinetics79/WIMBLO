// The new tab opened by "Confirm it’s you": off to the provider, then back to say what it answered.
import React,{useEffect,useRef,useState} from 'react';
import {productionApi} from './productionApi.js';
import {SSO_MESSAGES,keepSsoConfirm,reportSsoConfirm} from './ssoConfirm.js';
import './production.css';

const BACK='Go back to the Wimblo tab you were using. You can close this one.';
function answered(result){
 if(result.error)return SSO_MESSAGES[result.error]||'Single sign-on did not finish. Start again.';
 return result.challengeToken?'Now enter your authenticator code in the Wimblo tab you were using. You can close this one.':BACK;
}

export default function SsoConfirmTab({found,client=productionApi}){
 const [message,setMessage]=useState(()=>found.result?answered(found.result):''),[failed,setFailed]=useState(Boolean(found.result?.error));
 const started=useRef(false);
 async function begin(){
  setFailed(false);setMessage('');
  keepSsoConfirm({id:found.id,result:null});
  try{
   const session=await client.request('/auth/me');
   client.setCsrf(session.csrfToken);
   const answer=await client.request('/auth/sso/confirm/start',{method:'POST',body:{}});
   if(answer?.redirect){window.location.assign(answer.redirect);return;}
   setMessage(SSO_MESSAGES.unavailable);
  }catch(error){setMessage(error.message);}
  setFailed(true);
 }
 useEffect(()=>{
  if(started.current)return;
  started.current=true;
  if(!found.result){begin();return;}
  keepSsoConfirm(found);reportSsoConfirm(found.id,found.result);
 },[]);
 return <main className="prod-state">
  <h1>Confirm it’s you</h1>
  <p role={failed?'alert':'status'}>{message||'Opening your provider…'}</p>
  {failed?<><button type="button" onClick={begin}>Try again</button><p>{BACK}</p></>:null}
 </main>;
}
