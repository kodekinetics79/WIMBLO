import React,{useEffect,useRef,useState} from 'react';
import FundraisingDialog from './FundraisingDialog.jsx';
import AccountProfile from './AccountProfile.jsx';
import './WorkspaceSystem.css';
import {signInAgain} from '../../shared/signInAgain.js';

const currentPassword=['currentPassword','Current password','password','current-password'];
const code=['code','Authenticator code','text','one-time-code'];
const passwordOnlyFields=[currentPassword];
const newPasswordFields=[currentPassword,['newPassword','New password','password','new-password'],['confirmPassword','Confirm new password','password','new-password']];
const passwordFields=[...newPasswordFields,code];
const recoveryFields=[currentPassword,code];
const turnOffFields=[currentPassword,code];

function validate(fields,values){
 const errors={};
 for(const [name,label] of fields)if(!values[name])errors[name]=name==='confirmPassword'?'Enter the new password again.':`Enter the ${label.toLowerCase()}.`;
 if(values.code&&!/^\d{6}$/.test(values.code))errors.code='Enter the six-digit code from your authenticator.';
 if(values.newPassword&&(!values.newPassword.trim()||[...values.newPassword].length<15||values.newPassword.length>256))errors.newPassword='Use 15 to 256 characters for the new password.';
 else if(values.newPassword&&values.newPassword===values.currentPassword)errors.newPassword='Choose a password that differs from the current one.';
 if(fields===turnOffFields&&values.currentPassword&&[...values.currentPassword].length<15)errors.currentPassword='Turning this off needs a password of 15 or more characters. Change your password first.';
 if(values.confirmPassword&&values.confirmPassword!==values.newPassword)errors.confirmPassword='The two new passwords do not match.';
 return errors;
}
const refusal=status=>status===400?'Check your current password and authenticator code.'
 :status===429?'Too many attempts. Wait up to 15 minutes before trying again.'
 :status===403?'This request was refused. Reload the page and try again.'
 :status===409?'Another attempt is in progress. Try again.'
 :'The change could not be confirmed. Sign in again to check before retrying.';

function ProofForm({id,title,hint,fields,submitLabel,onSubmit,refused=refusal}){
 const [values,setValues]=useState({}),[errors,setErrors]=useState({}),[failure,setFailure]=useState(''),[busy,setBusy]=useState(false),[attempt,setAttempt]=useState(0);
 const summary=useRef(null);
 useEffect(()=>{if(attempt)summary.current?.focus();},[attempt]);
 async function submit(event){
  event.preventDefault();
  if(busy)return;
  const problems=validate(fields,values);
  setErrors(problems);setFailure('');
  if(Object.keys(problems).length){setAttempt(value=>value+1);return;}
  setBusy(true);
  try{await onSubmit(values);setValues({});}
  catch(error){setFailure(signInAgain(error)||refused(error?.status));setValues(current=>({...current,code:''}));setAttempt(value=>value+1);}
  finally{setBusy(false);}
 }
 const invalid=Object.entries(errors).filter(([,message])=>message);
 return <section><h2 id={id+'-title'}>{title}</h2>
  <form aria-labelledby={id+'-title'} onSubmit={submit} noValidate>
   <p>{hint}</p>
   {failure||invalid.length?<div className="prod-inline-error" role="alert" tabIndex={-1} ref={summary}>
    {failure?<p>{failure}</p>:<><p>Correct these fields:</p><ul>{invalid.map(([name,message])=><li key={name}>
     <a href={'#'+id+'-'+name} onClick={event=>{event.preventDefault();document.getElementById(id+'-'+name)?.focus();}}>{message}</a></li>)}</ul></>}
   </div>:null}
   <div className="settings-fields">{fields.map(([name,label,type,autoComplete])=><div key={name}>
    <label htmlFor={id+'-'+name}>{label}</label>
    <input id={id+'-'+name} name={name} type={type} autoComplete={autoComplete} required readOnly={busy}
     inputMode={name==='code'?'numeric':undefined} maxLength={name==='code'?6:256}
     value={values[name]||''} aria-invalid={errors[name]?'true':undefined} aria-describedby={errors[name]?id+'-'+name+'-error':undefined}
     onChange={event=>{const value=event.target.value;setValues(current=>({...current,[name]:value}));setErrors(current=>({...current,[name]:''}));}}/>
    {errors[name]?<p id={id+'-'+name+'-error'}>{errors[name]}</p>:null}
   </div>)}</div>
   <button type="submit" disabled={busy}>{busy?'Checking…':submitLabel}</button>
  </form></section>;
}

