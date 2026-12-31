import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import FundraisingDialog from './FundraisingDialog.jsx';
import {formatDues} from './MembershipDuesApi.js';
import {ACTIONS,METHODS,createOfflinePaymentsApi,paymentCommand,referenceLabel} from './OfflinePaymentsApi.js';
import {paymentStatusWords} from '../../shared/paymentStatus.js';
import {SIGN_IN_AGAIN,notSent} from '../../shared/signInAgain.js';
import {zonedTime} from './workspaceTime.js';

const money=(currency,minor)=>currency+' '+formatDues(minor,currency);
// A sign-in that is merely too old keeps the screen; any other refusal of access clears it.
const denied=err=>[401,403,404].includes(err?.status)&&err.code!==SIGN_IN_AGAIN;
const TITLES={record:'Record payment',correct:'Correct payment',return:'Record money returned',void:'Void payment'};
const SAVED={record:'Payment recorded.',correct:'Payment corrected.',return:'Money returned was recorded.',void:'Payment voided.'};
const SUBMIT={record:'Record payment',correct:'Save correction',return:'Record return',void:'Confirm void'};
// What the money is for, in the words of each kind.
const KINDS={
 dues:{source:'this term',module:'Membership',back:'Back to dues',earlier:'from earlier dues in another currency'},
 registration:{source:'this registration',module:'Events',back:null,earlier:'in another currency'}
};

// The amount above counts only money recorded by hand. These statuses cannot arise without a linked provider payment.
function providerLinked({status,heldMinor,dueMinor,heldOther}){
 return status==='disputed'||status==='settled_zero'||(status==='paid'&&heldMinor<dueMinor)||
  (status==='refund_due'&&heldMinor<=dueMinor)||(status==='review'&&!heldOther.length);
}

function Details({row}){
 return <>
  <span>{METHODS[row.method]}{row.reference?' · '+referenceLabel(row.method).replace(' (optional)','')+' '+row.reference:''}</span>
  <span>Received {row.receivedOn}</span>
  {row.returnedMinor?<span>Returned {money(row.currency,row.returnedMinor)} on {row.returnedOn}</span>:null}
 </>;
}
function startingFields(action,list,payment){
 if(action==='record')return {amount:formatDues(Math.max(list.dueMinor-list.heldMinor,0),list.currency),method:'',reference:'',receivedOn:list.today};
 if(action==='correct')return {amount:formatDues(payment.amountMinor,payment.currency),method:payment.method,reference:payment.reference||'',
  receivedOn:payment.receivedOn,reason:''};
 if(action==='return')return {amount:formatDues(payment.amountMinor-payment.returnedMinor,payment.currency),returnedOn:list.today,reason:''};
 return {reason:''};
}

