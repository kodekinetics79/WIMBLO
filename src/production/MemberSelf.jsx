import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import FundraisingDialog from './FundraisingDialog.jsx';
import {accessFor} from './MembershipApi.js';
import {accessCommand,createMemberSelfApi,requestCommand,sameGrant,verifyRequest} from './MemberSelfApi.js';
import './Membership.css';
import './MemberSelf.css';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import './WorkspaceSystem.css';
import {signInAgain,notSent} from '../../shared/signInAgain.js';

function failure(status,cause){
 if(status===401||status===403||signInAgain(cause))return signInAgain(cause)||'Sign out and sign in again, then check your access to Membership.';
 if(status===404)return 'Access to this enrollment ended. Refresh your memberships.';
 if(status===409)return 'The membership or request changed. Refresh and review the current term.';
 return 'Could not verify membership access. Refresh to try again.';
}
const uncertain='Save unconfirmed. Retry the original request to verify the result.';
const denied=status=>[401,403,404].includes(status);

export function MemberSelfAccess({client,access,enrollment,onRecovery,onRefused,onReset}){
 const {terms}=useWording();
 const member=lower(terms.member.singular);
 const [view,setView]=useState({loading:true}),[chosen,setChosen]=useState(null),[pending,setPending]=useState(null);
 const [reason,setReason]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const read=useRef(null),write=useRef(null),focus=useRef(null),alert=useRef(null);
 const hold=useLoadFocus();
 const allowed=Boolean(access?.admin&&['owner','admin'].includes(access.role)),writable=accessFor(access).plans;
 async function load(saved=null){
  read.current?.abort();hold.start(!saved||saved===view.saved);const controller=new AbortController(),{signal}=controller;
  read.current=controller;setView({loading:true});
  try{
   const data=await createMemberSelfApi(client).helpers(enrollment.enrollmentId,signal);
   if(signal.aborted)return;
   hold.settle();
   let notice='';
   if(saved){
    const account=data.helpers.find(item=>item.identityId===saved.identityId);
    if(account&&account.version<saved.version)throw new Error('Unavailable revision');
    notice=!account||account.version!==saved.version||account.assigned!==saved.assigned?'The account has since changed. Check the current access list.':
     account.assigned?`${terms.member.singular} access granted.`:`${terms.member.singular} access revoked.`;
    onReset();
   }
   setView({data,notice});
  }catch(err){
   if(signal.aborted)return;
   if(denied(err?.status)){onRefused(err.status,'',err);return;}
   hold.settle();setView({saved,error:(saved?'Change accepted. ':'')+`Could not verify helper accounts. Refresh ${member} access.`});
  }
 }
 useEffect(()=>{
  if(allowed)load();
  return ()=>{read.current?.abort();write.current?.controller.abort();};
 },[client,enrollment.enrollmentId,enrollment.version,allowed]);
 useEffect(()=>{const free=hold.claim();if(free&&(pending||view.notice||view.error))focus.current?.focus();},[view,pending]);
 useEffect(()=>{if(error)alert.current?.focus();},[error]);
 if(!allowed)return null;
 function open(item){setReason('');setError('');setChosen(item);}
 function close(){
  const command=write.current?.command||pending?.command;
  write.current?.controller.abort();write.current=null;
  setBusy(false);setError('');setChosen(null);
  setPending(command?{command,helper:chosen}:null);onRecovery(Boolean(command));
 }
 async function submit(e){
  e.preventDefault();if(write.current||!writable)return;
  let command;
  try{command=pending?.command||accessCommand(access,enrollment,view.data,chosen,reason);}
  catch(err){setError(err.message);return;}
  const controller=new AbortController(),{signal}=controller;
  write.current={command,controller};setBusy(true);setError('');onRecovery(true);
  let result;
  try{result=await createMemberSelfApi(client).save(command,signal);}
  catch(err){
   if(signal.aborted)return;
   if(denied(err?.status)){onRecovery(false);onRefused(err.status,'',err);return;}
   if([400,409].includes(err?.status)){
    onRecovery(false);setPending(null);setChosen(null);
    setView({error:`Access was not changed. Refresh the enrollment and verify the account. Revoke any existing access to another ${lower(terms.person.singular)} before assigning this account.`});
   }else{
    const unsent=notSent(err,pending);if(!unsent)setPending({command,helper:chosen});else if(!pending)onRecovery(false);
    setError(unsent||uncertain);
   }
  }finally{if(!signal.aborted){write.current=null;setBusy(false);}}
  if(!result||signal.aborted)return;
  setChosen(null);setPending(null);onRecovery(false);setReason('');return load(result);
 }
 const data=view.data,occupied=data?.helpers.some(item=>item.assigned);
 return <section className="mb-panel mb-stack" aria-label={`${terms.member.singular} access`}>
  <h3>{terms.member.singular} access</h3>
  <p>Link one existing helper account to this individual enrollment. Verify the account holder first. This grants no staff or CRM access.</p>
  {view.loading?<p role="status">Checking helper accounts…</p>:null}
  {view.error?<div role="alert" ref={focus} tabIndex={-1} className="prod-inline-error">{view.error}</div>:null}
  {view.notice?<p role="status" ref={focus} tabIndex={-1}>{view.notice}</p>:null}
  {pending&&!chosen?<div className="fr-note mb-stack" role="alert" tabIndex={-1} ref={focus}>
   Save unconfirmed. Resume this change before leaving Membership.
   <div><button type="button" onClick={()=>setChosen(pending.helper)}>Resume save</button></div>
  </div>:null}
  {data&&!pending?<>
   {!data.canAssign||!enrollment.access?<p>Only an active individual enrollment can receive a new grant. Existing grants can still be revoked.</p>:null}
   {data.helpers.length?<ul className="mb-list" aria-label="Helper accounts">{data.helpers.map(helper=>
    <li key={helper.identityId} className="mb-line">
     <div className="mb-identity" id={'mb-helper-'+helper.identityId}><strong>{helper.displayName}</strong>
      <small>Account ID <code>{helper.identityId}</code></small>
      {helper.assigned?<span>Assigned</span>:null}
     </div>
     {writable&&(helper.assigned||(!occupied&&data.canAssign&&enrollment.access))?<button type="button" className="prod-secondary"
      aria-describedby={'mb-helper-'+helper.identityId} onClick={()=>open(helper)}>{helper.assigned?'Revoke access':'Grant access'}</button>:null}
    </li>)}</ul>:<p>No active helper accounts.</p>}
  </>:null}
  {!pending&&!view.loading?<div><button type="button" className="prod-secondary" onClick={()=>load(view.saved)}>{`Refresh ${member} access`}</button></div>:null}
  {chosen?<FundraisingDialog title={chosen.assigned?'Revoke access':'Grant access'} idPrefix="mb-access" onClose={close}>
   <form className="mb-form" onSubmit={submit}>
    <strong>{chosen.displayName}</strong><small>Account ID <code>{chosen.identityId}</code></small>
    <strong>{enrollment.partyName} · {enrollment.planName}</strong><small>CRM record ID <code>{enrollment.partyId}</code></small>
    <small>Enrollment ID <code>{enrollment.enrollmentId}</code> · Version {enrollment.version}</small>
    <p>{chosen.assigned?'Remove private access to this enrollment. Membership dates stay unchanged.':
     `Confirm this account belongs to the ${member}. They can see their active term and ask staff for a renewal.`}</p>
    <label>Reason<input required name="reason" data-autofocus="" minLength={3} maxLength={500}
     disabled={Boolean(busy||pending)} value={reason} onChange={e=>{setReason(e.target.value);setError('');}}/></label>
    {error?<div role="alert" ref={alert} tabIndex={-1} className="prod-inline-error">{error}</div>:null}
    <div className="fr-actions">
     <button type="submit" className={chosen.assigned?'prod-danger':''} disabled={busy}>{pending?'Retry save':chosen.assigned?'Confirm revocation':'Confirm grant'}</button>
     <button type="button" className="prod-secondary" onClick={close}>{busy||pending?'Keep for retry':'Go back'}</button>
    </div>
   </form>
  </FundraisingDialog>:null}
 </section>;
}

