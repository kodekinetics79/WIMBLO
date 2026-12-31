import React,{useEffect,useRef,useState} from 'react';
import './InvitationAcceptance.css';

// One answer for every way the link can fail: the screen does not say which.
const refusal='This reset link cannot be used. Get a new one the same way you got this one.';
const failureText=status=>status===429?'Too many attempts. Wait a few minutes before trying again.'
  :status===409||status===403?refusal
  :'We couldn’t confirm the change. Try signing in with the new password; if that fails, open the reset link again.';

// Shown after the reset screen when this browser still has a session: the workspace opens only if the person says so.
export function StillSignedIn({identity,onSignOut,onStay}){
  const heading=useRef(null);
  useEffect(()=>{heading.current?.focus();},[]);
  return <main className="prod-state still-signed-in">
    <h1 tabIndex={-1} ref={heading}>You are still signed in</h1>
    <p>This browser is signed in as {identity.displayName} ({identity.normalizedEmail}). To sign in with a different account or a new password, sign out first.</p>
    <button type="button" onClick={onSignOut}>Sign out</button>
    <button type="button" className="prod-secondary" onClick={onStay}>Stay signed in</button>
  </main>;
}

// The code arrives from the link and stays in memory. It is never rendered, and only sent in the request body.
export default function PasswordReset({client,code,onClose}){
  const [done,setDone]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(null);
  const locked=useRef(false),heading=useRef(null),message=useRef(null);
  useEffect(()=>{heading.current?.focus();},[]);
  useEffect(()=>{if(error||done)message.current?.focus();},[error,done]);
  async function submit(event){
    event.preventDefault();
    if(locked.current)return;
    const fields=event.currentTarget.elements,password=fields.password.value;
    if(!password.trim()||[...password].length<15||password.length>256){setError({field:'password',text:'Use 15 to 256 characters for the new password.'});return;}
    if(fields.confirm.value!==password){setError({field:'confirm',text:'The two new passwords do not match.'});return;}
    locked.current=true;setBusy(true);setError(null);
    fields.password.value='';fields.confirm.value='';
    try{
      await client.request('/auth/password-reset/complete',{method:'POST',body:{token:code,password}});
      setDone(true);
    }catch(failure){locked.current=false;setError({text:failureText(failure?.status)});}
    finally{setBusy(false);}
  }
  const field=(name,label,hint)=><label>{label}<input type="password" name={name} required minLength={15} maxLength={256}
    autoComplete="new-password" disabled={busy} aria-invalid={error?.field===name?'true':undefined} aria-describedby={hint}/></label>;
  return <main className="prod-auth">
    <section className="prod-auth-story"><span className="prod-wordmark"><img src="/brand/wimblo-gather-128.webp" width="40" height="40" alt=""/>Wimblo</span>
      <p>Resetting your password signs you out everywhere. It does not change your access, and two-step verification stays on.</p></section>
    {done?<section className="invitee">
      <h1>Choose a new password</h1>
      <p role="status" tabIndex={-1} ref={message}>Password changed. Sign in with your new password. Two-step verification still applies, so have your authenticator or a recovery code ready.</p>
      <button type="button" onClick={onClose}>Continue to sign in</button>
    </section>
    :<form className="invitee" aria-label="Choose a new password" method="post" noValidate onSubmit={submit}>
      <h1 tabIndex={-1} ref={heading}>Choose a new password</h1>
      <p>This link works once. You will still need your authenticator for two-step verification when you sign in.</p>
      {error?<p role="alert" tabIndex={-1} ref={message} className="prod-inline-error">{error.text}</p>:null}
      {field('password','New password','reset-password-hint')}
      <small id="reset-password-hint">Use at least 15 characters.</small>
      {field('confirm','Confirm new password')}
      <button type="submit" disabled={busy}>Set new password</button>
      {busy?<p role="status">Saving your new password…</p>:null}
      <button type="button" className="prod-text" disabled={busy} onClick={onClose}>Back to sign in</button>
    </form>}
  </main>;
}
