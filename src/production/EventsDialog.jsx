import React,{useEffect,useRef,useState} from 'react';
import FundraisingDialog from './FundraisingDialog.jsx';
import {createEventsApi,eventCommand} from './EventsApi.js';
import {timeField,utcWall,zoneOf} from './workspaceTime.js';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import {currencies} from './MembershipDuesApi.js';
import {salesScale} from '../../shared/salesMoney.js';
import {notSent} from '../../shared/signInAgain.js';

const labels={
 create:['New event','Create event'],register:['Register attendee','Register'],cancel:['Cancel registration','Confirm cancellation'],
 'check-in':['Check in','Confirm check-in'],close:['Close event','Confirm closure'],'public-page':['Public registration','Confirm'],
 'add-online':['Add to event','Add to event'],'release-online':['Release place','Release place']
};

function EventFields({fields,set,zone}){
 function update(i,key,value){
  set('ticketTypes',fields.ticketTypes.map((ticket,index)=>index===i?{...ticket,[key]:value}:ticket));
 }
 const starts=timeField('ev-starts-note',fields.startsAt,zone),ends=timeField('ev-ends-note',fields.endsAt,zone);
 return <>
  <label>Event name<input data-autofocus="" value={fields.name} maxLength={160} required onChange={e=>set('name',e.target.value)}/></label>
  <label>Location<input value={fields.location} maxLength={200} required onChange={e=>set('location',e.target.value)}/></label>
  <div className="ev-split">
   <div>
    <label>Starts ({zone})<input type="datetime-local" required value={fields.startsAt} onChange={e=>set('startsAt',e.target.value)} {...starts.input}/></label>
    {starts.note}
   </div>
   <div>
    <label>Ends ({zone})<input type="datetime-local" required value={fields.endsAt} onChange={e=>set('endsAt',e.target.value)} {...ends.input}/></label>
    {ends.note}
   </div>
  </div>
  <label>Event capacity<input inputMode="numeric" required maxLength={5} value={fields.capacity} onChange={e=>set('capacity',e.target.value)}/></label>
  <section aria-label="Ticket types">
   <h3>Ticket types</h3>
   <p>When the event or ticket type fills up, new registrations join the waitlist.</p>
   {fields.ticketTypes.some(ticket=>ticket.price?.trim())?<label>Ticket currency<select value={fields.currency} onChange={e=>set('currency',e.target.value)}>
    <option value="">Choose a currency</option>
    {currencies.map(code=><option key={code} value={code}>{code}</option>)}
   </select></label>:null}
   {fields.ticketTypes.map((ticket,i)=><div key={i} className="ev-ticket-edit">
    <div className="ev-split">
     <label>Ticket name {i+1}<input value={ticket.name} required maxLength={80} onChange={e=>update(i,'name',e.target.value)}/></label>
     <label>Ticket capacity {i+1}<input value={ticket.capacity} inputMode="numeric" required maxLength={5} onChange={e=>update(i,'capacity',e.target.value)}/></label>
     <label>Price (leave empty if free)<input value={ticket.price??''} inputMode="decimal" maxLength={40} autoComplete="off" aria-label={'Price (leave empty if free), ticket '+(i+1)} onChange={e=>update(i,'price',e.target.value)}/></label>
    </div>
    {fields.ticketTypes.length>1?<button type="button" className="prod-secondary" onClick={()=>set('ticketTypes',fields.ticketTypes.filter((_,k)=>k!==i))}>Remove ticket {i+1}</button>:null}
   </div>)}
   {fields.ticketTypes.length<10?<button type="button" className="prod-secondary" onClick={()=>set('ticketTypes',[...fields.ticketTypes,{name:'',capacity:'',price:''}])}>Add ticket type</button>:null}
   <p>Prices cannot be changed after you create the event.</p>
  </section>
 </>;
}

