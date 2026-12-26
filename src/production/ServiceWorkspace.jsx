import React,{useEffect,useRef,useState} from 'react';
import {accessFor,caseActions,createServiceApi,states,titles,actionTitle,verifySaved} from './ServiceApi.js';
import {ServiceDialog} from './ServiceDialog.jsx';
import {ServiceOverview} from './ServiceOverview.jsx';
import {zonedStamp} from './workspaceTime.js';
import {ServiceTask} from './ServiceTask.jsx';
import './Service.css';
import './WorkspaceSystem.css';

const events={create:'Created',assign:'Assignment changed',move:'Moved',wait:'Marked waiting',resume:'Resumed',close:'Closed',reopen:'Reopened',deadline:'Deadline changed',
 escalate:'Escalated','resolve-escalation':'Escalation resolved'};
const format=new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeStyle:'short',timeZone:'UTC'});
const empty={q:'',queueId:'',status:'',owner:'',attention:''};
function Owner({row,members}){
 if(!row.ownerIdentityId)return <span>Unassigned</span>;
 const person=members?.find(m=>m.identityId===row.ownerIdentityId);
 return <div className="svc-identity">
  <span>{row.ownerActive===false?'Owner unavailable':person?.displayName||'Assigned'}</span>
  <small>Owner ID <code>{row.ownerIdentityId}</code></small>
 </div>;
}
function Summary({row,members,timeZone}){
 return <div className="svc-stack svc-summary">
  <div className="svc-line">
   <h3>{row.subject}</h3>
   <div className="svc-labels">
    <span className={row.status==='open'?'svc-eligible':row.status==='waiting'?'svc-block':''}>{states[row.status]}</span>
    {row.overdue?<span className="svc-block">Overdue</span>:null}
    {row.escalated?<span className="svc-escalated">Escalated</span>:null}
    <span>Version {row.version}</span>
   </div>
  </div>
  <div className="svc-identity">
   <strong>{row.partyName}</strong>
   <small>CRM record ID <code>{row.partyId}</code></small>
   <span>{row.queueName}</span>
   <small>Queue version {row.queueVersion} · <code>{row.queueId}</code></small>
   {!row.queueActive?<p>This queue is retired. The case can still be managed here or moved to an active queue when open.</p>:null}
   {!row.partyActive?<p>The CRM record is unavailable. A closed case cannot be reopened for this contact.</p>:null}
  </div>
  <div className="svc-identity">
   {row.dueAt?<span>{row.status==='closed'?'Deadline at closure':'Deadline'} · <time dateTime={row.dueAt}>{zonedStamp(row.dueAt,timeZone)}</time></span>:<span>No deadline</span>}
   {row.status==='waiting'?<small>Waiting does not pause deadlines.</small>:null}
  </div>
  <Owner row={row} members={members}/>
  <small>Case ID <code>{row.caseId}</code> · Updated <time dateTime={row.updatedAt}>{format.format(new Date(row.updatedAt))} UTC</time></small>
 </div>;
}
function failure(status){
 if(status===401||status===403)return 'Sign out and sign in again, then check your access to Service.';
 if(status===404)return 'The case, contact or queue is unavailable. Refresh the list.';
 if(status===409)return 'Case or queue changed. Reload and check the current records, owner and queue name before continuing.';
 return 'Could not verify service records. Reload and check the details.';
}

