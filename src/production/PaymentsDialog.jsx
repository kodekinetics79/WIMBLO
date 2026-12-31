import React,{useEffect,useRef,useState} from 'react';
import FundraisingDialog from './FundraisingDialog.jsx';
import {salesScale} from '../../shared/salesMoney.js';
import {createPaymentsApi,currencies,formatMoney,paymentCommand,titles} from './PaymentsApi.js';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import {notSent} from '../../shared/signInAgain.js';

export function PaymentsContactPicker({client,party,onChange,onRefused,disabled}){
 const [query,setQuery]=useState(''),[offset,setOffset]=useState(0),[view,setView]=useState(null);
 const input=useRef(null);
 const {terms}=useWording();
 const partyWord=type=>type==='person'||type==='organization'?lower(terms[type].singular):type;
 const search=query.trim();
 useEffect(()=>{
  if(!search||party||disabled)return;
  const controller=new AbortController(),{signal}=controller;
  const timer=setTimeout(async()=>{
   try{
    const data=await createPaymentsApi(client).search(search,offset,signal);
    if(!signal.aborted)setView(data);
   }catch(err){
    if(signal.aborted)return;
    if([401,403].includes(err?.status))onRefused(err.status,err);
    else setView({error:true});
   }
  },220);
  return ()=>{clearTimeout(timer);controller.abort();};
 },[client,search,offset,party,disabled]);
 function reset(next=''){setQuery(next);setOffset(0);setView(null);}
 function page(value){setView(null);setOffset(value);input.current?.focus();}
 if(party)return <div className="pay-identity">
  <strong>{party.displayName}</strong><small>Contact record ID <code>{party.partyId}</code></small>
  <div><button type="button" className="prod-secondary" disabled={disabled} onClick={()=>{reset();onChange(null);}}>Change contact</button></div>
 </div>;
 return <div className="pay-identity">
  <label>Find a contact<input ref={input} type="search" maxLength={100} autoComplete="off" disabled={disabled} value={query}
   placeholder={`${terms.person.singular} or ${lower(terms.organization.singular)}`} onChange={e=>{if(e.target.value.trim()!==search)reset(e.target.value);else setQuery(e.target.value);}}/></label>
  <small role="status">{!search?'Enter at least one letter of a contact name.':!view?'Searching…':view.error?'Search unavailable. Edit your search to try again.':
   view.rows.length?'Choose the matching record by name and ID.':'No active records on this page.'}</small>
  {view?.rows?.length?<ul className="pay-list pay-options" aria-label="Matching contacts">
   {view.rows.map(match=><li key={match.partyId}>
    <button type="button" disabled={disabled} className="prod-secondary" onClick={()=>{reset();onChange(match);}}>
     <strong>{match.displayName}</strong><small>{partyWord(match.partyType)} · <code>{match.partyId}</code></small>
    </button>
   </li>)}
  </ul>:null}
  {offset||view?.next?<div className="fr-actions">
   {offset?<button type="button" className="prod-secondary" disabled={disabled} onClick={()=>page(offset-8)}>Previous matches</button>:null}
   {view?.next?<button type="button" className="prod-secondary" disabled={disabled} onClick={()=>page(offset+8)}>Next matches</button>:null}
  </div>:null}
 </div>;
}

const confirms={prepare:'Confirm planned payment',cancel:'Confirm cancellation',simulate:'Confirm practice payment',
 refund:'Confirm refund',dispute:'Confirm dispute',release:'Confirm dispute won',loss:'Confirm dispute lost'};
const reviews={prepare:'Review planned payment',simulate:'Review practice payment',cancel:'Review cancellation',
 refund:'Review refund',dispute:'Review dispute',release:'Review dispute won',loss:'Review dispute lost'};
const descriptions={
 prepare:'Save a note of this amount in Wimblo. Nobody is asked to pay and no money moves.',
 simulate:'Record one practice payment. No money will be collected.',
 cancel:'Cancel this planned payment. Its history stays available. No refund or other payment action happens.',
 refund:'Reduce the available practice amount by this much. No money will be returned.',
 dispute:'Hold this practice amount until you record the dispute as won or lost.',
 release:'End the practice dispute as won. The full amount becomes available again.',
 loss:'End the practice dispute as lost. The full amount is recorded as lost. This cannot be undone.'
};