// While unsaved codes are on screen, leaveGuard holds a function the shell calls with the move it was about to make.
export default function AccountSecurity({client,workspaceName,onProfileSaved,onRecoverySaved,leaveGuard,timeZone,locale}){
 const [leaving,setLeaving]=useState(null),[sessionsRevision,setSessionsRevision]=useState(0);
 const [codes,setCodes]=useState(null),[message,setMessage]=useState(''),[confirming,setConfirming]=useState(false),[busy,setBusy]=useState(false),[failure,setFailure]=useState('');
 const status=useRef(null),codesHeading=useRef(null),error=useRef(null);
 // twoStep stays null until read; the page then assumes it is on, which the server checks either way.
 const [twoStep,setTwoStep]=useState(null),[setup,setSetup]=useState(null);
 const off=twoStep?.enabled===false;
 const readTwoStep=()=>client.request('/auth/account/mfa').then(result=>setTwoStep(result),()=>{});
 useEffect(()=>{readTwoStep();},[client]);
 useEffect(()=>{if(message)status.current?.focus();},[message]);
 useEffect(()=>{if(codes)codesHeading.current?.focus();},[codes]);
 useEffect(()=>{if(failure)error.current?.focus();},[failure]);
 useEffect(()=>{
  if(!codes)return undefined;
  const warn=event=>{event.preventDefault();event.returnValue='';};
  window.addEventListener('beforeunload',warn);
  if(leaveGuard)leaveGuard.current=proceed=>setLeaving(()=>proceed);
  return()=>{window.removeEventListener('beforeunload',warn);if(leaveGuard)leaveGuard.current=null;};
 },[codes,leaveGuard]);

 async function changePassword(values){
  setMessage('');setFailure('');
  await client.request('/auth/account/password',{method:'POST',body:{currentPassword:values.currentPassword,newPassword:values.newPassword,...(!off&&{code:values.code})}});
  setSessionsRevision(value=>value+1);
  setMessage('Password changed. Other sessions were signed out.');
 }
 async function replaceCodes(values){
  setMessage('');setFailure('');
  const result=await client.request('/auth/account/recovery-codes',{method:'POST',body:{currentPassword:values.currentPassword,code:values.code}});
  setCodes(result.recoveryCodes);
 }
 async function turnOff(values){
  setMessage('');setFailure('');
  await client.request('/auth/account/mfa/disable',{method:'POST',body:{currentPassword:values.currentPassword,code:values.code}});
  setTwoStep(current=>({...current,enabled:false}));setSessionsRevision(value=>value+1);
  setMessage('Two-step verification is off. Other sessions were signed out.');
 }
 async function turnOn(values){
  setMessage('');setFailure('');
  setSetup(await client.request('/auth/account/mfa/enable',{method:'POST',body:{currentPassword:values.currentPassword}}));
 }
 async function confirmSetup(values){
  const result=await client.request('/auth/mfa/confirm',{method:'POST',body:{code:values.code}});
  setSetup(null);setCodes(result.recoveryCodes);
 }
 async function revokeOthers(){
  if(busy)return;
  setBusy(true);setMessage('');setFailure('');
  try{const result=await client.request('/auth/account/sessions/revoke-others',{method:'POST',body:{}});setConfirming(false);setSessionsRevision(value=>value+1);setMessage(`Other sessions signed out: ${result.revoked}.`);}
  catch(cause){setConfirming(false);setFailure(signInAgain(cause)||refusal(cause?.status));}
  finally{setBusy(false);}
 }
 async function acknowledge(){
  if(busy)return;
  setBusy(true);setFailure('');
  try{await client.request('/auth/mfa/recovery/ack',{method:'POST',body:{}});onRecoverySaved?.();}
  catch(cause){setFailure(signInAgain(cause)||'Your new codes already work, but saving them could not be confirmed. Keep them, then sign out and sign in again.');setBusy(false);}
 }

 if(codes)return <section className="workspace-settings" aria-labelledby="account-codes-title">
  <h1 id="account-codes-title" tabIndex={-1} ref={codesHeading}>Save these recovery codes</h1>
  <p>Each code works once. Any earlier codes no longer work. Store these outside Wimblo; they are shown only now.</p>
  {failure?<p className="prod-inline-error" role="alert" tabIndex={-1} ref={error}>{failure}</p>:null}
  <ul className="recovery-codes">{codes.map(value=><li key={value}><code>{value}</code></li>)}</ul>
  <button type="button" disabled={busy} onClick={acknowledge}>{busy?'Securing session…':'I saved the codes · sign in again'}</button>
  {leaving?<FundraisingDialog title="Leave without saving your codes?" description="They are shown only now, and your earlier codes no longer work." onClose={()=>setLeaving(null)} idPrefix="account-leave">
   <div className="fr-actions"><button type="button" className="prod-secondary" data-autofocus onClick={()=>setLeaving(null)}>Stay on this page</button>
    <button type="button" onClick={()=>{setLeaving(null);leaving();}}>Leave without saving</button></div>
  </FundraisingDialog>:null}
 </section>;
 return <section className="workspace-settings" aria-labelledby="account-security-title">
  <header className="prod-page-head"><div><h1 id="account-security-title">Account security</h1></div></header>
  {message?<p className="prod-notice" role="status" tabIndex={-1} ref={status}>{message}</p>:null}
  {failure?<p className="prod-inline-error" role="alert" tabIndex={-1} ref={error}>{failure}</p>:null}
  <AccountProfile client={client} timeZone={timeZone} locale={locale} workspaceName={workspaceName} onProfileSaved={onProfileSaved} refreshKey={sessionsRevision}>
   <p>Sign out everywhere else. This session stays signed in.</p>
   <button type="button" onClick={()=>setConfirming(true)}>Sign out other sessions</button>
  </AccountProfile>
  <ProofForm id="account-password" title="Change password" fields={off?newPasswordFields:passwordFields} submitLabel="Change password" onSubmit={changePassword}
   refused={off?status=>status===400?'Check your current password.':refusal(status):refusal}
   hint="Use at least 15 characters. Changing your password signs out every other session."/>
  {off?null:<ProofForm id="account-recovery" title="Replace recovery codes" fields={recoveryFields} submitLabel="Replace recovery codes" onSubmit={replaceCodes}
   hint="Creates a new set of one-time codes. Your current codes stop working immediately."/>}
  {twoStep?.enabled&&twoStep.required?<section><h2>Two-step verification</h2><p>On. Owners and administrators must keep it on, because their accounts can change who has access.</p></section>:null}
  {twoStep?.enabled&&!twoStep.required?<ProofForm id="account-two-step-off" title="Turn off two-step verification" fields={turnOffFields} submitLabel="Turn off two-step verification" onSubmit={turnOff}
   hint="Needs a password of 15 or more characters. Your password alone will then open this account and every record it can see. You will also not be able to request a password reset by email. Your recovery codes are deleted."/>:null}
  {off&&!setup?<ProofForm id="account-two-step-on" title="Turn on two-step verification" fields={passwordOnlyFields} submitLabel="Set up authenticator" onSubmit={turnOn}
   refused={status=>status===400?'Check your current password.':refusal(status)}
   hint="Two-step verification is off. Turn it on to require a code from your authenticator app at sign-in."/>:null}
  {setup?<><section><h2>Add Wimblo to your authenticator</h2>
    <p><a href={setup.otpauthUrl}>Open authenticator setup</a>, or enter this key by hand: <code>{setup.secret}</code></p></section>
   <ProofForm id="account-two-step-confirm" title="Confirm the code" fields={[code]} submitLabel="Confirm" onSubmit={confirmSetup}
    refused={status=>status===400?'That code was not accepted. Try a new code.':status===409||status===429?'This setup has expired. Reload the page and start again.':refusal(status)}
    hint="Enter the six-digit code the app shows for Wimblo."/></>:null}
  {confirming?<FundraisingDialog title="Sign out other sessions" description="Every other browser and device signed in to your account will need to sign in again." onClose={()=>setConfirming(false)} idPrefix="account-sessions">
   <div className="fr-actions"><button type="button" className="prod-secondary" data-autofocus onClick={()=>setConfirming(false)}>Cancel</button>
    <button type="button" disabled={busy} onClick={revokeOthers}>Sign out other sessions</button></div>
  </FundraisingDialog>:null}
 </section>;
}
