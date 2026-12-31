import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import FundraisingDialog from './FundraisingDialog.jsx';
import {accessCommand,createHelperApi,scanCommand} from './EventHelperApi.js';
import {repeatOffset,zoneOf} from './workspaceTime.js';
import './Events.css';
import './EventHelpers.css';
import {notSent} from '../../shared/signInAgain.js';

function reasonFor(status){
 if(status===404)return 'Access to this event ended. Refresh your assigned events.';
 if(status===409)return 'The event or your assignment changed. Refresh your assigned events.';
 if(status===401||status===403)return 'Check-in access could not be verified. Sign in again or check with your organizer.';
 return 'Could not verify event access. Refresh your assigned events.';
}

function Schedule({event}){
 const zone=zoneOf(event.timeZone);
 const format=value=>new Intl.DateTimeFormat(undefined,{timeZone:zone,dateStyle:'medium',timeStyle:'short'}).format(new Date(value))+repeatOffset(value,zone);
 return <><span>{event.location}</span>
  <span><time dateTime={event.startsAt}>{format(event.startsAt)}</time> – <time dateTime={event.endsAt}>{format(event.endsAt)}</time> {zone}</span>
 </>;
}

// The receipt is checked against the original request even if the dialog was dismissed while saving.
export function HelperDialog({client,event,helper,attendee,recovery,onDone,onDenied,onClose,scan}){
 const [reason,setReason]=useState(recovery?.body.reason||''),[pending,setPending]=useState(recovery||null);
 const [error,setError]=useState(''),[busy,setBusy]=useState(false);
 const flight=useRef(null),feedback=useRef(null);
 useEffect(()=>()=>flight.current?.controller.abort(),[client,event.eventId]);
 useEffect(()=>{if(error)feedback.current?.focus();},[error]);
 const title=attendee?'Check in':helper.assigned?'Revoke access':'Assign helper';
 const submitLabel=attendee?'Confirm check-in':helper.assigned?'Confirm revocation':'Confirm assignment';
 function close(){
  const command=flight.current?.command||pending;
  flight.current?.controller.abort();onClose(command);
 }
 async function submit(e){
  e.preventDefault();
  if(flight.current)return;
  let command;
  try{command=pending||(attendee?scanCommand(event,attendee):accessCommand(event,helper,reason));}
  catch(err){setError(err.message);return;}
  const controller=new AbortController(),{signal}=controller;
  flight.current={controller,command};
  if(scan)scan.current=flight.current;
  setBusy(true);setError('');
  let saved;
  try{
   saved=await createHelperApi(client).save(command,signal);
  }catch(err){
   if(signal.aborted)return;
   if([401,403,404,409].includes(err?.status)||attendee&&err?.status===400){
    onDenied(err.status);return;
   }
   if(err?.status===400){setPending(null);setError('Check the reason and try again.');}
   else{const held=notSent(err,pending);if(!held)setPending(command);setError(held||'Save unconfirmed. Retry the original request to verify the result.');}
  }finally{if(!signal.aborted){flight.current=null;setBusy(false);}}
  if(saved&&!signal.aborted)onDone(saved);
 }
 return <FundraisingDialog title={title} idPrefix="eh-dialog" onClose={close}>
  <form className="ev-form" aria-label={title} onSubmit={submit}>
   <p><strong>{event.name}</strong></p>
   {attendee?<div className="ev-info"><strong>{attendee.displayName}</strong><span>{attendee.ticketName}</span>
    {attendee.recordedName?<div>Recorded under {attendee.recordedName}</div>:null}
    <small>Registration ID <code>{attendee.registrationId}</code></small>
    {attendee.status==='checked_in'?<p>Already checked in. Confirm to verify this entry again.</p>:null}
   </div>:<>
    <div className="ev-info"><strong>{helper.displayName}</strong><small>Helper ID <code>{helper.identityId}</code></small></div>
    <p>{helper.assigned?'This helper will lose access to the event roster.':'This helper can see confirmed attendees and check them in for this event.'}</p>
    <label>Reason<input data-autofocus="" value={reason} onChange={e=>setReason(e.target.value)} disabled={Boolean(busy||pending)} required minLength={3} maxLength={500}/></label>
   </>}
   {busy?<p role="status">Saving…</p>:null}
   {error?<p className="prod-inline-error" ref={feedback} role="alert" tabIndex={-1}>{error}</p>:null}
   <div className="fr-actions">
    <button type="submit" disabled={busy} className={helper?.assigned?'prod-danger':''}>{pending?'Retry save':submitLabel}</button>
    <button type="button" className="prod-secondary" onClick={close}>{pending||busy?'Keep for retry':'Go back'}</button>
   </div>
  </form>
 </FundraisingDialog>;
}

