import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import FundraisingDialog from './FundraisingDialog.jsx';
import {createFollowUpApi,followUpCommand,followUpStatuses} from './EventFollowUpApi.js';
import {timeField,toLocal,utcWall,zoneOf,zonedTime} from './workspaceTime.js';
import {notSent} from '../../shared/signInAgain.js';

export function FollowUpDialog({client,event,person,members,recovery,timeZone,onClose,onSaved,onRefused}){
 const [zone]=useState(()=>zoneOf(timeZone));
 const [draft,setDraft]=useState(()=>recovery?{title:recovery.body.title,ownerIdentityId:recovery.body.ownerIdentityId,dueAt:toLocal(recovery.body.dueAt,zone)}:
  {title:'',ownerIdentityId:'',dueAt:''});
 const [pending,setPending]=useState(recovery||null),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const flight=useRef(null),feedback=useRef(null);
 useEffect(()=>()=>flight.current?.controller.abort(),[client,event.eventId,person.registrationId]);
 useEffect(()=>{if(error)feedback.current?.focus();},[error]);
 function edit(e){
  const {name,value}=e.target;
  setDraft(old=>({...old,[name]:value}));setError('');
 }
 function close(){
  const command=flight.current?.command||pending;
  flight.current?.controller.abort();onClose(command);
 }
 async function submit(e){
  e.preventDefault();
  if(flight.current)return;
  let command;
  try{command=pending||followUpCommand(event,person,members,{...draft,dueAt:utcWall(draft.dueAt,zone)});}
  catch(err){setError(err.message);return;}
  const controller=new AbortController(),{signal}=controller;
  flight.current={controller,command};setBusy(true);setError('');
  let result;
  try{
   result=await createFollowUpApi(client).save(command,signal);
  }catch(err){
   if(signal.aborted)return;
   if([401,403,404,409].includes(err?.status)){onRefused(err.status);return;}
   if(err?.status===400){
    setPending(null);setError('Check the title, assignee and due date before submitting again.');
   }else{
    const held=notSent(err,pending);if(!held)setPending(command);setError(held||'Save unconfirmed. Retry this same request to check whether the task was created.');
   }
  }finally{
   if(!signal.aborted){flight.current=null;setBusy(false);}
  }
  if(result&&!signal.aborted)onSaved(result);
 }
 const chosen=members.find(m=>m.identityId===draft.ownerIdentityId);
 const due=timeField('ev-follow-up-due-note',draft.dueAt,zone);
 return <FundraisingDialog title="Create follow-up" idPrefix="ev-follow-up-dialog" onClose={close}>
  <form className="ev-form" aria-label="Create follow-up" onSubmit={submit}>
   <div className="ev-info">
    <strong>{person.displayName}</strong><span>{event.name}</span>
    {person.recordedName?<div>Recorded under {person.recordedName}</div>:null}
    <small>Registration ID <code>{person.registrationId}</code></small>
   </div>
   <p>This creates one internal task on the attendee’s record. No message or reminder will be sent.</p>
   <fieldset disabled={Boolean(busy||pending)}>
    <label>Task title<input name="title" data-autofocus="" required maxLength={200} value={draft.title} onChange={edit}/></label>
    <label>Assign to<select required name="ownerIdentityId" value={draft.ownerIdentityId} onChange={edit}>
     <option value="">Choose a team member</option>
     {members.map(m=><option value={m.identityId} key={m.identityId}>{m.displayName} · {m.role} · {m.identityId}</option>)}
    </select></label>
    {chosen?<small>{chosen.displayName} · Member ID <code>{chosen.identityId}</code></small>:null}
    <label>Due ({zone})<input required name="dueAt" type="datetime-local" min="0001-01-01T00:00" max="9999-12-31T23:59" value={draft.dueAt} onChange={edit} {...due.input}/></label>
    {due.note}
   </fieldset>
   {busy?<p role="status">Saving task…</p>:null}
   {error?<p role="alert" className="prod-inline-error" ref={feedback} tabIndex={-1}>{error}</p>:null}
   <div className="fr-actions">
    <button type="submit" disabled={busy}>{pending?'Retry save':'Create task'}</button>
    <button type="button" className="prod-secondary" onClick={close}>{busy||pending?'Keep for retry':'Cancel'}</button>
   </div>
  </form>
 </FundraisingDialog>;
}

function TaskSummary({task,owner,locale,timeZone}){
 return <div className="ev-info">
  <div className="ev-title"><strong>{task.title}</strong><span className="ev-badge">{followUpStatuses[task.status]}</span></div>
  <span>{task.dueAt?<>Due <time dateTime={task.dueAt}>{zonedTime(task.dueAt,timeZone,locale)}</time></>:'No due date'}</span>
  {owner?<span>Assigned to {owner.displayName}</span>:null}
  <small>Member ID <code>{task.ownerIdentityId}</code></small>
  <small>Task ID <code>{task.taskId}</code></small>
 </div>;
}

