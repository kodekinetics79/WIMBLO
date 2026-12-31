import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import FundraisingDialog from './FundraisingDialog.jsx';
import {PeopleSearch} from './EventsDialog.jsx';
import {volunteerTime} from './VolunteerApi.js';
import {createSelfApi,grantCommand,selfCommand} from './VolunteerSelfApi.js';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import {signInAgain,notSent} from '../../shared/signInAgain.js';

export function SelfDialog({client,helper,opportunity,shift,pendingWrite,recovery,onClose,onSaved,onRefused}){
 const {terms}=useWording(),one=lower(terms.person.singular);
 const [person,setPerson]=useState(recovery?.person||null);
 const [reason,setReason]=useState(recovery?.command.body.reason||'');
 const [pending,setPending]=useState(recovery||null),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const flight=useRef(null),feedback=useRef(null);
 useEffect(()=>()=>flight.current?.controller.abort(),[client,opportunity.opportunityId]);
 useEffect(()=>{if(error)feedback.current?.focus();},[error]);
 const grant=helper&&!helper.assigned;
 const [title,label]=helper?grant?['Grant access','Confirm grant']:['Revoke access','Confirm revocation']:
  shift.signup?['Cancel signup','Confirm cancellation']:['Sign up','Confirm signup'];
 function close(){
  const request=flight.current?.request||pending;
  flight.current?.controller.abort();onClose(request);
 }
 async function submit(e){
  e.preventDefault();if(flight.current)return;
  let request;
  try{
   request=pending||{person,signup:shift?.signup,command:helper?grantCommand(opportunity,helper,person,reason,terms):selfCommand(opportunity,shift,reason)};
  }catch(err){setError(err.message);return;}
  const controller=new AbortController(),{signal}=controller;
  flight.current={controller,request};
  if(pendingWrite)pendingWrite.current=flight.current;
  setError('');setBusy(true);
  let result;
  try{
   result=await createSelfApi(client).save(request.command,signal);
  }catch(err){
   if(signal.aborted)return;
   if(err?.code==='PARTY_MERGED'){
    if(pendingWrite)pendingWrite.current=null;
    setPending(null);setError(err.message);
   }else if([401,403,404,409].includes(err?.status)){onRefused(err.status,err);return;}
   else if(err?.status===400){
    if(pendingWrite)pendingWrite.current=null;
    setPending(null);setError('Check your selection and reason, then try again.');
   }else{
    const held=notSent(err,pending);if(!held)setPending(request);else if(!pending&&pendingWrite)pendingWrite.current=null;
    setError(held||'Save unconfirmed. Retry this exact request to verify the result.');
   }
  }finally{if(!signal.aborted){flight.current=null;setBusy(false);}}
  if(result&&!signal.aborted)onSaved(request.command,result);
 }
 return <FundraisingDialog title={title} idPrefix="vol-self-dialog" onClose={close}>
  <form className="ev-form" aria-label={title} onSubmit={submit}>
   <strong>{opportunity.name}</strong>
   <fieldset disabled={Boolean(pending||busy)}>
    {helper?<div className="ev-info">
     <strong>{helper.displayName}</strong><small>Helper ID <code>{helper.identityId}</code></small>
     {grant?<>
      <PeopleSearch client={client} person={person} choose={setPerson}/>
      <p>Confirm that this account belongs to the selected {one}. It will be able to view, join and cancel that {one}’s future shifts for this opportunity.</p>
     </>:<>
      <strong>{helper.partyName}</strong><small>Record ID <code>{helper.partyId}</code></small>
      <p>Remove access to this opportunity. Existing signups will stay on the schedule.</p>
     </>}
    </div>:<>
     <div className="ev-info"><strong>{shift.name}</strong>
      <span>{volunteerTime(shift.startsAt,undefined,opportunity.timeZone)} – {volunteerTime(shift.endsAt,undefined,opportunity.timeZone)}</span>
      <span>{opportunity.location}</span>
     </div>
     {shift.signup?<p>Cancel your {shift.signup.status==='confirmed'?'confirmed place':'waitlist place'} for this shift?</p>:
      <p>{shift.available?'If a place is no longer available, you will join the waitlist.':'This shift is full. Confirm to join the waitlist.'} You can cancel before the shift begins.</p>}
    </>}
    {helper||shift.signup?<label>Reason<input data-autofocus={grant?undefined:''} name="reason" required minLength={3} maxLength={500}
     value={reason} onChange={e=>setReason(e.target.value)}/></label>:null}
   </fieldset>
   {busy?<p role="status">Saving…</p>:null}
   {error?<p className="prod-inline-error" role="alert" tabIndex={-1} ref={feedback}>{error}</p>:null}
   <div className="fr-actions">
    <button type="submit" disabled={busy||Boolean(grant&&!person)} className={helper?.assigned||shift?.signup?'prod-danger':''}>
     {pending?'Retry save':label}
    </button>
    <button type="button" className="prod-secondary" onClick={close}>{pending||busy?'Keep for retry':'Go back'}</button>
   </div>
  </form>
 </FundraisingDialog>;
}

