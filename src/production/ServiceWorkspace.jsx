import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import {accessFor,caseActions,createServiceApi,states,titles,actionTitle,verifySaved} from './ServiceApi.js';
import {ServiceDialog} from './ServiceDialog.jsx';
import {ServiceOverview} from './ServiceOverview.jsx';
import {zonedStamp,zonedTime} from './workspaceTime.js';
import {ServiceTask} from './ServiceTask.jsx';
import './Service.css';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import './WorkspaceSystem.css';
import {signInAgain} from '../../shared/signInAgain.js';

const events={create:'Created',assign:'Assignment changed',move:'Moved',wait:'Marked waiting',resume:'Resumed',close:'Closed',reopen:'Reopened',deadline:'Deadline changed',
 escalate:'Escalated','resolve-escalation':'Escalation resolved'};
const empty={q:'',queueId:'',status:'',owner:'',attention:''};
// Only the queue response target gives a new or reopened case a deadline.
const fromTarget=item=>Boolean(item?.dueAt)&&(item.action==='create'||item.action==='reopen');
function Owner({row,members}){
 if(!row.ownerIdentityId)return <span>Unassigned</span>;
 const person=members?.find(m=>m.identityId===row.ownerIdentityId);
 return <div className="svc-identity">
  <span>{row.ownerActive===false?'Owner unavailable':person?.displayName||'Assigned'}</span>
  <small>Owner ID <code>{row.ownerIdentityId}</code></small>
 </div>;
}
function Summary({row,members,timeZone,locale,targeted}){
 const {terms}=useWording(),item=lower(terms.case.singular);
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
   {row.recordedName?<div>Recorded under {row.recordedName}</div>:null}
   <small>CRM record ID <code>{row.partyId}</code></small>
   <span>{row.queueName}</span>
   <small>Queue version {row.queueVersion} · <code>{row.queueId}</code></small>
   {!row.queueActive?<p>This queue is retired. The {item} can still be managed here or moved to an active queue when open.</p>:null}
   {!row.partyActive?<p>The CRM record is unavailable. A closed {item} cannot be reopened for this contact.</p>:null}
  </div>
  <div className="svc-identity">
   {row.dueAt?<span>{row.status==='closed'?'Deadline at closure':'Deadline'} · <time dateTime={row.dueAt}>{zonedStamp(row.dueAt,timeZone)}</time></span>:<span>No deadline</span>}
   {targeted?<small>Set from the queue response target.</small>:null}
   {row.status==='waiting'?<small>Waiting does not pause deadlines.</small>:null}
  </div>
  <Owner row={row} members={members}/>
  <small>{terms.case.singular} ID <code>{row.caseId}</code> · Updated <time dateTime={row.updatedAt}>{zonedTime(row.updatedAt,timeZone,locale)}</time></small>
 </div>;
}
function failure(status,terms,cause){
 const item=lower(terms.case.singular);
 if(status===401||status===403||signInAgain(cause))return signInAgain(cause)||'Sign out and sign in again, then check your access to Service.';
 if(status===404)return `The ${item}, contact or queue is unavailable. Refresh the list.`;
 if(status===409)return `${terms.case.singular} or queue changed. Reload and check the current records, owner and queue name before continuing.`;
 return 'Could not verify service records. Reload and check the details.';
}

