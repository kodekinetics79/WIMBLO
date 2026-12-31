import React,{useEffect,useRef,useState} from 'react';
import './OpportunityGifts.css';
import {createOpportunityGiftsApi,linkCommand,unlinkCommand} from './OpportunityGiftsApi.js';
import {formatMoney} from './fundraisingMoney.js';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import {SIGN_IN_AGAIN,notSent} from '../../shared/signInAgain.js';

const gone=status=>status===401||status===403||status===404;
const ACCESS='Check your sign-in and access to Sales and Fundraising.';
// An operator's switch: the server's own sentence says what happened.
const SWITCHED=['FUNCTION_OFF','FUNCTION_READ_ONLY'];
const refused=err=>SWITCHED.includes(err?.code)?err.message:ACCESS;

function whyNot(row){
 if(row.status!=='posted')return 'Not counted: '+row.status;
 if(row.giftType==='fee_payment')return 'Not counted: now a fee payment';
 if(row.giftType==='in_kind')return 'Not counted: now in-kind';
 return 'Not counted: now recorded for a different donor or currency';
}

export function GiftsPanel({client,opportunity,admin,readOnly,locale}){
 const {terms}=useWording(),one=lower(terms.gift.singular),many=lower(terms.gift.plural);
 const {opportunityId,version}=opportunity;
 const [view,setView]=useState({loading:true}),[attempt,setAttempt]=useState(0),[form,setForm]=useState(null);
 const [pending,setPending]=useState(null),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 const read=useRef(null),write=useRef(null),feedback=useRef(null),panel=useRef(null);
 const api=createOpportunityGiftsApi(client),manage=admin&&!readOnly;
 const show=(cents,currency)=>formatMoney(cents,currency,locale);
 useEffect(()=>()=>{read.current?.abort();write.current?.abort();},[client,opportunityId]);
 useEffect(()=>{
  const controller=new AbortController();
  setView({loading:true});
  api.list(opportunityId,controller.signal).then(data=>{if(!controller.signal.aborted)setView({data});},
   err=>{if(!controller.signal.aborted)setView({error:gone(err?.status)?refused(err):`Could not load the ${many} and pledges.`});});
  return ()=>controller.abort();
 },[client,opportunityId,version,attempt]);
 useEffect(()=>{if(error||notice)feedback.current?.focus();},[error,notice]);
 // The button that opened the form or turned its page leaves the screen, so the form takes focus.
 useEffect(()=>{if(form?.link)panel.current?.focus();},[Boolean(form?.link),form?.offset]);
 const reload=()=>setAttempt(attempt+1);

 async function offer(offset){
  read.current?.abort();const controller=new AbortController(),{signal}=controller;
  read.current=controller;setError('');setNotice('');setForm({link:true,offset});
  try{
   const offered=await api.eligible(opportunityId,offset,signal);
   if(!signal.aborted)setForm({link:true,offset,offered});
  }catch(err){
   if(signal.aborted)return;
   setForm(null);setError(gone(err?.status)?refused(err):`Could not load the ${many} and pledges to link. Try again.`);
  }
 }
 async function send(command){
  if(write.current)return;
  const controller=new AbortController(),{signal}=controller;
  write.current=controller;setBusy(true);setError('');setNotice('');
  try{
   await api.save(command,signal);
   if(signal.aborted)return;
   setPending(null);setForm(null);setNotice(command.linked?'Linked.':'Unlinked.');reload();
  }catch(err){
   if(signal.aborted)return;
   // An old sign-in on a retry says nothing about the first save.
   if([400,401,403,404,409].includes(err?.status)&&!(pending&&err.code===SIGN_IN_AGAIN)){
    setPending(null);setForm(null);reload();
    setError(['CONFLICT_REFUSED',SIGN_IN_AGAIN,'PARTY_MERGED',...SWITCHED].includes(err.code)?err.message:gone(err.status)?ACCESS:`Check the ${one} or pledge and try again.`);
   }else{const held=notSent(err,pending);if(!held)setPending(command);setError(held||'Save unconfirmed. Retry this exact request to check the change.');}
  }finally{if(!signal.aborted){write.current=null;setBusy(false);}}
 }
 function submit(event){
  event.preventDefault();
  let command;
  try{command=form.link?linkCommand(opportunityId,form.chosen):unlinkCommand(opportunityId,form.record,form.reason);}
  catch(err){setError(err.message);return;}
  return send(command);
 }
 const choice=(kind,recordId,recordVersion,label)=><label className="opportunity-gifts-choice" key={recordId}>
  <input type="radio" name="recordId" value={recordId} checked={form.chosen?.recordId===recordId}
   onChange={()=>{setForm({...form,chosen:{kind,recordId,version:recordVersion}});setError('');}}/>
  <span>{label}</span>
 </label>;
 const row=(record,body)=>{
  const rowId=`opportunity-${opportunityId}-${record.recordId}`;
  return <li key={record.recordId}>
   <div id={rowId}>{body}</div>
   {manage&&!form&&!pending?<button type="button" className="prod-secondary" aria-describedby={rowId} disabled={busy}
    onClick={()=>{setError('');setNotice('');setForm({record,reason:''});}}>Unlink</button>:null}
  </li>;
 };
 const {data}=view;

 return <div className="opportunity-gifts-body">
  {view.loading?<p role="status">Loading {many} and pledges…</p>:null}
  {view.error?<div><p role="alert">{view.error}</p><button type="button" className="prod-secondary" onClick={reload}>Try again</button></div>:null}
  {notice?<p role="status" tabIndex={-1} ref={feedback}>{notice}</p>:null}
  {error?<p role="alert" tabIndex={-1} ref={feedback}>{error}</p>:null}
  {pending?<button type="button" className="prod-primary" disabled={busy} onClick={()=>send(pending)}>Retry save</button>:null}
  {data&&!data.linkable?<p>{terms.gift.plural} and pledges can’t be linked to an opportunity in {data.currency} yet.</p>:null}
  {data?.linkable?<>
   <p className="opportunity-gifts-totals"><strong><span>{`Asked ${show(data.askedCents,data.currency)} ·`}</span> <span>{`Received ${show(data.receivedCents,data.currency)} ·`}</span> <span>{`Pledged ${show(data.pledgedCents,data.currency)}`}</span></strong></p>
   <p className="opportunity-gifts-hint">Received is money already given. Pledged is money still to come.</p>
   {data.gifts.length||data.pledges.length?<ul aria-label={`Linked ${many} and pledges`}>
    {data.gifts.map(gift=>row(gift,<>
     <span>{terms.gift.singular} · {show(gift.amountCents,gift.currency)} · <time dateTime={gift.giftDate}>{gift.giftDate}</time></span>
     {!gift.counted?<small>{whyNot(gift)}</small>:null}
    </>))}
    {data.pledges.map(pledge=>row(pledge,<>
     <span>Pledge · {pledge.name} · {show(pledge.amountCents,pledge.currency)}</span>
     <small>{!pledge.counted?'Not counted: now recorded for a different donor or currency'
      :`${show(pledge.receivedCents,pledge.currency)} paid, ${show(pledge.toComeCents,pledge.currency)} still to come${pledge.elsewhereCents?`, ${show(pledge.elsewhereCents,pledge.currency)} counted on another opportunity`:''}${pledge.status==='cancelled'?' (cancelled)':''}`}</small>
    </>))}
   </ul>:<p>Nothing linked yet.</p>}
   {manage&&!form&&!pending?<button type="button" className="prod-primary" disabled={busy} onClick={()=>offer(0)}>{`Link a ${one} or pledge`}</button>:null}
  </>:null}
  {form&&!pending?<form tabIndex={-1} ref={panel} aria-label={form.link?`Link a ${one} or pledge`:'Unlink'} onSubmit={submit}>
   {form.link?!form.offered?<p role="status">Loading…</p>:<fieldset disabled={busy}>
    <legend>Choose from this donor’s {many} and pledges</legend>
    {!form.offered.gifts.length&&!form.offered.pledges.length?<p role="status">Nothing to link. Only this donor’s posted {many} and pledges in the same currency, not already linked, are offered.</p>:null}
    {form.offered.gifts.map(gift=>choice('gift',gift.giftId,gift.version,
     `${terms.gift.singular} · ${show(gift.amountCents,gift.currency)} · ${gift.giftDate}`))}
    {form.offered.pledges.map(pledge=>choice('pledge',pledge.pledgeId,pledge.version,
     `Pledge · ${pledge.name} · ${show(pledge.amountCents,pledge.currency)} · from ${pledge.startDate}${pledge.status==='cancelled'?' (cancelled)':''}`))}
    {form.offset>0?<button type="button" className="prod-secondary" onClick={()=>offer(form.offset-50)}>Previous page</button>:null}
    {form.offered.nextOffset!==null?<button type="button" className="prod-secondary" onClick={()=>offer(form.offered.nextOffset)}>Next page</button>:null}
   </fieldset>:<fieldset disabled={busy}>
    <legend>Unlink from {opportunity.name}</legend>
    <p>The {one} or pledge stays in Fundraising. Only this link is removed.</p>
    <label>Reason<input name="reason" autoFocus autoComplete="off" maxLength={500} value={form.reason}
     onChange={event=>{setForm({...form,reason:event.target.value});setError('');}}/></label>
   </fieldset>}
   {busy?<p role="status">Saving…</p>:null}
   <div className="opportunity-gifts-actions">
    <button type="submit" className="prod-primary" disabled={busy||form.link&&!form.chosen}>{form.link?'Confirm link':'Confirm unlink'}</button>
    <button type="button" className="prod-secondary" disabled={busy} onClick={()=>{read.current?.abort();setForm(null);setError('');setNotice('Nothing was changed.');}}>Cancel</button>
   </div>
  </form>:null}
 </div>;
}

export default function OpportunityGifts(props){
 const {terms}=useWording();
 // Stays mounted once opened, so closing the section never loses an unconfirmed save.
 const [opened,setOpened]=useState(false);
 return <details className="opportunity-gifts" onToggle={event=>{if(event.currentTarget.open)setOpened(true);}}>
  <summary>{terms.gift.plural} and pledges</summary>
  {opened?<GiftsPanel key={props.opportunity.opportunityId} {...props}/>:null}
 </details>;
}
