import React,{useRef,useState} from 'react';
import './InvitationAcceptance.css';

// Asks the server, when opened, whether it can email a link. The answer never says whether an address has an account.
export default function ForgottenPassword({client}){
  const [available,setAvailable]=useState(null),[address,setAddress]=useState(''),[busy,setBusy]=useState(false),[sent,setSent]=useState(false),[error,setError]=useState(''),[unchecked,setUnchecked]=useState(false);
  const asked=useRef(false),locked=useRef(false);
  async function toggle(event){
    if(!event.currentTarget.open||asked.current)return;
    asked.current=true;setUnchecked(false);
    try{setAvailable((await client.request('/auth/password-reset'))?.email===true);}
    catch{asked.current=false;setUnchecked(true);}
  }
  async function send(){
    if(locked.current)return;
    const email=address.trim();
    if(!email){setError('Enter the email address you sign in with.');return;}
    locked.current=true;setBusy(true);setError('');setSent(false);
    try{await client.request('/auth/password-reset/request',{method:'POST',body:{email}});setSent(true);}
    catch(failure){setError(failure?.status===429?'Too many attempts. Wait a few minutes before trying again.'
      :failure?.status===400?'Enter the email address you sign in with.':'The request could not be sent. Try again.');}
    finally{locked.current=false;setBusy(false);}
  }
  // Not a form, no required field and no type="email": this sits inside the sign-in form, and the browser
  // would block "Sign in" over a half-typed address here. Read-only and aria-disabled keep the focus while sending.
  return <details className="auth-forgot" onToggle={toggle}><summary>Forgotten password?</summary><div className="auth-forgot-help">
    {available===true?<>
      <p>We can email you a link that sets a new password. It works once, for 30 minutes.</p>
      <label>Email address<input type="text" inputMode="email" autoComplete="email" autoCapitalize="none" spellCheck={false} maxLength={254} value={address} readOnly={busy}
        aria-invalid={error?true:undefined} aria-describedby={error?'forgotten-error':undefined}
        onChange={event=>setAddress(event.target.value)} onKeyDown={event=>{if(event.key!=='Enter')return;event.preventDefault();return send();}}/></label>
      {error?<p role="alert" id="forgotten-error" className="prod-inline-error">{error}</p>:null}
      <button type="button" className="prod-secondary" aria-disabled={busy} onClick={send}>{busy?'Sending…':'Email me a link'}</button>
      <p role="status">{sent?'If that address has a Wimblo account with two-step verification, a link is on its way. No email after a few minutes? Ask your workspace owner to contact the person who runs your Wimblo service.':''}</p>
    </>
    :available===false?<p>Wimblo does not send reset emails. Ask your workspace owner to contact the person who runs your Wimblo service. After checking who you are, they can give you a link that works once.</p>
    :unchecked?<p role="status">Wimblo could not check whether it can email a link. Close this and open it again.</p>
    :null}
  </div></details>;
}
