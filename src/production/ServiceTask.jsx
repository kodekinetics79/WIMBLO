import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import FundraisingDialog from './FundraisingDialog.jsx';
import {accessFor,createServiceApi} from './ServiceApi.js';
import {timeField,utcWall,zoneOf,zonedStamp} from './workspaceTime.js';
import {createServiceTaskApi,taskCommand,taskStates,canCreateTask} from './ServiceTaskApi.js';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import {notSent} from '../../shared/signInAgain.js';

const empty={title:'',ownerIdentityId:'',dueAt:''};
const conflict=err=>[401,403,404,409].includes(err?.status);
function LinkedTask({task,members,zone}){
 const {terms}=useWording();
 const owner=members.find(m=>m.identityId===task.ownerIdentityId);
 return <div className="svc-stack">
  <div className="svc-line">
   <strong>{task.title}</strong>
   <div className="svc-labels"><span>{taskStates[task.status]}</span></div>
  </div>
  <div className="svc-identity">
   {task.dueAt?<span>Due <time dateTime={task.dueAt}>{zonedStamp(task.dueAt,zone)}</time></span>:<span>No due date</span>}
   <span>{owner?.displayName||'Owner unavailable'}</span>
   <small>Owner ID <code>{task.ownerIdentityId}</code></small>
   <small>Task ID <code>{task.taskId}</code></small>
  </div>
  <p>Manage this task in Core. Refresh the follow-up to see later changes. Closing the {lower(terms.case.singular)} leaves the task unchanged.</p>
 </div>;
}