export function ResumeSave({onClick,feedback}){
 return <div className="fr-note ev-info" ref={feedback} tabIndex={-1} role="alert">
  Save unconfirmed. Resume the original request before leaving.
  <button type="button" onClick={onClick}>Resume save</button>
 </div>;
}

export function signIn(status,cause){
 return status===401||status===403||signInAgain(cause)?signInAgain(cause)||'Sign out and sign in again. If access is still unavailable, check with an organizer.':'';
}

export function VolunteerSelfAccess({client,access,opportunity,onRecovery}){
 const {terms}=useWording();
 const volunteer=lower(terms.volunteer.singular),person=lower(terms.person.singular);
 const [open,setOpen]=useState(false),[view,setView]=useState({}),[pending,setPending]=useState(null),[dialog,setDialog]=useState(null);
 const flight=useRef(null),feedback=useRef(null);
 const hold=useLoadFocus();
 useEffect(()=>()=>flight.current?.abort(),[client,opportunity.opportunityId]);
 useEffect(()=>{if(hold.claim())feedback.current?.focus();},[view,pending]);
 if(!access.admin||client?.synthetic)return null;
 function clear(next){
  onRecovery?.(false);setPending(null);setDialog(null);setView(next);
 }
 async function load(saved=null){
  flight.current?.abort();hold.start(!saved||saved===view.saved);
  const request=new AbortController(),{signal}=request;
  flight.current=request;clear({loading:true,saved});
  try{
   const helpers=await createSelfApi(client).helpers(opportunity,signal);
   if(signal.aborted)return;
   hold.settle();
   let notice='';
   if(saved){
    const {command,result}=saved;
    const row=helpers.find(item=>item.identityId===result.identityId);
    if(!row||row.version<result.version||row.version===result.version&&(row.assigned!==result.assigned||
     row.assigned&&row.partyId!==command.body.partyId))throw new Error('Unverified access');
    notice=row.version>result.version?'Access changed again. The current assignment is shown.':row.assigned?'Access granted.':'Access revoked.';
   }
   setView({helpers,notice});
  }catch(err){
   if(signal.aborted)return;
   hold.settle();setView({saved,error:(saved?'Change accepted. ':'')+(signIn(err?.status,err)||'Could not verify current access. Refresh access to check the latest assignments.')});
  }
 }
 function toggle(){
  setOpen(!open);
  if(!open)return load();
  flight.current?.abort();setView({});
 }
 function close(request){
  onRecovery?.(Boolean(request));setPending(request?{...dialog,recovery:request}:null);setDialog(null);
 }
 return <div className="ev-panel ev-stack">
  <div className="ev-line"><h3>{terms.volunteer.singular} access</h3>
   <button type="button" className="prod-secondary" disabled={Boolean(pending)} aria-expanded={open} onClick={toggle}>{`Manage ${volunteer} access`}</button>
  </div>
  {open?<section className="ev-stack" aria-label={`${terms.volunteer.singular} access`}>
   <p>Connect an existing helper account to one {person} for this opportunity only. Revoke access before changing the {person}. Closing the opportunity ends self-service. Event check-in access is separate.</p>
   <div className="ev-actions"><button type="button" className="prod-secondary" disabled={Boolean(pending)}
    onClick={()=>load(view.saved)}>Refresh access</button></div>
   {view.loading?<p role="status">Loading helper accounts…</p>:null}
   {view.error?<p role="alert" className="prod-inline-error" tabIndex={-1} ref={feedback}>{view.error}</p>:null}
   {view.notice&&!pending?<p role="status" tabIndex={-1} ref={feedback}>{view.notice}</p>:null}
   {pending?<ResumeSave feedback={feedback} onClick={()=>setDialog(pending)}/>:view.helpers?.length===0?
    <p>No active helper accounts are available.</p>:view.helpers?<ul className="ev-list">
     {view.helpers.map(helper=>{
      const key='vs-'+helper.identityId;
      return <li className="ev-line" key={key}>
       <div className="ev-info" id={key}>
        <div className="ev-title"><strong>{helper.displayName}</strong><span className="ev-badge">{helper.assigned?'Assigned':'Not assigned'}</span></div>
        <small>Helper ID <code>{helper.identityId}</code></small>
        {helper.assigned?<><span>{helper.partyName}</span><small>Record ID <code>{helper.partyId}</code></small></>:null}
       </div>
       {helper.assigned||opportunity.status==='open'?<button type="button" aria-describedby={key} className={helper.assigned?'prod-secondary':''}
        onClick={()=>setDialog({helper})}>{helper.assigned?'Revoke access':'Grant access'}</button>:null}
      </li>;
     })}
    </ul>:null}
   {dialog?<SelfDialog {...dialog} {...{client,opportunity}} onClose={close} onSaved={(command,result)=>load({command,result})}
    onRefused={(status,cause)=>clear({error:signIn(status,cause)||`The assignment may have changed. Refresh access and verify the opportunity, helper and active ${person}. ${terms.person.singular==='Person'?'A person':`Each ${person}`} can have only one account here.`})}/>:null}
  </section>:null}
 </div>;
}
