import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import {VolunteerReminders} from './VolunteerReminders.jsx';
import {VolunteerSelfAccess} from './VolunteerSelf.jsx';
import {VolunteerHours} from './VolunteerHours.jsx';
import {VolunteerDialog} from './VolunteerDialog.jsx';
import {OpportunityRequirements,VolunteerRecords} from './VolunteerQualifications.jsx';
import {LoadMore,usePages} from './VolunteerPages.jsx';
import {HistoryList,ShiftList,Status} from './VolunteerSchedule.jsx';
import {createVolunteerApi,verifyVolunteerSave,volunteerAccess} from './VolunteerApi.js';
import './Events.css';
import './Volunteer.css';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import './WorkspaceSystem.css';

export function OpportunityDetail({client,identityId,detail,pinned,access,act,refresh,back,heading,locale,timeZone}){
 const {terms}=useWording();
 const {opportunity}=detail,{opportunityId}=opportunity;
 const [hoursRecovery,setHoursRecovery]=useState(false),[accessRecovery,setAccessRecovery]=useState(false);
 const [reminderRecovery,setReminderRecovery]=useState(false),[revision,setRevision]=useState(0);
 const recovering=hoursRecovery||accessRecovery||reminderRecovery;
 const scheduled=opportunity.shiftCount>0;
 const open=opportunity.status==='open';
 return <section className="ev-stack" aria-label="Opportunity details">
  <div className="ev-actions">
   <button type="button" className="prod-secondary" disabled={recovering} onClick={back}>Back to opportunities</button>
   <button type="button" className="prod-secondary" disabled={recovering} onClick={refresh}>Refresh opportunity</button>
  </div>
  {recovering?<p className="fr-note">Resume the unconfirmed save in {hoursRecovery?'Service hours':accessRecovery?`${terms.volunteer.singular} access`:'Shift reminders'} to unlock the schedule.</p>:null}
  <div className="ev-panel">
   <div className="ev-title"><h2 ref={heading} tabIndex={-1}>{opportunity.name}</h2><Status status={opportunity.status}/></div>
   <p>{opportunity.location}</p><p className="vol-description">{opportunity.description}</p>
   <span>{opportunity.shiftCount} {opportunity.shiftCount===1?'shift':'shifts'} · {opportunity.confirmedCount} confirmed · {opportunity.waitlistedCount} waitlisted</span>
   <small>Opportunity ID <code>{opportunityId}</code></small>
   {!open?<p className="fr-note">This opportunity is closed. Existing assignments remain on the schedule. Cancellations do not promote waitlisted {lower(terms.volunteer.plural)}.</p>:null}
  </div>
  {access.write&&!recovering?<OpportunityRequirements key={'requirements-'+opportunityId} {...{client,opportunityId}} admin={access.admin}
   onChanged={()=>setRevision(value=>value+1)}/>:null}
  <div className="ev-line">
   <h3>Shifts</h3>
   {open&&access.write&&!recovering?<button type="button" onClick={()=>act({action:'shift'})}>Add shift</button>:null}
  </div>
  <ShiftList key={'shifts-'+opportunityId} {...{client,opportunity,pinned,revision,act,locale,timeZone}} write={access.write&&!recovering}/>
  {access.write&&scheduled&&!accessRecovery&&!hoursRecovery?<VolunteerReminders timeZone={timeZone} key={'reminders-'+opportunityId}
   {...{access,client,opportunity}} onRecovery={setReminderRecovery}/>:null}
  {access.write&&identityId&&scheduled&&!accessRecovery&&!reminderRecovery?<VolunteerHours timeZone={timeZone} key={opportunityId}
   {...{client,access,identityId,detail,locale}} onChanged={()=>setRevision(value=>value+1)} onRecovery={setHoursRecovery}/>:null}
  {access.admin&&!hoursRecovery&&!reminderRecovery?<VolunteerSelfAccess key={'access-'+opportunityId} {...{client,opportunity,access}} onRecovery={setAccessRecovery}/>:null}
  <HistoryList key={'history-'+opportunityId} {...{client,opportunityId,locale}}/>
  {open&&access.admin&&!recovering?<div className="ev-line">
   <span>Close this opportunity to end signups and waitlist promotions.</span>
   <button type="button" className="prod-secondary" onClick={()=>act({action:'close'})}>Close opportunity</button>
  </div>:null}
 </section>;
}

