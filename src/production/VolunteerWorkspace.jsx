import React,{useEffect,useRef,useState} from 'react';
import {VolunteerReminders} from './VolunteerReminders.jsx';
import {VolunteerSelfAccess} from './VolunteerSelf.jsx';
import {VolunteerHours} from './VolunteerHours.jsx';
import {VolunteerDialog} from './VolunteerDialog.jsx';
import {actionLabels,createVolunteerApi,statusLabels,verifyVolunteerSave,volunteerAccess,volunteerTime} from './VolunteerApi.js';
import './Events.css';
import './Volunteer.css';

function Time({value,locale}){
 return <time dateTime={value}>{volunteerTime(value,locale)}</time>;
}
function Status({status}){
 return <span className={'ev-badge is-'+status}>{statusLabels[status]}</span>;
}

function Shift({shift,signups,write,open,act,locale,checkHours,locks}){
 const [filter,setFilter]=useState(''),[query,setQuery]=useState('');
 const heading='vol-'+shift.shiftId;
 const needle=query.trim().toLowerCase();
 const rows=signups.filter(row=>(!filter||row.status===filter)&&(!needle||row.displayName.toLowerCase().includes(needle)||
  row.partyId.includes(needle)||row.signupId.includes(needle)));
 return <article aria-labelledby={heading} className="ev-panel ev-stack vol-shift">
  <div className="ev-line">
   <div className="ev-info">
    <h4 id={heading}>{shift.name}</h4>
    <span><Time value={shift.startsAt} locale={locale}/> – <Time value={shift.endsAt} locale={locale}/></span>
    <small>Shift ID <code>{shift.shiftId}</code></small>
   </div>
   {write&&open?<button type="button" aria-describedby={heading} onClick={()=>act({action:'signup',shift})}>Sign up volunteer</button>:null}
  </div>
  <dl className="ev-stats">
   <div><dt>Capacity</dt><dd>{shift.capacity}</dd></div>
   <div><dt>Confirmed</dt><dd>{shift.confirmedCount}</dd></div>
   <div><dt>Waitlisted</dt><dd>{shift.waitlistedCount}</dd></div>
  </dl>
  {!signups.length?<p>No signups for this shift.</p>:<>
   {signups.length>8?<div className="ev-split">
    <label>Find a volunteer<input type="search" value={query} placeholder="Name, record ID or signup ID" onChange={e=>setQuery(e.target.value)}/></label>
    <label>Signup status<select value={filter} onChange={e=>setFilter(e.target.value)}>
     <option value="">All statuses</option>
     {['confirmed','waitlisted','cancelled'].map(status=><option key={status} value={status}>{statusLabels[status]}</option>)}
    </select></label>
   </div>:null}
   {!rows.length?<p role="status">No matching signups.</p>:null}
   <ul className="ev-list" aria-label="Shift signups">{rows.map(row=>{
    const rowId='vol-signup-'+row.signupId;
    const blocked=checkHours&&row.status==='confirmed'&&(!locks||locks.has(row.signupId));
    return <li className="ev-line" key={row.signupId}>
     <div className="ev-info" id={rowId}>
      <div className="ev-title"><strong>{row.displayName}</strong><Status status={row.status}/>
       {!row.eligible&&row.status!=='cancelled'?<span className="ev-badge is-waitlisted">Unavailable</span>:null}
      </div>
      {!row.eligible&&row.status!=='cancelled'?<small>{row.status==='confirmed'?
       'This signup still counts toward capacity until cancelled.':'This place in the queue is retained. Promotion requires an eligible volunteer.'}</small>:null}
      <small>Record ID <code>{row.partyId}</code></small>
      <small>Signup ID <code>{row.signupId}</code></small>
     </div>
     {blocked?<small>{locks?'Cancellation is blocked while service hours are pending or approved.':'Verify service hours before cancelling.'}</small>:write&&row.status!=='cancelled'?<button type="button" className="prod-secondary" aria-describedby={rowId}
      onClick={()=>act({action:'cancel',shift,signup:row})}>Cancel signup</button>:null}
    </li>;
   })}</ul>
  </>}
 </article>;
}

