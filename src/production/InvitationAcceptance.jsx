import React,{useEffect,useRef,useState} from 'react';
import './InvitationAcceptance.css';
import './WorkspaceSystem.css';

const refusal='We couldn’t accept this invitation. Check your email, password and code. If you already have a Wimblo account, sign in first.';
const normalize=value=>value.trim().toLowerCase();

export default function InvitationAcceptance({client,signedIn=false,firstOwner=false,email='',code='',onAccepted,onBack}){
  const title=firstOwner?'Set up first owner':'Accept invitation';
  const [status,setStatus]=useState('idle'),[error,setError]=useState(''),[refused,setRefused]=useState(false);
  const scope=useRef(null),heading=useRef(null),message=useRef(null);
  useEffect(()=>{
    const session={client,signedIn,firstOwner,email,controller:new AbortController(),locked:false};
    scope.current=session;setStatus('idle');setError('');setRefused(false);
    heading.current?.focus();
    return()=>{scope.current=null;session.controller.abort();};
  },[client,signedIn,firstOwner,email]);
  useEffect(()=>{if(error||status==='accepted'||status==='reload')message.current?.focus();},[error,status]);
  const busy=status==='pending';
  async function submit(event){
    event.preventDefault();
    const session=scope.current;
    if(!session||session.locked||session.firstOwner!==firstOwner||(firstOwner&&signedIn)||session.client!==client||session.signedIn!==signedIn||session.email!==email)return;
    const fields=event.currentTarget.elements;
    const address=normalize(fields.email.value),password=fields.password.value,token=code&&!refused?code:fields.token?.value.trim()||code;
    const displayName=signedIn?'':fields.displayName.value.trim();
    if(address.length>320||!/^\S+@[^@\s]+\.[^@\s]+$/.test(address)||address.split('@').length!==2||!token||token.length>4096
      ||(signedIn?address!==normalize(email)||!password||password.length>4096
        :!displayName||displayName.length>120||!password.trim()||[...password].length<14||password.length>256)){
      setError(firstOwner?'Check the owner email, full name, password and setup code.':'Check the invitation email, password and code before continuing.');return;
    }
    session.locked=true;setStatus('pending');setError('');
    const body={email:address,token,password,...(signedIn?{}:{displayName})};
    fields.password.value='';if(fields.token)fields.token.value='';
    const {signal}=session.controller;
    let result;
    try{
      result=await client.request(firstOwner?'/auth/first-owner/accept':'/auth/invitations/accept',{method:'POST',body,signal});
      if(scope.current!==session)return;
      if(result?.accepted!==true||result.mfaEnrollmentRequired!==!signedIn||
        (!signedIn&&(typeof result.csrfToken!=='string'||!result.csrfToken.trim())))throw new Error();
    }catch(error){
      if(scope.current===session){
        session.locked=false;setStatus('idle');
        const stale=signedIn&&error?.code==='SIGN_IN_AGAIN';
        if(!firstOwner&&!stale)setRefused(true);
        setError(stale?'Your sign-in is too old to accept an invitation. Sign out, sign in again, then '+(code?'open the invitation link again.':'accept the invitation again.')
          :!firstOwner?refusal:error?.status===429?'Too many attempts. Wait a few minutes before trying again.'
          :'We couldn’t confirm owner setup. If setup was saved, sign in with the email and password you chose to finish multi-factor authentication. Otherwise, check the owner email and setup code.');
      }
      return;
    }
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
  return <form key={firstOwner?'first-owner':signedIn?'existing-member':'new-member'} className="invitee" aria-label={title} method="post" autoComplete="off" onSubmit={submit}>
    <h1 tabIndex={-1} ref={heading}>{title}</h1>
    <p>{firstOwner?'Use the email and one-time code issued for your workspace’s first owner. You’ll set up your authenticator next.'
      :signedIn?'Enter the email for your signed-in account and confirm your password. Your current workspace will stay open.'
      :code?'Create an account with the email on your invitation. Already have an account? Choose Back to sign in and sign in first; your invitation then opens.'
      :'Create an account with the email on your invitation. Already have an account? Sign in first, then choose Accept invitation.'}</p>
    {error?<p role="alert" ref={message} tabIndex={-1} className="prod-inline-error">{error}</p>:null}
    <label>{firstOwner?'Owner email':'Invitation email'}<input type="email" name="email" required maxLength={320} autoComplete="off" disabled={busy}/></label>
    {!signedIn?<label>Full name<input type="text" name="displayName" required maxLength={120} autoComplete="name" disabled={busy}/></label>:null}
    <label>{signedIn?'Current password':'New password'}<input type="password" name="password" required
      autoComplete={signedIn?'current-password':'new-password'} aria-describedby={signedIn?undefined:'invite-password-hint'}
      minLength={signedIn?1:14} maxLength={signedIn?4096:256} disabled={busy}/></label>
    {!signedIn?<small id="invite-password-hint">Use at least 14 characters.</small>:null}
    {code?<p>Your invitation code came with your link.</p>:null}
    {!code||refused?<label>{firstOwner?'Owner setup code':code?'Another invitation code (optional)':'Invitation code'}<input type="password" name="token" required={!code} maxLength={4096}
      autoComplete="off" spellCheck={false} aria-describedby={code?'invite-code-hint':undefined} disabled={busy}/></label>:null}
    {code&&refused?<small id="invite-code-hint">Leave it empty to try the code from your link again.</small>:null}
    <button type="submit" disabled={busy}>{firstOwner?'Create owner account':'Join workspace'}</button>
    {busy?<p role="status">{firstOwner?'Checking owner setup code…':'Checking invitation…'}</p>:null}
    {!signedIn?<button type="button" className="prod-text" disabled={busy} onClick={()=>{if(!scope.current?.locked)onBack();}}>Back to sign in</button>:null}
  </form>;
}