function Resume({onResume}){
 return <div className="ev-info fr-note" role="alert">Save unconfirmed. Resume the request before leaving.
  <button type="button" onClick={onResume}>Resume save</button>
 </div>;
}

export function EventHelperAccess({client,event,access}){
 const [open,setOpen]=useState(false),[view,setView]=useState({}),[dialog,setDialog]=useState(null),[pending,setPending]=useState(null);
 const flight=useRef(null),feedback=useRef(null);
 const hold=useLoadFocus();
 useEffect(()=>()=>flight.current?.abort(),[client,event.eventId]);
 useEffect(()=>{if(hold.claim())feedback.current?.focus();},[view]);
 if(!access.admin||client?.synthetic)return null;
 function deny(status,saved=false){
  if(status===401||status===403){
   setView({reauth:true,error:(saved?'Change accepted. ':'')+'Sign out and sign in again, then reopen this event to verify helper access. If access is still denied, check your permissions.'});
  }else setView({error:'Access could not be verified. Refresh the event and check your permissions.'});
  setDialog(null);setPending(null);
 }
 async function load(saved){
  flight.current?.abort();hold.start(!saved);
  const controller=new AbortController(),{signal}=controller;
  flight.current=controller;setView({loading:true});setDialog(null);setPending(null);
  try{
   const helpers=await createHelperApi(client).helpers(event.eventId,signal);
   if(signal.aborted)return;
   hold.settle();
   let notice='';
   if(saved){
    const row=helpers.find(h=>h.identityId===saved.identityId);
    if(!row||row.version<saved.version||row.version===saved.version&&row.assigned!==saved.assigned)throw new Error('Unverified helper');
    notice=row.assigned?'Helper assigned.':'Access revoked.';
   }
   setView({helpers,notice});
  }catch(err){
   if(signal.aborted)return;
   hold.settle();
   if(err?.status===401||err?.status===403)return deny(err.status,Boolean(saved));
   setView({error:saved?'Change accepted. Refresh helpers to verify current access.':'Could not verify the list of helpers. Try again.'});
  }finally{if(flight.current===controller)flight.current=null;}
 }
 function toggle(){
  setOpen(!open);
  if(!open)return load();
  flight.current?.abort();setView({});
 }
 function close(command){
  setPending(command?{...dialog,recovery:command}:null);setDialog(null);
 }
 return <div className="ev-panel eh-access">
  <div className="ev-line"><h3>Helper access</h3>
   <button type="button" className="prod-secondary" aria-expanded={open} disabled={Boolean(pending)} onClick={toggle}>Manage helpers</button>
  </div>
  {open?<section className="ev-stack" aria-label="Check-in helpers">
   <p>{event.status==='open'?'Assign helpers to check in attendees for this event only. Access ends when the event closes or you revoke it.':'This event is closed. Check-in is disabled. You can still revoke an assignment.'}</p>
   {pending?<Resume onResume={()=>setDialog(pending)}/>:<>
    {view.loading?<p role="status">Loading helpers…</p>:view.reauth?null:<div className="ev-actions">
     <button type="button" className="prod-secondary" onClick={()=>load()}>Refresh helpers</button>
    </div>}
    {view.error?<p role="alert" className="prod-inline-error" ref={feedback} tabIndex={-1}>{view.error}</p>:null}
    {view.notice?<p role="status" ref={feedback} tabIndex={-1}>{view.notice}</p>:null}
    {view.helpers?.length===0?<p>No active helpers in this organization.</p>:null}
    {view.helpers?<ul className="ev-list">{view.helpers.map(helper=><li key={helper.identityId} className="ev-line">
     <div className="ev-info" id={'eh-'+helper.identityId}>
      <div className="ev-title"><strong>{helper.displayName}</strong><span className="ev-badge">{helper.assigned?'Assigned':'Not assigned'}</span></div>
      <small>Helper ID <code>{helper.identityId}</code></small>
     </div>
     {event.status==='open'||helper.assigned?<button type="button" className={helper.assigned?'prod-secondary':''}
      aria-describedby={'eh-'+helper.identityId} onClick={()=>setDialog({helper})}>{helper.assigned?'Revoke access':'Assign helper'}</button>:null}
    </li>)}</ul>:null}
   </>}
   {dialog?<HelperDialog {...dialog} {...{client,event}} onDenied={deny} onClose={close} onDone={load}/>:null}
  </section>:null}
 </div>;
}