export function OpportunityDetail({client,identityId,detail,access,act,refresh,back,heading,locale}){
 const {opportunity,shifts,signups,history}=detail;
 const [locks,setLocks]=useState(null),[hoursRecovery,setHoursRecovery]=useState(false),[accessRecovery,setAccessRecovery]=useState(false);
 const [reminderRecovery,setReminderRecovery]=useState(false);
 const recovering=hoursRecovery||accessRecovery||reminderRecovery;
 const checkHours=Boolean(access.write&&identityId&&signups.some(row=>row.status!=='waitlisted'));
 const open=opportunity.status==='open';
 const byShift=new Map(shifts.map(shift=>[shift.shiftId,{shift,rows:[]}]));
 const people=new Map();
 for(const row of signups){
  byShift.get(row.shiftId).rows.push(row);people.set(row.signupId,row);
 }
 return <section className="ev-stack" aria-label="Opportunity details">
  <div className="ev-actions">
   <button type="button" className="prod-secondary" disabled={recovering} onClick={back}>Back to opportunities</button>
   <button type="button" className="prod-secondary" disabled={recovering} onClick={refresh}>Refresh opportunity</button>
  </div>
  {recovering?<p className="fr-note">Resume the unconfirmed save in {hoursRecovery?'Service hours':accessRecovery?'Volunteer access':'Shift reminders'} to unlock the schedule.</p>:null}
  <div className="ev-panel">
   <div className="ev-title"><h2 ref={heading} tabIndex={-1}>{opportunity.name}</h2><Status status={opportunity.status}/></div>
   <p>{opportunity.location}</p><p className="vol-description">{opportunity.description}</p>
   <small>Opportunity ID <code>{opportunity.opportunityId}</code></small>
   {!open?<p className="fr-note">This opportunity is closed. Existing assignments remain on the schedule. Cancellations do not promote waitlisted volunteers.</p>:null}
  </div>
  <div className="ev-line">
   <h3>Shifts</h3>
   {open&&access.write&&!recovering?<button type="button" onClick={()=>act({action:'shift'})}>Add shift</button>:null}
  </div>
  {!shifts.length?<p className="ev-panel">No shifts scheduled.</p>:shifts.map(shift=>
   <Shift key={shift.shiftId} {...{shift,act,open,locale,checkHours,locks}} write={access.write&&!recovering} signups={byShift.get(shift.shiftId).rows}/>)}
  {access.write&&shifts.length>0&&!accessRecovery&&!hoursRecovery?<VolunteerReminders key={'reminders-'+opportunity.opportunityId}
   {...{access,client,opportunity,shifts}} onRecovery={setReminderRecovery}/>:null}
  {checkHours&&!accessRecovery&&!reminderRecovery?<VolunteerHours key={opportunity.opportunityId} {...{client,access,identityId,detail,locale}} onLocks={setLocks} onRecovery={setHoursRecovery}/>:null}
  {access.admin&&!hoursRecovery&&!reminderRecovery?<VolunteerSelfAccess key={'access-'+opportunity.opportunityId} {...{client,opportunity,access}} onRecovery={setAccessRecovery}/>:null}
  <section className="ev-panel" aria-label="Opportunity history">
   <h3>Opportunity history</h3>
   <ol className="ev-list">{history.map(item=>{
    const shift=byShift.get(item.shiftId)?.shift,person=people.get(item.signupId);
    return <li className="ev-line" key={item.activityId}>
     <div className="ev-info">
      <strong>{actionLabels[item.action]}{person?' · '+person.displayName:''}</strong>
      {shift?<small>{shift.name} · Shift ID <code>{shift.shiftId}</code></small>:null}
      {person?<small>Signup ID <code>{person.signupId}</code></small>:null}
      <small>Recorded by <code>{item.actorIdentityId}</code></small>
     </div>
     <Time value={item.at} locale={locale}/>
    </li>;
   })}</ol>
  </section>
  {open&&access.admin&&!recovering?<div className="ev-line">
   <span>Close this opportunity to end signups and waitlist promotions.</span>
   <button type="button" className="prod-secondary" onClick={()=>act({action:'close'})}>Close opportunity</button>
  </div>:null}
 </section>;
}

