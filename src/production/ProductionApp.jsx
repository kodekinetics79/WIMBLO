import React,{lazy,useEffect,useRef,useState} from 'react';
import {holdGiftBatches} from './giftBatchStore.js';
import {productionApi} from './productionApi.js';
import {MemberSelfWorkspace} from './MemberSelf.jsx';
import {VolunteerSelfWorkspace} from './VolunteerSelf.jsx';
import {HelperWorkspace} from './EventHelpers.jsx';
import CrmWorkspace from './CrmWorkspace.jsx';
import './production.css';
import ScreenSuspense from './ScreenBoundary.jsx';
import {SIGN_IN_AGAIN_MESSAGE,signInAgain} from '../../shared/signInAgain.js';
import {WordingProvider} from './wording.jsx';
import InvitationAcceptance from './InvitationAcceptance.jsx';
import PasswordReset,{StillSignedIn} from './PasswordReset.jsx';
import ForgottenPassword from './ForgottenPassword.jsx';
import SsoSignIn from './SsoSignIn.jsx';
import FundraisingDialog from './FundraisingDialog.jsx';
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

function SignIn({client,onReady,message='',invitation='',onInvitationUsed,leaveGuard}){
 const [step,setStep]=useState(invitation?'invitation':'password'),[email,setEmail]=useState(''),[password,setPassword]=useState(''),[challenge,setChallenge]=useState(''),[code,setCode]=useState(''),[enrollment,setEnrollment]=useState(null),[recovery,setRecovery]=useState(null),[recoveryReset,setRecoveryReset]=useState(false),[reproofPassword,setReproofPassword]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState('');
 useEffect(()=>{if(invitation&&step==='password')setStep('invitation');},[invitation]);
 // Unsaved recovery codes are on screen: a pasted link asks before it replaces them.
 const [leaving,setLeaving]=useState(null);
 useEffect(()=>{if(step!=='recovery'||!leaveGuard)return;leaveGuard.current=proceed=>setLeaving(()=>proceed);return()=>{leaveGuard.current=null;};},[step]);
 async function submit(event){event.preventDefault();setBusy(true);setError('');try{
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
  setPassword('');setEmail('');setError('');setStep(next);
 }
 if(step==='invitation'||step==='first-owner')return <main className="prod-auth">
  <section className="prod-auth-story"><span className="prod-wordmark"><img src="/brand/wimblo-gather-128.webp" width="40" height="40" alt=""/>Wimblo</span>
   <p>{step==='first-owner'?'Save your recovery codes after setup. Then sign in to manage your workspace.':'If you’re new, set up your authenticator after you accept and save your recovery codes. Then sign in to open the workspace.'}</p>
  </section>
  <InvitationAcceptance client={client} firstOwner={step==='first-owner'} code={step==='invitation'?invitation:''} onBack={()=>setStep('password')} onJoined={()=>{if(invitation)onInvitationUsed();}} onAccepted={csrfToken=>{
   client.setCsrf?.(csrfToken);if(step==='invitation'&&invitation)onInvitationUsed();setEmail('');setError('');setStep('enroll');
  }}/>
 </main>;
 if(step==='recovery')return <main className="prod-auth"><section><span className="prod-eyebrow">Account recovery</span><h1>Save these recovery codes</h1><p>Each code works once. Store them outside Wimblo before signing in again.</p>{error?<p role="alert" className="prod-inline-error">{error}</p>:null}<ul className="recovery-codes">{recovery.map(value=><li key={value}><code>{value}</code></li>)}</ul><button disabled={busy} onClick={acknowledgeRecovery}>{busy?'Securing session…':'I saved the codes · sign in again'}</button>{leaving?<FundraisingDialog title="Leave without saving your codes?" description="They are shown only now." onClose={()=>setLeaving(null)} idPrefix="setup-leave"><div className="fr-actions"><button type="button" className="prod-secondary" data-autofocus onClick={()=>setLeaving(null)}>Stay on this page</button><button type="button" onClick={()=>{setLeaving(null);leaving();}}>Leave without saving</button></div></FundraisingDialog>:null}</section></main>;
 if(step==='enroll')return <main className="prod-auth"><section><span className="prod-eyebrow">Required security</span><h1>Set up multi-factor authentication</h1><p>Your customer workspace stays closed until an authenticator is enrolled.</p>{error?<p role="alert" className="prod-inline-error">{error}</p>:null}<button disabled={busy} onClick={beginEnrollment}>{busy?'Preparing…':'Begin secure setup'}</button></section></main>;
 return <main className="prod-auth"><section className="prod-auth-story"><span className="prod-wordmark"><img src="/brand/wimblo-gather-128.webp" width="40" height="40" alt=""/>Wimblo</span><h1>{step==='confirm'?'Confirm your authenticator':'Relationships and giving, kept in one place'}</h1><p>{step==='confirm'?`Enter the current code for ${enrollment?.issuer||'Wimblo'}.`:'Sign in to see today’s brief, your directory and the work your role can open.'}</p></section><form onSubmit={submit}><span className="prod-eyebrow">Secure workspace</span><h2>{step==='challenge'?'Verify your sign-in':step==='confirm'?'Confirm setup':'Sign in to Wimblo'}</h2>{message?<p role="alert" className="prod-inline-error">{message}</p>:null}{error?<p role="alert" className="prod-inline-error">{error}</p>:null}{step==='password'&&invitation?<p role="status">Already have an account? Sign in first and your invitation opens. If you’re new, or your workspace is suspended, choose Accept invitation.</p>:null}{step==='confirm'&&enrollment?<fieldset className="prod-mfa-setup"><legend>Add Wimblo to your authenticator</legend><p><a href={enrollment.otpauthUrl}>Open authenticator setup</a>, or copy the manual key.</p><label>Manual setup key<input aria-label="Manual setup key" readOnly value={enrollment.secret}/></label></fieldset>:null}{step==='password'?<><label>Email address<input type="email" autoComplete="username" required value={email} onChange={event=>setEmail(event.target.value)}/></label><label>Password<input type="password" autoComplete="current-password" required value={password} onChange={event=>setPassword(event.target.value)}/></label></>:<label>{step==='confirm'?'Six-digit authenticator code':'Authenticator or recovery code'}<input autoComplete="one-time-code" required value={code} onChange={event=>setCode(event.target.value)} maxLength={step==='confirm'?6:17} inputMode={step==='confirm'?'numeric':undefined}/></label>}{recoveryReset?<fieldset><legend>Reset recovery delivery</legend><p>To protect your recovery codes, re-enter your password. Wimblo will invalidate every undelivered code and create a new set.</p><label>Password<input name="reproofPassword" type="password" autoComplete="current-password" required value={reproofPassword} onChange={event=>setReproofPassword(event.target.value)}/></label><button type="button" disabled={busy||!reproofPassword} onClick={resetRecoveryDelivery}>Reset recovery delivery</button></fieldset>:<button disabled={busy}>{busy?'Checking…':step==='confirm'?'Confirm authenticator':step==='challenge'?'Verify and continue':'Enter workspace'}</button>}{step==='password'&&!client.synthetic?<div className="auth-setup-options">
   <button className="prod-text" type="button" disabled={busy} onClick={()=>openSetup('invitation')}>Accept invitation</button>
   <button className="prod-text" type="button" disabled={busy} onClick={()=>openSetup('first-owner')}>Set up first owner</button>
  </div>:null}{step==='password'&&!client.synthetic?<ForgottenPassword client={client}/>:null}{step!=='password'?<button type="button" className="prod-text" disabled={busy} onClick={()=>{if(busy)return;setEnrollment(null);setChallenge('');setStep('password');setCode('');setRecoveryReset(false);setReproofPassword('');setError('');}}>Start sign-in again</button>:null}<SsoSignIn client={client} step={step} email={email} onChallenge={token=>{setChallenge(token);setStep('challenge');}} onEnroll={()=>setStep('enroll')} onError={setError}/></form></main>;
}

// Shown after any reply saying the sign-in is too old for that action, until it is dismissed or the person signs in
// again. A later reply of that kind brings it back, and `count` says how many there have been.
function SignInBanner({count,onDismiss}){
 const node=useRef(),[spoken,setSpoken]=useState('');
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
 },[count]);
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
 return <div ref={node} className="prod-inline-error prod-sign-in-again" role="region" aria-label="Sign-in needed">
  <p><strong>{SIGN_IN_AGAIN_MESSAGE}</strong> Signing out clears anything not saved, so copy it first. After signing in, check any unconfirmed save before trying again.</p>
  <button type="button" className="prod-secondary" onClick={onDismiss}>Dismiss</button>
  <span role="alert" className="sr-only">{spoken}</span>
 </div>;
}

