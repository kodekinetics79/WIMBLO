import React,{lazy,useEffect,useRef,useState} from 'react';
// Takes Intuit's answer out of the address bar as the app loads.
import './quickbooksReturn.js';
import {holdGiftBatches} from './giftBatchStore.js';
import {productionApi} from './productionApi.js';
import {MemberSelfWorkspace} from './MemberSelf.jsx';
import {VolunteerSelfWorkspace} from './VolunteerSelf.jsx';
import {HelperWorkspace} from './EventHelpers.jsx';
import CrmWorkspace from './CrmWorkspace.jsx';
import './production.css';
import './phone.css';
import ScreenSuspense from './ScreenBoundary.jsx';
import {SIGN_IN_AGAIN_MESSAGE,signInAgain} from '../../shared/signInAgain.js';
import {WordingProvider} from './wording.jsx';
import InvitationAcceptance from './InvitationAcceptance.jsx';
import PasswordReset,{StillSignedIn} from './PasswordReset.jsx';
import ForgottenPassword from './ForgottenPassword.jsx';
import SsoSignIn from './SsoSignIn.jsx';
import FundraisingDialog from './FundraisingDialog.jsx';
import ConfirmSignIn from './ConfirmSignIn.jsx';
const AccountSecurity=lazy(()=>import('./AccountSecurity.jsx'));

// Invitation and reset links carry their code in the fragment, which browsers never send to a server.
// Take it and clear the address bar before any request. The code is kept in memory only.
function takeLinkCode(name,view){
 if(typeof window==='undefined')return '';
 const code=new URLSearchParams(window.location?.hash?.slice(1)).get(name);
 if(code===null)return '';
 window.history.replaceState(window.history.state,'',window.location.pathname+'?view='+view);
 return code;
}
const takeInvitation=()=>takeLinkCode('invitation','accept-invitation');
const takeReset=()=>takeLinkCode('reset','reset-password');