export function VolunteerSession({client,locale,timeZone,access,identityId}){
 const {terms}=useWording(),volunteer=terms.volunteer.singular;
 const [view,setView]=useState({loading:true}),[dialog,setDialog]=useState(null),[pending,setPending]=useState(null);
 const flight=useRef(null),title=useRef(null),heading=useRef(null),feedback=useRef(null);
 const hold=useLoadFocus();
 // The opportunity list is separate from `view`, so loading more never moves focus.
 const pages=usePages((cursor,signal)=>createVolunteerApi(client).list(cursor,signal),row=>row.opportunityId);
 async function load(key=null,saved=null){
  flight.current?.abort();pages.stop();hold.start(!saved||saved===view.saved);
  const controller=new AbortController(),{signal}=controller;
  flight.current=controller;setDialog(null);setPending(null);setView({loading:true,key,saved});
  try{
   const api=createVolunteerApi(client);
   if(!key){
    await pages.reload();
    if(signal.aborted)return;
    hold.settle();setView({list:true});
    return;
   }
   const opportunity=await api.opportunity(key,signal);
   let notice='',pinned=null;
   if(saved){
    const proof=await api.evidence(opportunity,saved.result,signal);
    notice=verifyVolunteerSave(proof,saved.command,saved.result,terms);
    pinned=proof.shifts[0]??null;
   }
   // A verified save is reported once: only an error view keeps it, to check again.
   if(signal.aborted)return;
   hold.settle();setView({detail:{opportunity},key,notice,pinned});
  }catch(err){
   if(signal.aborted)return;
   hold.settle();
   const reason=[401,403].includes(err?.status)?'Sign out and sign in again, then check your access to '+volunteer+'.':
    err?.status===404?'This opportunity is unavailable.':`Could not verify the ${lower(volunteer)} schedule. Reload to try again.`;
   setView({key,saved,error:(saved?'Change accepted. Reload to verify the latest schedule. ':'')+reason});
  }finally{if(flight.current===controller)flight.current=null;}
 }
 useEffect(()=>{load();return ()=>{flight.current?.abort();pages.stop();};},[client]);
 useEffect(()=>{
  const free=hold.claim();
  // Keep keyboard focus in the task guide when a background read finishes.
  if(globalThis.document?.activeElement?.matches?.('#production-main:has(> .guided-tips),.guided-tips *'))return;
  if(free&&!view.loading)(feedback.current||heading.current||title.current)?.focus();
 },[view,pending]);
 function close(request){setPending(request?{...dialog,recovery:request}:null);setDialog(null);}
 const reload=()=>load(view.key,view.saved);
 const listed=Boolean(view.list&&pages.loaded);
 return <section className="fr-workspace ev-workspace vol-workspace" aria-label={volunteer}>
  <header className="ev-line prod-page-head">
   <div><span className="prod-eyebrow">Opportunities & shifts</span><h1 ref={title} tabIndex={-1}>{volunteer}</h1></div>
   {!access.write?<span className="prod-readonly">Read-only</span>:listed&&!pending?
    <button type="button" onClick={()=>setDialog({action:'create'})}>New opportunity</button>:null}
  </header>
  {pending?<div className="ev-info fr-note" role="alert" ref={feedback} tabIndex={-1}>
   Save unconfirmed. Resume this request before leaving {volunteer}.
   <button type="button" onClick={()=>setDialog(pending)}>Resume save</button>
  </div>:null}
  {view.loading?<p role="status">Loading {lower(volunteer)} schedule…</p>:null}
  {view.error?<div className="prod-inline-error fr-inline-error" role="alert" ref={feedback} tabIndex={-1}>{view.error}
   <button type="button" onClick={reload}>Reload</button>
   {view.key?<button type="button" className="prod-secondary" onClick={()=>load()}>Back to opportunities</button>:null}
  </div>:null}
  {!pending&&view.notice?<p className="ev-notice" role="status" ref={feedback} tabIndex={-1}>{view.notice}</p>:null}
  {!pending&&view.list?<div className="ev-stack">
   <div className="ev-line">
    <h2>Opportunities</h2>
    <button type="button" className="prod-secondary" onClick={()=>load()}>Refresh opportunities</button>
   </div>
   {!listed?null:!pages.items.length?<div className="ev-empty">
    <h3>No opportunities yet</h3>
    {access.write?<p>Create an opportunity, then add shifts and sign up {lower(terms.volunteer.plural)}.</p>:null}
   </div>:<ul className="ev-panel ev-list" aria-label={`${volunteer} opportunities`}>{pages.items.map(item=>
    <li key={item.opportunityId} className="ev-line">
     <div className="ev-info">
      <div className="ev-title"><h3>{item.name}</h3><Status status={item.status}/></div>
      <span>{item.location}</span>
      <span>{item.shiftCount} {item.shiftCount===1?'shift':'shifts'} · {item.confirmedCount} confirmed · {item.waitlistedCount} waitlisted</span>
      <small>Opportunity ID <code>{item.opportunityId}</code></small>
     </div>
     <button type="button" aria-label={'Open '+item.name} onClick={()=>load(item.opportunityId)}>Open opportunity</button>
    </li>)}</ul>}
   <LoadMore pages={pages} noun="opportunities" one="opportunity"/>
   {listed&&access.write?<VolunteerRecords client={client} admin={access.admin}/>:null}
  </div>:null}
  {!pending&&view.detail?<OpportunityDetail detail={view.detail} pinned={view.pinned} {...{access,locale,timeZone,heading,client,identityId}} act={setDialog} refresh={reload} back={()=>load()}/>:null}
  {dialog?<VolunteerDialog {...dialog} {...{client,access,locale,timeZone}}
   detail={view.detail&&{...view.detail,shifts:dialog.shift?[dialog.shift]:[],signups:dialog.signup?[dialog.signup]:[]}} onClose={close} onReload={reload}
   onSaved={(command,result)=>load(result.opportunityId,{command,result})}/>:null}
 </section>;
}

export default function VolunteerWorkspace({client,session,readOnly,locale,timeZone}){
 const {terms}=useWording(),volunteer=terms.volunteer.singular;
 const access=volunteerAccess(session,readOnly);
 if(!access.read||client.synthetic)return <section aria-label={volunteer}><h1>{volunteer}</h1><p role="alert">{volunteer} scheduling is unavailable in this workspace.</p></section>;
 return <VolunteerSession key={session.membership.membershipId+':'+session.membership.role+':'+access.write} {...{access,client,locale,timeZone}} identityId={session.identity?.identityId}/>;
}
