import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import {EventFollowUps} from './EventFollowUps.jsx';
import {EventSponsorships} from './EventSponsorships.jsx';
import EventGifts from './EventGifts.jsx';
import {EventHelperAccess} from './EventHelpers.jsx';
import EventsDialog from './EventsDialog.jsx';
import {RegistrationCharges} from './RegistrationCharges.jsx';
import {EventOnlineRegistrations} from './EventOnlineRegistrations.jsx';
import {paymentStatusWords} from '../../shared/paymentStatus.js';
import {activityLabels,createEventsApi,eventAccess,money,registrationLabels,saveMessage} from './EventsApi.js';
import {zonedTime} from './workspaceTime.js';
import './Events.css';
import './WorkspaceSystem.css';

// Scheduled times and recorded activity stamps are both shown in the workspace zone, and name it.
function Time({value,locale,timeZone}){
 return <time dateTime={value}>{zonedTime(value,timeZone,locale)}</time>;
}
function Badge({status}){
 return <span className={'ev-badge is-'+status}>{status==='open'?'Open':status==='closed'?'Closed':registrationLabels[status]}</span>;
}
function EventList({events,locale,timeZone,open,write}){
 if(!events.length)return <div className="ev-empty"><h2>No events yet</h2>
  <p>{write?'Create an event to start registering attendees.':'Scheduled events will appear here.'}</p></div>;
 return <ul className="ev-list" aria-label="Event schedule">{events.map(event=><li key={event.eventId} className="ev-line">
  <div className="ev-info">
   <div className="ev-title"><h2>{event.name}</h2><Badge status={event.status}/></div>
   <span><Time value={event.startsAt} {...{locale,timeZone}}/> · {event.location}</span>
   <small>{event.confirmedCount} of {event.capacity} confirmed · {event.waitlistedCount} waitlisted · {event.checkedInCount} checked in</small>
  </div>
  <button type="button" aria-label={'Open '+event.name} onClick={()=>open(event.eventId)}>Open event</button>
 </li>)}</ul>;
}

const PAYMENT_FILTERS=[['unpaid','Not paid',['unpaid','part_paid']],['paid','Paid',['paid']],['refund_due','Holding more than is owed',['refund_due']]];
const chargesId=registrationId=>'ev-charges-'+registrationId;