export function HelperRoster({data,back,refresh,select,heading}){
 const [query,setQuery]=useState('');
 const {event,attendees}=data;
 const needle=query.trim().toLowerCase();
 const filtered=attendees.filter(row=>row.displayName.toLowerCase().includes(needle)||row.recordedName?.toLowerCase().includes(needle)||row.registrationId.toLowerCase().includes(needle));
 return <section className="ev-stack" aria-label="Check-in roster">
  <div className="ev-actions">
   <button type="button" className="prod-secondary" onClick={back}>Back to events</button>
   <button type="button" className="prod-secondary" onClick={refresh}>Refresh roster</button>
  </div>
  <div className="ev-panel ev-stack">
   <div className="ev-info"><h2 tabIndex={-1} ref={heading}>{event.name}</h2><Schedule event={event}/></div>
   <label>Find attendee<input type="search" value={query} onChange={e=>setQuery(e.target.value)} placeholder="Name or registration ID" autoComplete="off"/></label>
   {!filtered.length?<p role="status">{needle?'No matching attendees.':'No attendees available for check-in.'}</p>:null}
   <ul className="ev-list">{filtered.map(row=><li key={row.registrationId} className="ev-line">
    <div className="ev-info" id={'eh-row-'+row.registrationId}>
     <div className="ev-title"><strong>{row.displayName}</strong>
      <span className={'ev-badge is-'+row.status}>{row.status==='confirmed'?'Confirmed':'Checked in'}</span></div>
     {row.recordedName?<div>Recorded under {row.recordedName}</div>:null}
     <span>{row.ticketName}</span>
     <small>Registration ID <code>{row.registrationId}</code></small>
    </div>
    <button type="button" className={row.status==='checked_in'?'prod-secondary':''}
     aria-describedby={'eh-row-'+row.registrationId} onClick={()=>select(row)}>{row.status==='confirmed'?'Check in':'Check in again'}</button>
   </li>)}</ul>
  </div>
 </section>;
}