export function PeopleSearch({client,person,choose}){
 const {terms}=useWording();
 const one=lower(terms.person.singular),many=lower(terms.person.plural);
 const [query,setQuery]=useState(''),[offset,setOffset]=useState(0),[page,setPage]=useState(null),[retry,setRetry]=useState(0);
 const search=query.trim();
 useEffect(()=>{
  if(person||!search)return;
  const request=new AbortController(),{signal}=request;
  const timer=setTimeout(async()=>{
   try{
    const result=await createEventsApi(client).people(search,offset,signal);
    if(!signal.aborted)setPage({...result,search,offset});
   }catch{if(!signal.aborted)setPage({error:true,search,offset});}
  },220);
  return ()=>{clearTimeout(timer);request.abort();};
 },[client,search,offset,retry,person]);
 // Choosing or changing removes the control that was used, so focus goes to its replacement.
 const field=useRef(null),change=useRef(null),used=useRef(false);
 useEffect(()=>{if(used.current){used.current=false;(person?change:field).current?.focus();}},[person]);
 const pick=next=>{used.current=true;choose(next);};
 if(person)return <div className="ev-person">
  <strong>{person.displayName}</strong><small>Record ID <code>{person.partyId}</code></small>
  <button type="button" ref={change} className="prod-secondary" onClick={()=>{setPage(null);pick(null);}}>{`Change ${one}`}</button>
 </div>;
 const current=page?.search===search&&page.offset===offset?page:null;
 return <div>
  <label>{terms.person.singular==='Person'?'Find a person':'Find '+many}<input ref={field} type="search" autoComplete="off" maxLength={100} value={query} data-autofocus="" aria-describedby="ev-search-help"
   onChange={e=>{setQuery(e.target.value);setOffset(0);}}/></label>
  <p id="ev-search-help" role="status">{!search?`Enter at least one character to search active CRM ${many}.`:!current?'Searching…':current.error?'Search failed.':
    current.people.length?current.people.length+' active matches on this page.':'No active matches on this page.'}</p>
  {current?.error?<button type="button" onClick={()=>{setPage(null);setRetry(n=>n+1);}}>Retry search</button>:null}
  {current?.people?.length?<ul className="ev-matches" aria-label={`Matching ${many}`}>{current.people.map(match=><li key={match.partyId}>
   <button className="prod-secondary" type="button" onClick={()=>pick(match)}><strong>{match.displayName}</strong><small>Record ID <code>{match.partyId}</code></small></button>
  </li>)}</ul>:null}
  <div className="fr-actions">
   {offset>0?<button type="button" className="prod-secondary" onClick={()=>setOffset(offset-8)}>{`Previous ${many}`}</button>:null}
   {current?.next?<button type="button" className="prod-secondary" onClick={()=>setOffset(offset+8)}>{`More ${many}`}</button>:null}
  </div>
 </div>;
}