export function Attendees({detail,write,act,locale,timeZone,access={},payments={},retry,charge}){
 const [query,setQuery]=useState(''),[filter,setFilter]=useState(''),[paid,setPaid]=useState('');
 const paymentNote=useRef(null);
 const tickets=new Map(detail.ticketTypes.map(t=>[t.ticketTypeId,t]));
 const anyPriced=detail.ticketTypes.some(t=>t.priceMinor>0),{codes,error}=payments;
 const wanted=codes&&PAYMENT_FILTERS.find(([key])=>key===paid)?.[2];
 const needle=query.trim().toLowerCase();
 const rows=detail.registrations.filter(row=>(!filter||filter===row.status)&&(!wanted||wanted.includes(codes[row.registrationId]))&&(!needle||row.displayName.toLowerCase().includes(needle)||row.recordedName?.toLowerCase().includes(needle)||row.partyId.includes(needle)));
 return <section className="ev-panel" aria-label="Attendees">
  <div className="ev-line"><h3>Attendees</h3>
   {write?<button type="button" onClick={()=>act('register')}>Register attendee</button>:null}
  </div>
  {!detail.registrations.length?<p>No registrations yet.</p>:<>
   <div className="ev-split">
    <label>Find an attendee<input type="search" value={query} onChange={e=>setQuery(e.target.value)} placeholder="Name or record ID"/></label>
    <label>Registration status<select value={filter} onChange={e=>setFilter(e.target.value)}>
     <option value="">All statuses</option>
     {Object.entries(registrationLabels).map(([key,label])=><option key={key} value={key}>{label}</option>)}
    </select></label>
    {anyPriced?<label>Payment<select name="payment" value={paid} disabled={!codes} onChange={e=>setPaid(e.target.value)}>
     <option value="">All</option>
     {PAYMENT_FILTERS.map(([key,label])=><option key={key} value={key}>{label}</option>)}
    </select></label>:null}
   </div>
   {anyPriced?<div>
    <p role="status" ref={paymentNote} tabIndex={-1} className={codes?'sr-only':undefined}>{error?'Payment status could not be loaded.':codes?'Payment status loaded.':'Loading payment status…'}</p>
    {error?<button type="button" className="prod-secondary" onClick={()=>{paymentNote.current?.focus();retry();}}>Try again</button>:null}
   </div>:null}
   <p role="status">Showing {rows.length} of {detail.registrations.length} registrations</p>
   <ul className="ev-list">{rows.map(row=>{
    const cancel=(write||access.write&&row.online)&&['confirmed','waitlisted'].includes(row.status),scan=write&&['confirmed','checked_in'].includes(row.status);
    const rowId='ev-'+row.registrationId,ticket=tickets.get(row.ticketTypeId),costs=ticket.priceMinor>0,charged=costs&&access.charges;
    const code=costs&&row.status!=='waitlisted'&&codes?codes[row.registrationId]||'unavailable':null;
    return <li key={row.registrationId} className="ev-line">
     <div className="ev-info" id={rowId}>
      <div className="ev-title"><strong>{row.displayName}</strong><Badge status={row.status}/></div>
      {row.recordedName?<div>Recorded under {row.recordedName}</div>:null}
      {costs?<div className="ev-title">{row.dueMinor?<span>Ticket {money(ticket.currency,row.dueMinor)}</span>:null}
       {code?<span className="ev-badge">{paymentStatusWords('registration',code)}</span>:null}
      </div>:null}
      <span>{ticket.name} · <Time value={row.checkedInAt||row.cancelledAt||row.createdAt} {...{locale,timeZone}}/></span>
      <small>Record ID <code>{row.partyId}</code></small>
      <small>Registration ID <code>{row.registrationId}</code></small>
     </div>
     {cancel||scan||charged?<div className="ev-actions">
      {scan?<button type="button" aria-describedby={rowId} onClick={()=>act('check-in',row)}>{row.status==='checked_in'?'Check in again':'Check in'}</button>:null}
      {charged?<button type="button" id={chargesId(row.registrationId)} aria-label={'Payments and credits for '+row.displayName} aria-describedby={rowId}
       className="prod-secondary" onClick={()=>charge(row)}>Payments and credits</button>:null}
      {cancel?<button type="button" aria-describedby={rowId} className="prod-secondary" onClick={()=>act('cancel',row)}>Cancel registration</button>:null}
     </div>:null}
    </li>;
   })}</ul>
  </>}
 </section>;
}

