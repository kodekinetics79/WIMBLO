import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import FundraisingDialog from './FundraisingDialog.jsx';
import {OUTCOMES,SKIP_REASONS,canContinue,canSend,createSendApi,sendCommand} from './MarketingSendApi.js';
import {NO_EMAIL_PROVIDER} from '../../shared/providerNotices.js';
import {zonedTime} from './workspaceTime.js';
import {notSent,signInAgain} from '../../shared/signInAgain.js';

const denied=err=>[401,403,404].includes(err?.status);
const refusal=(err,otherwise)=>err?.code==='CONFLICT_REFUSED'?err.message:signInAgain(err)||otherwise;
const STOPPED={
 notSent:'The email provider refused a message, so sending stopped. That message can be tried again. If this keeps happening, ask your administrator to check the email settings.',
 unconfirmed:'The email provider did not answer, so sending stopped. That message may have arrived, so it is never sent again.'
};
const Counts=({rows})=><dl className="mk-counts">{rows.map(([label,value])=><div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;

export default function MarketingSend({client,access,campaign,current,onRecovery,onRefused}){
 const [view,setView]=useState({loading:true}),[fields,setFields]=useState(null),[pending,setPending]=useState(null);
 const [busy,setBusy]=useState(false),[running,setRunning]=useState(null),[error,setError]=useState('');
 const flight=useRef(null),pause=useRef(false),focus=useRef(null),alert=useRef(null);
 const hold=useLoadFocus();
 function begin(){flight.current?.abort();flight.current=new AbortController();return flight.current.signal;}
 async function load(page=1,notice='',manual=true){
  const signal=begin();hold.start();setView({loading:true});
  try{
   const status=await createSendApi(client).status(campaign,page,signal);
   if(signal.aborted)return;
   hold.settle();setView({status,notice,manual});
  }catch(err){
   if(signal.aborted)return;
   if(denied(err)){onRefused(err.status,err);return;}
   hold.settle();setView({manual,error:refusal(err,'Could not load who will receive this campaign. Reload to try again.')});
  }
 }
 useEffect(()=>{load(1,'',false);return ()=>flight.current?.abort();},[client,campaign.campaignId,campaign.version]);
 useEffect(()=>{const free=hold.claim();if(free&&!fields&&view.manual&&!view.loading)focus.current?.focus();},[view,fields]);
 useEffect(()=>{if(error)alert.current?.focus();},[error]);
 // One batch after another, so progress shows and closing the page only pauses.
 async function run(sendId){
  const signal=begin();pause.current=false;setView({loading:false});setRunning({counts:null});onRecovery(true);
  let notice='';
  try{
   for(;;){
    const step=await createSendApi(client).next(campaign,sendId,signal);
    if(signal.aborted)return;
    setRunning({counts:step.counts});
    if(step.stopped){notice=STOPPED[step.stopped];break;}
    if(step.done){notice='Sending is complete.';break;}
    if(pause.current){notice='Sending is paused.';break;}
   }
  }catch(err){
   if(signal.aborted)return;
   if(denied(err)){setRunning(null);onRecovery(false);onRefused(err.status,err);return;}
   notice=refusal(err,'The connection was lost, so sending stopped. Nobody gets the message twice when you continue.');
  }
  setRunning(null);onRecovery(false);return load(1,notice);
 }
 function close(){
  if(busy)return;
  setFields(null);setError('');
 }
 async function submit(e){
  e.preventDefault();if(busy)return;
  let command;
  try{command=pending||sendCommand(access,campaign,current,view.status,fields);}
  catch(err){setError(err.message);return;}
  const signal=begin();setBusy(true);setError('');onRecovery(true);
  let started;
  try{started=await createSendApi(client).start(campaign,command,signal);}
  catch(err){
   if(signal.aborted)return;
   setBusy(false);
   if(denied(err)||[400,409].includes(err?.status)){
    setPending(null);onRecovery(false);
    if(denied(err)){setFields(null);onRefused(err.status,err);return;}
    setError(refusal(err,'Check the fields, or reload the campaign, before sending.'));return;
   }
   const held=notSent(err,pending);if(!held)setPending(command);else if(!pending)onRecovery(false);
   setError(held||'Not confirmed. Retry to check: the same request cannot send twice.');return;
  }
  if(signal.aborted)return;
  setBusy(false);setPending(null);setFields(null);return run(started.sendId);
 }
 const {status}=view,send=status?.send;
 const bind=name=>({name,required:true,value:fields[name],disabled:Boolean(busy||pending),onChange:e=>{setFields({...fields,[name]:e.target.value});setError('');}});
 return <section className="mk-recipient-review mk-stack" aria-label="Send">
  <h3 tabIndex={-1} ref={view.error?null:focus}>Send</h3>
  {view.loading?<p role="status">Checking who may be emailed…</p>:null}
  {view.error?<div role="alert" ref={focus} tabIndex={-1} className="prod-inline-error mk-stack">{view.error}
   <div><button type="button" onClick={()=>load()}>Reload</button></div>
  </div>:null}
  {running?<>
   <p role="status">{running.counts?`Sending. ${running.counts.sent} sent, ${running.counts.remaining} to go.`:'Sending…'} Keep this page open.</p>
   <div><button type="button" className="prod-secondary" onClick={()=>{pause.current=true;}}>Pause sending</button></div>
  </>:null}
  {status&&!running?<>
   {view.notice?<p role="status" className="fr-note">{view.notice}</p>:null}
   {status.delivery==='off'?<p className="fr-note">{NO_EMAIL_PROVIDER}</p>:null}
   {send?<>
    <p>Sent as {send.senderName} on <time dateTime={send.at}>{zonedTime(send.at,access.timeZone,access.locale)}</time>. Replies go to <bdi>{send.replyTo}</bdi>.</p>
    <Counts rows={[['Sent',send.counts.sent],['Skipped',send.counts.skipped],['Refused',send.counts.refused],['Unconfirmed',send.counts.unconfirmed],
     ['Not sent',send.counts.notSent],['Waiting',send.counts.remaining],['Unsubscribed',send.counts.unsubscribed]]}/>
    {send.counts.unconfirmed?<p>Unconfirmed messages may have arrived, so they are never sent again.</p>:null}
   </>:<>
    <Counts rows={[['Will receive',status.willReceive],['Will not receive',status.recipientCount-status.willReceive]]}/>
    <p>These are today’s answers. Permission is checked again for each person just before their message leaves.</p>
    {status.reasons.length?<ul className="mk-list" aria-label="Why people will not receive it">{status.reasons.map(row=>
     <li key={row.reason}>{SKIP_REASONS[row.reason]} · {row.count}</li>)}</ul>:null}
   </>}
   {status.people.length?<ul className="mk-list" aria-label="People">{status.people.map((person,index)=><li key={index} className="mk-identity">
    <strong>{person.partyName}</strong>
    <small>{send&&person.outcome==='skipped'?'Skipped':OUTCOMES[person.outcome]}{person.reason?' · '+SKIP_REASONS[person.reason]:''}{person.unsubscribed?' · Unsubscribed':''}</small>
   </li>)}</ul>:null}
   <div className="fr-actions">
    {status.page>1?<button type="button" className="prod-secondary" onClick={()=>load(status.page-1)}>Previous people</button>:null}
    {status.hasMore?<button type="button" className="prod-secondary" onClick={()=>load(status.page+1)}>Next people</button>:null}
    {canSend(access,current,status)?<button type="button" onClick={()=>setFields(pending??status.defaults??{senderName:'',postalAddress:'',replyTo:''})}>Send campaign</button>:null}
    {canContinue(access,status)?<button type="button" onClick={()=>run(send.sendId)}>Continue sending</button>:null}
   </div>
  </>:null}
  {fields?<FundraisingDialog title="Send campaign" idPrefix="mk-send" onClose={close}>
   <form className="mk-form" aria-label="Send campaign" onSubmit={submit}>
    <strong>{campaign.name}</strong>
    <p>This emails {status?.willReceive} {status?.willReceive===1?'person':'people'}. A campaign is sent once, and a sent email cannot be taken back.</p>
    <label>Sender name<input data-autofocus="" maxLength={100} {...bind('senderName')}/></label>
    <label>Postal address<input maxLength={300} aria-describedby="mk-send-note" {...bind('postalAddress')}/></label>
    <label>Replies go to<input type="email" maxLength={320} {...bind('replyTo')}/></label>
    <small id="mk-send-note">Your name, postal address and an unsubscribe link are added to the end of every message.</small>
    {error?<div role="alert" className="prod-inline-error" tabIndex={-1} ref={alert}>{error}</div>:null}
    {busy?<p role="status">Starting…</p>:null}
    <div className="fr-actions">
     <button type="submit" disabled={busy}>{pending?'Retry':'Send now'}</button>
     <button type="button" className="prod-secondary" disabled={busy} onClick={close}>{pending?'Keep for retry':'Go back'}</button>
    </div>
   </form>
  </FundraisingDialog>:null}
 </section>;
}
