import React,{useEffect,useRef,useState} from 'react';
import FundraisingDialog from './FundraisingDialog.jsx';
import AccountProfile from './AccountProfile.jsx';
import './WorkspaceSystem.css';

const currentPassword=['currentPassword','Current password','password','current-password'];
const code=['code','Authenticator code','text','one-time-code'];
const passwordFields=[currentPassword,['newPassword','New password','password','new-password'],['confirmPassword','Confirm new password','password','new-password'],code];
const recoveryFields=[currentPassword,code];

function validate(fields,values){
 const errors={};
 for(const [name,label] of fields)if(!values[name])errors[name]=name==='confirmPassword'?'Enter the new password again.':`Enter the ${label.toLowerCase()}.`;
 if(values.code&&!/^\d{6}$/.test(values.code))errors.code='Enter the six-digit code from your authenticator.';
 if(values.newPassword&&(!values.newPassword.trim()||[...values.newPassword].length<14||values.newPassword.length>256))errors.newPassword='Use 14 to 256 characters for the new password.';
 else if(values.newPassword&&values.newPassword===values.currentPassword)errors.newPassword='Choose a password that differs from the current one.';
 if(values.confirmPassword&&values.confirmPassword!==values.newPassword)errors.confirmPassword='The two new passwords do not match.';
 return errors;
}
const refusal=status=>status===400?'Check your current password and authenticator code.'
 :status===429?'Too many attempts. Wait up to 15 minutes before trying again.'
 :status===403?'Sign out and sign in again, then retry. A recent sign-in is required.'
 :status===409?'Another attempt is in progress. Try again.'
 :'The change could not be confirmed. Sign in again to check before retrying.';

function ProofForm({id,title,hint,fields,submitLabel,onSubmit}){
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
  catch(error){setFailure(refusal(error?.status));setValues(current=>({...current,code:''}));setAttempt(value=>value+1);}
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
export default function AccountSecurity({client,workspaceName,onProfileSaved,onRecoverySaved,leaveGuard}){
 const [leaving,setLeaving]=useState(null),[sessionsRevision,setSessionsRevision]=useState(0);
 const [codes,setCodes]=useState(null),[message,setMessage]=useState(''),[confirming,setConfirming]=useState(false),[busy,setBusy]=useState(false),[failure,setFailure]=useState('');
 const status=useRef(null),codesHeading=useRef(null),error=useRef(null);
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
  await client.request('/auth/account/password',{method:'POST',body:{currentPassword:values.currentPassword,newPassword:values.newPassword,code:values.code}});
  setSessionsRevision(value=>value+1);
  setMessage('Password changed. Other sessions were signed out.');
 }
 async function replaceCodes(values){
  setMessage('');setFailure('');
  const result=await client.request('/auth/account/recovery-codes',{method:'POST',body:{currentPassword:values.currentPassword,code:values.code}});
  setCodes(result.recoveryCodes);
 }
 async function revokeOthers(){
  if(busy)return;
  setBusy(true);setMessage('');setFailure('');
  try{const result=await client.request('/auth/account/sessions/revoke-others',{method:'POST',body:{}});setConfirming(false);setSessionsRevision(value=>value+1);setMessage(`Other sessions signed out: ${result.revoked}.`);}
  catch(cause){setConfirming(false);setFailure(refusal(cause?.status));}
  finally{setBusy(false);}
 }
 async function acknowledge(){
  if(busy)return;
  setBusy(true);setFailure('');
  try{await client.request('/auth/mfa/recovery/ack',{method:'POST',body:{}});onRecoverySaved?.();}
  catch{setFailure('Your new codes already work, but saving them could not be confirmed. Keep them, then sign out and sign in again.');setBusy(false);}
 }

 if(codes)return <section className="workspace-settings" aria-labelledby="account-codes-title">
  <h1 id="account-codes-title" tabIndex={-1} ref={codesHeading}>Save these recovery codes</h1>
  <p>Each code works once. Your earlier codes no longer work. Store these outside Wimblo; they are shown only now.</p>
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
  <AccountProfile client={client} workspaceName={workspaceName} onProfileSaved={onProfileSaved} refreshKey={sessionsRevision}>
   <p>Sign out everywhere else. This session stays signed in.</p>
   <button type="button" onClick={()=>setConfirming(true)}>Sign out other sessions</button>
  </AccountProfile>
  <ProofForm id="account-password" title="Change password" fields={passwordFields} submitLabel="Change password" onSubmit={changePassword}
   hint="Use at least 14 characters. Changing your password signs out every other session."/>
  <ProofForm id="account-recovery" title="Replace recovery codes" fields={recoveryFields} submitLabel="Replace recovery codes" onSubmit={replaceCodes}
   hint="Creates a new set of one-time codes. Your current codes stop working immediately."/>
  {confirming?<FundraisingDialog title="Sign out other sessions" description="Every other browser and device signed in to your account will need to sign in again." onClose={()=>setConfirming(false)} idPrefix="account-sessions">
   <div className="fr-actions"><button type="button" className="prod-secondary" data-autofocus onClick={()=>setConfirming(false)}>Cancel</button>
    <button type="button" disabled={busy} onClick={revokeOthers}>Sign out other sessions</button></div>
  </FundraisingDialog>:null}
 </section>;
}
