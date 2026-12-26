import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import FundraisingDialog from './FundraisingDialog.jsx';
import {accessFor} from './MembershipApi.js';
import {currencies,formatDues,duesCommand,createDuesApi,verifyDuesSaved} from './MembershipDuesApi.js';
import {salesScale} from '../../shared/salesMoney.js';
import './MembershipDues.css';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';

const amount=row=>row.currency+' '+formatDues(row.amountMinor,row.currency);
const format=new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeStyle:'short',timeZone:'UTC'});
const denied=err=>[401,403,404].includes(err?.status);
function Decision({item}){
 return <div className="mb-identity">
  <div className="mb-line">
   <strong>{amount(item)}</strong>
   <div className="mb-labels"><span>{item.status==='void'?'Void':'Assessed'}</span><span>Decision {item.version}</span></div>
  </div>
  <p>{item.reason}</p>
  <small>Recorded by <code>{item.actorIdentityId}</code> · <time dateTime={item.at}>{format.format(new Date(item.at))} UTC</time></small>
 </div>;
}
function Term({term}){
 return <div className="mb-identity">
  <h4 id={'mb-dues-'+term.termVersion}>Term {term.termVersion}</h4>
  <span>{term.planName} · {term.startsOn} through {term.endsOn} inclusive</span>
 </div>;
}
export function MembershipDues({client,access,enrollment,onRecovery,onRefused}){
 const {terms}=useWording(),gift=lower(terms.gift.singular);
 const [view,setView]=useState({loading:true}),[chosen,setChosen]=useState(null),[pending,setPending]=useState(null);
 const [fields,setFields]=useState({}),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const read=useRef(null),write=useRef(null),focus=useRef(null),alert=useRef(null);
 const hold=useLoadFocus();
 const allowed=Boolean(access?.admin&&['owner','admin'].includes(access.role)),writable=accessFor(access).plans;
 async function load(page=1,saved=null,history=null,manual=true){
  read.current?.abort();hold.start(!saved||saved===view.saved);const controller=new AbortController(),{signal}=controller;
  read.current=controller;setView({loading:true});
  try{
   const api=createDuesApi(client);
   if(history){
    const trail=await api.history(enrollment,history.term,history.page,signal);
    if(signal.aborted)return;
    hold.settle();setView({trail,term:history.term,page,manual});
    return;
   }
   const data=await api.list(enrollment,page,signal);
   if(signal.aborted)return;
   hold.settle();
   const notice=saved?verifyDuesSaved(data,saved):'';
   setView({data,page,notice,manual});
  }catch(err){
   if(signal.aborted)return;
   if(denied(err)){onRefused(err.status);return;}
   const message=err?.status===409?'This enrollment changed. Refresh enrollment to review the current terms.':
    'Could not verify the latest decisions. Refresh dues before continuing.';
   hold.settle();setView({page,saved,manual,error:(saved?'Change accepted. ':'')+message});
  }
 }
 useEffect(()=>{
  if(allowed)load(1,null,null,false);
  return ()=>{read.current?.abort();write.current?.controller.abort();};
 },[client,enrollment.enrollmentId,enrollment.version,allowed]);
 useEffect(()=>{const free=hold.claim();if(free&&!chosen&&(pending||view.manual))focus.current?.focus();},[pending,chosen,view]);
 useEffect(()=>{if(error)alert.current?.focus();},[error]);
 if(!allowed)return null;
 function open(term){
  setFields({currency:'',amount:'',reason:''});setError('');setChosen(term);
 }
 function close(){
  const command=write.current?.command||pending?.command;
  write.current?.controller.abort();write.current=null;
  setBusy(false);setError('');setChosen(null);
  setPending(command?{term:chosen,command}:null);onRecovery(Boolean(command));
 }
 const voiding=chosen?.assessment?.status==='assessed';
 async function submit(e){
  e.preventDefault();if(write.current||!writable)return;
  let command;
  try{command=pending?.command||duesCommand(access,enrollment,chosen,voiding?'void':'assess',fields);}
  catch(err){setError(err.message);return;}
  const controller=new AbortController(),{signal}=controller;
  write.current={command,controller};setBusy(true);setError('');onRecovery(true);
  let result;
  try{result=await createDuesApi(client).save(command,signal);}
  catch(err){
   if(signal.aborted)return;
   if(denied(err)){onRecovery(false);onRefused(err.status);return;}
   if([400,409].includes(err?.status)){
    onRecovery(false);setPending(null);setChosen(null);
    setView({page:view.page,manual:true,error:err.status===409?
     'The enrollment or assessment changed. Refresh enrollment and check the latest decisions.':'Check the amount, currency and reason before trying again.'});
   }else{
    setPending({term:chosen,command});setError('Save unconfirmed. Retry the original request to verify the result.');
   }
  }finally{if(!signal.aborted){write.current=null;setBusy(false);}}
  if(!result||signal.aborted)return;
  setPending(null);setChosen(null);onRecovery(false);
  return load(view.page,{command,result});
 }
 function bind(name){
  return {name,required:true,value:fields[name],disabled:Boolean(busy||pending),
   onChange:e=>{setFields({...fields,[name]:e.target.value});setError('');}};
 }
 const {data,page,term,trail}=view;
 const scale=salesScale(fields.currency);
 const assess=enrollment.partyActive&&enrollment.status!=='cancelled';
 const history=(term,n=1)=>load(page,null,{term,page:n});
 return <section className="mb-panel mb-stack mb-dues" aria-label="Membership dues">
  <div className="mb-line">
   <h3 ref={view.notice||view.error||pending||trail?null:focus} tabIndex={-1}>Membership dues</h3>
   {!pending&&!view.loading&&!trail?<button type="button" className="prod-secondary" onClick={()=>load(page,view.saved)}>Refresh dues</button>:null}
  </div>
  <p>Internal assessments only. No payment is collected, {gift==='payment'?'no receipt':`no ${gift} or receipt`} is created, and program access stays unchanged.</p>
  {view.loading?<p role="status">Checking dues…</p>:null}
  {view.error?<p role="alert" className="prod-inline-error" ref={focus} tabIndex={-1}>{view.error}</p>:null}
  {view.notice&&!pending?<p role="status" className="fr-saved" ref={focus} tabIndex={-1}>{view.notice}</p>:null}
  {pending&&!chosen?<div role="alert" className="fr-note mb-stack" ref={focus} tabIndex={-1}>
   Save unconfirmed. Resume the original request before leaving Membership.
   <div><button type="button" onClick={()=>setChosen(pending.term)}>Resume save</button></div>
  </div>:null}
  {data&&!pending?<>
   <h4>Assessed totals</h4>
   {data.totals.length?<dl className="mb-dues-totals" aria-label="Assessed totals">
    {data.totals.map(total=><div key={total.currency}><dt>{total.currency}</dt><dd>{formatDues(total.assessedMinor,total.currency)}</dd></div>)}
   </dl>:<p>No current assessments.</p>}
   <small>All terms, excluding voids. Currencies are kept separate. These amounts do not show payment status.</small>
   {!assess?<p className="fr-note">New assessments are unavailable on this enrollment. Prior assessments remain in place until explicitly voided.</p>:null}
   <div className="mb-line"><h4>Dues by term</h4><small>Page {page} · Newest first</small></div>
   <ul className="mb-list" aria-label="Dues by term">{data.terms.map(item=>{
    const assessed=item.assessment?.status==='assessed';
    return <li key={item.termVersion} className="mb-stack">
     <Term term={item}/>
     {item.assessment?<Decision item={item.assessment}/>:<span>Not assessed</span>}
     <div className="fr-actions">
      {writable&&(assessed||assess)?<button type="button" className={assessed?'prod-secondary':''} aria-describedby={'mb-dues-'+item.termVersion}
       onClick={()=>open(item)}>{assessed?'Void dues':'Assess dues'}</button>:null}
      {item.assessment?<button type="button" className="prod-secondary" aria-describedby={'mb-dues-'+item.termVersion}
       onClick={()=>history(item)}>Dues history</button>:null}
     </div>
    </li>;
   })}</ul>
   <div className="fr-actions">
    {page>1?<button type="button" className="prod-secondary" onClick={()=>load(page-1)}>Newer dues terms</button>:null}
    {data.hasMore?<button type="button" onClick={()=>load(page+1)}>Older dues terms</button>:null}
   </div>
  </>:null}
  {trail?<section className="mb-stack" aria-label="Dues history">
   <div className="mb-line">
    <h4 ref={focus} tabIndex={-1}>Dues history</h4>
    <button type="button" className="prod-secondary" onClick={()=>load(page)}>Back to dues</button>
   </div>
   <Term term={term}/>
   <small>Page {trail.page} · Newest decision first</small>
   <ol className="mb-list">{trail.events.map(item=><li key={item.version}><Decision item={item}/></li>)}</ol>
   <div className="fr-actions">
    {trail.page>1?<button type="button" className="prod-secondary" onClick={()=>history(term,trail.page-1)}>Newer decisions</button>:null}
    {trail.hasMore?<button type="button" onClick={()=>history(term,trail.page+1)}>Older decisions</button>:null}
   </div>
  </section>:null}
  {chosen?<FundraisingDialog title={voiding?'Void dues':'Assess dues'} idPrefix="mb-assessment" onClose={close}>
   <form className="mb-form" onSubmit={submit}>
    <strong>{enrollment.partyName} · {chosen.planName}</strong>
    {enrollment.recordedName?<div>Recorded under {enrollment.recordedName}</div>:null}
    <small>CRM record ID <code>{enrollment.partyId}</code></small>
    <span>Term {chosen.termVersion} · {chosen.startsOn} through {chosen.endsOn} inclusive</span>
    {voiding?<>
     <strong>{amount(chosen.assessment)}</strong>
     <p>Void this exact assessment. Its history remains. This does not issue a refund.</p>
    </>:<>
     <p>Record an internal amount for this term. No collection or payment will occur.</p>
     <label>Currency<select data-autofocus="" aria-label="Currency" {...bind('currency')}>
      <option value="">Choose a currency</option>
      {currencies.map(code=><option key={code} value={code}>{code}</option>)}
     </select></label>
     <label>Amount<input type="text" inputMode="decimal" maxLength={40} autoComplete="off" aria-describedby="mb-amount-help" {...bind('amount')}/></label>
     <small id="mb-amount-help">{scale===null?'Select a currency to see the allowed precision.':scale===0?'Whole units only.':'Use up to '+scale+' decimal places.'}</small>
    </>}
    <label>Reason<input minLength={3} maxLength={500} data-autofocus={voiding?'':undefined} {...bind('reason')}/></label>
    <small>Use 3 to 500 characters. Leave payment details out of this permanent record.</small>
    {busy?<p role="status">Saving decision…</p>:null}
    {error?<div className="prod-inline-error" role="alert" tabIndex={-1} ref={alert}>{error}</div>:null}
    <div className="fr-actions">
     <button type="submit" disabled={busy} className={voiding?'prod-danger':''}>{pending?'Retry save':voiding?'Confirm void':'Confirm assessment'}</button>
     <button type="button" className="prod-secondary" onClick={close}>{pending||busy?'Keep for retry':'Go back'}</button>
    </div>
   </form>
  </FundraisingDialog>:null}
 </section>;
}