function accessMessage(status){
 if(status===401||status===403)return 'Sign out and sign in again, then reopen the event to check your access.';
 if(status===404||status===409)return 'The event, registration or assignment may have changed. Refresh follow-ups to check for an existing task or a change in eligibility.';
 return 'Could not verify follow-ups. Refresh the event to check the latest registrations and tasks.';
}

export function EventFollowUps({client,event,rows,access,locale,timeZone}){
 const [view,setView]=useState({loading:true}),[dialog,setDialog]=useState(null),[pending,setPending]=useState(null);
 const [query,setQuery]=useState('');
 const flight=useRef(null),feedback=useRef(null);
 const hold=useLoadFocus();
 const enabled=access.write&&!client?.synthetic&&rows.length>0;
 async function load(saved=null){
  flight.current?.abort();hold.start(!saved||saved===view.saved);
  const controller=new AbortController(),{signal}=controller;
  flight.current=controller;setDialog(null);setPending(null);setView({loading:true,saved});
  try{
   const api=createFollowUpApi(client);
   const [{tasks,ineligible},members]=await Promise.all([api.list(event,rows,signal),api.members(signal)]);
   if(signal.aborted)return;
   hold.settle();
   if(saved&&tasks.get(saved.registrationId)?.taskId!==saved.taskId)throw new Error('Unverified task');
   if(saved)setQuery('');
   setView({tasks,ineligible,members,notice:saved?'Follow-up saved.':''});
  }catch(err){
   if(signal.aborted)return;
   hold.settle();setView({saved,error:(saved?'Task accepted. ':'')+accessMessage(err?.status)});
  }finally{if(flight.current===controller)flight.current=null;}
 }
 useEffect(()=>{
  if(enabled)load();
  return ()=>flight.current?.abort();
 },[client,event.eventId,enabled]);
 useEffect(()=>{if(hold.claim())feedback.current?.focus();},[view,pending]);
 if(!enabled)return null;
 function close(command){
  setPending(command?{person:dialog.person,recovery:command}:null);setDialog(null);
 }
 function refuse(status){
  setPending(null);setDialog(null);setView({error:accessMessage(status)});
 }
 const needle=query.trim().toLowerCase();
 const filtered=rows.filter(person=>!needle||person.displayName.toLowerCase().includes(needle)||person.recordedName?.toLowerCase().includes(needle)||person.registrationId.includes(needle));
 const owners=new Map(view.members?.map(m=>[m.identityId,m]));
 return <section className="ev-panel ev-stack" aria-label="Attendee follow-ups">
  <div className="ev-line"><h3>Attendee follow-ups</h3>
   <button type="button" className="prod-secondary" disabled={Boolean(pending)} onClick={()=>load(view.saved)}>Refresh follow-ups</button>
  </div>
  <p>Each checked-in attendee can have one internal task per registration. Manage saved tasks from the attendee’s record.</p>
  {view.loading?<p role="status">Loading follow-ups…</p>:null}
  {view.error?<p role="alert" className="prod-inline-error" ref={feedback} tabIndex={-1}>{view.error}</p>:null}
  {view.notice&&!pending?<p role="status" className="ev-notice" ref={feedback} tabIndex={-1}>{view.notice}</p>:null}
  {pending?<div role="alert" className="fr-note ev-info" ref={feedback} tabIndex={-1}>
   Save unconfirmed. Resume this request before leaving the event.
   <button type="button" onClick={()=>setDialog(pending)}>Resume save</button>
  </div>:view.tasks?<div>
   {!view.members.length?<p role="status">No active team members are available for assignment.</p>:null}
   {rows.length>10?<label>Find a checked-in attendee<input type="search" value={query} onChange={e=>setQuery(e.target.value)} placeholder="Name or registration ID"/></label>:null}
   {!filtered.length?<p role="status">No matching attendees.</p>:null}
   <ul className="ev-list">{filtered.map(person=>{
    const key=person.registrationId,task=view.tasks.get(key);
    return <li key={key} className="ev-line">
     <div className="ev-info" id={'ev-follow-'+key}>
      <strong>{person.displayName}</strong><small>Registration ID <code>{key}</code></small>
      {person.recordedName?<div>Recorded under {person.recordedName}</div>:null}
     </div>
     {task?<TaskSummary task={task} owner={owners.get(task.ownerIdentityId)} {...{locale,timeZone}}/>:view.ineligible.has(key)?
      <span>Follow-up unavailable. This attendee is not eligible for a new task.</span>:view.members.length?
      <button type="button" className="prod-secondary" aria-describedby={'ev-follow-'+key} onClick={()=>setDialog({person})}>Create follow-up</button>:null}
    </li>;
   })}</ul>
  </div>:null}
  {dialog?<FollowUpDialog {...dialog} {...{client,event,timeZone}} members={view.members} onClose={close} onSaved={load} onRefused={refuse}/>:null}
 </section>;
}
