import React,{useEffect,useRef,useState} from 'react';
import {timeField,toLocal,utcWall,zoneOf,zonedStamp} from './workspaceTime.js';
import FundraisingDialog from './FundraisingDialog.jsx';
import {createServiceApi,serviceCommand,actionTitle} from './ServiceApi.js';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import {notSent} from '../../shared/signInAgain.js';

const confirm=item=>({newQueue:'Save queue',editQueue:'Save queue',retireQueue:'Confirm retirement',reopenQueue:'Confirm reopening',
 create:`Create ${item}`,assign:'Confirm assignment',move:'Confirm move',wait:'Confirm waiting',resume:'Confirm resume',
 close:'Confirm closure',reopen:'Confirm reopening',
 deadline:'Save deadline',removeDeadline:'Confirm removal',escalate:'Confirm escalation','resolve-escalation':'Confirm resolution'});
const instructions=(item,items)=>({
 retireQueue:`Stop accepting new ${items} and moves into this queue. Existing ${items} keep their history and can still be managed.`,
 reopenQueue:`Allow new ${items} and moves into this queue again.`,
 wait:`Mark the ${item} as waiting. This keeps its current owner and queue.`,
 resume:`Return the ${item} to open work. This keeps its current owner and queue.`,
 close:'Retain the deadline in history and clear any escalation. No message will be sent.',
 reopen:`Reopen this ${item} in the same queue without an escalation. A new deadline is set only if the queue has a response target.`,
 deadline:`Waiting does not pause a deadline. A past time marks the ${item} overdue.`,
 removeDeadline:`Remove this deadline. The earlier time remains in ${item} history.`,
 escalate:`Flag this ${item} for attention. Its owner, queue and deadline stay unchanged.`,
 'resolve-escalation':`Clear this escalation while keeping the ${item} in its current status.`
});

export function ContactPicker({client,party,onChange,onRefused,disabled}){
 const {terms}=useWording();
 const [query,setQuery]=useState(''),[offset,setOffset]=useState(0),[view,setView]=useState(null);
 const input=useRef(null);
 const search=query.trim();
 useEffect(()=>{
  if(!search||party||disabled)return;
  const controller=new AbortController(),{signal}=controller;
  const timer=setTimeout(async()=>{
   try{
    const data=await createServiceApi(client).search(search,offset,signal);
    if(!signal.aborted)setView(data);
   }catch(err){
    if(signal.aborted)return;
    if([401,403].includes(err?.status))onRefused(err.status,err);
    else setView({error:true});
   }
  },220);
  return ()=>{clearTimeout(timer);controller.abort();};
 },[client,search,offset,party,disabled]);
 function reset(next=''){setQuery(next);setOffset(0);setView(null);}
 function page(value){setView(null);setOffset(value);input.current?.focus();}
 if(party)return <div className="svc-identity">
  <strong>{party.displayName}</strong><small>CRM record ID <code>{party.partyId}</code></small>
  <div><button type="button" className="prod-secondary" disabled={disabled} onClick={()=>{reset();onChange(null);}}>Change contact</button></div>
 </div>;
 return <div className="svc-identity">
  <label>Find a contact<input ref={input} type="search" maxLength={100} autoComplete="off" disabled={disabled} value={query}
   placeholder={`${terms.person.singular} or ${lower(terms.organization.singular)}`} onChange={e=>{if(e.target.value.trim()!==search)reset(e.target.value);else setQuery(e.target.value);}}/></label>
  <small role="status">{!search?'Enter at least one character of a CRM name.':!view?'Searching…':view.error?'Search unavailable. Edit your search to try again.':
   view.rows.length?'Choose the matching record by name and ID.':'No active records on this page.'}</small>
  {view?.rows?.length?<ul className="svc-list svc-options" aria-label="Matching contacts">
   {view.rows.map(match=><li key={match.partyId}>
    <button type="button" disabled={disabled} className="prod-secondary" onClick={()=>{reset();onChange(match);}}>
     <strong>{match.displayName}</strong><small>{terms[match.partyType]?lower(terms[match.partyType].singular):match.partyType} · <code>{match.partyId}</code></small>
    </button>
   </li>)}
  </ul>:null}
  {offset||view?.next?<div className="fr-actions">
   {offset?<button type="button" className="prod-secondary" disabled={disabled} onClick={()=>page(offset-8)}>Previous matches</button>:null}
   {view?.next?<button type="button" className="prod-secondary" disabled={disabled} onClick={()=>page(offset+8)}>Next matches</button>:null}
  </div>:null}
 </div>;
}

