import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import {volunteerTime} from './VolunteerApi.js';
import {createSelfApi,verifySelfSave} from './VolunteerSelfApi.js';
import {ResumeSave,SelfDialog,signIn} from './VolunteerSelfDialog.jsx';
import {ReminderDialog} from './VolunteerReminders.jsx';
import {verifyReminder} from './VolunteerReminderApi.js';
import './Events.css';
import './VolunteerSelf.css';
import './WorkspaceSystem.css';

export {SelfDialog,VolunteerSelfAccess} from './VolunteerSelfDialog.jsx';

function explanation(status,cause){
 if(status===404)return 'Access to this opportunity ended. Refresh your assigned opportunities.';
 if(status===409)return 'Your assignment or shift changed, or this time overlaps another signup. Refresh your opportunities and check your schedule.';
 return signIn(status,cause)||'Could not verify access to your shifts. Refresh your opportunities.';
}

export function SelfSession({client,session,memberships,onCheckIn,onSignOut,onSecurity,onSwitchTenant}){
 const [view,setView]=useState({loading:true}),[dialog,setDialog]=useState(null),[pending,setPending]=useState(null);
 const read=useRef(null),write=useRef(null),active=useRef(null),timer=useRef(null);
 const left=useRef(false),paused=useRef(false),feedback=useRef(null),heading=useRef(null);
 const hold=useLoadFocus();
 const current=session.membership.membershipId;
 const page=typeof document==='undefined'?null:document;
 const win=page?.defaultView;
 function stopRead(){
  win?.clearTimeout(timer.current);
  read.current?.abort();read.current=null;
 }
 function clear(next,keepWrite=false){
  stopRead();write.current?.controller.abort();
  if(!keepWrite)write.current=null;
  setView({...next,holding:Boolean(keepWrite&&write.current)});setDialog(null);setPending(null);
 }
 function deny(status,cause,accepted=false){
  hold.settle();
  if(write.current&&(!status||status>=500)){
   clear({error:'Could not verify volunteer access. Recheck access to recover the original request.',recover:true},true);return;
  }
  active.current=null;
  clear({error:(accepted?'Change accepted. ':'')+explanation(status,cause)});
 }
 function recheck(delay=30000){
  timer.current=win?.setTimeout(()=>load(active.current,null,true),delay);
 }
 async function load(target=null,saved=null,quiet=false){
  if(left.current||paused.current||page?.visibilityState==='hidden')return;
  active.current=target?{opportunityId:target.opportunityId,assignmentVersion:target.assignmentVersion}:null;
  if(quiet)hold.keep();else hold.start(!saved);
  if(quiet)stopRead();
  else clear({loading:true},Boolean(target&&!saved));
  const controller=new AbortController(),{signal}=controller;
  read.current=controller;
  // Waiting for the person to confirm their sign-in is not a failed check: hide the shifts and keep waiting.
  const deadline=win?.setTimeout(()=>{if(signal.aborted)return;if(client.awaitingSignIn?.())setView({loading:true});else deny(null,null,Boolean(saved));},8000);
  signal.addEventListener('abort',()=>win?.clearTimeout(deadline),{once:true});
  try{
   const api=createSelfApi(client);
   if(!target){
    const opportunities=await api.list(signal);
    if(signal.aborted)return;
    hold.settle();setView({opportunities,quiet});
    if(opportunities.length){
     const untilNext=opportunities.reduce((delay,item)=>{
      const ms=Date.parse(item.nextReminderAt)-Date.now();
      return ms>0?Math.min(ms,delay):delay;
     },30000);
     recheck(untilNext);
    }
    return;
   }
   const data=await api.detail(target,signal);
   if(signal.aborted)return;
   const held=write.current?.request;
   if(held){
    const {command}=held;
    if(command.opportunityId!==data.opportunity.opportunityId||command.body.assignmentVersion!==data.opportunity.assignmentVersion||
      (command.kind!=='preference'&&!data.shifts.some(shift=>shift.shiftId===command.shiftId)))return deny(409);
   }
   hold.settle();
   if(quiet){
    // A refreshed reservation must never silently change a confirmation into a cancellation.
    if(!held)setDialog(prior=>{
     if(prior?.preference)return prior.preference.version===data.preference.version&&prior.preference.enabled===data.preference.enabled?prior:null;
     const next=data.shifts.find(shift=>shift.shiftId===prior?.shiftId);
     if(!next||next.signup?.signupId!==prior.signup?.signupId||next.signup?.version!==prior.signup?.version)return null;
     return next;
    });
    setView({data,quiet:true});
   }else{
    if(held)setPending(held);
    const verify=saved?.command.kind==='preference'?verifyReminder:verifySelfSave;
    setView({data,notice:saved?verify(data,saved.command,saved.result):''});
   }
   const next=data.shifts.reduce((delay,row)=>{
    const untilStart=Date.parse(row.startsAt)-Date.now();
    const untilDue=untilStart-row.leadMinutes*60000;
    if(data.preference.enabled&&row.signup?.status==='confirmed'&&row.leadMinutes&&!row.reminderDue&&untilDue>0)return Math.min(delay,untilDue);
    return Math.min(delay,untilStart);
   },30000);
   recheck(Math.max(1,next));
  }catch(err){
   if(!signal.aborted)deny(err?.status,err,Boolean(saved));
  }finally{
   win?.clearTimeout(deadline);if(read.current===controller)read.current=null;
  }
 }
 useEffect(()=>{
  left.current=false;
  function hide(){
   if(left.current||paused.current)return;
   paused.current=true;
   clear({hidden:true},true);
  }
  function show(){
   if(!paused.current||left.current||page?.visibilityState==='hidden')return;
   paused.current=false;load(active.current);
  }
  function visibility(){if(page?.visibilityState==='hidden')hide();else show();}
  win?.addEventListener('blur',hide);win?.addEventListener('focus',show);
  page?.addEventListener('visibilitychange',visibility);
  paused.current=false;
  if(page?.visibilityState==='hidden')hide();else load();
  return ()=>{
   win?.removeEventListener('blur',hide);win?.removeEventListener('focus',show);
   page?.removeEventListener('visibilitychange',visibility);
   left.current=true;active.current=null;stopRead();write.current?.controller.abort();write.current=null;
  };
 },[client,current]);
 useEffect(()=>{const free=hold.claim();if(free&&!view.loading&&!view.quiet)(feedback.current||heading.current)?.focus();},[view,pending]);
 function leave(callback){
  left.current=true;active.current=null;clear({loading:true});callback();
 }
 function close(request){
  setPending(request||null);setDialog(null);
 }
 function resume(){
  if(pending.command.kind==='preference')return setDialog({preference:pending.preference});
  const shift=view.data.shifts.find(row=>row.shiftId===pending.command.shiftId);
  if(!shift)return deny(409);
  setDialog({...shift,signup:pending.signup});
 }
 const opportunity=view.data?.opportunity;
 return <main className="fr-workspace ev-workspace vs-workspace">
  <header className="ev-line prod-page-head">
   <div><span className="prod-eyebrow">Wimblo · {memberships.find(m=>m.membershipId===current)?.tenantName||'Volunteer'}</span>
    <h1>My volunteer shifts</h1></div>
   <div className="ev-actions">
    {memberships.length>1?<label>Organization<select value={current} onChange={e=>leave(()=>onSwitchTenant(e.target.value))}>
     {memberships.map(m=><option key={m.membershipId} value={m.membershipId}>{m.tenantName||m.tenantId}</option>)}
    </select></label>:null}
    <button type="button" className="prod-secondary" disabled={Boolean(pending||view.holding)} onClick={()=>leave(onCheckIn)}>Check-in desk</button>
    {onSecurity?<button type="button" className="prod-secondary" onClick={()=>leave(onSecurity)}>Account security</button>:null}
    <button type="button" className="prod-secondary" onClick={()=>leave(onSignOut)}>Sign out</button>
   </div>
  </header>
  {view.loading?<p role="status">Checking volunteer access…</p>:null}
  {view.error?<p role="alert" className="prod-inline-error" ref={feedback} tabIndex={-1}>{view.error}</p>:null}
  {view.recover?<button type="button" onClick={()=>load(active.current)}>Recheck access</button>:view.opportunities||view.error?<div className="ev-actions">
   <button type="button" className="prod-secondary" onClick={()=>load()}>Refresh opportunities</button>
  </div>:null}
  {view.opportunities?.length===0?<div className="ev-empty">
   <h2 ref={heading} tabIndex={-1}>No assigned opportunities</h2><p>Refresh after an organizer grants access to an opportunity.</p>
  </div>:null}
  {view.opportunities?.length?<section className="ev-panel" aria-label="My opportunities">
   <h2 ref={heading} tabIndex={-1}>My opportunities</h2>
   <ul className="ev-list">{view.opportunities.map(item=><li className="ev-line" key={item.opportunityId}>
    <div className="ev-info"><strong>{item.name}</strong><span>{item.location}</span>
     {item.reminderCount>0&&Date.parse(item.nextReminderAt)>Date.now()?<>
      <span className="ev-badge is-checked_in">{item.reminderCount} {item.reminderCount===1?'shift reminder':'shift reminders'}</span>
      <small>Next shift <time dateTime={item.nextReminderAt}>{volunteerTime(item.nextReminderAt,undefined,item.timeZone)}</time></small>
     </>:null}
    </div>
    <button type="button" aria-label={'Open '+item.name} onClick={()=>load(item)}>Open opportunity</button>
   </li>)}</ul>
  </section>:null}
  {pending?<ResumeSave feedback={feedback} onClick={resume}/>:opportunity?<section className="ev-stack" aria-label="My shifts">
   <div className="ev-actions">
    <button type="button" className="prod-secondary" onClick={()=>load()}>Back to opportunities</button>
    <button type="button" className="prod-secondary" onClick={()=>load(opportunity)}>Refresh shifts</button>
   </div>
   {view.notice?<p role="status" ref={feedback} tabIndex={-1} className="ev-notice">{view.notice}</p>:null}
   <div><h2 ref={heading} tabIndex={-1}>{opportunity.name}</h2><p>{opportunity.location}</p></div>
   <div className="ev-panel ev-line">
    <div className="ev-info">
     <strong>In-app reminders · {view.data.preference.enabled?'On':'Off'}</strong>
     <span>Only your confirmed shifts with a reminder interval are included. This setting applies to this assignment.</span>
    </div>
    <button type="button" className="prod-secondary" onClick={()=>setDialog({preference:view.data.preference})}>
     {view.data.preference.enabled?'Turn off reminders':'Turn on reminders'}
    </button>
   </div>
   {!view.data.shifts.length?<p className="ev-empty">No upcoming shifts for this opportunity.</p>:null}
   {view.data.shifts.map(shift=>{
    const {signup,available,shiftId}=shift;
    return <article className="ev-panel ev-line" key={shiftId} aria-labelledby={'vs-'+shiftId}>
     <div className="ev-info">
      <div className="ev-title"><h3 id={'vs-'+shiftId}>{shift.name}</h3>
       {shift.reminderDue?<span className="ev-badge is-checked_in">Shift reminder</span>:null}
       {signup?<span className={'ev-badge is-'+signup.status}>{signup.status==='confirmed'?'Confirmed':'Waitlisted'}</span>:null}
      </div>
      <span><time dateTime={shift.startsAt}>{volunteerTime(shift.startsAt,undefined,opportunity.timeZone)}</time> – <time dateTime={shift.endsAt}>{volunteerTime(shift.endsAt,undefined,opportunity.timeZone)}</time></span>
      {shift.leadMinutes?<small>Reminder interval · {shift.leadMinutes} {shift.leadMinutes===1?'minute':'minutes'} before start</small>:null}
      <small>{available?available+(available===1?' place available':' places available'):'No places available'}</small>
     </div>
     <button type="button" aria-describedby={'vs-'+shiftId} className={signup?'prod-secondary':''}
      onClick={()=>setDialog(shift)}>{signup?'Cancel signup':available?'Sign up':'Join waitlist'}</button>
    </article>;
   })}
  </section>:null}
  {dialog?.preference?<ReminderDialog {...{client,opportunity}} timeZone={opportunity.timeZone} preference={dialog.preference} recovery={pending} pendingWrite={write}
   onClose={close} onSaved={(command,result)=>load(opportunity,{command,result})} onRefused={deny}/>:dialog?<SelfDialog {...{client,opportunity}} shift={dialog} recovery={pending} pendingWrite={write}
   onClose={close} onSaved={(command,result)=>load(opportunity,{command,result})} onRefused={deny}/>:null}
 </main>;
}

export function VolunteerSelfWorkspace({client,session,memberships=[],onSwitchTenant,onSignOut,onSecurity,onCheckIn}){
 const membership=session?.membership;
 if(client.synthetic||membership?.role!=='helper'||membership.status!=='active'){
  return <main><h1>Volunteer access unavailable</h1><p role="alert">Sign in with an active helper account.</p></main>;
 }
 return <SelfSession key={membership.membershipId} {...{client,session,memberships,onSwitchTenant,onSignOut,onSecurity,onCheckIn}}/>;
}
