import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import FundraisingDialog from './FundraisingDialog.jsx';
import {intelligenceAccess,intelligenceApi} from './IntelligenceApi.js';
import {useWording} from './wording.jsx';
import './Intelligence.css';
import {lower} from '../../shared/organizationWording.js';
import './WorkspaceSystem.css';
import {notSent,signInAgain} from '../../shared/signInAgain.js';
import {zonedStamp,zonedTime} from './workspaceTime.js';

export function Time({value,precise=false,zone}){
 const {locale}=useWording();
 const exact=zonedStamp(value,zone);
 return <time dateTime={value} title={exact}>{precise?exact:zonedTime(value,zone,locale)}</time>;
}
function message(status,cause){
 if(status===403||status===401||signInAgain(cause))return signInAgain(cause)||'Access needs to be checked. Sign out and sign in again if priorities are still unavailable.';
 if(status===404||status===409)return 'The task, deadline or access changed. Refresh priorities to check what is still due.';
 return 'Priorities could not be checked. Refresh to try again.';
}
const matches=(a,b)=>a&&b&&a.taskId===b.taskId&&a.taskVersion===b.taskVersion&&a.dueAt===b.dueAt&&a.basis===b.basis&&a.title===b.title;

export function IntelligenceSession({client,access}){
 const [view,setView]=useState({loading:true}),[dialog,setDialog]=useState(null);
 const [checking,setChecking]=useState(null),[saving,setSaving]=useState(false);
 const [pending,setPending]=useState(null),[unsent,setUnsent]=useState('');
 const active=useRef(null),cursor=useRef(1),decision=useRef(null),retry=useRef(null),focus=useRef(null);
 const hold=useLoadFocus();
 const {write}=intelligenceAccess(access),api=intelligenceApi(client);
 const {policy,list,verified}=view;
 const {terms}=useWording();

 function cancel(){
  const op=active.current;
  if(op){window.clearTimeout(op.timer);op.controller.abort();active.current=null;}
 }
 function close(){
  decision.current=null;setDialog(null);
 }
 function unknown(body){
  retry.current=body;setPending(body);setSaving(false);setView({});close();
 }
 function fail(cause,accepted=false,confirmed,takeFocus=true){
  const status=cause?.status;
  hold.settle();
  setChecking(null);setSaving(false);close();
  // Keep opt-out available only after this read confirmed administrator access.
  const retain=write&&confirmed?.enabled&&![401,403,404].includes(status);
  setView({policy:retain?confirmed:null,error:(accepted?'Setting saved. ':'')+message(status,cause),focus:takeFocus});
 }
 function begin(type,body){
  cancel();
  // Only a read the person asked for is compared; an action shows its own result.
  if(type!=='read'&&type!=='poll')hold.start(false);
  const op={type,body,takeFocus:type==='poll'?hold.keep():true,controller:new AbortController()};
  active.current=op;
  op.timer=window.setTimeout(()=>{
   if(active.current!==op)return;
   // Waiting for the person to confirm their sign-in: nothing has failed, and a waiting save has not been acted on.
   if(client.awaitingSignIn?.()){if(type!=='save')setView({loading:true});return;}
   cancel();
   if(type==='save')unknown(body);else fail(undefined,false,op.confirmed,op.takeFocus);
  },10000);
  return op.controller.signal;
 }
 function finish(signal){
  if(signal.aborted)return;
  window.clearTimeout(active.current?.timer);active.current=null;
 }
 async function refresh(page=1,quiet=false,saved=null){
  if(document.hidden||retry.current||active.current?.type==='save')return;
  if(quiet&&active.current)return;
  if(!quiet)hold.start(!saved);
  const signal=begin(quiet?'poll':'read');
  if(!quiet){setChecking(null);setView({loading:true});}
  try{
   const current=await api.policy(signal);if(signal.aborted)return;
   if(decision.current&&decision.current.expectedVersion!==current.version)close();
   if(saved&&current.version<saved.version)throw new Error();
   if(!current.enabled){
    hold.settle();cursor.current=1;setView({policy:current,focus:!quiet});return;
   }
   active.current.confirmed=current;
   let data=await api.list(page,current.version,signal);if(signal.aborted)return;
   if(!data.items.length&&page>1){
    data=await api.list(1,current.version,signal);if(signal.aborted)return;
   }
   hold.settle();cursor.current=data.page;
   setView(previous=>{
    const checked=previous.verified;
    const keep=quiet&&checked?.policyVersion===current.version&&data.items.some(item=>matches(item,checked.item))&&
     Date.parse(data.asOf)-Date.parse(checked.verifiedAt)<300000;
    return {policy:current,list:data,verified:keep?checked:null,focus:!quiet};
   });
  }catch(err){if(!signal.aborted)fail(err,Boolean(saved),active.current?.confirmed,active.current?.takeFocus);}
  finally{finish(signal);}
 }
 async function verify(item){
  if(active.current&&active.current.type!=='poll'||decision.current||retry.current||document.hidden)return;
  const signal=begin('verify');setChecking(item.taskId);
  try{
   const current=await api.verify(list,item,signal);if(signal.aborted)return;
   setView({policy,list,verified:current});setChecking(null);
  }catch(err){if(!signal.aborted)fail(err);}
  finally{finish(signal);}
 }
 function review(){
  if(!write||decision.current||retry.current||!policy)return;
  decision.current={requestId:crypto.randomUUID(),expectedVersion:policy.version,enabled:!policy.enabled};
  setDialog(decision.current);
 }
 async function save(e){
  e?.preventDefault();
  const body=retry.current||decision.current;
  if(!write||!body||active.current?.type==='save'||document.hidden)return;
  const signal=begin('save',body);setSaving(true);setChecking(null);setView({});
  let result;
  setUnsent('');
  try{result=await api.save(body,signal);}
  catch(err){
   if(signal.aborted)return;
   // Refused for an old sign-in: a first request was not sent, and a retry leaves the earlier one unknown.
   const refused=notSent(err,Boolean(retry.current));
   if(refused&&!retry.current){fail(err);return;}
   setUnsent(refused);
   if([400,401,403,404,409].includes(err?.status)){
    retry.current=null;setPending(null);fail(err);
   }else unknown(body);
   return;
  }finally{finish(signal);}
  if(signal.aborted)return;
  close();retry.current=null;setPending(null);setSaving(false);
  await refresh(1,false,result);
 }

 useEffect(()=>{
  function hide(){
   const op=active.current;cancel();close();setChecking(null);setView({hidden:true});
   if(op?.type==='save')unknown(op.body);
  }
  function visibility(){
   if(document.hidden)hide();
   else if(!retry.current)refresh();
  }
  visibility();
  document.addEventListener('visibilitychange',visibility);
  window.addEventListener('pagehide',hide);
  window.addEventListener('pageshow',visibility);
  const timer=window.setInterval(()=>refresh(cursor.current,true),15000);
  return ()=>{
   cancel();window.clearInterval(timer);
   document.removeEventListener('visibilitychange',visibility);
   window.removeEventListener('pagehide',hide);
   window.removeEventListener('pageshow',visibility);
  };
 },[client]);
 useEffect(()=>{
  const free=hold.claim();
  // Keep keyboard focus in the task guide when a background read finishes.
  if(globalThis.document?.activeElement?.matches?.('#production-main:has(> .guided-tips),.guided-tips *'))return;
  if(free&&(view.focus||pending))focus.current?.focus();
 },[view,pending]);

 return <section className="fr-workspace intel" aria-label="Intelligence">
  <header className="fr-header prod-page-head">
   <div><p>Core task deadlines</p><h1>Intelligence</h1></div>
   <p>No external AI provider is enabled.</p>
  </header>
  {view.loading?<p role="status">Checking your workspace settings…</p>:null}
  {pending?<div role="alert" ref={focus} tabIndex={-1} className="intel-panel">
   <p>Save unconfirmed. Retry the same request to check whether priorities were turned {pending.enabled?'on':'off'}.</p>
   {unsent?<p>{unsent}</p>:null}
   <div><button type="button" disabled={saving} onClick={save}>{saving?'Checking…':'Retry save'}</button></div>
  </div>:null}
  {view.error?<div role="alert" ref={focus} tabIndex={-1} className="intel-panel">
   <p>{view.error}</p><div><button type="button" onClick={()=>refresh()}>Refresh priorities</button></div>
  </div>:null}
  {policy?<section className="intel-panel" aria-label="Workspace priorities">
   <div className="intel-line">
    <h2 ref={!policy.enabled?focus:null} tabIndex={-1}>Priorities {policy.enabled?'on':'off'}</h2>
    {write?<button type="button" disabled={Boolean(checking)} className={policy.enabled?'prod-secondary':''} onClick={review}>
     {policy.enabled?'Turn off priorities':'Turn on priorities'}
    </button>:null}
   </div>
   <p>Each person sees only their own open tasks. Overdue tasks come first, followed by tasks due today in UTC.</p>
   {policy.changedAt?<small>Workspace setting updated <Time value={policy.changedAt} zone={access.timeZone}/></small>:null}
   {!policy.enabled?<div className="intel-line">
    <p>{write?'Turn on priorities for the workspace to review your deadlines.':'An owner or administrator can turn on priorities for this workspace.'}</p>
    <button type="button" className="prod-secondary" onClick={()=>refresh()}>Refresh priorities</button>
   </div>:null}
  </section>:null}
  {list?<section className="intel-panel" aria-label="My priorities">
   <div className="intel-line">
    <h2 ref={focus} tabIndex={-1}>My priorities</h2>
    <button type="button" className="prod-secondary" onClick={()=>refresh(list.page)}>Refresh priorities</button>
   </div>
   <small>Updated <Time value={list.asOf} zone={access.timeZone}/>{list.hasMore||list.page>1?' · Page '+list.page:null}</small>
   {list.items.length?<><p>To edit a task, open its record in {terms.person.plural} &amp; {lower(terms.organization.plural)} or Sales.</p>
    <ol className="intel-list" aria-label="Tasks in due order">
     {list.items.map(item=>{
      const checked=matches(verified?.item,item);
      const overdue=item.priority==='overdue';
      return <li key={item.taskId} className={checked?'intel-verified':''}>
       <div className="intel-task">
        <div className="intel-description">
         <h3 id={'priority-'+item.taskId}>{item.title}</h3>
         <div className="intel-date"><strong className={overdue?'intel-late':'intel-today'}>{overdue?'Overdue':'Due today'}</strong><Time value={item.dueAt} zone={access.timeZone}/></div>
         <details className="intel-source">
          <summary>Source details</summary>
          <p>{overdue?'The deadline had passed when this list was checked.':'This task is due today in UTC.'}</p>
          <p>Deadline <Time value={item.dueAt} zone={access.timeZone} precise/></p>
          <small>Task ID <code>{item.taskId}</code> · Version {item.taskVersion}</small>
         </details>
        </div>
        <button type="button" className="prod-secondary" aria-describedby={'priority-'+item.taskId}
         aria-disabled={Boolean(checking)} onClick={()=>verify(item)}>
         {checking===item.taskId?'Checking…':checked?'Verify again':'Verify source'}
        </button>
       </div>
       {checked?<p role="status" className="intel-result">
        <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
         <path d="M4 10l4 4 8-9"/>
        </svg>
        <span><strong>Source verified</strong> · <Time value={verified.verifiedAt} zone={access.timeZone}/></span>
       </p>:null}
      </li>;
     })}
    </ol>
    {list.page>1||list.hasMore?<div className="fr-actions">
     {list.page>1?<button type="button" className="prod-secondary" onClick={()=>refresh(list.page-1)}>Previous priorities</button>:null}
     {list.hasMore?<button type="button" onClick={()=>refresh(list.page+1)}>Next priorities</button>:null}
    </div>:null}
   </>:<div className="intel-empty"><h3>Nothing due</h3><p>You have no open tasks overdue or due today in UTC. Tasks without a deadline stay in Core.</p></div>}
  </section>:null}
  {dialog?<FundraisingDialog title={dialog.enabled?'Turn on priorities':'Turn off priorities'} idPrefix="intel-setting" onClose={()=>{if(!saving)close();}}>
   <form className="intel-form" onSubmit={save}>
    <p>{dialog.enabled?'Enable deadline checks for this workspace? Owners, administrators and staff will each see their own due tasks.':
     'Stop deadline checks for everyone in this workspace? No Core tasks will change.'}</p>
    <p>The calendar rule runs locally. It does not send task data to an external AI provider or save the priority list.</p>
    <div className="fr-actions">
     <button type="submit" disabled={saving}>{saving?'Saving…':dialog.enabled?'Confirm enable':'Confirm disable'}</button>
     <button type="button" className="prod-secondary" data-autofocus disabled={saving} onClick={close}>Go back</button>
    </div>
   </form>
  </FundraisingDialog>:null}
 </section>;
}

export default function IntelligenceWorkspace({client,access}){
 if(client.synthetic||!intelligenceAccess(access).read)
  return <section aria-label="Intelligence"><h1>Intelligence</h1><p role="alert">Intelligence is unavailable in this workspace.</p></section>;
 return <IntelligenceSession key={[access.role,access.admin,access.writable].join('-')} {...{client,access}}/>;
}