export function ServiceDialog({client,access,action,row,recovery,onClose,onRefused,onSaved}){
 const create=action==='create',route=create||action==='move',assign=action==='assign',queueAction=action.endsWith('Queue');
 const {terms}=useWording();
 const item=lower(terms.case.singular),help=instructions(item,lower(terms.case.plural))[action];
 const [zone]=useState(()=>zoneOf(access.timeZone));
 const [fields,setFields]=useState({name:row?.name||'',description:row?.description||'',targetHours:String(row?.targetHours??''),reason:'',subject:'',party:null,queue:null,dueAt:toLocal(row?.dueAt,zone)});
 const [pending,setPending]=useState(recovery),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const [options,setOptions]=useState({loading:route||assign});
 const flight=useRef(null),read=useRef(null),feedback=useRef(null);
 const blocked=Boolean(busy||pending);
 async function load(page=1){
  read.current?.abort();setError('');setOptions({loading:true});setFields(old=>({...old,queue:null,owner:undefined}));
  const controller=new AbortController(),{signal}=controller;
  read.current=controller;
  try{
   const api=createServiceApi(client);
   if(assign){
    const members=await api.members(signal);
    if(!signal.aborted)setOptions({members:members.filter(m=>m.identityId!==row.ownerIdentityId)});
   }else{
    const data=await api.queues(page,signal);
    if(!signal.aborted)setOptions({...data,queues:data.queues.filter(q=>q.active&&q.queueId!==row?.queueId)});
   }
  }catch(err){
   if(signal.aborted)return;
   if([401,403,404].includes(err?.status)){onRefused(err.status,err);return;}
   setOptions({failed:true,page});setError('The current choices could not be verified.');
  }
 }
 useEffect(()=>{
  if(!recovery&&(route||assign))load();
  return ()=>{flight.current?.controller.abort();read.current?.abort();};
 },[client]);
 useEffect(()=>{if(error)feedback.current?.focus();},[error]);
 function update(name,value){setFields(old=>({...old,[name]:value}));setError('');}
 function bind(name){return {name,required:true,disabled:blocked,value:fields[name],onChange:e=>update(name,e.target.value)};}
 function close(){
  const command=flight.current?.command||pending;
  flight.current?.controller.abort();read.current?.abort();onClose(command);
 }
 async function submit(e){
  e.preventDefault();if(flight.current)return;
  let command;
  try{command=pending||serviceCommand(access,action,row,action==='deadline'?{...fields,dueAt:utcWall(fields.dueAt,zone,row.dueAt)}:fields,terms);}
  catch(err){setError(err.message);return;}
  const controller=new AbortController(),{signal}=controller;
  flight.current={command,controller};setBusy(true);setError('');
  let result;
  try{
   result=await createServiceApi(client).save(command,signal);
  }catch(err){
   if(signal.aborted)return;
   // Refused for a merged record: the sentence says what to do, and the form keeps what was typed.
   if(err?.code==='PARTY_MERGED'){setPending(null);setError(err.message);}
   else if([401,403,404,409].includes(err?.status)){onRefused(err.status,err);return;}
   else if(err?.status===400&&!pending)setError('Check the fields before saving again.');
   else if(err?.status===400){onRefused(400);return;}
   else{const held=notSent(err,pending);if(!held)setPending(command);setError(held||'Save unconfirmed. Retry this exact request to verify the result.');}
  }finally{if(!signal.aborted){flight.current=null;setBusy(false);}}
  if(result&&!signal.aborted)onSaved({command,result});
 }
 const due=timeField('svc-deadline-note',fields.dueAt,zone,{original:row?.dueAt});
 const destructive=action==='retireQueue'||action==='close'||action==='removeDeadline';
 const values=pending?.body||fields;
 const label=create?'Queue':'Destination queue';
 return <FundraisingDialog title={actionTitle(action,row,terms)} idPrefix="svc-change" onClose={close}>
  <form aria-label={actionTitle(action,row,terms)} className="svc-form" onSubmit={submit}>
   {row?<div className="svc-identity">
    <strong>{row.subject||row.name}</strong>
    {row.partyId?<><span>{row.partyName} · {row.queueName}</span>
     {row.recordedName?<div>Recorded under {row.recordedName}</div>:null}
     <small>CRM record ID <code>{row.partyId}</code></small>
     {assign&&row.ownerIdentityId?<small>Current owner ID <code>{row.ownerIdentityId}</code></small>:null}</>:null}
    <small>{row.caseId?terms.case.singular:'Queue'} ID <code>{row.caseId||row.queueId}</code> · Version {row.version}</small>
   </div>:null}
   {row?.dueAt?<span>Recorded deadline <time dateTime={row.dueAt}>{zonedStamp(row.dueAt,zone)}</time></span>:null}
   {help?<p>{help}</p>:null}
   {pending?<div className="svc-identity">
    {pending.party?<><strong>{pending.party.displayName}</strong><small>CRM record ID <code>{pending.party.partyId}</code></small></>:null}
    {pending.queue?<span>{pending.queue.name} · Queue version {pending.queue.version} · <code>{pending.queue.queueId}</code></span>:null}
    {assign?<span>{pending.owner?pending.owner.displayName+' · '+pending.owner.identityId:'Remove assignment'}</span>:null}
    {values.name?<><strong>{values.name}</strong><p>{values.description}</p>{values.targetHours?<span>Response target · {values.targetHours} hours</span>:null}</>:null}
    {values.dueAt?<strong>New deadline · {zonedStamp(values.dueAt,zone)}</strong>:null}
    {values.subject?<strong>{values.subject}</strong>:null}
    {values.reason?<p>{values.reason}</p>:null}
   </div>:<>
    {action==='newQueue'||action==='editQueue'?<>
     <label>Queue name<input data-autofocus="" maxLength={120} aria-describedby="svc-queue-name-hint" {...bind('name')}/></label>
    <small id="svc-queue-name-hint">{`Queue names appear in reports. Do not use ${terms.person.singular==='Person'?"a person's name":`any ${lower(terms.person.singular)}'s name`} or private details.`}</small>
     <label>Description<input maxLength={500} {...bind('description')} required={false}/></label>
     <label>Response target in hours (optional)<input inputMode="numeric" maxLength={4} aria-describedby="svc-queue-target-hint" {...bind('targetHours')} required={false}/></label>
     <small id="svc-queue-target-hint">{`1 to 8760 hours. New and reopened ${lower(terms.case.plural)} are due this long after. Existing deadlines do not change.`}</small>
    </>:null}
    {action==='deadline'?<>
     <label>Deadline ({zone})<input data-autofocus="" type="datetime-local" step="0.001"
      min="0001-01-01T00:00" max="9999-12-31T23:59:59.999" {...bind('dueAt')} {...due.input}/></label>
     {due.note}
    </>:null}
    {create?<label>Subject<input data-autofocus="" maxLength={160} {...bind('subject')}/></label>:null}
    {options.loading?<p role="status">Checking current choices…</p>:null}
    {options.failed?<button type="button" onClick={()=>load(options.page)}>Reload choices</button>:null}
    {route?<>
     <label>{label}<select name="queueId" required aria-label={label} disabled={blocked||!options.queues} value={fields.queue?.queueId||''}
      onChange={e=>update('queue',options.queues.find(q=>q.queueId===e.target.value))}>
      <option value="">Choose a queue</option>
      {options.queues?.map(q=><option value={q.queueId} key={q.queueId}>{q.name} · v{q.version}</option>)}
     </select></label>
     {options.queues?<small>Page {options.page} · {options.queues.length?'Active destinations only.':'No available queues on this page.'}</small>:null}
     {options.page>1||options.hasMore?<div className="fr-actions">
      {options.page>1?<button type="button" disabled={busy} className="prod-secondary" onClick={()=>load(options.page-1)}>Previous queues</button>:null}
      {options.hasMore?<button type="button" disabled={busy} className="prod-secondary" onClick={()=>load(options.page+1)}>Next queues</button>:null}
     </div>:null}
     {fields.queue?<small>Queue ID <code>{fields.queue.queueId}</code></small>:null}
    </>:null}
    {create?<ContactPicker client={client} party={fields.party} onChange={value=>update('party',value)} disabled={blocked} onRefused={onRefused}/>:null}
    {assign?<><label>Owner<select name="ownerIdentityId" aria-label="Owner" required disabled={blocked||!options.members}
      value={fields.owner===null?'unassigned':fields.owner?.identityId||''}
      onChange={e=>update('owner',e.target.value==='unassigned'?null:options.members.find(m=>m.identityId===e.target.value))}>
      <option value="">Choose an owner</option>
      {row.ownerIdentityId?<option value="unassigned">Remove assignment</option>:null}
      {options.members?.map(m=><option value={m.identityId} key={m.identityId}>{m.displayName} · {m.role} · {m.identityId}</option>)}
     </select></label>
     {fields.owner?<small>Owner ID <code>{fields.owner.identityId}</code></small>:null}
     {options.members?.length===0&&!row.ownerIdentityId?<p>No active staff are available for assignment.</p>:null}
    </>:null}
    {!queueAction?<><label>Reason<input minLength={3} maxLength={500} {...bind('reason')}/></label>
     <small>Use 3 to 500 characters. This internal note stays in {item} history.</small></>:null}
   </>}
   {busy?<p role="status">Saving…</p>:null}
   {error?<div role="alert" className="prod-inline-error" tabIndex={-1} ref={feedback}>{error}</div>:null}
   <div className="fr-actions">
    <button type="submit" className={destructive?'prod-danger':''} disabled={busy||(!pending&&(options.loading||options.failed))}>{pending?'Retry save':confirm(item)[action]}</button>
    <button type="button" className="prod-secondary" onClick={close}>{pending||busy?'Keep for retry':'Go back'}</button>
   </div>
  </form>
 </FundraisingDialog>;
}