export function ServiceSession({client,access}){
 const rights=accessFor(access);
 const {terms}=useWording();
 const one=lower(terms.case.singular),many=lower(terms.case.plural),Many=terms.case.plural;
 const [taskLocked,setTaskLocked]=useState(false);
 const [view,setView]=useState({loading:true}),[filters,setFilters]=useState(empty),[selection,setSelection]=useState({});
 const [choices,setChoices]=useState(null),[pending,setPending]=useState(null),[dialog,setDialog]=useState(null);
 const flight=useRef(null),focus=useRef(null);
 const hold=useLoadFocus();
 async function load(target={},saved=null){
  flight.current?.abort();setDialog(null);setPending(null);
  hold.start(!saved||saved===view.saved);
  const controller=new AbortController(),{signal}=controller;flight.current=controller;
  setView({target,loading:true});
  const {queues,caseId,page=1,version}=target;
  try{
   const api=createServiceApi(client);
   if(target.overview){
    setChoices(null);
    const overview=await api.overview(signal);if(signal.aborted)return;
    hold.settle();setView({target,overview});return;
   }
   if(queues){
    setChoices(null);
    const data=await api.queues(page,signal);if(signal.aborted)return;
    hold.settle();setView({target,queues:data,notice:saved?verifySaved(data,saved):''});return;
   }
   if(!caseId){
    const criteria=target.filters||empty;
    setSelection({filters:criteria,page});setFilters(criteria);
    const [list,members,destinations]=await Promise.all([api.list(criteria,page,signal),api.members(signal),api.allQueues(signal)]);
    if(signal.aborted)return;
    hold.settle();setChoices(destinations);setView({target,list,members});return;
   }
   const [detail,members]=await Promise.all([api.detail(caseId,page,signal),api.members(signal)]);
   if(signal.aborted)return;
   hold.settle();
   if(version&&version!==detail.case.version){
    setView({target:{caseId},error:`${terms.case.singular} history changed. Reload the latest decisions before continuing.`});return;
   }
   setView({target,detail,members,notice:saved?verifySaved(detail,saved,terms):''});
  }catch(err){
   if(signal.aborted)return;
   hold.settle();setChoices(null);setView({target,saved,error:(saved?'Save accepted. ':'')+failure(err?.status,terms,err)});
  }
 }
 useEffect(()=>{load();return ()=>flight.current?.abort();},[client]);
 useEffect(()=>{
  const free=hold.claim();
  // Keep keyboard focus in the task guide when a background read finishes.
  if(globalThis.document?.activeElement?.matches?.('#production-main:has(> .guided-tips),.guided-tips *'))return;
  if(view.loading||view.idle)return;
  if(free)focus.current?.focus();
 },[view,pending]);
 const {target={},list,queues,detail,members}=view;
 // The newest event that could set the deadline. Older history pages cannot show it.
 const targeted=detail?.page===1&&fromTarget(detail.events.find(e=>['create','reopen','deadline'].includes(e.action)));
 const row=detail?.case,isQueues=Boolean(target.queues),isOverview=Boolean(target.overview);
 function open(action,item=null){setDialog({action,row:item});}
 function close(command){setPending(command||null);setDialog(null);}
 function refuse(status,cause){
  close();setChoices(null);setView({target:row?{caseId:row.caseId}:target,error:failure(status,terms,cause)});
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
   <div><h1>Service</h1><p>Track internal {many}, route work and review team decisions.</p></div>
   <div className="svc-labels"><span>Internal only</span>{!rights.write?<span>Read-only</span>:null}</div>
  </header>
  <nav className="fr-actions" aria-label="Service sections">
   <button type="button" className={isQueues||isOverview?'prod-secondary':''} aria-pressed={!isQueues&&!isOverview} disabled={Boolean(pending||taskLocked)} onClick={()=>load()}>{Many}</button>
   <button type="button" className={isQueues?'':'prod-secondary'} aria-pressed={isQueues} disabled={Boolean(pending||taskLocked)} onClick={()=>load({queues:true})}>Queues</button>
   <button type="button" className={isOverview?'':'prod-secondary'} aria-pressed={isOverview} disabled={Boolean(pending||taskLocked)} onClick={()=>load({overview:true})}>Overview</button>
  </nav>
  {view.overview?<ServiceOverview data={view.overview} timeZone={access.timeZone} locale={access.locale} heading={focus} onRefresh={()=>load({overview:true})}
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
    {target.caseId?<button type="button" className="prod-secondary" disabled={taskLocked} onClick={()=>load(selection)}>{`Back to ${many}`}</button>:null}
   </div>
  </div>:null}
  {view.notice&&!pending?<p className="fr-saved" ref={focus} tabIndex={-1} role="status">{view.notice}</p>:null}
  {queues&&!pending?<section className="svc-panel svc-stack" aria-label="Queues">
   <div className="svc-line">
    <h2 tabIndex={-1} ref={view.notice?null:focus}>Queues</h2>
    {rights.queues?<button type="button" onClick={()=>open('newQueue')}>New queue</button>:null}
   </div>
   <p>Active queues accept new {many}. Retired queues retain earlier work and can be reopened.</p>
   <small>Page {queues.page} · Latest queue versions</small>
   {queues.queues.length?<ul className="svc-list" aria-label="Queues">
    {queues.queues.map(item=><li className="svc-stack" key={item.queueId}>
     <div className="svc-line">
      <h3 id={'svc-'+item.queueId}>{item.name}</h3>
      <div className="svc-labels"><span className={item.active?'svc-eligible':''}>{item.active?'Active':'Retired'}</span><span>Version {item.version}</span></div>
     </div>
     {item.description?<p>{item.description}</p>:null}
     {item.targetHours?<span>Response target · {item.targetHours} {item.targetHours===1?'hour':'hours'}</span>:null}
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
  {!pending&&!isQueues&&!isOverview&&!target.caseId&&!view.error?<section aria-label={Many} className="svc-panel svc-stack">
   <div className="svc-line">
    <h2>{Many}</h2>
    {rights.write?<button type="button" onClick={()=>open('create')}>{`New ${one}`}</button>:null}
   </div>
   <form className="svc-search" role="search" aria-label={Many} onSubmit={search}>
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
     <option value="">All {many}</option><option value="overdue">Overdue</option><option value="escalated">Escalated</option>
    </select></label>
    <div className="fr-actions"><button type="submit" disabled={!filtersReady}>Search</button>
    <button type="button" className="prod-secondary" disabled={!filtersReady} onClick={()=>load()}>Clear filters</button></div>
   </form>
   {list?<div className="svc-stack">
    <div className="svc-line">
     <small role="status" tabIndex={-1} ref={target.search?null:focus}>Page {list.page} · {list.cases.length} {list.cases.length===1?one:many}</small>
     <button type="button" className="prod-secondary" disabled={Boolean(dialog)} onClick={()=>load(selection)}>{`Refresh ${many}`}</button>
    </div>
    <small>Results reflect when this page was last loaded. Refresh {many} to check for newly overdue work with these filters.</small>
    {list.cases.length?<ul aria-label={Many} className="svc-list">
     {list.cases.map(item=><li key={item.caseId} className="svc-stack">
      <div id={'svc-'+item.caseId}><Summary row={item} members={members} timeZone={access.timeZone} locale={access.locale}/></div>
      <div><button type="button" className="prod-secondary" aria-describedby={'svc-'+item.caseId}
       onClick={()=>load({caseId:item.caseId})}>{`Open ${one}`}</button></div>
     </li>)}
    </ul>:<p>{Object.values(filters).some(Boolean)?`No matching ${many}.`:`No ${many} on this page.`}</p>}
    <div className="fr-actions">
     {list.page>1?<button type="button" className="prod-secondary" onClick={()=>load({...selection,page:list.page-1})}>{`Previous ${many}`}</button>:null}
     {list.hasMore?<button type="button" onClick={()=>load({...selection,page:list.page+1})}>{`Next ${many}`}</button>:null}
    </div>
   </div>:null}
  </section>:null}
  {detail&&!pending?<section className="svc-stack" aria-label={`${terms.case.singular} details`}>
   <div className="fr-actions">
    <button type="button" className="prod-secondary" disabled={taskLocked} onClick={()=>load(selection)}>{`Back to ${many}`}</button>
    <button type="button" className="prod-secondary" disabled={Boolean(dialog||taskLocked)} onClick={()=>load({caseId:row.caseId})}>{`Refresh ${one}`}</button>
   </div>
   <div className="svc-panel svc-stack">
    <h2 tabIndex={-1} ref={view.notice?null:focus}>{terms.case.singular} details</h2>
    <small>Deadline status reflects when this {one} was last loaded. Refresh {one} to check whether it is now overdue.</small>
    <Summary row={row} members={members} timeZone={access.timeZone} locale={access.locale} targeted={targeted}/>
    {rights.write?<div className="fr-actions">
     {caseActions(row,access).map((action,i)=><button type="button" className={i?'prod-secondary':''} key={action} disabled={taskLocked}
      onClick={()=>open(action,row)}>{actionTitle(action,row,terms)}</button>)}
    </div>:null}
   </div>
   {!dialog?<ServiceTask key={row.caseId+'-'+row.version} {...{client,access,row,members}} onRecovery={setTaskLocked} onRefused={refuse}/>:null}
   <section className="svc-panel svc-stack" aria-label={`${terms.case.singular} history`}>
    <div className="svc-line"><h3>{terms.case.singular} history</h3><small>Newest first · Page {detail.page}</small></div>
    <ol className="svc-list">{detail.events.map(item=><li className="svc-identity" key={item.version}>
     <div className="svc-line"><strong>{events[item.action]}</strong><time dateTime={item.at}>{zonedTime(item.at,access.timeZone,access.locale)}</time></div>
     <span>{states[item.status]} · {item.queueName} · Queue version {item.queueVersion}</span>
     <small>Queue ID <code>{item.queueId}</code></small>
     <span>{item.dueAt?<><time dateTime={item.dueAt}>{zonedStamp(item.dueAt,access.timeZone)}</time> deadline{fromTarget(item)?' from queue target':''}</>:'No deadline'} · {item.escalated?'Escalated':'No escalation'}</span>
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
