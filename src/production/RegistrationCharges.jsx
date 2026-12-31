import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import FundraisingDialog from './FundraisingDialog.jsx';
import OfflinePayments from './OfflinePayments.jsx';
import {createOfflinePaymentsApi} from './OfflinePaymentsApi.js';
import {createChargesApi,creditCommand} from './RegistrationChargesApi.js';
import {money,registrationLabels} from './EventsApi.js';
import {SIGN_IN_AGAIN,notSent} from '../../shared/signInAgain.js';
import {zonedTime} from './workspaceTime.js';
import './Membership.css';

const TITLES={credit:'Give a credit',reverse:'Reverse credit'};
const SAVED={credit:'Credit recorded.',reverse:'Credit reversed.'};
const RELOADED='Credits reloaded.';
// A sign-in that is merely too old keeps the screen; any other refusal of access clears it.
const denied=err=>[401,403,404].includes(err?.status)&&err.code!==SIGN_IN_AGAIN;

// Price, credits and amount owed for one registration, with the money recorded by hand.
export function RegistrationCharges({client,access,eventId,registration,ticketName,onBack}){
 const {registrationId,displayName,partyId,status}=registration;
 const [view,setView]=useState({loading:true}),[payments,setPayments]=useState(null),[refused,setRefused]=useState('');
 const [dialog,setDialog]=useState(null),[pending,setPending]=useState(null),[paymentPending,setPaymentPending]=useState(false);
 const [busy,setBusy]=useState(false),[error,setError]=useState('');
 // Raised after each saved credit, so the payments panel below reads the amount owed again.
 const [saves,setSaves]=useState(0);
 const read=useRef(null),write=useRef(null),check=useRef(null),heading=useRef(null),focus=useRef(null),alert=useRef(null),refusal=useRef(null);
 const hold=useLoadFocus();
 function refuse(code,extra){
  setDialog(null);setPending(null);setPaymentPending(false);
  setRefused((code===404?'This registration could not be found.':'Check your sign-in and access to Events.')+(extra?' '+extra:''));
 }
 async function load(page=1,notice=''){
  read.current?.abort();hold.start(!notice);const controller=new AbortController(),{signal}=controller;
  read.current=controller;setView(old=>({data:old.data,loading:true,page}));
  try{
   const data=await createChargesApi(client).list(eventId,registrationId,page,signal);
   if(signal.aborted)return;
   hold.settle();setView({data,page,notice});
  }catch(err){
   if(signal.aborted)return;
   if(denied(err)){refuse(err.status);return;}
   hold.settle();
   const message=err?.code===SIGN_IN_AGAIN?err.message:'Could not load credits. Try again.';
   setView({page,error:(notice&&notice!==RELOADED?'Change accepted. ':'')+message});
  }
 }
 // A Payments module that is off refuses every payment request, so ask before offering them.
 async function checkPayments(){
  check.current?.abort();const controller=new AbortController(),{signal}=controller;
  check.current=controller;setPayments(null);
  try{
   const on=await createOfflinePaymentsApi(client).readable(signal);
   if(!signal.aborted)setPayments(on?'on':'off');
  }catch{if(!signal.aborted)setPayments('unknown');}
 }
 useEffect(()=>{heading.current?.focus();load();checkPayments();return ()=>{read.current?.abort();check.current?.abort();write.current?.controller.abort();};},
  [client,eventId,registrationId]);
 useEffect(()=>{if(hold.claim()&&!dialog&&(view.notice||view.error||pending))focus.current?.focus();},[view,pending]);
 useEffect(()=>{if(error)alert.current?.focus();},[error]);
 useEffect(()=>{if(refused)refusal.current?.focus();},[refused]);

 const {data,page=1}=view;
 function open(action,credit=null){setError('');setDialog({action,credit,list:data,fields:{amount:'',reason:''}});}
 function close(){
  const command=write.current?.command||pending?.command;
  write.current?.controller.abort();write.current=null;
  setBusy(false);setError('');setDialog(null);
  setPending(command?{dialog,command}:null);
  if(dialog.stale&&!command)load(1,RELOADED);
 }
 async function submit(e){
  e.preventDefault();if(write.current)return;
  const {action,credit,list,fields}=dialog,retrying=Boolean(pending);
  let command;
  try{command=pending?.command||creditCommand(action,{list,credit},fields);}
  catch(err){setError(err.message);return;}
  const controller=new AbortController(),{signal}=controller;
  write.current={command,controller};setBusy(true);setError('');
  let result;
  try{result=await createChargesApi(client).save(command,signal);}
  catch(err){
   if(signal.aborted)return;
   if(denied(err)){refuse(err.status,retrying?'The earlier save is still unconfirmed. Check the credits once you have access.':'');return;}
   // As for payments: an old sign-in or an unexplained conflict on a retry says nothing about the first save.
   const unsure=retrying&&(err?.code===SIGN_IN_AGAIN||(err?.status===409&&err.code==='REQUEST_REFUSED'));
   if(!unsure&&[400,403,409].includes(err?.status)){
    setPending(null);
    if(err.status===409)setDialog(old=>({...old,stale:true}));
    setError(err.code==='CONFLICT_REFUSED'||err.code===SIGN_IN_AGAIN?err.message:
     err.status===400?'Check the credit details before trying again.':'The credits changed. Go back and check them before trying again.');
   }else{
    // A first request refused for an old sign-in was not sent: the form is simply kept.
    const held=notSent(err,retrying);
    if(!held||retrying)setPending({dialog,command});
    setError(held||'Save unconfirmed. Retry the original request to verify the result.');
   }
  }finally{if(!signal.aborted){write.current=null;setBusy(false);}}
  if(!result||signal.aborted)return;
  setPending(null);setDialog(null);setSaves(count=>count+1);
  return load(1,SAVED[command.action]);
 }
 function bind(name){
  return {name,value:dialog.fields[name],disabled:Boolean(busy||pending),
   onChange:e=>{const {value}=e.target;setDialog(old=>({...old,fields:{...old.fields,[name]:value}}));setError('');}};
 }
 const seated=['confirmed','checked_in'].includes(status);
 // Credits and payments are settled one at a time, so an unconfirmed payment holds the credit buttons.
 const changeable=access.writable&&!pending&&!paymentPending&&!view.loading;
 const action=dialog?.action;
 const person=<div className="ev-person"><strong>{displayName}</strong><span>{ticketName} · {registrationLabels[status]}</span>
  <small>Record ID <code>{partyId}</code></small><small>Registration ID <code>{registrationId}</code></small></div>;
 return <section className="ev-panel ev-stack" aria-label="Payments and credits">
  <div className="ev-line">
   <h2 ref={heading} tabIndex={-1}>Payments and credits</h2>
   {!refused&&(pending||paymentPending||busy)?null:<button type="button" className="prod-secondary" onClick={onBack}>Back to attendees</button>}
  </div>
  {person}
  {refused?<div role="alert" className="prod-inline-error" ref={refusal} tabIndex={-1}>{refused}</div>:<>
   {view.loading?<p role="status">Checking credits…</p>:null}
   {view.error?<div role="alert" className="prod-inline-error" ref={focus} tabIndex={-1}>{view.error}
    <div><button type="button" onClick={()=>load(page)}>Try again</button></div>
   </div>:null}
   {view.notice&&!pending?<p role="status" className="fr-saved" ref={focus} tabIndex={-1}>{view.notice}</p>:null}
   {pending&&!dialog?<div role="alert" className="fr-note" ref={focus} tabIndex={-1}>
    Save unconfirmed. Resume the original request before leaving Events.
    <div><button type="button" onClick={()=>setDialog(pending.dialog)}>Resume save</button></div>
   </div>:null}
   {data?<dl className="ev-stats">
    {[['Price',data.priceMinor],['Credits',data.creditMinor],['Price after credits',data.dueMinor]].map(([label,value])=>
     <div key={label}><dt>{label}</dt><dd>{money(data.currency,value)}</dd></div>)}
   </dl>:null}
   {payments===null?<p role="status">Checking Payments…</p>:null}
   {payments==='off'?<p className="fr-note">Turn on Payments to record money received.</p>:null}
   {payments==='unknown'?<div className="fr-note" role="status">Payments could not be checked.
    <div><button type="button" className="prod-secondary" onClick={checkPayments}>Check Payments again</button></div>
   </div>:null}
   {payments==='on'?<OfflinePayments key={saves} client={client} access={access} source={{kind:'registration',eventId,registrationId}}
    about={<><strong>{displayName}</strong><span>{ticketName}</span></>} onRecovery={setPaymentPending} onRefused={refuse}/>:null}
   {data?<div className="mb-stack">
    <div className="ev-line">
     <h3>Credits</h3>
     {changeable&&data.canCredit?<button type="button" onClick={()=>open('credit')}>Give a credit</button>:null}
    </div>
    {seated?null:<p>Only a confirmed or checked-in registration can be credited.</p>}
    {data.credits.length?<ul className="ev-list" aria-label="Credits">{data.credits.map(row=>{
     const about='rc-credit-'+row.version;
     return <li key={row.version} className="ev-line">
      <div className="ev-info" id={about}>
       <div className="ev-title"><strong>{money(data.currency,row.amountMinor)}</strong>
        <span className="ev-badge">{row.action==='reverse'?'Reversal':row.reversed?'Credit, reversed':'Credit'}</span></div>
       <span>{row.reason}</span>
       <small>Recorded by <code>{row.actorIdentityId}</code> · <time dateTime={row.at}>{zonedTime(row.at,access.timeZone,access.locale)}</time></small>
      </div>
      {changeable&&seated&&row.action==='credit'&&!row.reversed?
       <button type="button" className="prod-secondary" aria-describedby={about} onClick={()=>open('reverse',row)}>Reverse</button>:null}
     </li>;
    })}</ul>:<p>No credits.</p>}
    <div className="ev-actions">
     {page>1?<button type="button" className="prod-secondary" onClick={()=>load(page-1)}>Newer credits</button>:null}
     {data.hasMore?<button type="button" className="prod-secondary" onClick={()=>load(page+1)}>Older credits</button>:null}
    </div>
   </div>:null}
  </>}
  {dialog?<FundraisingDialog title={TITLES[action]} idPrefix="rc-credit" onClose={close}>
   <form className="ev-form" noValidate aria-label={TITLES[action]} onSubmit={submit}>
    {person}
    {action==='credit'?<>
     <p>This lowers what is owed. It does not return money.</p>
     <label>Amount to credit ({dialog.list.currency})<input type="text" inputMode="decimal" maxLength={40} autoComplete="off" data-autofocus="" {...bind('amount')}/></label>
    </>:<>
     <p>The amount will be owed again.</p>
     <strong>{money(dialog.list.currency,dialog.credit.amountMinor)}</strong>
    </>}
    <label>Reason<input maxLength={500} autoComplete="off" data-autofocus={action==='reverse'?'':undefined} {...bind('reason')}/></label>
    <small>Use 3 to 500 characters. Leave payment details out of this permanent record.</small>
    {busy?<p role="status">Saving…</p>:null}
    {error?<div className="prod-inline-error" role="alert" tabIndex={-1} ref={alert}>{error}</div>:null}
    <div className="fr-actions">
     <button type="submit" disabled={busy}>{pending?'Retry save':action==='credit'?'Give credit':'Confirm reversal'}</button>
     <button type="button" className="prod-secondary" onClick={close}>{pending||busy?'Keep for retry':'Go back'}</button>
    </div>
   </form>
  </FundraisingDialog>:null}
 </section>;
}
