import React,{useEffect,useRef,useState} from 'react';
import FundraisingDialog from './FundraisingDialog.jsx';
import {confirmFailureMessage,createSignInConfirmation} from './signInConfirmation.js';

// Asks for the sign-in again on top of whatever is open, so nothing typed is lost. `saving` is set when a save is
// waiting: it is sent once the sign-in is confirmed, and not at all if the person cancels.
export default function ConfirmSignIn({client,session,saving,onConfirmed,onCancel,onSignedOut,onReload}){
  const [confirmation]=useState(()=>createSignInConfirmation(client,session));
  const [step,setStep]=useState('password'),[password,setPassword]=useState(''),[code,setCode]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState('');
  const locked=useRef(false);
  // Anything still held for this page is dropped, never sent, if the dialog goes away part-way.
  useEffect(()=>()=>confirmation.abandon(),[]);
  async function run(work){
    if(locked.current)return;
    locked.current=true;setBusy(true);setError('');
    try{
      const outcome=await work();
      if(outcome.step==='done'){onConfirmed();return;}
      if(outcome.step!=='code')setPassword('');
      setStep(outcome.step);
      if(outcome.step==='unfinished')setError(outcome.error?.message||'');
    }catch(failure){setError(confirmFailureMessage(failure,step));}
    finally{locked.current=false;setBusy(false);}
  }
  function submit(event){
    event.preventDefault();
    return run(step==='code'?()=>confirmation.code(code):()=>confirmation.password(password));
  }
  const startAgain=()=>{setStep('password');setPassword('');setCode('');setError('');};
  // The session now belongs to someone else, or cannot be used: it is ended and the person signs in afresh.
  async function leave(){
    if(locked.current)return;
    locked.current=true;
    try{await client.request('/auth/logout',{method:'POST',body:{},proof:true});}catch{/* Signing in replaces it. */}
    confirmation.abandon();onSignedOut();
  }
  const stuck=step==='unfinished';
  function close(){
    if(step==='setup'||step==='other-account')return leave();
    if(!locked.current&&!stuck)onCancel();
  }
  const problem=error?<p role="alert" className="prod-inline-error">{error}</p>:null;
  return <FundraisingDialog idPrefix="confirm-sign-in" title="Confirm it’s you" closable={!stuck} onClose={close}
    description={step!=='password'&&step!=='code'?undefined:'Wimblo asks again 15 minutes after you sign in. '+(saving
      ?'Confirm to finish saving, or cancel to keep what you typed without saving it.':'What you have typed stays on this page.')}
    onKeyDown={event=>{if(event.key!=='Escape')return;event.preventDefault();event.stopPropagation();close();}}>
    {step==='password'||step==='code'?<form className="confirm-sign-in" onSubmit={submit}>
      <label>Email address<input type="email" autoComplete="username" readOnly value={session.identity.normalizedEmail}/></label>
      {step==='password'
        ?<label key="password">Password<input type="password" data-autofocus={true} autoComplete="current-password" required value={password} onChange={event=>setPassword(event.target.value)}/></label>
        :<label key="code">Authenticator or recovery code<input autoFocus autoComplete="one-time-code" required maxLength={17} value={code} onChange={event=>setCode(event.target.value)}/></label>}
      {problem}
      <div className="fr-actions">
        <button type="submit" disabled={busy}>{busy?'Checking…':step==='code'?'Confirm':'Continue'}</button>
        <button type="button" className="prod-secondary" disabled={busy} onClick={onCancel}>Cancel</button>
        {step==='code'?<button type="button" className="prod-secondary" disabled={busy} onClick={startAgain}>Start again</button>:null}
      </div>
    </form>:null}
    {step==='other-account'||step==='setup'?<><p role="alert">{step==='setup'?'Two-step verification needs to be set up again. Sign in again to set it up.':'That sign-in belongs to a different account, so this page can’t use it.'}</p>
      <div className="fr-actions"><button type="button" autoFocus onClick={leave}>Go to sign in</button></div></>:null}
    {stuck?<><p>You were confirmed, but Wimblo could not return you to the workspace you had open. Nothing has been changed. Reloading clears anything typed.</p>{problem}
      <div className="fr-actions">
        <button type="button" autoFocus disabled={busy} onClick={()=>run(confirmation.resume)}>Try again</button>
        <button type="button" className="prod-secondary" disabled={busy} onClick={()=>{confirmation.abandon();onReload();}}>Reload Wimblo</button>
      </div></>:null}
  </FundraisingDialog>;
}