const sameTerms=(row,prior)=>row&&prior&&row.enrollmentId===prior.enrollmentId&&row.assignmentVersion===prior.assignmentVersion&&
 row.version===prior.version&&row.requestVersion===prior.requestVersion&&row.requested===prior.requested&&row.renewable===prior.renewable;
export function MemberSession({client,session,memberships,onSwitchTenant,onSignOut,onSecurity,onCheckIn}){
 const [view,setView]=useState({loading:true}),[chosen,setChosen]=useState(null),[pending,setPending]=useState(null);
 const [busy,setBusy]=useState(false),[error,setError]=useState('');
 const read=useRef(null),write=useRef(null),timer=useRef(null),held=useRef(null),focus=useRef(null),alert=useRef(null);
 const hold=useLoadFocus();
 const paused=useRef(false),left=useRef(false),blurred=useRef(false);
 const current=session.membership.membershipId;
 const page=typeof document==='undefined'?null:document,win=page?.defaultView;
 function stop(){
  win?.clearTimeout(timer.current);read.current?.abort();read.current=null;
 }
 function clear(next,keep=false){
  stop();write.current?.abort();write.current=null;
  if(!keep)held.current=null;
  setChosen(null);setPending(null);setError('');setBusy(false);
  setView({...next,holding:Boolean(held.current)});
 }
 function deny(status,cause,saved){
  hold.settle();
  if(held.current&&(!status||status>=500)){
   clear({error:'Could not verify access. Refresh memberships to recover your request.'},true);return;
  }
  clear({error:(saved?'Change accepted. ':'')+failure(status,cause)});
 }
 function schedule(){
  const now=Date.now(),tomorrow=(Math.floor(now/86400000)+1)*86400000;
  const nearBoundary=tomorrow-now<=30000;
  timer.current=win?.setTimeout(()=>load(null,!nearBoundary),nearBoundary?tomorrow-now:30000);
 }
 async function load(saved=null,quiet=false){
  if(left.current||paused.current||page?.visibilityState==='hidden')return;
  if(quiet)hold.keep();else hold.start(!saved);
  if(quiet)stop();else clear({loading:true},true);
  const controller=new AbortController(),{signal}=controller;
  read.current=controller;
  // Waiting for the person to confirm their sign-in is not a failed check: hide the memberships and keep waiting.
  const deadline=win?.setTimeout(()=>{if(signal.aborted)return;if(client.awaitingSignIn?.())setView({loading:true});else deny(null,null,saved);},8000);
  signal.addEventListener('abort',()=>win?.clearTimeout(deadline),{once:true});
  try{
   const data=await createMemberSelfApi(client).list(signal);
   if(signal.aborted)return;
   hold.settle();
   const command=held.current;
   if(command){
    const row=data.enrollments.find(r=>sameGrant(command,r));
    if(!row){held.current=null;setChosen(null);setPending(null);setError('');}
    else if(!quiet)setPending({row,command});
   }else{
    setChosen(prior=>data.enrollments.find(r=>sameTerms(r,prior))||null);
   }
   const notice=saved?verifyRequest(data,saved):'';
   setView({data,notice,quiet});schedule();
  }catch(err){if(!signal.aborted)deny(err?.status,err,saved);}
  finally{win?.clearTimeout(deadline);if(read.current===controller)read.current=null;}
 }
 useEffect(()=>{
  left.current=false;paused.current=false;blurred.current=false;
  function hide(){
   if(left.current||paused.current)return;
   paused.current=true;clear({hidden:true},true);
  }
  function show(){
   if(!paused.current||left.current||blurred.current||page?.visibilityState==='hidden')return;
   paused.current=false;load();
  }
  function blur(){blurred.current=true;hide();}
  function focusWindow(){blurred.current=false;show();}
  function visibility(){if(page?.visibilityState==='hidden')hide();else show();}
  page?.addEventListener('visibilitychange',visibility);win?.addEventListener('blur',blur);win?.addEventListener('focus',focusWindow);
  win?.addEventListener('pagehide',hide);win?.addEventListener('pageshow',show);
  if(page?.visibilityState==='hidden')hide();else load();
  return ()=>{
   page?.removeEventListener('visibilitychange',visibility);win?.removeEventListener('blur',blur);win?.removeEventListener('focus',focusWindow);
   win?.removeEventListener('pagehide',hide);win?.removeEventListener('pageshow',show);
   left.current=true;stop();write.current?.abort();held.current=null;
  };
 },[client,current]);
 useEffect(()=>{const free=hold.claim();if(free&&!chosen&&(!view.quiet||pending))focus.current?.focus();},[pending,chosen,view]);
 useEffect(()=>{if(error)alert.current?.focus();},[error]);
 function leave(callback){left.current=true;clear({loading:true});callback();}
 function close(){
  if(held.current){
   write.current?.abort();write.current=null;stop();setPending({row:chosen,command:held.current});schedule();
  }
  setBusy(false);setChosen(null);setError('');
 }
 async function submit(e){
  e.preventDefault();if(write.current||!chosen||left.current||paused.current)return;
  const retrying=Boolean(held.current),command=held.current||requestCommand(chosen);
  if(!sameGrant(command,chosen)){deny(409);return;}
  const controller=new AbortController(),{signal}=controller;
  stop();held.current=command;write.current=controller;setBusy(true);setError('');
  // A request waiting for the sign-in confirmation has not been acted on, so it is left to be sent.
  const deadline=win?.setTimeout(()=>{if(!signal.aborted&&!client.awaitingSignIn?.())deny(null);},8000);
  signal.addEventListener('abort',()=>win?.clearTimeout(deadline),{once:true});
  let result;
  try{result=await createMemberSelfApi(client).save(command,signal);}
  catch(err){
   if(signal.aborted)return;
   if(denied(err?.status)||[400,409].includes(err?.status)){deny(err.status,err);return;}
   // A first request refused for an old sign-in was not sent, so there is nothing to recover.
   const unsent=notSent(err,retrying);
   if(unsent&&!retrying)held.current=null;else setPending({row:chosen,command});
   setError(unsent||uncertain);schedule();
  }finally{
   win?.clearTimeout(deadline);
   if(!signal.aborted){write.current=null;setBusy(false);}
  }
  if(!result||signal.aborted)return;
  held.current=null;return load({command,result});
 }
 const locked=Boolean(busy||pending||view.holding);
 const withdraw=pending?!pending.command.body.requested:chosen?.requested;
 return <main className="fr-workspace mb-workspace ms-workspace">
  <header className="mb-line prod-page-head">
   <div><span className="prod-eyebrow">Wimblo · {memberships.find(m=>m.membershipId===current)?.tenantName||'Membership'}</span>
    <h1>My memberships</h1></div>
   <div className="fr-actions">
    {memberships.length>1?<label>Organization<select value={current} disabled={locked} onChange={e=>leave(()=>onSwitchTenant(e.target.value))}>
     {memberships.map(m=><option key={m.membershipId} value={m.membershipId}>{m.tenantName||m.tenantId}</option>)}
    </select></label>:null}
    <button type="button" disabled={locked} className="prod-secondary" onClick={()=>leave(onCheckIn)}>Check-in desk</button>
    {onSecurity?<button type="button" className="prod-secondary" onClick={()=>leave(onSecurity)}>Account security</button>:null}
    <button type="button" className="prod-secondary" onClick={()=>leave(onSignOut)}>Sign out</button>
   </div>
  </header>
  {view.loading?<p role="status">Checking membership access…</p>:null}
  {view.hidden?<p role="status">Membership details are hidden while you are away.</p>:null}
  {view.error?<div className="prod-inline-error" role="alert" tabIndex={-1} ref={focus}>{view.error}</div>:null}
  {view.notice?<div className="fr-saved" role="status" tabIndex={-1} ref={focus}>{view.notice}</div>:null}
  {pending&&!chosen?<div role="alert" tabIndex={-1} ref={focus} className="fr-note mb-stack">
   Save unconfirmed. Resume your original request before leaving.
   <div><button type="button" onClick={()=>setChosen(pending.row)}>Resume save</button></div>
  </div>:null}
  {!pending&&(view.error||view.data)?<div><button type="button" className="prod-secondary" disabled={busy}
   onClick={()=>load()}>Refresh memberships</button></div>:null}
  {view.data&&!pending?<section aria-label="Active memberships" className="mb-panel mb-stack">
   <h2 tabIndex={-1} ref={view.notice?null:focus}>{view.data.enrollments.length?'Active memberships':'No active memberships'}</h2>
   <p>As of {view.data.asOf} UTC. Dates include the first and last day of each term.</p>
   {view.data.enrollments.length?<ul className="mb-list">{view.data.enrollments.map(row=>
    <li key={row.enrollmentId} className="mb-line">
     <div className="mb-identity" id={'ms-'+row.enrollmentId}>
      <h3>{row.planName}</h3><span>{row.startsOn} through {row.endsOn}</span>
      {view.data.asOf>row.endsOn?<strong>In grace period. Ask to renew to keep access.</strong>:null}
      <small>Enrollment ID <code>{row.enrollmentId}</code></small>
      {row.requested?<><strong>Renewal requested</strong><span>Awaiting staff review. Your term has not changed.</span></>:null}
      {!row.renewable?<p>New renewal requests are unavailable for this term.</p>:null}
     </div>
     {row.renewable||row.requested?<button type="button" disabled={busy} aria-describedby={'ms-'+row.enrollmentId}
      onClick={()=>setChosen(row)}>{row.requested?'Withdraw request':'Request renewal'}</button>:null}
    </li>)}</ul>:<p>Only active memberships assigned to this account appear here.</p>}
  </section>:null}
  {chosen?<FundraisingDialog title={withdraw?'Withdraw request':'Request renewal'} idPrefix="ms-request" onClose={close}>
   <form className="mb-form" onSubmit={submit}>
    <strong>{chosen.planName}</strong><p>{chosen.startsOn} through {chosen.endsOn} inclusive</p>
    <small>Enrollment ID <code>{chosen.enrollmentId}</code></small>
    <p>{withdraw?'Withdraw your request for staff review. Your membership dates stay unchanged.':
     'Ask staff to review a renewal. This request does not extend your term or authorize payment.'}</p>
    {busy?<p role="status">Saving request…</p>:null}
    {error?<div className="prod-inline-error" role="alert" tabIndex={-1} ref={alert}>{error}</div>:null}
    <div className="fr-actions">
     <button type="submit" disabled={busy}>{pending?'Retry save':withdraw?'Confirm withdrawal':'Confirm request'}</button>
     <button type="button" className="prod-secondary" onClick={close}>{pending||busy?'Keep for retry':'Go back'}</button>
    </div>
   </form>
  </FundraisingDialog>:null}
 </main>;
}

export function MemberSelfWorkspace({client,session,memberships=[],onSwitchTenant,onSignOut,onSecurity,onCheckIn}){
 const membership=session?.membership;
 if(client.synthetic||membership?.role!=='helper'||membership.status!=='active'){
  return <main><h1>Membership access unavailable</h1><p role="alert">Sign in with an active helper account.</p></main>;
 }
 return <MemberSession key={membership.membershipId} {...{client,session,memberships,onSwitchTenant,onSignOut,onSecurity,onCheckIn}}/>;
}