export function VolunteerSession({client,locale,access,identityId}){
 const [view,setView]=useState({loading:true}),[dialog,setDialog]=useState(null),[pending,setPending]=useState(null);
 const flight=useRef(null),title=useRef(null),heading=useRef(null),feedback=useRef(null);
 async function load(key=null,saved=null){
  flight.current?.abort();
  const controller=new AbortController(),{signal}=controller;
  flight.current=controller;setDialog(null);setPending(null);setView({loading:true,key,saved});
  try{
   const api=createVolunteerApi(client);
   if(!key){
    const opportunities=await api.list(signal);
    if(!signal.aborted)setView({opportunities});
    return;
   }
   const detail=await api.detail(key,signal);
   if(signal.aborted)return;
   const notice=saved?verifyVolunteerSave(detail,saved.command,saved.result):'';
   setView({detail,key,notice});
  }catch(err){
   if(signal.aborted)return;
   const reason=[401,403].includes(err?.status)?'Sign out and sign in again, then check your access to Volunteer.':
    err?.status===404?'This opportunity is unavailable.':'Could not verify the volunteer schedule. Reload to try again.';
   setView({key,saved,error:(saved?'Change accepted. Reload to verify the latest schedule. ':'')+reason});
  }finally{if(flight.current===controller)flight.current=null;}
 }
 useEffect(()=>{load();return ()=>flight.current?.abort();},[client]);
 useEffect(()=>{
  // Keep keyboard focus in the task guide when a background read finishes.
  if(globalThis.document?.activeElement?.matches?.('#production-main:has(> .guided-tips),.guided-tips *'))return;
  if(!view.loading)(feedback.current||heading.current||title.current)?.focus();
 },[view,pending]);
 function close(request){setPending(request?{...dialog,recovery:request}:null);setDialog(null);}
 const reload=()=>load(view.key,view.saved);
 return <section className="fr-workspace ev-workspace vol-workspace" aria-label="Volunteer">
  <header className="ev-line">
   <div><span className="prod-eyebrow">Opportunities & shifts</span><h1 ref={title} tabIndex={-1}>Volunteer</h1></div>
   {!access.write?<span className="prod-readonly">Read-only</span>:view.opportunities&&!pending?
    <button type="button" onClick={()=>setDialog({action:'create'})}>New opportunity</button>:null}
  </header>
  {pending?<div className="ev-info fr-note" role="alert" ref={feedback} tabIndex={-1}>
   Save unconfirmed. Resume this request before leaving Volunteer.
   <button type="button" onClick={()=>setDialog(pending)}>Resume save</button>
  </div>:null}
  {view.loading?<p role="status">Loading volunteer schedule…</p>:null}
  {view.error?<div className="prod-inline-error fr-inline-error" role="alert" ref={feedback} tabIndex={-1}>{view.error}
   <button type="button" onClick={reload}>Reload</button>
   {view.key?<button type="button" className="prod-secondary" onClick={()=>load()}>Back to opportunities</button>:null}
  </div>:null}
  {!pending&&view.notice?<p className="ev-notice" role="status" ref={feedback} tabIndex={-1}>{view.notice}</p>:null}
  {!pending&&view.opportunities?<div className="ev-stack">
   <div className="ev-line">
    <h2>Opportunities</h2>
    <button type="button" className="prod-secondary" onClick={()=>load()}>Refresh opportunities</button>
   </div>
   {!view.opportunities.length?<div className="ev-empty">
    <h3>No opportunities yet</h3>
    {access.write?<p>Create an opportunity, then add shifts and sign up volunteers.</p>:null}
   </div>:<ul className="ev-panel ev-list" aria-label="Volunteer opportunities">{view.opportunities.map(item=>
    <li key={item.opportunityId} className="ev-line">
     <div className="ev-info">
      <div className="ev-title"><h3>{item.name}</h3><Status status={item.status}/></div>
      <span>{item.location}</span>
      <span>{item.shiftCount} {item.shiftCount===1?'shift':'shifts'} · {item.confirmedCount} confirmed · {item.waitlistedCount} waitlisted</span>
      <small>Opportunity ID <code>{item.opportunityId}</code></small>
     </div>
     <button type="button" aria-label={'Open '+item.name} onClick={()=>load(item.opportunityId)}>Open opportunity</button>
    </li>)}</ul>}
  </div>:null}
  {!pending&&view.detail?<OpportunityDetail detail={view.detail} {...{access,locale,heading,client,identityId}} act={setDialog} refresh={reload} back={()=>load()}/>:null}
  {dialog?<VolunteerDialog {...dialog} {...{client,access,locale}} detail={view.detail} onClose={close} onReload={reload}
   onSaved={(command,result)=>load(result.opportunityId,{command,result})}/>:null}
 </section>;
}

export default function VolunteerWorkspace({client,session,readOnly,locale}){
 const access=volunteerAccess(session,readOnly);
 if(!access.read||client.synthetic)return <section aria-label="Volunteer"><h1>Volunteer</h1><p role="alert">Volunteer scheduling is unavailable in this workspace.</p></section>;
 return <VolunteerSession key={session.membership.membershipId+':'+session.membership.role+':'+access.write} {...{access,client,locale}} identityId={session.identity?.identityId}/>;
}
