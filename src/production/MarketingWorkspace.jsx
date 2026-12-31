import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import FundraisingDialog from './FundraisingDialog.jsx';
import {createMarketingApi,decisionCommand,decisionsFor,mayManage,verifyDecision} from './MarketingApi.js';
import MarketingDefinitions from './MarketingDefinitions.jsx';
import MarketingCampaigns from './MarketingCampaigns.jsx';
import {zonedTime} from './workspaceTime.js';
import './Marketing.css';
import './WorkspaceSystem.css';
import {signInAgain,notSent} from '../../shared/signInAgain.js';

const labels={
 grant:['Record consent','Confirm consent','Consent recorded'],
 withdraw:['Withdraw consent','Confirm withdrawal','Consent withdrawn'],
 suppress:['Suppress email','Confirm suppression','Email suppressed'],
 release:['Release suppression','Confirm release','Suppression released']
};
const instructions={
 grant:'Record only an explicit, documented permission for marketing email at this address. An existing CRM record or donation does not establish consent.',
 withdraw:'Record that this address no longer has permission for marketing email. A new documented grant is required to restore it.',
 suppress:'Block this email from marketing plans and mark consent withdrawn. A grant cannot override suppression.',
 release:'Remove the block. Consent stays withdrawn until a new documented grant is recorded.'
};
const statuses={unknown:'Unknown',granted:'Granted',withdrawn:'Withdrawn'};

function Identity({contact}){
 return <div className="mk-identity">
  <strong>{contact.partyName}</strong>
  {contact.recordedName?<div>Recorded under {contact.recordedName}</div>:null}
  <span><bdi>{contact.email}</bdi></span>
  <small>Contact ID <code>{contact.contactId}</code></small>
 </div>;
}

function Status({contact}){
 return <div className="mk-labels">
  {contact.held?<span className="mk-block">Do not contact</span>:null}
  <span>{contact.primary?'Primary':'Secondary'}</span>
  <span>{contact.active?'Active':'Inactive'}</span>
  <span>{statuses[contact.consent]}</span>
  <span className={contact.suppressed?'mk-block':''}>{contact.suppressed?'Suppressed':'Not suppressed'}</span>
  <span className={contact.eligible?'mk-eligible':''}>{contact.eligible?'Eligible for planning':'Not eligible for planning'}</span>
 </div>;
}

export function DecisionDialog({client,contact,access,action,recovery,onClose,onSaved,onRefused}){
 const [reason,setReason]=useState(recovery?.body.reason||''),[pending,setPending]=useState(recovery||null);
 const [busy,setBusy]=useState(false),[error,setError]=useState('');
 const flight=useRef(null),feedback=useRef(null);
 const [title,confirm]=labels[action];
 useEffect(()=>()=>flight.current?.controller.abort(),[client,contact.contactId]);
 useEffect(()=>{if(error)feedback.current?.focus();},[error]);
 function close(){
  const command=flight.current?.command||pending;
  flight.current?.controller.abort();onClose(command);
 }
 async function submit(e){
  e.preventDefault();if(flight.current)return;
  let command;
  try{command=pending||decisionCommand(contact,access,action,reason);}
  catch(err){setError(err.message);return;}
  const controller=new AbortController(),{signal}=controller;
  flight.current={controller,command};setBusy(true);setError('');
  let result;
  try{
   result=await createMarketingApi(client).save(command,signal);
  }catch(err){
   if(signal.aborted)return;
   // A refusal with its own sentence, such as a merged record or a hold: it says what to do, and the form keeps what was typed.
   if(err?.code==='PARTY_MERGED'||err?.code==='CONFLICT_REFUSED'){setPending(null);setError(err.message);}
   else if([401,403,404,409].includes(err?.status)){onRefused(err.status,err);return;}
   else if(err?.status===400){
    setPending(null);setError('Check your reason before submitting this decision again.');
   }else{
    const held=notSent(err,pending);if(!held)setPending(command);setError(held||'Save unconfirmed. Retry the original decision to verify the result.');
   }
  }finally{if(!signal.aborted){flight.current=null;setBusy(false);}}
  if(result&&!signal.aborted)onSaved(command,result);
 }
 return <FundraisingDialog title={title} idPrefix="mk-decision" onClose={close}>
  <form className="mk-form" aria-label={title} onSubmit={submit}>
   <Identity contact={contact}/>
   <p>{instructions[action]}</p>
   <label>Reason<input name="reason" data-autofocus="" required minLength={3} maxLength={500}
    aria-describedby="mk-evidence" value={reason} disabled={Boolean(busy||pending)}
    onChange={e=>{setReason(e.target.value);setError('');}}/></label>
   <small id="mk-evidence">Include a source reference and date. This entry stays in decision history. Leave out private details.</small>
   {busy?<p role="status">Saving decision…</p>:null}
   {error?<p role="alert" className="prod-inline-error" ref={feedback} tabIndex={-1}>{error}</p>:null}
   <div className="fr-actions">
    <button type="submit" disabled={busy} className={['withdraw','suppress'].includes(action)?'prod-danger':''}>{pending?'Retry save':confirm}</button>
    <button type="button" className="prod-secondary" onClick={close}>{pending||busy?'Keep for retry':'Go back'}</button>
   </div>
  </form>
 </FundraisingDialog>;
}