// The four areas the sign-in panel names. It describes the app and carries no figures.
const AREAS=[
 ['People','Every person and organisation, with their history',<><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.6-3.6 3.2-5.5 6.5-5.5s5.9 1.9 6.5 5.5"/><path d="M16 4.7a3.5 3.5 0 0 1 0 6.6"/><path d="M18 14.9c2 .7 3.2 2.4 3.5 5.1"/></>],
 ['Giving','Gifts, pledges and receipts',<path d="M12 20s-8-4.6-8-10.4A4.4 4.4 0 0 1 12 7a4.4 4.4 0 0 1 8 2.6C20 15.4 12 20 12 20Z"/>],
 ['Events and volunteers','Sign-ups, check-in and volunteer hours',<><rect x="3.5" y="5" width="17" height="15.5" rx="3"/><path d="M8 3v4M16 3v4M3.5 10h17"/><path d="m8.5 15 2.3 2.2 4.7-4.4"/></>],
 ['Grants and reports','Deadlines, awards and figures',<><path d="M4 20V4"/><path d="M4 20h16"/><path d="M8.5 16v-4M13 16V8M17.5 16v-6"/></>]
];

// The dark panel beside every signed-out form.
function AuthStory({children}){
 return <section className="prod-auth-story">
  <svg className="signin-arcs" viewBox="0 0 600 600" fill="none" aria-hidden="true"><circle cx="300" cy="300" r="120"/><circle cx="300" cy="300" r="190"/><circle cx="300" cy="300" r="260"/></svg>
  <span className="prod-wordmark"><img src="/brand/wimblo-gather-128.webp" width="40" height="40" alt=""/>Wimblo</span>
  {children}
 </section>;
}

function SignIn({client,onReady,message='',invitation='',onInvitationUsed,leaveGuard}){
 const [step,setStep]=useState(invitation?'invitation':'password'),[email,setEmail]=useState(''),[password,setPassword]=useState(''),[challenge,setChallenge]=useState(''),[code,setCode]=useState(''),[enrollment,setEnrollment]=useState(null),[recovery,setRecovery]=useState(null),[recoveryReset,setRecoveryReset]=useState(false),[reproofPassword,setReproofPassword]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState('');
 // What is wrong with a field is said beside it, not in the browser's own popup.
 const [problems,setProblems]=useState({}),[shown,setShown]=useState(false),emailRef=useRef(null),passwordRef=useRef(null),codeRef=useRef(null);
 useEffect(()=>{if(invitation&&step==='password')setStep('invitation');},[invitation]);
 // Unsaved recovery codes are on screen: a pasted link asks before it replaces them.
 const [leaving,setLeaving]=useState(null);
 useEffect(()=>{if(step!=='recovery'||!leaveGuard)return;leaveGuard.current=proceed=>setLeaving(()=>proceed);return()=>{leaveGuard.current=null;};},[step]);
 function missing(){
  if(step!=='password')return {code:code.trim()?'':step==='confirm'?'Enter your six-digit authenticator code.':'Enter your authenticator or recovery code.'};
  const address=email.trim();
  return {email:!address?'Enter your email address.':/^[^\s@]+@[^\s@]+$/.test(address)?'':'Check the email address. It looks incomplete.',password:password?'':'Enter your password.'};
 }
 async function submit(event){event.preventDefault();
  const found=missing();setProblems(found);
  const first=[['email',emailRef],['password',passwordRef],['code',codeRef]].find(([field])=>found[field]);
  if(first){first[1].current?.focus();return;}
  setBusy(true);setError('');setShown(false);try{
  if(step==='challenge'){const result=await client.request('/auth/mfa/verify',{method:'POST',body:{challengeToken:challenge,code}});client.setCsrf?.(result.csrfToken);await onReady();return;}
  if(step==='confirm'){const result=await client.request('/auth/mfa/confirm',{method:'POST',body:{code}});setEnrollment(null);setCode('');setRecovery(result.recoveryCodes||[]);setStep('recovery');return;}
  const result=await client.request('/auth/login',{method:'POST',body:{email,password}});setPassword('');
  if(result.mfaRequired){setChallenge(result.challengeToken);setStep('challenge');return;}
  if(result.mfaEnrollmentRequired){client.setCsrf?.(result.csrfToken);setStep('enroll');return;}
  client.setCsrf?.(result.csrfToken);await onReady();
 }catch(e){if(step==='confirm'&&e.status===429)setRecoveryReset(true);setError(e.message);}finally{setBusy(false);}}
 async function beginEnrollment(){setBusy(true);setError('');try{setEnrollment(await client.request('/auth/mfa/enroll',{method:'POST',body:{}}));setStep('confirm');}catch(e){if(signInAgain(e))setStep('password');setError(signInAgain(e)||e.message);}finally{setBusy(false);}}
 async function acknowledgeRecovery(){setBusy(true);setError('');try{await client.request('/auth/mfa/recovery/ack',{method:'POST',body:{}});setEnrollment(null);setRecovery(null);setStep('password');setCode('');}catch(e){setError(e.message);}finally{setBusy(false);}}
 async function resetRecoveryDelivery(){setBusy(true);setError('');try{const result=await client.request('/auth/mfa/recovery/reset',{method:'POST',body:{password:reproofPassword}});client.setCsrf?.(result.csrfToken);setEnrollment(null);setCode('');setReproofPassword('');setRecoveryReset(false);setRecovery(result.recoveryCodes||[]);setStep('recovery');}catch(e){setError(e.message);}finally{setBusy(false);}}
 function openSetup(next){
  if(busy)return;
  setPassword('');setEmail('');setError('');setProblems({});setShown(false);setStep(next);
 }
 if(step==='invitation'||step==='first-owner')return <main className="prod-auth">
  <AuthStory>
   <p>{step==='first-owner'?'Save your recovery codes after setup. Then sign in to manage your workspace.':'If you’re new, set up your authenticator after you accept and save your recovery codes. Then sign in to open the workspace.'}</p>
  </AuthStory>
  <InvitationAcceptance client={client} firstOwner={step==='first-owner'} code={step==='invitation'?invitation:''} onBack={()=>setStep('password')} onJoined={()=>{if(invitation)onInvitationUsed();}} onAccepted={csrfToken=>{
   client.setCsrf?.(csrfToken);if(step==='invitation'&&invitation)onInvitationUsed();setEmail('');setError('');setStep('enroll');
  }}/>
 </main>;
 if(step==='recovery')return <main className="prod-auth"><section><span className="prod-eyebrow">Account recovery</span><h1>Save these recovery codes</h1><p>Each code works once. Store them outside Wimblo before signing in again.</p>{error?<p role="alert" className="prod-inline-error">{error}</p>:null}<ul className="recovery-codes">{recovery.map(value=><li key={value}><code>{value}</code></li>)}</ul><button disabled={busy} onClick={acknowledgeRecovery}>{busy?'Securing session…':'I saved the codes · sign in again'}</button>{leaving?<FundraisingDialog title="Leave without saving your codes?" description="They are shown only now." onClose={()=>setLeaving(null)} idPrefix="setup-leave"><div className="fr-actions"><button type="button" className="prod-secondary" data-autofocus onClick={()=>setLeaving(null)}>Stay on this page</button><button type="button" onClick={()=>{setLeaving(null);leaving();}}>Leave without saving</button></div></FundraisingDialog>:null}</section></main>;
 if(step==='enroll')return <main className="prod-auth"><section><span className="prod-eyebrow">Required security</span><h1>Set up multi-factor authentication</h1><p>Your customer workspace stays closed until an authenticator is enrolled.</p>{error?<p role="alert" className="prod-inline-error">{error}</p>:null}<button disabled={busy} onClick={beginEnrollment}>{busy?'Preparing…':'Begin secure setup'}</button></section></main>;
 const problem=field=>problems[field]?<p className="signin-field-error" id={'signin-'+field+'-error'} role="alert"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true"><circle cx="8" cy="8" r="6.5"/><path d="M8 4.8v4M8 11.2v.1" strokeLinecap="round"/></svg>{problems[field]}</p>:null;
 // A field as typed: the value is kept, and what was wrong with it is no longer said.
 const field=(name,value,set,ref)=>({id:'signin-'+name,ref,required:true,value,'aria-invalid':problems[name]?true:undefined,'aria-describedby':problems[name]?'signin-'+name+'-error':undefined,
  onChange:event=>{set(event.target.value);setProblems(current=>({...current,[name]:''}));}});
 const title=step==='challenge'?'Verify your sign-in':step==='confirm'?'Confirm setup':'Sign in to Wimblo';
 const lead=step==='challenge'?'Enter the current code from your authenticator app, or one of your recovery codes.':step==='confirm'?`Enter the current code for ${enrollment?.issuer||'Wimblo'}.`:'Enter the email address and password for your workspace.';
 const setup=step==='password'&&!client.synthetic;
 return <main className="prod-auth prod-signin">
  <AuthStory>
   <div className="signin-pitch"><h1>Relationships and giving, kept in one place</h1><p>People, gifts, events, volunteers and grants for your organisation, in one workspace.</p></div>
   <ul className="signin-areas">{AREAS.map(([name,words,icon])=><li key={name}><div><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{icon}</svg><strong>{name}</strong><span>{words}</span></div></li>)}</ul>
  </AuthStory>
  <div className="signin-side">
   <div className="signin-shell"><form className="signin-card" noValidate onSubmit={submit}>
    <div><h2>{title}</h2><p className="signin-lead">{lead}</p></div>
    {message?<p role="alert" className="prod-inline-error">{message}</p>:null}
    {error?<p role="alert" className="prod-inline-error">{error}</p>:null}
    {step==='password'&&invitation?<p role="status" className="signin-note">Already have an account? Sign in first and your invitation opens. If you’re new, or your workspace is suspended, choose Accept your invitation.</p>:null}
    {step==='confirm'&&enrollment?<fieldset className="prod-mfa-setup"><legend>Add Wimblo to your authenticator</legend><p><a href={enrollment.otpauthUrl}>Open authenticator setup</a>, or copy the manual key.</p><label>Manual setup key<input aria-label="Manual setup key" readOnly value={enrollment.secret}/></label></fieldset>:null}
    {step==='password'?<>
     <div className="signin-field">
      <div className="signin-label-row"><label htmlFor="signin-email">Email address</label></div>
      <div className="signin-input"><input type="email" autoComplete="username" autoCapitalize="none" spellCheck={false} {...field('email',email,setEmail,emailRef)}/></div>
      {problem('email')}
     </div>
     <div className="signin-field signin-password-field">
      <div className="signin-label-row"><label htmlFor="signin-password">Password</label></div>
      <div className="signin-input"><input type={shown?'text':'password'} autoComplete="current-password" autoCapitalize="none" spellCheck={false} {...field('password',password,setPassword,passwordRef)}/>
       <button type="button" className="signin-reveal" aria-label={shown?'Hide password':'Show password'} onClick={()=>setShown(!shown)}>{shown?'Hide':'Show'}</button></div>
      {problem('password')}
      {!client.synthetic?<ForgottenPassword client={client}/>:null}
     </div>
    </>:<div className="signin-field">
     <div className="signin-label-row"><label htmlFor="signin-code">{step==='confirm'?'Six-digit authenticator code':'Authenticator or recovery code'}</label></div>
     <div className="signin-input"><input autoComplete="one-time-code" maxLength={step==='confirm'?6:17} inputMode={step==='confirm'?'numeric':undefined} {...field('code',code,setCode,codeRef)}/></div>
     {problem('code')}
    </div>}
    {recoveryReset?<fieldset><legend>Reset recovery delivery</legend><p>To protect your recovery codes, re-enter your password. Wimblo will invalidate every undelivered code and create a new set.</p><label>Password<input name="reproofPassword" type="password" autoComplete="current-password" required value={reproofPassword} onChange={event=>setReproofPassword(event.target.value)}/></label><button type="button" disabled={busy||!reproofPassword} onClick={resetRecoveryDelivery}>Reset recovery delivery</button></fieldset>
     :<button className="signin-primary" disabled={busy}>{busy?'Checking…':step==='confirm'?'Confirm authenticator':step==='challenge'?'Verify and continue':'Sign in'}<i aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg></i></button>}
    <SsoSignIn client={client} step={step} email={email} onChallenge={token=>{setChallenge(token);setStep('challenge');}} onEnroll={()=>setStep('enroll')} onError={setError}/>
    {setup?<p className="signin-invite">Invited by your organisation? <button type="button" className="prod-text signin-link" disabled={busy} onClick={()=>openSetup('invitation')}>Accept your invitation</button></p>:null}
    {step!=='password'?<button type="button" className="prod-text signin-restart" disabled={busy} onClick={()=>{if(busy)return;setEnrollment(null);setChallenge('');setStep('password');setCode('');setRecoveryReset(false);setReproofPassword('');setError('');setProblems({});}}>Start sign-in again</button>:null}
   </form></div>
   {setup?<p className="signin-foot">Setting up Wimblo for a new organisation? <button type="button" className="prod-text signin-link" disabled={busy} onClick={()=>openSetup('first-owner')}>Create the first owner</button></p>:null}
  </div>
 </main>;
}

// Shown after any reply saying the sign-in is too old for that action, until the person confirms it in place. `stale`
// counts those replies, and how many of them refused a save.
function SignInBanner({stale,client,session,onConfirmed,onDismiss,onSignedOut,onReload}){
 const node=useRef(),[spoken,setSpoken]=useState(''),[open,setOpen]=useState(false),dismissed=useRef(false),declined=useRef(0);
 // One announcement: stay silent when a message on the screen, or whatever now has focus, already says it. Messages
 // inside an open dialog are among them, while this banner behind the dialog cannot be heard.
 useEffect(()=>{
  setSpoken('');
  if(typeof document==='undefined')return;
  const timer=setTimeout(()=>{
   const said=[...document.querySelectorAll('[role="alert"],[role="status"]'),document.activeElement]
    .some(element=>element&&!element.matches('body,main')&&!element.contains(node.current)&&!node.current?.contains(element)&&element.textContent.includes(SIGN_IN_AGAIN_MESSAGE));
   if(!said)setSpoken(SIGN_IN_AGAIN_MESSAGE);
  },300);
  return()=>clearTimeout(timer);
 },[stale.count]);
 // Scrolling to a focused control must stop below whatever is stuck to the top, or the control is hidden under it.
 useEffect(()=>{
  // The element is held here: the ref is already empty when the observer reports the banner leaving.
  const element=node.current,root=globalThis.document?.documentElement;
  if(!element||!root)return;
  const measure=()=>{
   const head=element.closest('.prod-sticky-head');
   const covering=head&&getComputedStyle(head).display!=='contents'?head:element;
   root.style.scrollPaddingTop=covering.offsetHeight+8+'px';
  };
  measure();
  const observer=typeof ResizeObserver==='undefined'?null:new ResizeObserver(measure);observer?.observe(element);
  window.addEventListener('resize',measure);
  return()=>{observer?.disconnect();window.removeEventListener('resize',measure);root.style.scrollPaddingTop='';};
 },[]);
 // A refused save opens the dialog every time. A refused read opens it too, unless the person has put it away or is
 // part-way through typing: then the banner waits for them.
 useEffect(()=>{if(stale.writes)setOpen(true);},[stale.writes]);
 useEffect(()=>{
  const active=globalThis.document?.activeElement;
  if(!dismissed.current&&!(active?.matches?.('input,textarea,[contenteditable="true"]')&&(active.value??active.textContent)))setOpen(true);
 },[stale.count]);
 // Saves that are waiting fail without being sent; their forms stay as they are.
 function cancel(){dismissed.current=true;declined.current=stale.writes;setOpen(false);client.declined?.();onDismiss();}
 return <>
  <div ref={node} className="prod-inline-error prod-sign-in-again" role="region" aria-label="Sign-in needed">
   <p><strong>{SIGN_IN_AGAIN_MESSAGE}</strong> What you typed stays on this page.</p>
   <button type="button" className="prod-secondary" onClick={()=>setOpen(true)}>Confirm it’s you</button>
   <span role="alert" className="sr-only">{spoken}</span>
  </div>
  {open?<ConfirmSignIn client={client} session={session} saving={stale.writes>declined.current} onConfirmed={onConfirmed}
   onCancel={cancel} onSignedOut={onSignedOut} onReload={onReload}/>:null}
 </>;
}

export default function ProductionApp({client=productionApi,mode='production'}={}){
 if(mode==='production'&&client.synthetic)throw new Error('Production mode refuses synthetic evaluation data.');
 const [invitation,setInvitation]=useState(takeInvitation),[resetCode,setResetCode]=useState(takeReset);
 const [helperView,setHelperView]=useState('events'),[fromReset,setFromReset]=useState(false);
 const [state,setState]=useState('checking'),[stale,setStale]=useState(null),[session,setSession]=useState(null),[memberships,setMemberships]=useState([]),[modules,setModules]=useState([]),[error,setError]=useState(''),[expired,setExpired]=useState(''),[workspaceKey,setWorkspaceKey]=useState(0),generation=useRef(0),pending=useRef(null),leaveGuard=useRef(null),leaving=useRef(false),reSignIn=useRef(false);
 // Signing out drops typed gift batches, except while the server is asking for a fresh sign-in: it may be the only way to
 // give one.
 // Asked here, where every sign-out passes. A sign-out the server asked for keeps the batch, so it asks nothing.
 function holdOwnBatches(){
  const held=holdGiftBatches(session?.identity?.identityId),keep=reSignIn.current;
  if(!keep&&held.risk){
   const {posted,unconfirmed}=held.risk,count=(n,one,many)=>`${n} ${n===1?`row ${one}`:`rows ${many}`}`;
   if(!window.confirm(`Your gift batch is not finished: ${count(posted,'was','were')} posted and ${count(unconfirmed,'is','are')} unconfirmed. Signing out discards the batch. Check the gift list before retyping any row, or the same gift can be recorded twice. Sign out?`)){held.release();return null;}
  }
  return {signedOut(){if(!keep)held.clear();held.release();reSignIn.current=false;},failed:held.release};
 }
 async function bootstrap(){leaving.current=false;reSignIn.current=false;setStale(null);setHelperView('events');const current=++generation.current;pending.current?.abort();const controller=new AbortController();pending.current=controller;setError('');try{const restored=await client.restore({signal:controller.signal});if(current!==generation.current)return;const [tenants,capabilities]=await Promise.all([client.request('/auth/tenants',{signal:controller.signal}),restored.membership?.role==='helper'?{modules:[]}:client.request('/modules',{signal:controller.signal})]);if(current!==generation.current)return;setSession(restored);setMemberships(tenants.memberships||[]);setModules(capabilities.modules||[]);setState('workspace');}catch(e){if(e.name==='AbortError')return;if(e.status===401){client.clear?.();setState('signed-out');return;}setError(e.message);setState('error');}}
 useEffect(()=>{bootstrap();return()=>{generation.current++;pending.current?.abort();};},[client]);
 useEffect(()=>client.subscribeSession?.(event=>{if(event.type==='sign-in-again'){reSignIn.current=true;setStale(previous=>({count:(previous?.count||0)+1,writes:(previous?.writes||0)+(event.write?1:0)}));}if(event.type!=='expired'||leaving.current)return;generation.current++;pending.current?.abort();client.clear?.();setSession(null);setMemberships([]);setModules([]);setError('');setExpired('Your session expired. Sign in again to continue.');setState('signed-out');}),[client]);
 // A link pasted into an open tab changes only the fragment, so the page does not reload.
 useEffect(()=>{
  if(typeof window==='undefined'||!window.addEventListener)return;
  const pasted=()=>{
   const before=window.location.pathname+window.location.search,reset=takeReset();
   if(reset){
    if(!leaveGuard.current){setResetCode(reset);return;}
    // The address stays with the unsaved codes unless the person agrees to leave them.
    window.history.replaceState(window.history.state,'',before);
    leaveGuard.current(()=>{window.history.replaceState(window.history.state,'',window.location.pathname+'?view=reset-password');setResetCode(reset);});
    return;
   }
   const code=takeInvitation();if(!code)return;setInvitation(code);window.dispatchEvent(new Event('popstate'));};
  window.addEventListener('hashchange',pasted);
  return()=>window.removeEventListener('hashchange',pasted);
 },[]);
 // Requests refused as stale wait to be sent again, but only while there is a banner to confirm from.
 useEffect(()=>{if(state!=='workspace'||fromReset||resetCode)return;return client.holdStale?.();},[client,state,fromReset,resetCode]);
 function signInConfirmed(){
  reSignIn.current=false;setStale(null);
  // The banner button that opened the dialog is gone with the banner, so the page takes the focus.
  if(typeof document!=='undefined')setTimeout(()=>{if(document.activeElement===document.body)document.querySelector('main')?.focus({preventScroll:true});},0);
 }
 // Put away without confirming: signing out from here is the person's own choice, so it asks about unsaved work again.
 function dismissSignIn(){reSignIn.current=false;}
 // The confirmation could not be used for this page: sign in afresh, or read the workspace again from the start.
 function leaveForSignIn(){generation.current++;pending.current?.abort();client.clear?.();setStale(null);setSession(null);setMemberships([]);setModules([]);setExpired('Sign in again to continue.');setState('signed-out');}
 function reloadWorkspace(){setStale(null);setSession(null);setModules([]);setState('checking');bootstrap();}
 function invitationUsed(){setInvitation('');if(typeof window!=='undefined')window.history.replaceState({},'',window.location.pathname);}
 async function refreshMemberships(signal){
  const current=generation.current;
  const result=await client.request('/auth/tenants',{signal});
  if(signal?.aborted||generation.current!==current)return;
  const next=result?.memberships;
  if(!Array.isArray(next)||!next.every(item=>item?.membershipId&&item.tenantId&&item.status==='active'&&item.identityId===session.identity.identityId)
    ||new Set(next.map(item=>item.membershipId)).size!==next.length
    ||!next.some(item=>item.membershipId===session.membership.membershipId)
    ||!next.some(item=>!memberships.some(previous=>previous.membershipId===item.membershipId)))throw new Error('Workspace list unavailable.');
  setMemberships(next);
 }
 async function switchTenant(membershipId){leaving.current=true;const current=++generation.current;pending.current?.abort();setSession(null);setModules([]);setState('checking');try{const result=await client.request('/auth/tenant',{method:'POST',body:{membershipId}});client.setCsrf?.(result.csrfToken);if(typeof window!=='undefined')window.history.replaceState({},'',window.location.pathname);if(current===generation.current)await bootstrap();}catch(e){leaving.current=false;if(current===generation.current){if(e.status===401){client.clear?.();setMemberships([]);setExpired('Your session expired. Sign in again to continue.');setState('signed-out');}else{setError(e.message);setState('error');}}}}
 async function signOut(){const batches=holdOwnBatches();if(!batches)return;leaving.current=true;try{await client.request('/auth/logout',{method:'POST',body:{}});generation.current++;batches.signedOut();client.clear?.();setInvitation('');setSession(null);setModules([]);setState('signed-out');}catch(e){if(e.status===401){generation.current++;batches.signedOut();client.clear?.();setInvitation('');setSession(null);setModules([]);setState('signed-out');return;}batches.failed();leaving.current=false;setError('Sign-out was not confirmed. Your secure session may still be active. Try again before leaving this browser.');setState('logout-error');}}
 function profileSaved(displayName){setSession(current=>current&&{...current,identity:{...current.identity,displayName}});}
 function recoverySaved(){generation.current++;pending.current?.abort();client.clear?.();setSession(null);setMemberships([]);setModules([]);setExpired('Recovery codes saved. Sign in again to continue.');setState('signed-out');}
 async function reset(){generation.current++;pending.current?.abort();setSession(null);setMemberships([]);setModules([]);setState('checking');if(typeof window!=='undefined')window.history.replaceState({},'',window.location.pathname);await client.reset?.();setWorkspaceKey(value=>value+1);await bootstrap();}
 // The server ended this person's sessions if the reset went through, so the session is read again on the way out.
 function closeReset(){setResetCode('');window.history.replaceState({},'',window.location.pathname);setFromReset(true);setState('checking');bootstrap();}
 useEffect(()=>{if(state==='signed-out')setFromReset(false);},[state]);
 if(resetCode)return <PasswordReset key={resetCode} client={client} code={resetCode} onClose={closeReset}/>;
 if(state==='checking')return <main className="prod-state prod-boot" role="status"><span className="prod-skeleton"/>Restoring your secure workspace…</main>;
 if(state==='signed-out')return <SignIn client={client} onReady={()=>{setExpired('');return bootstrap();}} message={expired} invitation={invitation} onInvitationUsed={invitationUsed} leaveGuard={leaveGuard}/>;
 if(state==='logout-error')return <main className="prod-state prod-error"><h1>Sign-out not confirmed</h1><p role="alert">{error}</p><button onClick={signOut}>Try sign-out again</button><button onClick={()=>{setError('');setState('workspace');}}>Return to workspace</button></main>;
 if(state==='error')return <main className="prod-state prod-error"><h1>Workspace unavailable</h1><p role="alert">{error}</p><button onClick={bootstrap}>Try again</button></main>;
 if(fromReset&&state==='workspace')return <StillSignedIn identity={session.identity} onSignOut={signOut} onStay={()=>setFromReset(false)}/>;
 // Actions that need a recent sign-in are refused until the person confirms it. The banner and its dialog sit over
 // whichever screen is open, which stays as it was.
 const banner=stale?<SignInBanner stale={stale} client={client} session={session} onConfirmed={signInConfirmed} onDismiss={dismissSignIn} onSignedOut={leaveForSignIn} onReload={reloadWorkspace}/>:null;
 const announce=view=><>{banner}{view}</>;
 if(session?.membership?.role==='helper'){
  const options={client,session,memberships,onSwitchTenant:switchTenant,onSignOut:signOut};
  const onCheckIn=()=>setHelperView('events'),onSecurity=()=>setHelperView('security');
  if(helperView==='security')return announce(<main className="production-main"><button type="button" className="prod-secondary" onClick={()=>leaveGuard.current?leaveGuard.current(onCheckIn):onCheckIn()}>Back to check-in</button><ScreenSuspense fallback={<p role="status">Loading…</p>}><AccountSecurity client={client} onProfileSaved={profileSaved} onRecoverySaved={recoverySaved} leaveGuard={leaveGuard}/></ScreenSuspense></main>);
  // A link opens here for helpers too. Accepting clears the code, so the view holds the confirmation on screen.
  if(helperView==='invitation'||(invitation&&helperView==='events'))return announce(<main className="production-main"><button type="button" className="prod-secondary" onClick={()=>{setInvitation('');onCheckIn();}}>Back to check-in</button>
   <InvitationAcceptance key={session.membership.membershipId} client={client} signedIn email={session.identity.normalizedEmail} code={invitation} onAccepted={signal=>{setHelperView('invitation');setInvitation('');return refreshMemberships(signal);}}/>
  </main>);
  if(helperView==='membership')return announce(<MemberSelfWorkspace key={session.membership.membershipId} {...options} onCheckIn={onCheckIn} onSecurity={onSecurity}/>);
  if(helperView==='volunteer')return announce(<VolunteerSelfWorkspace key={session.membership.membershipId} {...options} onCheckIn={onCheckIn} onSecurity={onSecurity}/>);
  return announce(<HelperWorkspace key={session.membership.membershipId} {...options} onSecurity={onSecurity}
   onVolunteer={()=>setHelperView('volunteer')} onMembership={()=>setHelperView('membership')}/>);
 }
 // A module read can return after a workspace switch or sign-out; only the workspace that asked may update the menu.
 const shown=generation.current,onModulesChanged=list=>{if(generation.current===shown)setModules(list);};
 return <WordingProvider key={session.membership.membershipId+':'+workspaceKey} client={client}><CrmWorkspace key={workspaceKey} leaveGuard={leaveGuard} banner={banner} client={client} session={session} memberships={memberships} modules={modules} onModulesChanged={onModulesChanged} invitationCode={invitation} onInvitationAccepted={signal=>{setInvitation('');return refreshMemberships(signal);}} onSwitchTenant={switchTenant} onSignOut={signOut} onRecoverySaved={recoverySaved} onProfileSaved={profileSaved} synthetic={mode==='synthetic-evaluation'} onReset={reset}/></WordingProvider>;
}