export function PaymentsDialog({client,access,provider,action,row,balances,recovery,recoveryRef,onClose,onRefused,onSaved}){
 const [fields,setFields]=useState({party:null,currency:'',amount:''});
 const [review,setReview]=useState(recovery||null),[pending,setPending]=useState(recovery||null);
 const [busy,setBusy]=useState(false),[error,setError]=useState('');
 const flight=useRef(null),feedback=useRef(null),heading=useRef(null),editor=useRef(null);
 const {terms}=useWording(),giftWord=lower(terms.gift.singular);
 const prepare=action==='prepare',partial=action==='refund'||action==='dispute';
 const editing=(prepare||partial)&&!review,adjusting=row?.status==='simulated';
 useEffect(()=>()=>flight.current?.controller.abort(),[client]);
 useEffect(()=>{if(error)feedback.current?.focus();},[error]);
 useEffect(()=>{if(review)heading.current?.focus();else if(fields.party||partial)editor.current?.focus();},[review]);
 function update(name,value){setFields({...fields,[name]:value});setError('');}
 function close(){
  const command=flight.current?.command||pending;
  flight.current?.controller.abort();onClose(command);
 }
 async function submit(e){
  e.preventDefault();if(flight.current)return;
  let command;
  try{command=pending||review||paymentCommand(access,provider,action,row,fields,balances,terms);}
  catch(err){setError(err.message);return;}
  if(editing){setReview(command);setError('');return;}
  const controller=new AbortController(),{signal}=controller;
  if(recoveryRef)recoveryRef.current={kind:'intent',command};
  flight.current={command,controller};setBusy(true);setError('');
  let result;
  try{result=await createPaymentsApi(client).save(command,signal);}
  catch(err){
   if(signal.aborted)return;
   // Refused for a merged record: the sentence says what to do, and the form keeps what was typed.
   if(err?.code==='PARTY_MERGED'){
    if(recoveryRef?.current?.command===command)recoveryRef.current=null;
    setPending(null);setReview(null);setError(err.message);
   }else if([400,401,403,404,409].includes(err?.status)){
    if(recoveryRef?.current?.command===command)recoveryRef.current=null;
    onRefused(err.status,err,action);return;
   }else{
    // A first request refused for an old sign-in was not sent, so there is nothing to recover.
    const held=notSent(err,pending);
    if(!held)setPending(command);else if(!pending&&recoveryRef?.current?.command===command)recoveryRef.current=null;
    setError(held||'Save unconfirmed. Retry this exact request to verify the result.');
   }
  }finally{if(!signal.aborted){flight.current=null;setBusy(false);}}
  if(result&&!signal.aborted){
   if(recoveryRef?.current?.command===command)recoveryRef.current=null;
   onSaved({command,result});
  }
 }
 const scale=salesScale(prepare?fields.currency:row.currency),item=prepare?review?.body:row;
 const totals=review?.balances||balances;
 const amountMinor=adjusting?(partial?review?.body.amountMinor:totals.disputedMinor):item?.amountMinor;
 return <FundraisingDialog title={titles[action]} idPrefix="pay-dialog" onClose={close}>
  <form className="pay-form" aria-label={titles[action]} onSubmit={submit}>
   {editing?<>
    {prepare?<>
    <p>Choose an existing contact. Enter only the amount and currency. Never enter card or bank details.</p>
    <PaymentsContactPicker client={client} party={fields.party} onChange={party=>update('party',party)}
     onRefused={onRefused} disabled={busy}/>
    <label>Currency<select ref={editor} required aria-label="Currency" name="currency" value={fields.currency}
     onChange={e=>update('currency',e.target.value)}>
     <option value="">Choose a currency</option>
     {currencies.map(code=><option value={code} key={code}>{code}</option>)}
    </select></label>
    </>:<div className="pay-identity">
     <strong>{row.partyName}</strong>
     {row.recordedName?<div>Recorded under {row.recordedName}</div>:null}
     <small>Planned payment ID <code>{row.intentId}</code> · Version {row.version}</small>
     <p>Available to practice with <strong>{formatMoney({...row,amountMinor:totals.availableMinor})}</strong></p>
     <small>Practice only. No money moves and no {giftWord==='payment'?'receipt changes':`${giftWord} or receipt changes`}.</small>
    </div>}
    <label>Amount<input ref={partial?editor:null} name="amount" type="text" autoComplete="off" inputMode="decimal" required maxLength={40}
     aria-describedby="pay-precision" value={fields.amount} onChange={e=>update('amount',e.target.value)}/></label>
    <small id="pay-precision">{scale===null?'Choose a currency to see the allowed precision.':scale===0?'Whole units only.':'Use up to '+scale+' decimal places.'}</small>
   </>:<div className="pay-stack">
    <h3 tabIndex={-1} ref={heading}>{reviews[action]}</h3>
    <div className="pay-identity">
     <strong>{prepare?review.partyName:row.partyName}</strong>
     {!prepare&&row.recordedName?<div>Recorded under {row.recordedName}</div>:null}
     <small>Contact record ID <code>{item.partyId}</code></small>
     {row?<small>Planned payment ID <code>{row.intentId}</code> · Version {row.version}</small>:null}
    </div>
    <strong className="pay-amount">{formatMoney({...item,amountMinor})}</strong>
    <p>{descriptions[action]}</p>
    {adjusting?<small>Practice only. No money moves and no {giftWord==='payment'?'receipt changes':`${giftWord} or receipt changes`}.</small>:null}
   </div>}
   {busy?<p role="status">Saving…</p>:null}
   {error?<div role="alert" ref={feedback} tabIndex={-1} className="prod-inline-error">{error}</div>:null}
   <div className="fr-actions">
    <button type="submit" className={action==='cancel'?'prod-danger':''} disabled={busy}>{pending?'Retry save':editing?reviews[action]:confirms[action]}</button>
    {(prepare||partial)&&review&&!pending&&!busy?<button type="button" className="prod-secondary" onClick={()=>setReview(null)}>Edit details</button>:null}
    <button type="button" className="prod-secondary" onClick={close}>{busy||pending?'Keep for retry':'Go back'}</button>
   </div>
  </form>
 </FundraisingDialog>;
}
