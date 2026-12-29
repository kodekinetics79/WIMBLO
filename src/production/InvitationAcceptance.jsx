import React,{useEffect,useRef,useState} from 'react';
import './InvitationAcceptance.css';
import './WorkspaceSystem.css';

const refusal='We couldn’t accept this invitation. Check your email, password and code. If you already have a Wimblo account, choose “I already have a Wimblo account”.';
const accountRefusal='We couldn’t accept this invitation. Check your invitation email, your current password and your authenticator or recovery code. After several tries, wait 15 minutes. If it still fails, ask for a new invitation.';
const normalize=value=>value.trim().toLowerCase();

export default function InvitationAcceptance({client,signedIn=false,firstOwner=false,email='',code='',onAccepted,onJoined,onBack}){
  const title=firstOwner?'Set up first owner':'Accept invitation';
  const [status,setStatus]=useState('idle'),[error,setError]=useState(''),[refused,setRefused]=useState(false),[hasAccount,setHasAccount]=useState(false);
  // Signed out, but with an account: the password and any second step prove it, even when its other workspace is suspended.
  const existing=hasAccount&&!signedIn&&!firstOwner;
  const scope=useRef(null),heading=useRef(null),message=useRef(null);
  useEffect(()=>{
    const session={client,signedIn,firstOwner,email,existing,controller:new AbortController(),locked:false};
    scope.current=session;setStatus('idle');setError('');setRefused(false);
    heading.current?.focus();
    return()=>{scope.current=null;session.controller.abort();};
  },[client,signedIn,firstOwner,email,existing]);
  useEffect(()=>{if(error||status==='accepted'||status==='reload'||status==='joined')message.current?.focus();},[error,status]);
  const busy=status==='pending';
  async function submit(event){
    event.preventDefault();
    const session=scope.current;
    if(!session||session.locked||session.firstOwner!==firstOwner||(firstOwner&&signedIn)||session.client!==client||session.signedIn!==signedIn||session.email!==email||session.existing!==existing)return;
    const fields=event.currentTarget.elements;
    const address=normalize(fields.email.value),password=fields.password.value,token=code&&!refused?code:fields.token?.value.trim()||code;
    const displayName=signedIn||existing?'':fields.displayName.value.trim();
    if(address.length>320||!/^\S+@[^@\s]+\.[^@\s]+$/.test(address)||address.split('@').length!==2||!token||token.length>4096
      ||(existing?!password||password.length>4096:signedIn?address!==normalize(email)||!password||password.length>4096
        :!displayName||displayName.length>120||!password.trim()||[...password].length<15||password.length>256)){
      setError(firstOwner?'Check the owner email, full name, password and setup code.':'Check the invitation email, password and code before continuing.');return;
    }
    session.locked=true;setStatus('pending');setError('');
    const secondStep=existing?fields.secondStep.value.trim():'';
    const body={email:address,token,password,...(existing?{existingAccount:true,...(secondStep&&{code:secondStep})}:signedIn?{}:{displayName})};
    fields.password.value='';if(existing)fields.secondStep.value='';if(fields.token)fields.token.value='';
    const {signal}=session.controller;
    let result;
    try{
      result=await client.request(firstOwner?'/auth/first-owner/accept':'/auth/invitations/accept',{method:'POST',body,signal});
      if(scope.current!==session)return;
      if(result?.accepted!==true||result.mfaEnrollmentRequired!==!(signedIn||existing)||(existing&&result.signInRequired!==true)||
        (!signedIn&&!existing&&(typeof result.csrfToken!=='string'||!result.csrfToken.trim())))throw new Error();
    }catch(error){
      if(scope.current===session){
        session.locked=false;setStatus('idle');
        const stale=signedIn&&error?.code==='SIGN_IN_AGAIN';
        if(!firstOwner&&!stale)setRefused(true);
        setError(stale?'Your sign-in is too old to accept an invitation. Sign out, sign in again, then '+(code?'open the invitation link again.':'accept the invitation again.')
          :existing?accountRefusal:!firstOwner?refusal:error?.status===429?'Too many attempts. Wait a few minutes before trying again.'
          :'We couldn’t confirm owner setup. If setup was saved, sign in with the email and password you chose to finish multi-factor authentication. Otherwise, check the owner email and setup code.');
      }
      return;
    }
    if(existing){onJoined?.();setStatus('joined');return;}
    if(!signedIn){onAccepted(result.csrfToken);return;}
    try{
      await onAccepted(signal);
      if(scope.current===session)setStatus('accepted');
    }catch{
      if(scope.current===session)setStatus('reload');
    }
  }

  if(firstOwner&&signedIn)return null;
  if(status==='accepted'||status==='reload')return <section className="invitee">
    <h1>Accept invitation</h1>
    <p role="status" tabIndex={-1} ref={message}>{status==='accepted'?'Invitation accepted. Choose the new workspace to switch.'
      :'Invitation accepted. Reload this page to refresh your workspaces.'}</p>
  </section>;
  if(status==='joined')return <section className="invitee">
    <h1>Accept invitation</h1>
    <p role="status" tabIndex={-1} ref={message}>Invitation accepted. Sign in to open your new workspace. If you just used an authenticator code, wait for the next one. Each code works once.</p>
    <button type="button" onClick={onBack}>Go to sign in</button>
  </section>;
  return <form key={firstOwner?'first-owner':signedIn?'existing-member':'new-member'} className="invitee" aria-label={title} method="post" autoComplete="off" onSubmit={submit}>
    <h1 tabIndex={-1} ref={heading}>{title}</h1>
    <p>{firstOwner?'Use the email and one-time code issued for your workspace’s first owner. You’ll set up your authenticator next.'
      :signedIn?'Enter the email for your signed-in account and confirm your password. Your current workspace will stay open.'
      :existing?'Enter the email on your invitation and your current Wimblo password. This works even if your other workspace is suspended. You’ll sign in afterwards.'
      :'Create an account with the email on your invitation. If you have used Wimblo before with that email, choose “I already have a Wimblo account”.'}</p>
    {!signedIn&&!firstOwner?<button type="button" className="prod-text" disabled={busy} onClick={()=>{if(!scope.current?.locked)setHasAccount(!hasAccount);}}>{existing?'I’m new to Wimblo':'I already have a Wimblo account'}</button>:null}
    {error?<p role="alert" ref={message} tabIndex={-1} className="prod-inline-error">{error}</p>:null}
    <label>{firstOwner?'Owner email':'Invitation email'}<input type="email" name="email" required maxLength={320} autoComplete="off" disabled={busy}/></label>
    {!signedIn&&!existing?<label>Full name<input type="text" name="displayName" required maxLength={120} autoComplete="name" disabled={busy}/></label>:null}
    <label key={existing?'current':'password'}>{signedIn||existing?'Current password':'New password'}<input type="password" name="password" required
      autoComplete={signedIn||existing?'current-password':'new-password'} aria-describedby={signedIn||existing?undefined:'invite-password-hint'}
      minLength={signedIn||existing?1:14} maxLength={signedIn||existing?4096:256} disabled={busy}/></label>
    {existing?<><label>Authenticator or recovery code<input type="text" name="secondStep" maxLength={17} autoComplete="one-time-code" spellCheck={false}
      aria-describedby="invite-second-step-hint" disabled={busy}/></label>
      <small id="invite-second-step-hint">Needed if you use two-step verification. Otherwise leave it empty.</small></>:null}
    {!signedIn&&!existing?<small id="invite-password-hint">Use at least 15 characters.</small>:null}
    {code?<p>Your invitation code came with your link.</p>:null}
    {!code||refused?<label>{firstOwner?'Owner setup code':code?'Another invitation code (optional)':'Invitation code'}<input type="password" name="token" required={!code} maxLength={4096}
      autoComplete="off" spellCheck={false} aria-describedby={code?'invite-code-hint':undefined} disabled={busy}/></label>:null}
    {code&&refused?<small id="invite-code-hint">Leave it empty to try the code from your link again.</small>:null}
    <button type="submit" disabled={busy}>{firstOwner?'Create owner account':'Join workspace'}</button>
    {busy?<p role="status">{firstOwner?'Checking owner setup code…':'Checking invitation…'}</p>:null}
    {!signedIn?<button type="button" className="prod-text" disabled={busy} onClick={()=>{if(!scope.current?.locked)onBack();}}>Back to sign in</button>:null}
  </form>;
}
