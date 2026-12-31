import React,{useEffect,useRef,useState} from 'react';
import {zonedTime} from './workspaceTime.js';
import {signInAgain} from '../../shared/signInAgain.js';

const roles={owner:'Owner',admin:'Administrator',staff:'Member',viewer:'Viewer',helper:'Event helper'};
const nameProblem=name=>!name?'Enter a display name.':name.length>200?'Use 200 characters or fewer.':/\p{Cc}/u.test(name)?'Remove line breaks, tabs and other control characters.':'';
const refusal=status=>status===400?'Check the display name.'
 :status===429?'Too many attempts. Wait up to 15 minutes before trying again.'
 :status===403?'This request was refused. Reload the page and try again.'
 :'The change could not be confirmed. Reload the page to check before retrying.';

// The signed-in person's own profile and sessions. Children sit under the session list, beside what they act on.
export default function AccountProfile({client,workspaceName,onProfileSaved,refreshKey,children,timeZone,locale}){
 // Outside a workspace (the helper view) there is no configured zone, so the browser's is named.
 const when=value=><time dateTime={value}>{zonedTime(value,timeZone??Intl.DateTimeFormat().resolvedOptions().timeZone,locale)}</time>;
 const [account,setAccount]=useState(null),[unavailable,setUnavailable]=useState(false),[retry,setRetry]=useState(0),[name,setName]=useState(null);
 const [problem,setProblem]=useState(''),[failure,setFailure]=useState(''),[message,setMessage]=useState(''),[busy,setBusy]=useState(false),[attempt,setAttempt]=useState(0),[saves,setSaves]=useState(0);
 const summary=useRef(null),status=useRef(null);
 useEffect(()=>{
  let live=true;setUnavailable(false);
  client.request('/auth/account').then(result=>{if(live){setAccount(result);setName(current=>current??result.displayName);}},()=>{if(live)setUnavailable(true);});
  return()=>{live=false;};
 },[client,refreshKey,retry]);
 useEffect(()=>{if(attempt)summary.current?.focus();},[attempt]);
 useEffect(()=>{if(saves)status.current?.focus();},[saves]);
 async function submit(event){
  event.preventDefault();
  if(busy)return;
  const displayName=name.trim(),invalid=nameProblem(displayName);
  setProblem(invalid);setFailure('');setMessage('');
  if(invalid){setAttempt(value=>value+1);return;}
  setBusy(true);
  try{
   const result=await client.request('/auth/account/profile',{method:'POST',body:{displayName}});
   setName(result.displayName);setMessage('Name saved.');setSaves(value=>value+1);onProfileSaved?.(result.displayName);
  }catch(error){setFailure(signInAgain(error)||refusal(error?.status));setAttempt(value=>value+1);}
  finally{setBusy(false);}
 }
 return <>
  <section><h2 id="account-profile-title">Profile</h2>
   {unavailable?<div className="prod-inline-error" role="alert"><p>Your profile and sessions could not be loaded.</p><button type="button" onClick={()=>setRetry(value=>value+1)}>Try again</button></div>:null}
   {account?<form aria-labelledby="account-profile-title" onSubmit={submit} noValidate>
    {message?<p className="prod-notice" role="status" tabIndex={-1} ref={status}>{message}</p>:null}
    {failure||problem?<div className="prod-inline-error" role="alert" tabIndex={-1} ref={summary}>
     {failure?<p>{failure}</p>:<a href="#account-profile-name" onClick={event=>{event.preventDefault();document.getElementById('account-profile-name')?.focus();}}>{problem}</a>}
    </div>:null}
    <div className="settings-fields">
     <div><label htmlFor="account-profile-name">Display name</label>
      <input id="account-profile-name" name="displayName" autoComplete="name" required maxLength={200} readOnly={busy} value={name??''}
       aria-invalid={problem?'true':undefined} aria-describedby={problem?'account-profile-name-error':undefined}
       onChange={event=>{setName(event.target.value);setProblem('');setMessage('');}}/>
      {problem?<p id="account-profile-name-error">{problem}</p>:null}</div>
     <div><label htmlFor="account-profile-email">Email</label>
      <input id="account-profile-email" name="email" type="email" readOnly value={account.email} aria-describedby="account-profile-email-hint"/>
      <p id="account-profile-email-hint">You sign in with this address, and invitations and password resets are tied to it, so it cannot be changed here.</p></div>
    </div>
    <dl><div><dt>Role</dt><dd>{roles[account.role]||account.role}</dd></div>{workspaceName?<div><dt>Workspace</dt><dd>{workspaceName}</dd></div>:null}</dl>
    <button type="submit" disabled={busy}>{busy?'Saving…':'Save name'}</button>
   </form>:unavailable?null:<p role="status">Loading your profile…</p>}
  </section>
  <section><h2>Sessions</h2>
   {account?<ul>{account.sessions.map((session,index)=><li key={index}>Signed in {when(session.signedInAt)}. Expires {when(session.expiresAt)}.{session.current?<strong> This session</strong>:null}</li>)}</ul>:null}
   {children}
  </section>
 </>;
}