function FormContent({action,client,detail,registration,fields,set,zone,paymentCode}){
 const {terms}=useWording();
 if(action==='create')return <EventFields fields={fields} set={set} zone={zone}/>;
 const {event,ticketTypes}=detail;
 if(action==='register'){
  const ticket=ticketTypes.find(t=>t.ticketTypeId===fields.ticketTypeId);
  const free=Math.min(event.capacity-event.confirmedCount,ticket.capacity-ticket.confirmedCount);
  return <>
   <PeopleSearch client={client} person={fields.person} choose={person=>set('person',person)}/>
   <label>Ticket type<select value={fields.ticketTypeId} onChange={e=>set('ticketTypeId',e.target.value)}>
    {ticketTypes.map(t=><option value={t.ticketTypeId} key={t.ticketTypeId}>{t.name}</option>)}
   </select></label>
   <p className="fr-note">{free?free+(free===1?' place':' places')+' available.':'Full. New registrations join the waitlist.'} Availability is checked again when you save.</p>
  </>;
 }
 if(action==='public-page'){
  if(registration.status!=='open')return <p>Turn off the public registration page for <strong>{event.name}</strong>? Nobody new can register. Payments already started are still recorded.</p>;
  return <>
   <p>{detail.publicPage?.status==='open'?'Change the daily limit of':'Turn on'} the public registration page for <strong>{event.name}</strong>? Anyone with its address can register and take a place.</p>
   <label>Unpaid or free registrations allowed per day<input type="number" min="1" max="10000" inputMode="numeric" aria-describedby="ev-limit-note"
    value={fields.dailyLimit??detail.publicPage?.dailyLimit??''} onChange={e=>set('dailyLimit',e.target.value)}/></label>
   <p className="fr-note" id="ev-limit-note">Stops one sender from filling the event. Paid registrations are not counted.{detail.publicPage?'':' Left empty: twice the capacity, and at least 200.'}</p>
  </>;
 }
 if(action==='add-online')return <>
  <p>Add <strong>{registration.name}</strong>{registration.email?' ('+registration.email+')':''} to {event.name}. Choose their record; create it in CRM first if they have none.</p>
  <PeopleSearch client={client} person={fields.person} choose={person=>set('person',person)}/>
 </>;
 if(action==='release-online'&&registration.status==='review')return <p>Clear the refunded registration of <strong>{registration.name}</strong> from this list? Their attendee record, if any, stays.</p>;
 if(action==='release-online'&&registration.added)return <p>Remove <strong>{registration.name}</strong> from this list? Their cancelled attendee record and payment stay on record.</p>;
 if(action==='release-online')return <>
  <p>Release the place held by <strong>{registration.name}</strong>?{registration.paid?' This does not return their money. Refund it in your Stripe account.':''}</p>
  {registration.overdue&&registration.amountMinor>0?<label><input type="checkbox" checked={fields.checked===true} onChange={e=>set('checked',e.target.checked)}/> I checked in Stripe that no payment was taken. Needed only if Wimblo cannot reach your Stripe account.</label>:null}
 </>;
 if(action==='close'){
  const pending=(detail.online??[]).filter(row=>!row.added&&['held','confirmed','full'].includes(row.status)).length;
  return <>
   <p>Close <strong>{event.name}</strong>? Registration, cancellation and check-in will end. The roster and history will remain available.</p>
   {pending?<p>{pending===1?'1 public registration is':pending+' public registrations are'} not yet added to the event. You can still add or release {pending===1?'it':'them'} after closing.</p>:null}
  </>;
 }
 const costs=ticketTypes.find(t=>t.ticketTypeId===registration.ticketTypeId)?.priceMinor>0;
 return <>
  <div className="ev-person"><strong>{registration.displayName}</strong>
   {registration.recordedName?<div>Recorded under {registration.recordedName}</div>:null}
   <small>Record ID <code>{registration.partyId}</code></small>
   <small>Registration ID <code>{registration.registrationId}</code></small>
   <span>{ticketTypes.find(t=>t.ticketTypeId===registration.ticketTypeId)?.name} · {event.name}</span>
  </div>
  {action==='cancel'?<>
   {event.status==='open'?<p>Any released place goes to the first eligible {lower(terms.person.singular)} on the waitlist.</p>:null}
   {costs?<p>This frees the seat. It does not return money. If money was paid, record the return under Payments and credits.</p>:null}
   <label>Cancellation reason<textarea data-autofocus="" required minLength={3} maxLength={500} rows={3} value={fields.reason} onChange={e=>set('reason',e.target.value)}/></label>
  </>:<>
   {costs&&['unpaid','part_paid','unavailable',undefined].includes(paymentCode)?<p className="fr-note">{['unpaid','part_paid'].includes(paymentCode)?'This ticket is not fully paid.':'Payment status is not known.'} You can still check this person in.</p>:null}
   <p>{registration.status==='checked_in'?'This attendee has already checked in. Confirm to verify their status again.':'After check-in, this registration cannot be cancelled.'}</p>
  </>}
 </>;
}