export function HelperSession({client,session,memberships,onSwitchTenant,onSignOut,onSecurity,onVolunteer,onMembership}){
 const [view,setView]=useState({loading:true}),[selected,setSelected]=useState(null),[pending,setPending]=useState(null);
 const flight=useRef(null),heading=useRef(null),feedback=useRef(null);
 const hold=useLoadFocus();
 const active=useRef(null),scan=useRef(null),poll=useRef(null),departed=useRef(false);
 const page=typeof document==='undefined'?null:document;
 const timers=page?.defaultView;
 const current=session.membership.membershipId;
 const attendee=view.data?.attendees.find(row=>row.registrationId===selected);
 function stopRead(){
  timers?.clearTimeout(poll.current);
  flight.current?.abort();flight.current=null;
 }
 function clear(next,retainScan=false){
  stopRead();
  scan.current?.controller?.abort();
  if(!retainScan)scan.current=null;
  setView(next);setSelected(null);setPending(null);
 }
 function deny(status){
  hold.settle();
  if(scan.current&&(!status||status>=500)){
   clear({error:'Could not verify event access. Recheck access before resuming this save.',recover:true},true);
   return;
  }
  active.current=null;clear({error:reasonFor(status)});
 }
 function scheduleRecheck(){
  poll.current=timers?.setTimeout(()=>load(active.current,null,true),30000);
 }
 async function load(event=null,saved=null,quiet=false){
  if(departed.current||page?.visibilityState==='hidden')return;
  active.current=event?{eventId:event.eventId,assignmentVersion:event.assignmentVersion}:null;
  if(quiet)hold.keep();else hold.start(!saved);
  if(quiet)stopRead();
  else clear({loading:true},Boolean(event&&!saved));
  const request=new AbortController(),{signal}=request;
  flight.current=request;
  // Waiting for the person to confirm their sign-in is not a failed check: hide the names and keep waiting.
  const timeout=timers?.setTimeout(()=>{if(signal.aborted)return;if(client.awaitingSignIn?.())setView({loading:true});else deny();},8000);
  signal.addEventListener('abort',()=>timers?.clearTimeout(timeout),{once:true});
  try{
   const api=createHelperApi(client);
   if(!event){
    const events=await api.list(signal);
    if(signal.aborted)return;
    hold.settle();setView({events,quiet});
    if(events.length)scheduleRecheck();
    return;
   }
   const data=await api.roster(event,signal);
   if(signal.aborted)return;
   if(saved&&!data.attendees.some(a=>a.registrationId===saved.registrationId&&a.status==='checked_in'))throw new Error('Unverified check-in');
   const command=scan.current?.command;
   if(command&&(command.eventId!==data.event.eventId||command.body.assignmentVersion!==data.event.assignmentVersion||
    !data.attendees.some(a=>a.registrationId===command.registrationId)))return deny(409);
   hold.settle();
   if(quiet){
    // Keep the search box, keyboard focus and dialog mounted. Names always come from this fresh roster.
    setSelected(id=>data.attendees.some(a=>a.registrationId===id)?id:null);
    setView(previous=>({...previous,data,quiet:true}));
   }else{
    if(command)setPending(command);
    setView({data,notice:saved?(saved.alreadyCheckedIn?'Already checked in.':'Check-in recorded.'):''});
   }
   scheduleRecheck();
  }catch(e){
   if(!signal.aborted)deny(e?.status);
  }finally{
   timers?.clearTimeout(timeout);
   if(flight.current===request)flight.current=null;
  }
 }
 useEffect(()=>{
  departed.current=false;
  function visibility(){
   if(departed.current)return;
   // Keep only the assignment and an uncertain command. Neither contains attendee names.
   if(page?.visibilityState==='hidden')clear({hidden:true},true);
   else load(active.current);
  }
  page?.addEventListener('visibilitychange',visibility);
  visibility();
  return ()=>{
   page?.removeEventListener('visibilitychange',visibility);
   departed.current=true;active.current=null;stopRead();
   scan.current?.controller?.abort();scan.current=null;
  };
 },[client,current]);
 useEffect(()=>{const free=hold.claim();if(free&&!view.loading&&!view.quiet)(feedback.current||heading.current)?.focus();},[view]);
 function leave(callback){
  departed.current=true;active.current=null;clear({loading:true});callback();
 }
 function close(command){
  setPending(command||null);setSelected(null);
 }
 return <main className="fr-workspace ev-workspace eh-workspace">
  <header className="ev-line">
   <div><span className="prod-eyebrow">Wimblo · {memberships.find(m=>m.membershipId===current)?.tenantName||'Assigned events'}</span><h1>Event check-in</h1></div>
   <div className="ev-actions">
    {memberships.length>1?<label>Organization<select value={current} onChange={e=>leave(()=>onSwitchTenant(e.target.value))}>
     {memberships.map(m=><option key={m.membershipId} value={m.membershipId}>{m.tenantName||m.tenantId}</option>)}
    </select></label>:null}
    {onMembership&&!view.data&&!view.recover?<button type="button" className="prod-secondary" onClick={()=>leave(onMembership)}>My memberships</button>:null}
    {onVolunteer&&!view.data&&!view.recover?<button type="button" className="prod-secondary" onClick={()=>leave(onVolunteer)}>My volunteer shifts</button>:null}
    {onSecurity?<button type="button" className="prod-secondary" onClick={()=>leave(onSecurity)}>Account security</button>:null}
    <button type="button" className="prod-secondary" onClick={()=>leave(onSignOut)}>Sign out</button>
   </div>
  </header>
  {view.loading?<p role="status">Loading check-in access…</p>:null}
  {view.error?<p ref={feedback} role="alert" className="prod-inline-error" tabIndex={-1}>{view.error}</p>:null}
  {view.recover?<div className="ev-actions">
   <button type="button" className="prod-secondary" onClick={()=>load(active.current)}>Recheck access</button>
  </div>:view.events||view.error?<div className="ev-actions">
   <button type="button" className="prod-secondary" onClick={()=>load()}>Refresh events</button>
  </div>:null}
  {view.events?.length===0?<div className="ev-empty"><h2 tabIndex={-1} ref={heading}>No assigned events</h2><p>Refresh after an organizer assigns you to an open event.</p></div>:null}
  {view.events?.length?<section className="ev-panel" aria-label="Assigned events">
   <h2 tabIndex={-1} ref={heading}>Assigned events</h2>
   <ul className="ev-list">{view.events.map(event=><li key={event.eventId} className="ev-line">
    <div className="ev-info"><strong>{event.name}</strong><Schedule event={event}/></div>
    <button type="button" aria-label={'Open '+event.name} onClick={()=>load(event)}>Open event</button>
   </li>)}</ul>
  </section>:null}
  {pending?<Resume onResume={()=>setSelected(pending.registrationId)}/>:view.data?<>{view.notice?<p role="status" ref={feedback} tabIndex={-1} className="ev-notice">{view.notice}</p>:null}
   <HelperRoster data={view.data} heading={heading} back={()=>load()} refresh={()=>load(view.data.event)} select={person=>setSelected(person.registrationId)}/>
  </>:null}
  {attendee?<HelperDialog attendee={attendee} scan={scan} recovery={pending} client={client} event={view.data.event} onDone={saved=>load(view.data.event,saved)} onClose={close} onDenied={deny}/>:null}
 </main>;
}

export function HelperWorkspace({client,session,memberships=[],onSwitchTenant,onSignOut,onSecurity,onVolunteer,onMembership}){
 const membership=session?.membership;
 if(client.synthetic||membership?.role!=='helper'||membership.status!=='active')return <main><h1>Event check-in</h1><p role="alert">Check-in unavailable.</p></main>;
 return <HelperSession key={membership.membershipId} {...{client,session,memberships,onSwitchTenant,onSignOut,onSecurity,onVolunteer,onMembership}}/>;
}