export default function ProductionApp({client=productionApi,mode='production'}={}){
 if(mode==='production'&&client.synthetic)throw new Error('Production mode refuses synthetic evaluation data.');
 const [invitation,setInvitation]=useState(takeInvitation),[resetCode,setResetCode]=useState(takeReset);
 const [helperView,setHelperView]=useState('events'),[fromReset,setFromReset]=useState(false);
 const [state,setState]=useState('checking'),[stale,setStale]=useState(0),[session,setSession]=useState(null),[memberships,setMemberships]=useState([]),[modules,setModules]=useState([]),[error,setError]=useState(''),[expired,setExpired]=useState(''),[workspaceKey,setWorkspaceKey]=useState(0),generation=useRef(0),pending=useRef(null),leaveGuard=useRef(null),leaving=useRef(false),reSignIn=useRef(false);
 // Signing out drops typed gift batches, except when the server asked for it: then it is only the way to sign in again.
 // Asked here, where every sign-out passes. A sign-out the server asked for keeps the batch, so it asks nothing.
 function holdOwnBatches(){
  const held=holdGiftBatches(session?.identity?.identityId),keep=reSignIn.current;
  if(!keep&&held.risk){
   const {posted,unconfirmed}=held.risk,count=(n,one,many)=>`${n} ${n===1?`row ${one}`:`rows ${many}`}`;
   if(!window.confirm(`Your gift batch is not finished: ${count(posted,'was','were')} posted and ${count(unconfirmed,'is','are')} unconfirmed. Signing out discards the batch. Check the gift list before retyping any row, or the same gift can be recorded twice. Sign out?`)){held.release();return null;}
  }
  return {signedOut(){if(!keep)held.clear();held.release();reSignIn.current=false;},failed:held.release};
 }
 async function bootstrap(){leaving.current=false;reSignIn.current=false;setStale(0);setHelperView('events');const current=++generation.current;pending.current?.abort();const controller=new AbortController();pending.current=controller;setError('');try{const restored=await client.restore({signal:controller.signal});if(current!==generation.current)return;const [tenants,capabilities]=await Promise.all([client.request('/auth/tenants',{signal:controller.signal}),restored.membership?.role==='helper'?{modules:[]}:client.request('/modules',{signal:controller.signal})]);if(current!==generation.current)return;setSession(restored);setMemberships(tenants.memberships||[]);setModules(capabilities.modules||[]);setState('workspace');}catch(e){if(e.name==='AbortError')return;if(e.status===401){client.clear?.();setState('signed-out');return;}setError(e.message);setState('error');}}
 useEffect(()=>{bootstrap();return()=>{generation.current++;pending.current?.abort();};},[client]);
 useEffect(()=>client.subscribeSession?.(event=>{if(event.type==='sign-in-again'){reSignIn.current=true;setStale(count=>count+1);}if(event.type!=='expired'||leaving.current)return;generation.current++;pending.current?.abort();client.clear?.();setSession(null);setMemberships([]);setModules([]);setError('');setExpired('Your session expired. Sign in again to continue.');setState('signed-out');}),[client]);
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
 function dismissSignIn(){reSignIn.current=false;setStale(0);if(typeof document!=='undefined')document.querySelector('main')?.focus({preventScroll:true});}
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
 // Actions that need a recent sign-in are refused until the person signs in again. The banner is said over whichever
 // screen is open, which stays as it was. Signing out, which the person must do next, does clear anything not saved.
 const banner=stale?<SignInBanner count={stale} onDismiss={dismissSignIn}/>:null;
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