export function ServiceTask({client,access,row,onRecovery,onRefused}){
 const {terms}=useWording(),item=lower(terms.case.singular);
 const [view,setView]=useState({loading:true}),[fields,setFields]=useState(empty),[dialog,setDialog]=useState(false);
 const [pending,setPending]=useState(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const [zone]=useState(()=>zoneOf(access.timeZone));
 const read=useRef(null),write=useRef(null),focus=useRef(null),alert=useRef(null);
 const hold=useLoadFocus();
 const allowed=accessFor(access).read&&!client.synthetic;
 async function load(saved=null,manual=true){
  read.current?.abort();hold.start(!saved||saved===view.saved);const controller=new AbortController(),{signal}=controller;
  read.current=controller;setView({loading:true});
  try{
   const [task,roster]=await Promise.all([
    createServiceTaskApi(client).read(row,signal,saved),
    createServiceApi(client).members(signal)
   ]);
   if(signal.aborted)return;
   hold.settle();setView({task,roster,manual,notice:saved?'Core task linked.':''});
  }catch(err){
   if(signal.aborted)return;
   if(conflict(err)){onRefused(err.status,err);return;}
   hold.settle();setView({error:(saved?'Task accepted. ':'')+'Could not verify the Core task. Refresh the follow-up to check its current status.',saved,manual});
  }
 }
 useEffect(()=>{
  if(allowed)load(null,false);
  return ()=>{read.current?.abort();write.current?.controller.abort();};
 },[client,row.caseId,row.version,allowed]);
 useEffect(()=>{const free=hold.claim();if(free&&!dialog&&(view.manual||pending))focus.current?.focus();},[pending,dialog,view]);
 useEffect(()=>{if(error)alert.current?.focus();},[error]);
 if(!allowed)return null;
 const roster=view.roster||[];
 function close(){
  const command=write.current?.command||pending;
  write.current?.controller.abort();write.current=null;
  setPending(command||null);setBusy(false);setDialog(false);setError('');
  onRecovery(Boolean(command));
 }
 function bind(name){
  return {name,value:fields[name],required:true,disabled:Boolean(pending||busy),
   onChange:e=>{setFields({...fields,[name]:e.target.value});setError('');}};
 }
 async function submit(e){
  e.preventDefault();if(write.current||view.task!==null||!canCreateTask(access,row))return;
  let command;
  try{command=pending||taskCommand(access,row,roster,{...fields,dueAt:utcWall(fields.dueAt,zone)},terms);}
  catch(err){setError(err.message);return;}
  const controller=new AbortController(),{signal}=controller;
  write.current={command,controller};setBusy(true);setError('');onRecovery(true);
  let result;
  try{result=await createServiceTaskApi(client).save(command,signal);}
  catch(err){
   if(signal.aborted)return;
   if(conflict(err)){
    setDialog(false);setPending(null);onRecovery(false);onRefused(err.status,err);return;
   }
   if(err?.status===400){
    setPending(null);setError('Check the title, owner and due date before trying again.');onRecovery(false);
   }else{
    const held=notSent(err,pending);if(!held)setPending(command);else if(!pending)onRecovery(false);
    setError(held||'Save unconfirmed. Retry the original request to verify the link without creating a duplicate task.');
   }
  }finally{if(!signal.aborted){write.current=null;setBusy(false);}}
  if(!result||signal.aborted)return;
  setDialog(false);setPending(null);setFields(empty);onRecovery(false);return load(result);
 }
 const eligible=canCreateTask(access,row);
 const due=timeField('svc-task-due-note',fields.dueAt,zone);
 const selected=roster.find(m=>m.identityId===fields.ownerIdentityId);
 return <section className="svc-panel svc-stack" aria-label="Core follow-up">
  <div className="svc-line">
   <h3 ref={view.error||view.notice||pending?null:focus} tabIndex={-1}>Core follow-up</h3>
   {!pending&&!view.loading?<button type="button" className="prod-secondary" disabled={dialog} onClick={()=>load(view.saved)}>Refresh follow-up</button>:null}
  </div>
  {view.loading?<p role="status">Checking the linked task…</p>:null}
  {view.error?<p role="alert" className="prod-inline-error" tabIndex={-1} ref={focus}>{view.error}</p>:null}
  {view.notice?<p role="status" className="fr-saved" tabIndex={-1} ref={focus}>{view.notice}</p>:null}
  {pending&&!dialog?<div className="fr-note svc-stack" role="alert" tabIndex={-1} ref={focus}>
   Save unconfirmed. Resume this request before leaving Service.
   <div><button type="button" onClick={()=>setDialog(true)}>Resume save</button></div>
  </div>:null}
  {view.task?<LinkedTask task={view.task} members={roster} zone={zone}/>:null}
  {view.task===null&&!pending?<>
   <p>No task linked. Each {item} can have one Core follow-up.</p>
   {eligible&&roster.length?<div><button type="button" onClick={()=>{setFields(empty);setError('');setDialog(true);}}>Create follow-up</button></div>:
    row.status==='closed'?<small>Reopen this {item} before creating a follow-up.</small>:
    !row.partyActive?<small>This CRM contact is unavailable for a new task.</small>:
    eligible?<small>Refresh the {item} to check for active team members.</small>:null}
  </>:null}
  {dialog?<FundraisingDialog title="Create follow-up" idPrefix="svc-follow" onClose={close}>
   <form className="svc-form" aria-label="Create follow-up" onSubmit={submit}>
    <p id="svc-visibility" className="fr-note">Core viewers can see this task. Use a short, shareable title and keep private {item} details out of it.</p>
    <p>This task has its own owner and due date. It does not change the {item} or its deadline.</p>
    <label>Task title<input data-autofocus="" maxLength={120} autoComplete="off" aria-describedby="svc-visibility" {...bind('title')}/></label>
    <label>Assign to<select aria-label="Assign to" {...bind('ownerIdentityId')}>
     <option value="">Choose a team member</option>
     {roster.map(member=><option key={member.identityId} value={member.identityId}>{member.displayName} · {member.role} · {member.identityId}</option>)}
    </select></label>
    {selected?<small>Owner ID <code>{selected.identityId}</code></small>:null}
    <label>Due ({zone})<input type="datetime-local" step="0.001" min="0001-01-01T00:00" max="9999-12-31T23:59:59.999" {...bind('dueAt')} {...due.input}/></label>
    {due.note}
    {busy?<p role="status">Creating the task…</p>:null}
    {error?<div className="prod-inline-error" role="alert" tabIndex={-1} ref={alert}>{error}</div>:null}
    <div className="fr-actions">
     <button type="submit" disabled={busy}>{pending?'Retry save':'Confirm creation'}</button>
     <button type="button" className="prod-secondary" onClick={close}>{busy||pending?'Keep for retry':'Go back'}</button>
    </div>
   </form>
  </FundraisingDialog>:null}
 </section>;
}