export default function EventsDialog({action,client,detail,registration,access,recovery,timeZone,onClose,onSaved,onReload,paymentCode}){
 const {terms,defaultCurrency}=useWording();
 // An open form keeps the zone it opened with, also when a kept request is resumed.
 const [zone]=useState(()=>zoneOf(recovery?.zone??timeZone));
 const [fields,setFields]=useState(recovery?.fields??{name:'',location:'',startsAt:'',endsAt:'',capacity:'',ticketTypes:[{name:'General admission',capacity:'',price:''}],
  ticketTypeId:detail?.ticketTypes[0]?.ticketTypeId,person:null,reason:''});
 const [pending,setPending]=useState(recovery?.command??null),[error,setError]=useState(''),[stale,setStale]=useState(false),[busy,setBusy]=useState(false);
 const flight=useRef(null),feedback=useRef(null);
 useEffect(()=>()=>flight.current?.abort(),[client]);
 useEffect(()=>{if(error)feedback.current?.focus();},[error]);
 if(!access.write||['close','public-page'].includes(action)&&!access.admin)return null;
 const [title,submitLabel]=action!=='release-online'?labels[action]:registration.status==='review'?['Clear registration','Clear']:
  registration.added?['Remove from list','Dismiss']:labels[action],locked=Boolean(busy||pending||stale);
 // Starts from the workspace currency, which may arrive after the form opens.
 const currency=fields.currency??(salesScale(defaultCurrency)===null?'':defaultCurrency);
 function set(key,value){if(!locked){setFields({...fields,[key]:value});setError('');}}
 function close(){
  const command=flight.current?.command||pending;
  flight.current?.abort();
  onClose(command?{fields,command,zone}:null);
 }
 async function submit(e){
  e.preventDefault();
  if(flight.current||stale)return;
  let command;
  try{
   command=pending||eventCommand(action,detail,registration,
    action==='create'?{...fields,currency,startsAt:utcWall(fields.startsAt,zone),endsAt:utcWall(fields.endsAt,zone)}:fields,terms);
  }
  catch(err){setError(err.message);return;}
  const controller=new AbortController(),{signal}=controller;
  flight.current={command,abort:()=>controller.abort()};setBusy(true);setError('');
  let result;
  try{
   result=await createEventsApi(client).save(command,signal);
  }catch(err){
   if(signal.aborted)return;
   // Refused for a merged record: the sentence says what to do, and the form keeps what was typed.
   if(err?.code==='PARTY_MERGED'){setPending(null);setError(err.message);}
   else if([400,401,403,404,409].includes(err?.status)){
    setPending(null);setStale(err.status!==400);
    if(err.status===400)setError('Check the form values and try again.');
    else if(err.status===409&&command.action==='release-online')setError('The place was not released. Reload the event. If Wimblo cannot reach your Stripe account, check the payment there, then tick the box.');
    else if(err.status===409)setError('This event changed or the attendee is already registered. Reload and review the roster.');
    else setError('This action is unavailable. Check your access and reload.');
   }else{
    const held=notSent(err,pending);if(!held)setPending(command);setError(held||'Save unconfirmed. Retry the same request to check whether it was recorded.');
   }
  }finally{if(!signal.aborted){flight.current=null;setBusy(false);}}
  if(result&&!signal.aborted)onSaved(command,result);
 }
 return <FundraisingDialog idPrefix="ev-dialog" title={title} onClose={close}>
  <form className="ev-form" aria-label={title} onSubmit={submit}>
   <fieldset disabled={locked}>
    <FormContent {...{client,detail,action,registration,set,zone,paymentCode}} fields={{...fields,currency}}/>
   </fieldset>
   {error?<div role="alert" ref={feedback} tabIndex={-1} className="prod-inline-error">{error}</div>:null}
   {busy?<p role="status">Saving…</p>:null}
   <div className="fr-actions">
    {stale?<button type="button" onClick={onReload}>Reload</button>:
     <button type="submit" className={['cancel','close','release-online'].includes(action)?'prod-danger':''} disabled={busy}>{pending?'Retry save':submitLabel}</button>}
    <button type="button" className="prod-secondary" onClick={close}>{pending||busy?'Keep for retry':'Go back'}</button>
   </div>
  </form>
 </FundraisingDialog>;
}