export function EventDetail({client,fundraisingEnabled,detail,access,act,refresh,back,locale,timeZone,heading,payments,retry,charge}){
 const {event,ticketTypes,history,registrations}=detail;
 const [sponsorChanges,setSponsorChanges]=useState(0);
 const write=access.write&&event.status==='open';
 const people=new Map(registrations.map(r=>[r.registrationId,r]));
 return <section className="ev-stack" aria-label="Event details">
  <div className="ev-actions">
   <button className="prod-secondary" type="button" onClick={back}>Back to events</button>
   <button className="prod-secondary" type="button" onClick={refresh}>Refresh event</button>
  </div>
  <div className="ev-panel">
   <div className="ev-title"><h2 ref={heading} tabIndex={-1}>{event.name}</h2><Badge status={event.status}/></div>
   <p>{event.location}</p>
   <p><Time value={event.startsAt} {...{locale,timeZone}}/> – <Time value={event.endsAt} {...{locale,timeZone}}/></p>
   <dl className="ev-stats">{[['Capacity',event.capacity],['Confirmed',event.confirmedCount],['Waitlisted',event.waitlistedCount],['Checked in',event.checkedInCount]].map(([label,value])=>
    <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
   <p>Confirmed totals include checked-in attendees.</p>
   <h3>Ticket types</h3>
   <ul className="ev-list">{ticketTypes.map(t=><li key={t.ticketTypeId} className="ev-line">
    <strong>{t.name}</strong><span>{t.priceMinor?money(t.currency,t.priceMinor):'Free'}</span><span>{t.confirmedCount} of {t.capacity} confirmed · {t.waitlistedCount} waitlisted</span>
   </li>)}</ul>
   {event.status==='closed'?<p className="fr-note">Registration and check-in have ended.</p>:null}
  </div>
  <Attendees {...{detail,write,act,locale,timeZone,access,payments,retry,charge}}/>
  <EventOnlineRegistrations {...{detail,act}} write={access.write} admin={access.admin}/>
  {access.write&&event.checkedInCount>0?<EventFollowUps key={'follow-ups-'+event.eventId} {...{client,event,access,locale,timeZone}}
   rows={registrations.filter(row=>row.status==='checked_in')}/>:null}
  {access.write&&fundraisingEnabled?<EventSponsorships key={'sponsorships-'+event.eventId} {...{client,event,access}} onChanged={()=>setSponsorChanges(n=>n+1)}/>:null}
  {access.write&&fundraisingEnabled?<EventGifts key={'gifts-'+event.eventId} {...{client,detail,access}} changes={sponsorChanges}/>:null}
  {access.admin?<EventHelperAccess key={'helpers-'+event.eventId} client={client} event={event} access={access}/>:null}
  <section className="ev-panel" aria-label="Event history">
   <h3>Event history</h3>
   <ol className="ev-list">{history.map(item=>{
    const row=people.get(item.registrationId);
    return <li key={item.activityId} className="ev-line"><div className="ev-info">
     <strong>{activityLabels[item.action]}{row?' · '+row.displayName:''}</strong>
     {row?<small>Registration ID <code>{row.registrationId}</code></small>:null}
     {row?.recordedName?<div>Recorded under {row.recordedName}</div>:null}
    </div><Time value={item.at} {...{locale,timeZone}}/></li>;
   })}</ol>
  </section>
  {write&&access.admin?<div className="ev-line"><span>Finished registering and checking in attendees?</span>
   <button className="prod-secondary" type="button" onClick={()=>act('close')}>Close event</button></div>:null}
 </section>;
}

export function EventsSession({access,client,locale,timeZone,fundraisingEnabled}){
 const [view,setView]=useState({loading:true}),[dialog,setDialog]=useState(null),[recovery,setRecovery]=useState(null);
 const flight=useRef(null),heading=useRef(null),feedback=useRef(null),title=useRef(null);
 const hold=useLoadFocus();
 const [payments,setPayments]=useState({}),[charging,setCharging]=useState(null);
 const codesRead=useRef(null),returnTo=useRef(null);
 // The attendee list never waits for payment codes.
 async function loadCodes(detail){
  codesRead.current?.abort();
  const costs=new Set(detail.ticketTypes.filter(t=>t.priceMinor>0).map(t=>t.ticketTypeId));
  if(!detail.registrations.some(row=>costs.has(row.ticketTypeId)&&row.status!=='waitlisted')){setPayments({codes:{}});return;}
  const controller=new AbortController(),{signal}=controller;
  codesRead.current=controller;setPayments({});
  try{
   const codes=await createEventsApi(client).paymentCodes(detail.event.eventId,signal);
   if(!signal.aborted)setPayments({codes});
  }catch{if(!signal.aborted)setPayments({error:true});}
 }
 async function load(eventId=null,saved=null){
  flight.current?.abort();hold.start(!saved||saved===view.saved);
  const controller=new AbortController(),{signal}=controller;
  flight.current=controller;setDialog(null);setRecovery(null);setCharging(null);setView({eventId,loading:true});
  try{
   const api=createEventsApi(client);
   if(eventId){
    const detail=await api.detail(eventId,signal);
    if(signal.aborted)return;
    hold.settle();
    const notice=saved?saveMessage(saved.command,saved.result,detail):'';
    setView({detail,eventId,notice});
   }else{
    const events=await api.list(signal);
    if(signal.aborted)return;
    hold.settle();setView({events});
   }
  }catch(e){
   if(signal.aborted)return;
   hold.settle();
   const message=[401,403].includes(e?.status)?'Check your sign-in and access to Events.':e?.status===404?'This event could not be found.':'Could not verify the event data. Try again.';
   setView({eventId,saved,error:(saved?'Your change was accepted. Reload to verify the latest roster. ':'')+message});
  }finally{if(flight.current===controller)flight.current=null;}
 }
 useEffect(()=>{load();return ()=>flight.current?.abort();},[client]);
 useEffect(()=>{
  const free=hold.claim();
  // Keep keyboard focus in the task guide when a background read finishes.
  if(globalThis.document?.activeElement?.matches?.('#production-main:has(> .guided-tips),.guided-tips *'))return;
  if(!free||view.loading)return;
  // Back from payments and credits: return to the button that opened them.
  const opener=returnTo.current&&view.detail?globalThis.document?.getElementById(returnTo.current):null;
  returnTo.current=null;
  (opener||feedback.current||heading.current||title.current)?.focus();
 },[view,recovery]);
 useEffect(()=>{if(view.detail)loadCodes(view.detail);return ()=>codesRead.current?.abort();},[view.detail]);
 const reload=()=>load(view.eventId,view.saved);
 function act(action,registration=null){setDialog({action,registration});}
 const charged=charging&&view.detail?.registrations.find(row=>row.registrationId===charging);
 function close(uncertain){
  setRecovery(uncertain?{...dialog,recovery:uncertain}:null);
  setDialog(null);
 }
 return <section className="fr-workspace ev-workspace" aria-label="Events">
  <header className="ev-line prod-page-head">
   <div><span className="prod-eyebrow">Registration & attendance</span><h1 ref={title} tabIndex={-1}>Events</h1></div>
   {!access.write?<span className="prod-readonly">Read-only</span>:view.events&&!recovery?<button type="button" onClick={()=>act('create')}>New event</button>:null}
  </header>
  {recovery?<div className="fr-note" role="alert" ref={feedback} tabIndex={-1}>
   Save unconfirmed. Resume this request before leaving Events.
   <div className="ev-actions"><button type="button" onClick={()=>setDialog(recovery)}>Resume save</button></div>
  </div>:null}
  {view.loading?<p role="status">Loading events…</p>:view.error?
   <div className="prod-inline-error fr-inline-error" ref={feedback} role="alert" tabIndex={-1}>{view.error}
    <button type="button" onClick={reload}>Reload</button>
    {view.eventId?<button type="button" className="prod-secondary" onClick={()=>load()}>Back to events</button>:null}
   </div>:null}
  {view.notice&&!recovery?<p className="ev-notice" ref={feedback} role="status" tabIndex={-1}>{view.notice}</p>:null}
  {!recovery&&view.events?<EventList events={view.events} {...{locale,timeZone}} open={load} write={access.write}/>:null}
  {!recovery&&view.detail&&!charged?<EventDetail client={client} detail={view.detail} {...{access,act,locale,timeZone,heading,fundraisingEnabled,payments}}
   retry={()=>loadCodes(view.detail)} charge={row=>setCharging(row.registrationId)} refresh={reload} back={()=>load()}/>:null}
  {!recovery&&charged?<RegistrationCharges key={charged.registrationId} client={client} eventId={view.eventId} registration={charged}
   ticketName={view.detail.ticketTypes.find(t=>t.ticketTypeId===charged.ticketTypeId).name}
   access={{writable:access.write,timeZone,locale}}
   onBack={()=>{returnTo.current=chargesId(charged.registrationId);load(view.eventId);}}/>:null}
  {dialog?<EventsDialog {...dialog} paymentCode={payments.codes?.[dialog.registration?.registrationId]} client={client} access={access} timeZone={timeZone} detail={view.detail} onClose={close} onReload={reload}
   onSaved={(command,result)=>load(result.eventId,{command,result})}/>:null}
 </section>;
}

export default function EventsWorkspace({client,session,readOnly,locale,timeZone,fundraisingEnabled=false}){
 const access=eventAccess(session,readOnly);
 if(!access.read||client.synthetic)return <section aria-label="Events"><h1>Events</h1><p role="alert">Events are unavailable in this workspace.</p></section>;
 return <EventsSession key={session.membership.membershipId+':'+session.membership.role+':'+access.write} {...{access,client,locale,timeZone,fundraisingEnabled}}/>;
}