export function ServiceSession({client,access}){
 const rights=accessFor(access);
 const [taskLocked,setTaskLocked]=useState(false);
 const [view,setView]=useState({loading:true}),[filters,setFilters]=useState(empty),[selection,setSelection]=useState({});
 const [choices,setChoices]=useState(null),[pending,setPending]=useState(null),[dialog,setDialog]=useState(null);
 const flight=useRef(null),focus=useRef(null),origin=useRef(null);
 async function load(target={},saved=null){
  flight.current?.abort();setDialog(null);setPending(null);
  // After a save the closing dialog moves focus itself, so there is no starting point to compare.
  origin.current=saved?null:globalThis.document?.activeElement;
  const controller=new AbortController(),{signal}=controller;flight.current=controller;
  setView({target,loading:true});
  const {queues,caseId,page=1,version}=target;
  try{
   const api=createServiceApi(client);
   if(target.overview){
    setChoices(null);
    const overview=await api.overview(signal);if(signal.aborted)return;
    setView({target,overview});return;
   }
   if(queues){
    setChoices(null);
    const data=await api.queues(page,signal);if(signal.aborted)return;
    setView({target,queues:data,notice:saved?verifySaved(data,saved):''});return;
   }
   if(!caseId){
    const criteria=target.filters||empty;
    setSelection({filters:criteria,page});setFilters(criteria);
    const [list,members,destinations]=await Promise.all([api.list(criteria,page,signal),api.members(signal),api.allQueues(signal)]);
    if(signal.aborted)return;
    setChoices(destinations);setView({target,list,members});return;
   }
   const [detail,members]=await Promise.all([api.detail(caseId,page,signal),api.members(signal)]);
   if(signal.aborted)return;
   if(version&&version!==detail.case.version){
    setView({target:{caseId},error:'Case history changed. Reload the latest decisions before continuing.'});return;
   }
   setView({target,detail,members,notice:saved?verifySaved(detail,saved):''});
  }catch(err){
   if(signal.aborted)return;
   setChoices(null);setView({target,saved,error:(saved?'Save accepted. ':'')+failure(err?.status)});
  }
 }
 useEffect(()=>{load();return ()=>flight.current?.abort();},[client]);
 useEffect(()=>{
  // Keep keyboard focus in the task guide when a background read finishes.
  if(globalThis.document?.activeElement?.matches?.('#production-main:has(> .guided-tips),.guided-tips *'))return;
  if(view.loading||view.idle)return;
  // Do not pull focus from a Service control the person reached while this load was running.
  const started=origin.current,active=globalThis.document?.activeElement;origin.current=null;
  if(started&&active!==started&&active?.closest?.('.svc-workspace :is(button,a[href],input,select,textarea)'))return;
  focus.current?.focus();
 },[view,pending]);
 const {target={},list,queues,detail,members}=view;
 const row=detail?.case,isQueues=Boolean(target.queues),isOverview=Boolean(target.overview);
 function open(action,item=null){setDialog({action,row:item});}
 function close(command){setPending(command||null);setDialog(null);}
 function refuse(status){
  close();setChoices(null);setView({target:row?{caseId:row.caseId}:target,error:failure(status)});
 }
 function saved({command,result}){return load(command.isQueue?{queues:true}:{caseId:result.caseId},{command,result});}
 // A completed empty directory is usable. Until the first full read, edits must not abort queue discovery.
 const filtersReady=choices!==null;
 function filter(name){
  return {name,value:filters[name],disabled:!filtersReady,onChange:e=>{
   if(!filtersReady)return;
   flight.current?.abort();setFilters({...filters,[name]:e.target.value});setView({idle:true});
  }};
 }
 function search(e){e.preventDefault();if(!filtersReady)return;return load({filters:{...filters,q:filters.q.trim()},page:1,search:true});}
 function history(page){return load({caseId:row.caseId,version:row.version,page});}
 return <section className="fr-workspace svc-workspace" aria-label="Service">
  <header className="fr-header prod-page-head">
   <div><h1>Service</h1><p>Track internal cases, route work and review team decisions.</p></div>
   <div className="svc-labels"><span>Internal only</span>{!rights.write?<span>Read-only</span>:null}</div>
  </header>
  <nav className="fr-actions" aria-label="Service sections">
   <button type="button" className={isQueues||isOverview?'prod-secondary':''} aria-pressed={!isQueues&&!isOverview} disabled={Boolean(pending||taskLocked)} onClick={()=>load()}>Cases</button>
   <button type="button" className={isQueues?'':'prod-secondary'} aria-pressed={isQueues} disabled={Boolean(pending||taskLocked)} onClick={()=>load({queues:true})}>Queues</button>
   <button type="button" className={isOverview?'':'prod-secondary'} aria-pressed={isOverview} disabled={Boolean(pending||taskLocked)} onClick={()=>load({overview:true})}>Overview</button>
  </nav>
  {view.overview?<ServiceOverview data={view.overview} heading={focus} onRefresh={()=>load({overview:true})}
   onFilter={query=>load({filters:{...empty,...query},page:1})}/>:null}
  {pending?<div className="fr-note svc-stack" role="alert" ref={focus} tabIndex={-1}>
   Save unconfirmed. Resume the original request before leaving Service.
   <div><button type="button" onClick={()=>open(pending.dialogAction||pending.action,pending.row)}>Resume save</button></div>
  </div>:null}
  {view.loading?<p role="status">Loading service records…</p>:null}
  {view.error?<div className="prod-inline-error svc-stack" role="alert" ref={focus} tabIndex={-1}>
   {view.error}
   <div className="fr-actions">
    <button type="button" onClick={()=>load(target,view.saved)}>Reload</button>
    {target.caseId?<button type="button" className="prod-secondary" disabled={taskLocked} onClick={()=>load(selection)}>Back to cases</button>:null}
   </div>
  </div>:null}
  {view.notice&&!pending?<p className="fr-saved" ref={focus} tabIndex={-1} role="status">{view.notice}</p>:null}
  {queues&&!pending?<section className="svc-panel svc-stack" aria-label="Queues">
   <div className="svc-line">
    <h2 tabIndex={-1} ref={view.notice?null:focus}>Queues</h2>
    {rights.queues?<button type="button" onClick={()=>open('newQueue')}>New queue</button>:null}
   </div>
   <p>Active queues accept new cases. Retired queues retain earlier work and can be reopened.</p>
   <small>Page {queues.page} · Latest queue versions</small>
   {queues.queues.length?<ul className="svc-list" aria-label="Queues">
    {queues.queues.map(item=><li className="svc-stack" key={item.queueId}>
     <div className="svc-line">
      <h3 id={'svc-'+item.queueId}>{item.name}</h3>
      <div className="svc-labels"><span className={item.active?'svc-eligible':''}>{item.active?'Active':'Retired'}</span><span>Version {item.version}</span></div>
     </div>
     {item.description?<p>{item.description}</p>:null}
     <small>Queue ID <code>{item.queueId}</code></small>
     {rights.queues?<div className="fr-actions">
      {['editQueue',item.active?'retireQueue':'reopenQueue'].map(action=><button type="button" key={action} className="prod-secondary"
       aria-describedby={'svc-'+item.queueId} onClick={()=>open(action,item)}>{titles[action]}</button>)}
     </div>:null}
    </li>)}
   </ul>:<p>No queues on this page.</p>}
   <div className="fr-actions">
    {queues.page>1?<button type="button" className="prod-secondary" onClick={()=>load({queues:true,page:queues.page-1})}>Previous queues</button>:null}
    {queues.hasMore?<button type="button" onClick={()=>load({queues:true,page:queues.page+1})}>Next queues</button>:null}
   </div>
  </section>:null}
  {!pending&&!isQueues&&!isOverview&&!target.caseId&&!view.error?<section aria-label="Cases" className="svc-panel svc-stack">
   <div className="svc-line">
    <h2>Cases</h2>
    {rights.write?<button type="button" onClick={()=>open('create')}>New case</button>:null}
   </div>
   <form className="svc-search" role="search" aria-label="Cases" onSubmit={search}>
    <label>Subject or contact<input type="search" autoComplete="off" maxLength={200} {...filter('q')}/></label>
    <label>Queue<select aria-label="Queue" {...filter('queueId')}>
     <option value="">All queues</option>
     {choices?.map(q=><option value={q.queueId} key={q.queueId}>{q.name}{q.active?'':' · Retired'} · {q.queueId}</option>)}
    </select></label>
    <label>Status<select aria-label="Status" {...filter('status')}>
     <option value="">All statuses</option><option value="unresolved">Open and waiting</option>{Object.entries(states).map(([value,label])=><option key={value} value={value}>{label}</option>)}
    </select></label>
    <label>Owner<select aria-label="Owner" {...filter('owner')}>
     <option value="">All owners</option><option value="mine">Mine</option><option value="unassigned">Unassigned</option>
    </select></label>
    <label>Attention<select aria-label="Attention" {...filter('attention')}>
     <option value="">All cases</option><option value="overdue">Overdue</option><option value="escalated">Escalated</option>
    </select></label>
    <div className="fr-actions"><button type="submit" disabled={!filtersReady}>Search</button>
    <button type="button" className="prod-secondary" disabled={!filtersReady} onClick={()=>load()}>Clear filters</button></div>
   </form>
   {list?<div className="svc-stack">
    <div className="svc-line">
     <small role="status" tabIndex={-1} ref={target.search?null:focus}>Page {list.page} · {list.cases.length} {list.cases.length===1?'case':'cases'}</small>
     <button type="button" className="prod-secondary" disabled={Boolean(dialog)} onClick={()=>load(selection)}>Refresh cases</button>
    </div>
    <small>Results reflect when this page was last loaded. Refresh cases to check for newly overdue work with these filters.</small>
    {list.cases.length?<ul aria-label="Cases" className="svc-list">
     {list.cases.map(item=><li key={item.caseId} className="svc-stack">
      <div id={'svc-'+item.caseId}><Summary row={item} members={members} timeZone={access.timeZone}/></div>
      <div><button type="button" className="prod-secondary" aria-describedby={'svc-'+item.caseId}
       onClick={()=>load({caseId:item.caseId})}>Open case</button></div>
     </li>)}
    </ul>:<p>{Object.values(filters).some(Boolean)?'No matching cases.':'No cases on this page.'}</p>}
    <div className="fr-actions">
     {list.page>1?<button type="button" className="prod-secondary" onClick={()=>load({...selection,page:list.page-1})}>Previous cases</button>:null}
     {list.hasMore?<button type="button" onClick={()=>load({...selection,page:list.page+1})}>Next cases</button>:null}
    </div>
   </div>:null}
  </section>:null}
  {detail&&!pending?<section className="svc-stack" aria-label="Case details">
   <div className="fr-actions">
    <button type="button" className="prod-secondary" disabled={taskLocked} onClick={()=>load(selection)}>Back to cases</button>
    <button type="button" className="prod-secondary" disabled={Boolean(dialog||taskLocked)} onClick={()=>load({caseId:row.caseId})}>Refresh case</button>
   </div>
   <div className="svc-panel svc-stack">
    <h2 tabIndex={-1} ref={view.notice?null:focus}>Case details</h2>
    <small>Deadline status reflects when this case was last loaded. Refresh case to check whether it is now overdue.</small>
    <Summary row={row} members={members} timeZone={access.timeZone}/>
    {rights.write?<div className="fr-actions">
     {caseActions(row,access).map((action,i)=><button type="button" className={i?'prod-secondary':''} key={action} disabled={taskLocked}
      onClick={()=>open(action,row)}>{actionTitle(action,row)}</button>)}
    </div>:null}
   </div>
   {!dialog?<ServiceTask key={row.caseId+'-'+row.version} {...{client,access,row,members}} onRecovery={setTaskLocked} onRefused={refuse}/>:null}
   <section className="svc-panel svc-stack" aria-label="Case history">
    <div className="svc-line"><h3>Case history</h3><small>Newest first · Page {detail.page}</small></div>
    <ol className="svc-list">{detail.events.map(item=><li className="svc-identity" key={item.version}>
     <div className="svc-line"><strong>{events[item.action]}</strong><time dateTime={item.at}>{format.format(new Date(item.at))} UTC</time></div>
     <span>{states[item.status]} · {item.queueName} · Queue version {item.queueVersion}</span>
     <small>Queue ID <code>{item.queueId}</code></small>
     <span>{item.dueAt?<><time dateTime={item.dueAt}>{zonedStamp(item.dueAt,access.timeZone)}</time> deadline</>:'No deadline'} · {item.escalated?'Escalated':'No escalation'}</span>
     <Owner row={item} members={members}/>
     <p>{item.reason}</p>
     <small>Revision {item.version} · Recorded by <code>{item.actorIdentityId}</code></small>
    </li>)}</ol>
    <div className="fr-actions">
     {detail.page>1?<button type="button" className="prod-secondary" disabled={taskLocked} onClick={()=>history(detail.page-1)}>Newer decisions</button>:null}
     {detail.hasMore?<button type="button" disabled={taskLocked} onClick={()=>history(detail.page+1)}>Older decisions</button>:null}
    </div>
   </section>
  </section>:null}
  {dialog?<ServiceDialog {...{client,access}} {...dialog} recovery={pending} onClose={close} onRefused={refuse} onSaved={saved}/>:null}
 </section>;
}
export default function ServiceWorkspace({client,access}){
 if(!accessFor(access).read||client.synthetic){
  return <section aria-label="Service"><h1>Service</h1><p role="alert">Service is unavailable in this workspace.</p></section>;
 }
 return <ServiceSession key={[access.role,Boolean(access.admin),Boolean(access.writable)].join('-')} {...{client,access}}/>;
}