export default function OfflinePayments({client,access,source,about,onBack,onRecovery,onRefused,children}){
 const [view,setView]=useState({loading:true}),[dialog,setDialog]=useState(null),[pending,setPending]=useState(null);
 const [busy,setBusy]=useState(false),[error,setError]=useState(null),[warning,setWarning]=useState('');
 const read=useRef(null),write=useRef(null),focus=useRef(null),alert=useRef(null),warned=useRef(null),stale=useRef(false);
 const sender=useRef(null),dismissed=useRef(false);
 const hold=useLoadFocus();
 const words=KINDS[source.kind],forRegistration=source.kind==='registration';
 // `quiet` leaves focus where it is: the registration screen holds it when this panel first loads.
 async function load(page=1,{notice='',trail=null,quiet=false}={}){
  read.current?.abort();hold.start(!notice);const controller=new AbortController(),{signal}=controller;
  read.current=controller;setView({loading:true,page});
  try{
   const api=createOfflinePaymentsApi(client);
   if(trail){
    const history=await api.history(trail.paymentId,trail.page,signal);
    if(signal.aborted)return;
    hold.settle();setView({history,page});
    return;
   }
   const data=await api.list(source,page,signal);
   if(signal.aborted)return;
   hold.settle();setView({data,page,notice,quiet});
  }catch(err){
   if(signal.aborted)return;
   if(denied(err)){onRefused(err.status);return;}
   const message=err?.code===SIGN_IN_AGAIN?err.message:'Could not load payments. Try again.';
   hold.settle();setView({page,trail,error:(notice?'Change accepted. ':'')+message});
  }
 }
 useEffect(()=>{load(1,{quiet:forRegistration});return ()=>{read.current?.abort();write.current?.controller.abort();};},
  [client,source.enrollmentId,source.termVersion,source.eventId,source.registrationId]);
 useEffect(()=>{if(hold.claim()&&!dialog&&!view.loading&&!(view.quiet&&!pending))focus.current?.focus();},[view,pending]);
 useEffect(()=>{if(error)alert.current?.focus();},[error]);
 useEffect(()=>{
  if(warning)warned.current?.focus();
  else if(dismissed.current){dismissed.current=false;sender.current?.focus();}
 },[warning]);

 const {data,history,page=1}=view;
 function open(action,payment=null){
  setError(null);setWarning('');stale.current=false;setDialog({action,payment,list:data,fields:startingFields(action,data,payment)});
 }
 function close(){
  const command=write.current?.command||pending?.command;
  write.current?.controller.abort();write.current=null;
  setBusy(false);setError(null);setWarning('');setDialog(null);
  setPending(command?{dialog,command}:null);onRecovery(Boolean(command));
  if(!command&&stale.current){stale.current=false;load(page);}
 }
 async function submit(e){
  e.preventDefault();if(write.current)return;
  const {action,payment,list,fields}=dialog,retrying=Boolean(pending);
  let command;
  try{command=pending?.command||paymentCommand(action,{source,list,payment},fields,Boolean(warning));}
  catch(err){setError({text:err.message});return;}
  const controller=new AbortController(),{signal}=controller;
  write.current={command,controller};setBusy(true);setError(null);onRecovery(true);
  let result;
  try{result=await createOfflinePaymentsApi(client).save(command,signal);}
  catch(err){
   if(signal.aborted)return;
   if(denied(err)){
    // The screen is cleared, so the warning about the first save travels with the refusal.
    onRecovery(false);
    onRefused(err.status,retrying&&[403,404].includes(err.status)?
     'The earlier save is still unconfirmed. Check the payments list once you have access.':undefined);
    return;
   }
   // A refused retry says nothing about the first save when the sign-in is old, or when a conflict gives no rule:
   // the first request may still have been finishing. Keep the same request.
   const unsure=retrying&&(err?.code===SIGN_IN_AGAIN||(err?.status===409&&err.code==='REQUEST_REFUSED'));
   if(!unsure&&[400,403,409].includes(err?.status)){
    // Nothing was saved, so the next try may be a new request.
    onRecovery(false);setPending(null);
    // Someone else changed this, so closing the form reads it again.
    stale.current=err.status===409;
    if(err.code==='PAYMENT_DUPLICATE')setWarning(err.message);
    else{
     setWarning('');
     setError({text:err.code==='CONFLICT_REFUSED'||err.code===SIGN_IN_AGAIN?err.message:
      err.status===400?'Check the payment details before trying again.':'This payment changed. Go back and check it before continuing.'});
    }
   }else{
    // A first request refused for an old sign-in was not sent: the form is simply kept.
    const held=notSent(err,retrying);
    setWarning('');if(held&&!retrying)onRecovery(false);else setPending({dialog,command});
    setError({text:held||'Save unconfirmed. Retry the original request to verify the result.'});
   }
  }finally{if(!signal.aborted){write.current=null;setBusy(false);}}
  if(!result||signal.aborted)return;
  setPending(null);setWarning('');setDialog(null);onRecovery(false);
  // A new payment is listed first.
  return load(command.action==='record'?1:page,{notice:SAVED[command.action]});
 }
 function bind(name){
  return {name,value:dialog.fields[name],disabled:Boolean(busy||pending),
   onChange:e=>{const {value}=e.target;setDialog(old=>({...old,fields:{...old.fields,[name]:value}}));setError(null);setWarning('');}};
 }
 const changeable=data&&data.status!=='unavailable';
 const trail=(paymentId,n=1)=>load(page,{trail:{paymentId,page:n}});
 const action=dialog?.action;
 return <section className="mb-stack" aria-label={'Payments for '+words.source}>
  <div className="mb-line">
   <h4 ref={data&&!view.notice&&!pending?focus:history?focus:null} tabIndex={-1}>{history?'Payment history':'Payments'}</h4>
   {pending||busy?null:history?<button type="button" className="prod-secondary" onClick={()=>load(page)}>Back to payments</button>:
    words.back?<button type="button" className="prod-secondary" onClick={onBack}>{words.back}</button>:null}
  </div>
  {children}
  {view.loading?<p role="status">Checking payments…</p>:null}
  {view.error?<div role="alert" className="prod-inline-error mb-stack" ref={focus} tabIndex={-1}>
   {view.error}
   <div><button type="button" onClick={()=>load(page,{trail:view.trail})}>Try again</button></div>
  </div>:null}
  {view.notice&&!pending?<p role="status" className="fr-saved" ref={focus} tabIndex={-1}>{view.notice}</p>:null}
  {pending&&!dialog?<div role="alert" className="fr-note mb-stack" ref={focus} tabIndex={-1}>
   Save unconfirmed. Resume the original request before leaving {words.module}.
   <div><button type="button" onClick={()=>setDialog(pending.dialog)}>Resume save</button></div>
  </div>:null}
  {data&&!pending?<>
   {data.currency?<strong>{providerLinked(data)?'Recorded by hand:':'Paid'} {money(data.currency,data.heldMinor)} of {money(data.currency,data.dueMinor)}</strong>:null}
   {providerLinked(data)?<p>A provider payment is linked to {words.source}. It is not included in this amount.</p>:null}
   {data.heldOther.map(other=><p key={other.currency}>Also holding {money(other.currency,other.heldMinor)} {words.earlier}.</p>)}
   {data.heldOther.length&&data.dueMinor>0&&data.status!=='unavailable'&&access.writable?
    <p>To record {data.currency}, first record that money as returned, or void it if it was entered by mistake.</p>:null}
   {forRegistration&&data.currency&&data.heldMinor>data.dueMinor?
    <p className="fr-note">You are holding {money(data.currency,data.heldMinor-data.dueMinor)} more than is owed. Record money returned if you give it back.</p>:null}
   {data.status==='unavailable'?<p>Payments is paused, so these payments can only be read.</p>:null}
   {access.writable?null:<p>{words.module} is paused. Turn it on to record a payment.</p>}
   <div className="mb-labels"><span>{paymentStatusWords(source.kind,data.status)}</span></div>
   {data.canRecord?<div className="fr-actions"><button type="button" onClick={()=>open('record')}>Record payment</button></div>:null}
   {data.payments.length?<ul className="mb-list" aria-label="Payments">{data.payments.map(row=>{
    const about='mb-pay-'+row.paymentId,live=changeable&&row.status==='received';
    return <li key={row.paymentId} className="mb-stack">
     <div className="mb-identity" id={about}>
      <div className="mb-line">
       <strong>{money(row.currency,row.amountMinor)}</strong>
       <div className="mb-labels"><span>{row.status==='void'?'Void':'Received'}</span></div>
      </div>
      <Details row={row}/>
     </div>
     <div className="fr-actions">
      {live&&!row.returnedMinor?<button type="button" className="prod-secondary" aria-describedby={about} onClick={()=>open('correct',row)}>Correct</button>:null}
      {live&&row.returnedMinor<row.amountMinor?<button type="button" className="prod-secondary" aria-describedby={about} onClick={()=>open('return',row)}>Record money returned</button>:null}
      {live?<button type="button" className="prod-secondary" aria-describedby={about} onClick={()=>open('void',row)}>Void</button>:null}
      <button type="button" className="prod-secondary" aria-describedby={about} onClick={()=>trail(row.paymentId)}>History</button>
     </div>
    </li>;
   })}</ul>:<p>No payments recorded for {words.source}.</p>}
   <div className="fr-actions">
    {page>1?<button type="button" className="prod-secondary" onClick={()=>load(page-1)}>Newer payments</button>:null}
    {data.hasMore?<button type="button" onClick={()=>load(page+1)}>Older payments</button>:null}
   </div>
  </>:null}
  {history?<>
   <small>Page {history.page} · Newest change first</small>
   <ol className="mb-list">{history.events.map(row=><li key={row.version} className="mb-identity">
    <div className="mb-line"><strong>{ACTIONS[row.action]}</strong><strong>{money(row.currency,row.amountMinor)}</strong></div>
    <Details row={row}/>
    {row.reason?<p>{row.reason}</p>:null}
    <small>Recorded by <code>{row.actorIdentityId}</code> · <time dateTime={row.at}>{zonedTime(row.at,access.timeZone,access.locale)}</time></small>
   </li>)}</ol>
   <div className="fr-actions">
    {history.page>1?<button type="button" className="prod-secondary" onClick={()=>trail(history.paymentId,history.page-1)}>Newer changes</button>:null}
    {history.hasMore?<button type="button" onClick={()=>trail(history.paymentId,history.page+1)}>Older changes</button>:null}
   </div>
  </>:null}
  {dialog?<FundraisingDialog title={TITLES[action]} idPrefix="mb-payment" onClose={close}>
   <form className="mb-form" noValidate onSubmit={submit}>
    {about}
    {dialog.payment?<div className="mb-identity"><strong>{money(dialog.payment.currency,dialog.payment.amountMinor)}</strong><Details row={dialog.payment}/></div>:null}
    {action==='void'?<p>Use this only if the payment was entered by mistake. If money was given back, record money returned instead.</p>:null}
    {action==='return'?<p>This records money you already gave back or a cheque that bounced. It does not send money.</p>:null}
    {action!=='void'?<label>{'Amount ('+(dialog.payment?.currency||dialog.list.currency)+')'}
     <input type="text" inputMode="decimal" maxLength={40} autoComplete="off" data-autofocus="" {...bind('amount')}/></label>:null}
    {action==='record'||action==='correct'?<>
     <label>Method<select aria-label="Method" {...bind('method')}>
      <option value="">Choose a method</option>
      {Object.entries(METHODS).map(([value,label])=><option key={value} value={value}>{label}</option>)}
     </select></label>
     <label>{referenceLabel(dialog.fields.method)}<input type="text" maxLength={80} autoComplete="off" aria-describedby="mb-payment-hint" {...bind('reference')}/></label>
     <small id="mb-payment-hint">Never enter card or bank account numbers.</small>
     <label>Date received<input type="date" min="2000-01-01" max={dialog.list.today} {...bind('receivedOn')}/></label>
    </>:null}
    {action==='return'?<label>Date returned<input type="date" min={dialog.payment.returnedOn||dialog.payment.receivedOn} max={dialog.list.today} {...bind('returnedOn')}/></label>:null}
    {action!=='record'?<>
     <label>Reason<input maxLength={500} data-autofocus={action==='void'?'':undefined} {...bind('reason')}/></label>
     <small>Use 3 to 500 characters. Leave payment details out of this permanent record.</small>
    </>:null}
    {action==='record'?<p>This records money you already received. It does not collect a payment or create a receipt.</p>:null}
    {busy?<p role="status">Saving…</p>:null}
    {error?<div className="prod-inline-error" role="alert" tabIndex={-1} ref={alert}>{error.text}</div>:null}
    {warning?<div className="fr-note mb-stack" role="alert" tabIndex={-1} ref={warned}>
     {warning}
     <div className="fr-actions">
      <button type="submit" disabled={busy}>{action==='record'?'Record anyway':'Save anyway'}</button>
      <button type="button" className="prod-secondary" onClick={()=>{dismissed.current=true;setWarning('');}}>Go back</button>
     </div>
    </div>:<div className="fr-actions">
     <button type="submit" ref={sender} disabled={busy} className={action==='void'?'prod-danger':''}>{pending?'Retry save':SUBMIT[action]}</button>
     <button type="button" className="prod-secondary" onClick={close}>{pending||busy?'Keep for retry':'Go back'}</button>
    </div>}
   </form>
  </FundraisingDialog>:null}
 </section>;
}
export {OfflinePayments};
