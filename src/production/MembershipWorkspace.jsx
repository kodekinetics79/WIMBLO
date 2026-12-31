import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import {accessFor,createMembershipApi,renewable,nextDay,titles,verifySaved,attentionViews} from './MembershipApi.js';
import {MembershipDialog} from './MembershipDialog.jsx';
import {MemberSelfAccess} from './MemberSelf.jsx';
import {createMemberSelfApi} from './MemberSelfApi.js';
import {MembershipDues} from './MembershipDues.jsx';
import './Membership.css';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import {zonedTime} from './workspaceTime.js';
import {renewalOpen} from '../../shared/membershipStatus.js';
import './WorkspaceSystem.css';
import {signInAgain} from '../../shared/signInAgain.js';

const statuses={active:'Active',scheduled:'Scheduled',cancelled:'Cancelled',grace:'In grace period',lapsed:'Lapsed'};
const graceUntil=row=>new Date(Date.parse(row.endsOn)+row.graceDays*86400000).toISOString().slice(0,10);
const eventNames={enroll:'Enrolled',renew:'Renewed',cancel:'Cancelled'};
function Member({row}){
 return <div className="mb-stack">
  <div className="mb-identity">
   <strong>{row.partyName}</strong>
   {row.recordedName?<div>Recorded under {row.recordedName}</div>:null}
   <small>CRM record ID <code>{row.partyId}</code></small>
   <span>{row.planName} · Plan version {row.planVersion}</span>
   <span>{row.startsOn} through {row.endsOn} inclusive</span>
   {row.cancelledOn?<span>Cancelled on {row.cancelledOn} UTC</span>:null}
   {row.status==='grace'?<span>Grace period until {graceUntil(row)} inclusive</span>:null}
   {row.dueOn?<span>Dues due {row.dueOn}</span>:null}
   <small>Enrollment ID <code>{row.enrollmentId}</code></small>
  </div>
  <div className="mb-labels">
   {row.renewalRequested?<span className="ms-requested">Renewal requested</span>:null}
   <span>{statuses[row.status]}</span>
   <span className={row.access?'mb-eligible':'mb-block'}>{row.access?'Access granted':'Access blocked'}</span>
   <span>Version {row.version}</span>
  </div>
  {!row.partyActive?<p>The CRM record is unavailable for program access or renewal.</p>:null}
 </div>;
}
function failure(status,cause){
 if(status===401||status===403||signInAgain(cause))return signInAgain(cause)||'Sign out and sign in again, then check your access to Membership.';
 if(status===404)return 'This record is unavailable. Check the latest list.';
 if(status===409)return 'The records changed, the term overlaps existing coverage or the plan name is already in use. Reload and check the selected records and dates.';
 return 'Could not verify membership data. Reload and check the current record.';
}
function guidance(row,plan,asOf){
 if(row.status==='cancelled')return 'This enrollment has ended. Earlier terms remain in history.';
 if(!plan)return 'The current plan could not be verified. Refresh before renewing.';
 if(!plan.active)return 'This plan is retired. Existing coverage continues through the recorded end date. New terms require an active plan.';
 if(!nextDay(row.endsOn))return 'The end date is the last supported calendar day.';
 if(!renewalOpen(row.endsOn,row.graceDays,asOf))return 'Coverage has lapsed. Start a new enrollment after the gap.';
 if(!row.partyActive)return '';
 return 'A renewal starts '+nextDay(row.endsOn)+' and uses '+plan.name+' (plan version '+plan.version+').';
}
export function MembershipSession({client,access}){
 const {terms}=useWording();
 const member=lower(terms.member.singular);
 const rights=accessFor(access);
 const [recoveringPanel,setRecoveringPanel]=useState(null);
 const locked=Boolean(recoveringPanel);
 const [checking,setChecking]=useState(false);
 const [view,setView]=useState({loading:true}),[query,setQuery]=useState(''),[selection,setSelection]=useState({q:'',page:1});
 const [dialog,setDialog]=useState(null),[pending,setPending]=useState(null);
 // What the last follow-up request did, and the list to go back to from an enrollment.
 const [followed,setFollowed]=useState(null),[from,setFrom]=useState(null);
 const flight=useRef(null),focus=useRef(null);
 const hold=useLoadFocus();
 async function load(target={},saved=null){
  flight.current?.abort();setDialog(null);setPending(null);setChecking(false);setFollowed(null);hold.start(!saved||saved===view.saved);
  const controller=new AbortController(),{signal}=controller;flight.current=controller;
  setView({target,loading:true});
  const {plans,attention,enrollmentId,q='',page=1,version}=target;
  try{
   const api=createMembershipApi(client);
   if(plans){
    const data=await api.plans(page,signal);if(signal.aborted)return;
    hold.settle();
    setView({target,plans:data,notice:saved?verifySaved(data,saved):''});return;
   }
   if(attention){
    const data=await api.attention(attention,page,signal);if(signal.aborted)return;
    setFrom(target);hold.settle();setView({target,due:data});return;
   }
   if(!enrollmentId){
    setFrom(null);setSelection({q,page});setQuery(q);
    const data=await api.list(q,page,signal);
    if(signal.aborted)return;
    hold.settle();setView({target,list:data});return;
   }
   const detail=await api.detail(enrollmentId,page,signal);if(signal.aborted)return;
   if(version&&version!==detail.enrollment.version){
    hold.settle();
    setView({target:{enrollmentId},error:'Membership history changed. Reload the newest decision before continuing.'});return;
   }
   const notice=saved?verifySaved(detail,saved):'';
   let plan=null;
   if(detail.enrollment.status!=='cancelled'){
    try{plan=await api.currentPlan(detail.enrollment,signal);}
    catch(err){if([401,403].includes(err?.status))throw err;}
   }
   if(signal.aborted)return;
   hold.settle();setView({target,detail,plan,notice});
  }catch(err){
   if(signal.aborted)return;
   hold.settle();setView({target,saved,error:(saved?'Save accepted. ':'')+failure(err?.status,err)});
  }
 }
 useEffect(()=>{load();return ()=>flight.current?.abort();},[client]);
 useEffect(()=>{
  const free=hold.claim();
  // Keep keyboard focus in the task guide when a background read finishes.
  if(globalThis.document?.activeElement?.matches?.('#production-main:has(> .guided-tips),.guided-tips *'))return;
  if(free&&!view.loading&&!view.idle)focus.current?.focus();
 },[view,pending]);
 const {target={},list,plans,due,detail,plan}=view;
 const row=detail?.enrollment,asOf=detail?.asOf;
 const isPlans=Boolean(target.plans),isAttention=Boolean(target.attention);
 const back=()=>load(from||selection);
 const backLabel=from?'Back to attention':'Back to enrollments';
 const history=page=>load({enrollmentId:row.enrollmentId,page,version:row.version});
 function open(action,item=null){setDialog({action,row:item});}
 function close(command){setPending(command||null);setDialog(null);}
 function refuse(status,note,cause){
  close();setView({target:row?{enrollmentId:row.enrollmentId}:target,error:failure(status,cause)+(note?' '+note:'')});
 }
 function saved({command,result}){
  return load(command.isPlan?{plans:true}:{enrollmentId:result.enrollmentId},{command,result});
 }
 async function followUp(item){
  flight.current?.abort();
  const controller=new AbortController(),{signal}=controller;flight.current=controller;setFollowed({id:item.enrollmentId,busy:true});
  try{
   const result=await createMembershipApi(client).followUp(item,signal);
   if(signal.aborted)return;
   setFollowed({id:item.enrollmentId,text:result.created?'Follow-up task created and assigned to you. Nothing was sent.':
    'A follow-up task for this term already exists.'});
  }catch(err){
   if(signal.aborted)return;
   if([401,403].includes(err?.status)){refuse(err.status,'',err);return;}
   setFollowed({id:item.enrollmentId,failed:true,text:err?.status===409?
    'No task was created. The record changed, is unavailable or is marked do not contact. Reload and check it.':
    'The task could not be confirmed. Try again; a term never gets a second task.'});
  }
 }
 const followUpControl=item=>rights.write&&item.status!=='cancelled'?<>
  <button type="button" className="prod-secondary" disabled={locked||followed?.busy} aria-describedby={'mb-'+item.enrollmentId}
   onClick={()=>followUp(item)}>Create follow-up task</button>
  {followed?.id===item.enrollmentId&&followed.text?<p role={followed.failed?'alert':'status'}
   className={followed.failed?'prod-inline-error':'fr-saved'}>{followed.text}</p>:null}
 </>:null;
 function recoverPanel(panel,active){
  if(active){flight.current?.abort();setChecking(false);}
  setRecoveringPanel(active?panel:null);
 }
 async function refreshRequest(afterSave=false){
  if(!row||(!afterSave&&(checking||locked)))return;
  flight.current?.abort();
  const controller=new AbortController(),{signal}=controller;flight.current=controller;setChecking(true);
  try{
   const renewalRequested=await createMemberSelfApi(client).pending(row,signal);
   if(signal.aborted)return;
   setView(old=>({...old,detail:{...old.detail,enrollment:{...row,renewalRequested}},
    notice:renewalRequested?`The ${member} is awaiting a renewal decision.`:'No pending renewal request.'}));
  }catch(err){
   if(!signal.aborted)refuse(err?.status,'',err);
  }finally{if(!signal.aborted)setChecking(false);}
 }
 function change(e){flight.current?.abort();setQuery(e.target.value);setView({idle:true});}
 function search(e){e.preventDefault();return load({q:query.trim(),page:1,search:true});}
 return <section className="fr-workspace mb-workspace" aria-label="Membership">
  <header className="fr-header prod-page-head">
   <div><h1>Membership</h1><p>Manage program terms for {lower(terms.person.plural)} and {lower(terms.organization.plural)}. These records do not change login access.</p></div>
   <div className="mb-labels"><span>Collection is disabled.</span>{!rights.write?<span>Read-only</span>:null}</div>
  </header>
  <nav className="fr-actions" aria-label="Membership sections">
   <button type="button" className={isPlans||isAttention?'prod-secondary':''} aria-pressed={!isPlans&&!isAttention} disabled={Boolean(pending||locked)}
    onClick={()=>load()}>Enrollments</button>
   <button type="button" className={isAttention?'':'prod-secondary'} aria-pressed={isAttention} disabled={Boolean(pending||locked)}
    onClick={()=>load({attention:'ending'})}>Attention</button>
   <button type="button" className={isPlans?'':'prod-secondary'} aria-pressed={isPlans} disabled={Boolean(pending||locked)}
    onClick={()=>load({plans:true})}>Plans</button>
  </nav>
  {pending?<div className="fr-note mb-stack" role="alert" ref={focus} tabIndex={-1}>
   Save unconfirmed. Resume the original request before leaving Membership.
   <div><button type="button" onClick={()=>open(pending.action,pending.row)}>Resume save</button></div>
  </div>:null}
  {view.loading?<p role="status">Loading membership records…</p>:null}
  {view.error?<div className="prod-inline-error mb-stack" role="alert" tabIndex={-1} ref={focus}>
   {view.error}
   <div className="fr-actions">
    <button type="button" onClick={()=>load(target,view.saved)}>Reload</button>
    {target.enrollmentId?<button type="button" disabled={locked} className="prod-secondary" onClick={back}>{backLabel}</button>:null}
   </div>
  </div>:null}
  {view.notice&&!pending?<p className="fr-saved" role="status" ref={focus} tabIndex={-1}>{view.notice}</p>:null}
  {plans&&!pending?<section className="mb-panel mb-stack" aria-label="Plans">
   <div className="mb-line">
    <h2 tabIndex={-1} ref={view.notice?null:focus}>Plans</h2>
    {rights.plans?<button type="button" onClick={()=>open('create')}>New plan</button>:null}
   </div>
   <p>Active plans can accept enrollments and renewals. Retiring a plan preserves earlier terms.</p>
   <small>Page {plans.page} · Latest plan versions</small>
   {plans.plans.length?<ul className="mb-list" aria-label="Plans">
    {plans.plans.map(item=><li className="mb-stack" key={item.planId}>
     <div className="mb-line">
      <h3 id={'mb-'+item.planId}>{item.name}</h3>
      <div className="mb-labels"><span className={item.active?'mb-eligible':''}>{item.active?'Active':'Retired'}</span><span>Grace period: {item.graceDays} days</span><span>Version {item.version}</span></div>
     </div>
     {item.description?<p>{item.description}</p>:null}
     <small>Plan ID <code>{item.planId}</code></small>
     {rights.plans?<div className="fr-actions">
      {['edit',item.active?'retire':'reopen'].map(action=><button type="button" key={action} className="prod-secondary"
       aria-describedby={'mb-'+item.planId} onClick={()=>open(action,item)}>{titles[action]}</button>)}
     </div>:null}
    </li>)}
   </ul>:<p>No plans on this page.</p>}
   <div className="fr-actions">
    {plans.page>1?<button type="button" className="prod-secondary" onClick={()=>load({plans:true,page:plans.page-1})}>Previous plans</button>:null}
    {plans.hasMore?<button type="button" onClick={()=>load({plans:true,page:plans.page+1})}>Next plans</button>:null}
   </div>
  </section>:null}
  {!pending&&isAttention&&!view.error?<section aria-label="Attention" className="mb-panel mb-stack">
   <h2 tabIndex={-1} ref={focus}>Needs attention</h2>
   <div className="fr-actions" role="group" aria-label="Attention groups">
    {Object.entries(attentionViews).filter(([key])=>key!=='overdue'||(access.admin&&access.role!=='staff')).map(([key,label])=>
     <button type="button" key={key} className={target.attention===key?'':'prod-secondary'} aria-pressed={target.attention===key}
      onClick={()=>load({attention:key})}>{label}</button>)}
   </div>
   {target.attention==='overdue'?<p>Assessed dues past their due date and not settled in Payments. This is a flag only: access does not change.</p>:
    <p>Terms already followed by a later enrollment in the same plan are left out.</p>}
   {due?<div className="mb-stack">
    <small role="status">As of {due.asOf} UTC · Page {due.page}</small>
    {due.enrollments.length?<ul aria-label={attentionViews[due.view]} className="mb-list">
     {due.enrollments.map(item=><li className="mb-stack" key={item.enrollmentId}>
      <div id={'mb-'+item.enrollmentId}><Member row={item}/>
       {item.overdueSince?<div className="mb-labels"><span className="mb-block">Dues unpaid since {item.overdueSince}</span></div>:null}</div>
      <div className="fr-actions">
       <button type="button" className="prod-secondary" aria-describedby={'mb-'+item.enrollmentId}
        onClick={()=>load({enrollmentId:item.enrollmentId})}>Open enrollment</button>
       {followUpControl(item)}
      </div>
     </li>)}
    </ul>:<p>{due.paymentsKnown===false?'Payments is off, so Wimblo cannot tell which dues are unpaid. Turn Payments on to see them.':
     'No enrollments need attention in this group.'}</p>}
    <div className="fr-actions">
     {due.page>1?<button type="button" className="prod-secondary" onClick={()=>load({attention:due.view,page:due.page-1})}>Previous page</button>:null}
     {due.hasMore?<button type="button" onClick={()=>load({attention:due.view,page:due.page+1})}>Next page</button>:null}
    </div>
   </div>:null}
  </section>:null}
  {!pending&&!isPlans&&!isAttention&&!target.enrollmentId&&!view.error?<section aria-label="Enrollments" className="mb-panel mb-stack">
   <div className="mb-line">
    <h2>Enrollments</h2>
    {rights.write?<button type="button" onClick={()=>open('enroll')}>{`Enroll ${member}`}</button>:null}
   </div>
   <form className="mb-search" role="search" aria-label="Enrollments" onSubmit={search}>
    <label>{terms.member.singular} or plan name<input type="search" autoComplete="off" maxLength={200} value={query} onChange={change}/></label>
    <button type="submit">Search</button>
   </form>
   {list?<div className="mb-stack">
    <small role="status" tabIndex={-1} ref={target.search?null:focus}>As of {list.asOf} UTC · Page {list.page}</small>
    {list.enrollments.length?<ul aria-label="Enrollments" className="mb-list">
     {list.enrollments.map(item=><li className="mb-line" key={item.enrollmentId}>
      <div id={'mb-'+item.enrollmentId}><Member row={item}/></div>
      <button type="button" className="prod-secondary" aria-describedby={'mb-'+item.enrollmentId}
       onClick={()=>load({enrollmentId:item.enrollmentId})}>Open enrollment</button>
     </li>)}
    </ul>:<p>{selection.q?'No matching enrollments.':'No enrollments on this page.'}</p>}
    <div className="fr-actions">
     {list.page>1?<button type="button" className="prod-secondary" onClick={()=>load({...selection,page:list.page-1})}>Previous enrollments</button>:null}
     {list.hasMore?<button type="button" onClick={()=>load({...selection,page:list.page+1})}>Next enrollments</button>:null}
    </div>
   </div>:null}
  </section>:null}
  {detail&&!pending?<section className="mb-stack" aria-label="Enrollment details">
   <div className="fr-actions">
    <button type="button" disabled={locked} className="prod-secondary" onClick={back}>{backLabel}</button>
    <button type="button" disabled={locked} className="prod-secondary" onClick={()=>load({enrollmentId:row.enrollmentId})}>Refresh enrollment</button>
   </div>
   <div className="mb-panel mb-stack">
    <div className="mb-line"><h2 tabIndex={-1} ref={view.notice?null:focus}>Enrollment details</h2><small>As of {asOf} UTC</small></div>
    <div id={'mb-'+row.enrollmentId}><Member row={row}/></div>
    <small>Plan ID <code>{row.planId}</code></small>
    <p>{guidance(row,plan,asOf)}</p>
    {row.renewalRequested?<p className="fr-note">The {member} requested a renewal. Review the term before deciding. The request does not change coverage.</p>:null}
    <div><button type="button" className="prod-secondary" disabled={checking||locked} onClick={()=>refreshRequest()}>Refresh request</button></div>
    {rights.write?<div className="fr-actions">
     {renewable(row,asOf,plan)?<button type="button" disabled={locked} onClick={()=>open('renew',{...row,asOf})}>Renew membership</button>:null}
     {['scheduled','active'].includes(row.status)?<button type="button" disabled={locked} className="prod-secondary" onClick={()=>open('cancel',{...row,asOf})}>Cancel membership</button>:null}
     {followUpControl(row)}
    </div>:null}
   </div>
   {access.admin&&access.role!=='staff'&&recoveringPanel!=='access'?<MembershipDues key={'dues-'+row.enrollmentId+'-'+row.version}
    client={client} access={access} enrollment={row} onRecovery={active=>recoverPanel('dues',active)} onRefused={refuse}/>:null}
   {access.admin&&access.role!=='staff'&&recoveringPanel!=='dues'?<MemberSelfAccess key={row.enrollmentId+'-'+row.version} client={client} access={access}
    enrollment={row} onRecovery={active=>recoverPanel('access',active)} onRefused={refuse} onReset={()=>refreshRequest(true)}/>:null}
   <section className="mb-panel mb-stack" aria-label="Term history">
    <div className="mb-line"><h3>Term history</h3><small>Newest first · Page {detail.page}</small></div>
    <ol className="mb-list">{detail.events.map(item=><li className="mb-identity" key={item.version}>
     <div className="mb-line"><strong>{eventNames[item.action]}</strong><time dateTime={item.at}>{zonedTime(item.at,access.timeZone,access.locale)}</time></div>
     <span>{item.planName} · Plan version {item.planVersion}</span>
     <span>{item.startsOn} through {item.endsOn} inclusive</span>
     <p>{item.reason}</p>
     <small>Revision {item.version} · Recorded by <code>{item.actorIdentityId}</code></small>
    </li>)}</ol>
    <div className="fr-actions">
     {detail.page>1?<button type="button" disabled={locked} className="prod-secondary" onClick={()=>history(detail.page-1)}>Newer terms</button>:null}
     {detail.hasMore?<button type="button" disabled={locked} onClick={()=>history(detail.page+1)}>Older terms</button>:null}
    </div>
   </section>
  </section>:null}
  {dialog?<MembershipDialog {...{client,access}} {...dialog} recovery={pending} onClose={close} onRefused={refuse} onSaved={saved}/>:null}
 </section>;
}
export default function MembershipWorkspace({client,access}){
 if(!accessFor(access).read||client.synthetic){
  return <section aria-label="Membership"><h1>Membership</h1><p role="alert">Membership is unavailable in this workspace.</p></section>;
 }
 return <MembershipSession key={[access.role,Boolean(access.admin),Boolean(access.writable)].join('-')} {...{client,access}}/>;
}