function permissionsNote(row){
 if(row.held)return 'This person is marked do not contact. They are left out of every audience. A yes cannot be recorded until contact is allowed again on their record.';
 if(row.recordedName)return 'This address belongs to an earlier record. It is not used for email. You can withdraw or suppress it here; record new permission on the current record.';
 if(row.earlierWithdrawal)return 'Email permission was withdrawn or blocked on an earlier record of this person.';
 if(!row.active)return 'This record or address is unavailable for a new grant or release.';
 if(row.suppressed)return 'Suppression blocks this address. Releasing it leaves consent withdrawn.';
 if(!row.primary)return 'Only a primary address can receive a new grant.';
 if(row.consent==='unknown'&&row.version)return 'A CRM change invalidated the earlier grant. Verify the current address before recording new consent.';
 if(row.consent==='withdrawn')return 'A new documented grant is required for this address.';
 if(row.eligible)return 'This address meets the current criteria for internal planning.';
 return 'No explicit permission has been recorded for this address.';
}
function failure(status,cause){
 if(status===401||status===403||signInAgain(cause))return signInAgain(cause)||'Sign out and sign in again, then check your access to Marketing.';
 if(status===409)return 'The contact or its permission has changed. Reload to check the current address and decision history before continuing.';
 if(status===404)return 'This email contact is unavailable. Return to contacts to check the current record.';
 return 'Could not verify email permissions. Reload to try again.';
}

export function MarketingSession({client,access}){
 const [view,setView]=useState({loading:true}),[query,setQuery]=useState(''),[selection,setSelection]=useState({q:'',page:1});
 const [dialog,setDialog]=useState(null),[pending,setPending]=useState(null);
 const flight=useRef(null),heading=useRef(null),feedback=useRef(null),results=useRef(null);
 const hold=useLoadFocus();
 const canWrite=mayManage(access);
 const [section,setSection]=useState('permissions'),[recovering,setRecovering]=useState(false);
 const locked=Boolean(pending||recovering);
 function switchSection(next){
  if(locked||next===section)return;
  flight.current?.abort();setSection(next);setView({idle:true});setQuery('');
  if(next==='permissions')return load();
 }
 async function load(target={},saved=null){
  flight.current?.abort();hold.start(!saved||saved===view.saved);
  const controller=new AbortController(),{signal}=controller;
  flight.current=controller;setDialog(null);setPending(null);setView({target,loading:true});
  const {q='',page=1,contactId,version}=target;
  try{
   const api=createMarketingApi(client);
   if(!contactId){
    setSelection({q,page});
    const data=await api.list(q,page,signal);
    if(signal.aborted)return;
    hold.settle();setView({target,list:data});
    return;
   }
   const detail=await api.detail(contactId,page,signal);
   if(signal.aborted)return;
   hold.settle();
   if(version!==undefined&&detail.contact.version!==version){
    setView({target:{contactId},error:'Decision history changed while you were reading it. Reload to review the latest entries.'});return;
   }
   const notice=saved?verifyDecision(detail,saved.command,saved.result):'';
   setView({target,detail,notice});
  }catch(err){
   if(signal.aborted)return;
   hold.settle();setView({target,saved,error:(saved?'Decision accepted. Reload to confirm the latest permission. ':'')+failure(err?.status,err)});
  }finally{if(flight.current===controller)flight.current=null;}
 }
 useEffect(()=>{load();return ()=>flight.current?.abort();},[client]);
 useEffect(()=>{
  const free=hold.claim();
  // Keep keyboard focus in the task guide when a background read finishes.
  if(globalThis.document?.activeElement?.matches?.('#production-main:has(> .guided-tips),.guided-tips *'))return;
  if(free&&!view.loading&&!view.idle)(feedback.current||heading.current||(!view.target?.search?results.current:null))?.focus();
 },[view,pending]);
 function changeQuery(e){
  flight.current?.abort();setQuery(e.target.value);setView({idle:true});
 }
 function search(e){e.preventDefault();return load({q:query.trim(),page:1,search:true});}
 function close(command){setPending(command||null);setDialog(null);}
 function refuse(status,cause){
  setDialog(null);setPending(null);setView({target:{contactId:view.detail.contact.contactId},error:failure(status,cause)});
 }
 const {target,list,detail}=view;
 const contact=detail?.contact;
 const historyPage=page=>load({contactId:contact.contactId,page,version:contact.version});
 return <section className="fr-workspace mk-workspace" aria-label="Marketing">
  <header className="fr-header prod-page-head">
   <div><h1>Marketing</h1><p>Manage email permissions and plan audiences and messages.</p></div>
   {!canWrite?<div className="mk-labels"><span>Read-only</span></div>:null}
  </header>
  <nav className="mk-nav" aria-label="Marketing sections">
   {Object.entries({permissions:'Email permissions',audiences:'Audiences',templates:'Templates',campaigns:'Campaigns'}).map(([value,label])=>
    <button type="button" key={value} aria-pressed={section===value} disabled={locked}
     className={section===value?'':'prod-secondary'} onClick={()=>switchSection(value)}>{label}</button>)}
  </nav>
  {section==='campaigns'?<MarketingCampaigns {...{client,access}} onRecovery={setRecovering}/>:section!=='permissions'?<MarketingDefinitions key={section} kind={section} {...{client,access}} onRecovery={setRecovering}/>:<>
  {pending?<div className="fr-note mk-stack" role="alert" tabIndex={-1} ref={feedback}>
   Save unconfirmed. Resume the original decision before leaving Marketing.
   <div><button type="button" onClick={()=>setDialog(pending.body.action)}>Resume save</button></div>
  </div>:null}
  {!target?.contactId&&!pending?<div className="mk-panel mk-stack">
   <h2>Email permissions</h2>
   <form className="mk-search" role="search" aria-label="Email contacts" onSubmit={search}>
    <label>Find a contact<input type="search" value={query} maxLength={320} autoComplete="off"
     placeholder="Name or email address" onChange={changeQuery}/></label>
    <button type="submit">Search</button>
   </form>
   {list?<div className="mk-stack">
    <p role="status" ref={results} tabIndex={-1}>{list.contacts.length?
     'Page '+list.page+' · '+list.contacts.length+(list.contacts.length===1?' address':' addresses'):selection.q?'No matching email contacts.':'No email contacts on this page.'}</p>
    {list.contacts.length?<ul className="mk-list" aria-label="Email contacts">
     {list.contacts.map(row=><li key={row.contactId} className="mk-line">
      <div className="mk-stack" id={'mk-'+row.contactId}>
       <Identity contact={row}/><Status contact={row}/>
      </div>
      <button type="button" className="prod-secondary" aria-describedby={'mk-'+row.contactId}
       onClick={()=>load({contactId:row.contactId})}>Review permission</button>
     </li>)}
    </ul>:null}
    {list.page>1||list.hasMore?<div className="fr-actions">
     {list.page>1?<button type="button" className="prod-secondary" onClick={()=>load({...selection,page:list.page-1})}>Previous contacts</button>:null}
     {list.hasMore?<button type="button" onClick={()=>load({...selection,page:list.page+1})}>Next contacts</button>:null}
    </div>:null}
   </div>:null}
  </div>:null}
  {view.loading?<p role="status">Loading email permissions…</p>:null}
  {view.error?<div className="prod-inline-error mk-stack" role="alert" tabIndex={-1} ref={feedback}>
   {view.error}
   <div className="fr-actions">
    <button type="button" onClick={()=>load(target,view.saved)}>Reload</button>
    {target.contactId?<button type="button" className="prod-secondary" onClick={()=>load(selection)}>Back to contacts</button>:null}
   </div>
  </div>:null}
  {!pending&&detail?<section aria-label="Email permission" className="mk-stack">
   <div className="fr-actions">
    <button type="button" className="prod-secondary" onClick={()=>load(selection)}>Back to contacts</button>
    <button type="button" className="prod-secondary" onClick={()=>load({contactId:contact.contactId})}>Refresh permission</button>
   </div>
   {view.notice?<p className="fr-saved" role="status" tabIndex={-1} ref={feedback}>{view.notice}</p>:null}
   <div className="mk-panel mk-stack">
    <h2 ref={heading} tabIndex={-1}>Email permission</h2>
    <Identity contact={contact}/>
    <small>CRM record ID <code>{contact.partyId}</code> · Current contact version {contact.contactVersion}</small>
    <Status contact={contact}/>
    <p>{permissionsNote(contact)}</p>
    {canWrite?<div className="fr-actions">{decisionsFor(contact,access).map((action,i)=>
     <button type="button" className={i===0?'':'prod-secondary'} key={action} onClick={()=>setDialog(action)}>{labels[action][0]}</button>)}</div>:null}
   </div>
   <section className="mk-panel mk-stack" aria-label="Decision history">
    <div className="mk-line"><h3>Decision history</h3><small>Page {detail.page} · {contact.version} {contact.version===1?'decision':'decisions'}</small></div>
    {detail.events.length?<><p>Newest first. Earlier entries may concern a previous address on this CRM contact.</p>
     <ol className="mk-list">{detail.events.map(item=><li key={item.version} className="mk-identity">
      <div className="mk-line">
       <strong>{labels[item.action][2]}</strong>
       <time dateTime={item.at}>{zonedTime(item.at,access.timeZone,access.locale)}</time>
      </div>
      {item.contactVersion!==contact.contactVersion?<div className="mk-identity">
       <strong>Earlier contact version</strong>
       <span>{item.action==='grant'?'This grant does not apply to the current contact version.':'This decision was recorded before the contact changed.'}</span>
      </div>:null}
      <p>{item.reason}</p>
      <small>Decision {item.version} · Contact version {item.contactVersion} · {item.chosenBy?`Recorded by the ${item.chosenBy}, as their own choice`:<>Recorded by <code>{item.actorIdentityId}</code></>}</small>
     </li>)}</ol></>:<p>No recorded decisions.</p>}
    {detail.page>1||detail.hasMore?<div className="fr-actions">
     {detail.page>1?<button type="button" className="prod-secondary" onClick={()=>historyPage(detail.page-1)}>Newer decisions</button>:null}
     {detail.hasMore?<button type="button" onClick={()=>historyPage(detail.page+1)}>Older decisions</button>:null}
    </div>:null}
   </section>
  </section>:null}
  {dialog?<DecisionDialog {...{client,contact,access}} action={dialog} recovery={pending} onClose={close} onRefused={refuse}
   onSaved={(command,result)=>load({contactId:command.contactId},{command,result})}/>:null}
  </>}
 </section>;
}

export default function MarketingWorkspace({client,access}){
 if(!['owner','admin','staff'].includes(access?.role)||client.synthetic){
  return <section aria-label="Marketing"><h1>Marketing</h1><p role="alert">Marketing is unavailable in this workspace.</p></section>;
 }
 const scope=[access.role,Boolean(access.admin),Boolean(access.writable)].join('-');
 return <MarketingSession key={scope} {...{client,access}}/>;
}
