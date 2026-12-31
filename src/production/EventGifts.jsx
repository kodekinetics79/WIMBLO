import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import FundraisingDialog from './FundraisingDialog.jsx';
import {amount,createEventGiftsApi,linkCommand,unlinkCommand} from './EventGiftsApi.js';
import {createSponsorApi} from './EventSponsorApi.js';
import {money} from './EventsApi.js';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import {SIGN_IN_AGAIN,notSent} from '../../shared/signInAgain.js';

const gone=status=>status===401||status===403||status===404;
const ACCESS='Check your sign-in and access to Events and Fundraising.';

export function GiftDialog({client,event,action,gift,recovery,onSaved,onClose,onRefused}){
 const {terms}=useWording(),one=lower(terms.gift.singular),many=lower(terms.gift.plural);
 const [fields,setFields]=useState(()=>recovery?.fields||{search:'',reason:''});
 const [matches,setMatches]=useState(null),[party,setParty]=useState(null),[offered,setOffered]=useState(null),[chosen,setChosen]=useState(recovery?.chosen||null);
 const [pending,setPending]=useState(recovery?.command||null),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const read=useRef(null),write=useRef(null),feedback=useRef(null);
 useEffect(()=>()=>{read.current?.abort();write.current?.controller.abort();},[client,event.eventId]);
 useEffect(()=>{if(error)feedback.current?.focus();},[error]);
 const change=values=>{setFields(old=>({...old,...values}));setError('');};
 async function fetching(work,failed){
  read.current?.abort();const controller=new AbortController(),{signal}=controller;
  read.current=controller;setError('');setBusy(true);
  try{await work(signal);}
  catch(err){
   if(signal.aborted)return;
   if(gone(err?.status))onRefused(err.status);
   else setError(failed||err.message);
  }finally{if(!signal.aborted)setBusy(false);}
 }
 const search=()=>{
  setMatches(null);setParty(null);setOffered(null);setChosen(null);
  if(!fields.search.trim()){setError('Enter a name to search for.');return;}
  return fetching(async signal=>{
   const rows=await createEventGiftsApi(client).parties(fields.search,signal);
   if(!signal.aborted)setMatches(rows);
  },'Search unavailable. Try again.');
 };
 const offer=(of,offset)=>{
  setParty(of);setOffered(null);setChosen(null);
  return fetching(async signal=>{
   const page=await createEventGiftsApi(client).eligible(event,of.partyId,offset,signal);
   if(!signal.aborted)setOffered({...page,offset});
  },`Could not load the ${many}. Try again.`);
 };
 async function submit(e){
  e.preventDefault();if(write.current)return;
  let command;
  try{command=pending||(action==='link'?linkCommand(event,chosen):unlinkCommand(event,gift,fields.reason));}
  catch(err){setError(err.message);return;}
  const controller=new AbortController(),{signal}=controller;
  write.current={command,controller};setBusy(true);setError('');
  let saved;
  try{saved=await createEventGiftsApi(client).save(command,signal);}
  catch(err){
   if(signal.aborted)return;
   if(gone(err?.status)&&err.code!==SIGN_IN_AGAIN){onRefused(err.status);return;}
   // An old sign-in on a retry says nothing about the first save.
   if([400,403,409].includes(err?.status)&&!(pending&&err.code===SIGN_IN_AGAIN)){
    setPending(null);
    setError(['CONFLICT_REFUSED',SIGN_IN_AGAIN,'PARTY_MERGED'].includes(err.code)?err.message:`Check the ${one} and try again.`);
   }else{const held=notSent(err,pending);if(!held)setPending(command);setError(held||'Save unconfirmed. Retry this exact request to verify the change.');}
  }finally{if(!signal.aborted){write.current=null;setBusy(false);}}
  if(saved&&!signal.aborted)onSaved(command,saved);
 }
 function close(){
  const command=write.current?.command||pending;
  write.current?.controller.abort();
  onClose(command?{action,gift,recovery:{command,fields,chosen}}:null);
 }
 const title=action==='link'?`Link ${one}`:`Unlink ${one}`,shown=action==='link'?chosen:gift;
 return <FundraisingDialog title={title} idPrefix="event-gift" onClose={close}>
  <form className="ev-form" aria-label={title} onSubmit={submit}>
   <strong>{event.name}</strong>
   <fieldset disabled={Boolean(pending)}>
    {action==='link'&&!pending?<div className="ev-info">
     <label>Find a person or organization<input type="search" name="search" data-autofocus="" autoComplete="off" maxLength={100} value={fields.search}
      onChange={e=>change({search:e.target.value})} onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();search();}}}/></label>
     <div className="ev-actions"><button type="button" className="prod-secondary" onClick={search}>Search</button></div>
     {matches&&!party?matches.length?<>
      <ul className="ev-matches" aria-label="Matching records">{matches.map(row=>
       <li key={row.partyId}><button type="button" className="prod-secondary" onClick={()=>offer(row,0)}>
        <strong>{row.displayName}</strong><small>Record ID <code>{row.partyId}</code></small>
       </button></li>)}</ul>
      {matches.length===8?<p role="status">Only the first 8 are shown. Refine the name.</p>:null}
     </>:<p role="status">No matching records.</p>:null}
     {party?<p><strong>{party.displayName}</strong> <small>Record ID <code>{party.partyId}</code></small></p>:null}
     {offered?<>
      {!offered.gifts.length?<p role="status">No {many} to link. Only posted {many} that are not fee payments, sponsorships or already linked are offered.</p>:null}
      {offered.gifts.map(row=><label className="es-choice" key={row.giftId}>
       <input type="radio" name="giftId" value={row.giftId} checked={chosen?.giftId===row.giftId} onChange={()=>{setChosen({...row,personPartyId:party.partyId,displayName:party.displayName});setError('');}}/>
       <span className="ev-info">
        <span><strong>{amount(row.currency,row.amountCents)}</strong> · <time dateTime={row.giftDate}>{row.giftDate}</time>{row.giftType==='in_kind'?' · In-kind':''}</span>
        <small>{terms.gift.singular} ID <code>{row.giftId}</code></small>
       </span>
      </label>)}
      <div className="ev-actions">
       {offered.offset>0?<button type="button" className="prod-secondary" onClick={()=>offer(party,offered.offset-50)}>{`Previous ${many}`}</button>:null}
       {offered.nextOffset!==null?<button type="button" className="prod-secondary" onClick={()=>offer(party,offered.nextOffset)}>{`More ${many}`}</button>:null}
      </div>
     </>:null}
    </div>:null}
    {shown&&(pending||action==='unlink')?<p><strong>{amount(shown.currency,shown.amountCents)}</strong> · <time dateTime={shown.giftDate}>{shown.giftDate}</time>
     {shown.displayName?' · '+shown.displayName:''}
     <br/><small>Record ID <code>{shown.personPartyId}</code> · {terms.gift.singular} ID <code>{shown.giftId}</code></small></p>:null}
    {action==='unlink'?<>
     <p>The {one} and its history stay in Fundraising. Only the link to this event is removed.</p>
     <label>Reason<input name="reason" data-autofocus="" autoComplete="off" maxLength={500} value={fields.reason} onChange={e=>change({reason:e.target.value})}/></label>
    </>:null}
   </fieldset>
   {busy?<p role="status">{write.current?'Saving…':'Loading…'}</p>:null}
   {error?<p role="alert" className="prod-inline-error" ref={feedback} tabIndex={-1}>{error}</p>:null}
   <div className="fr-actions">
    <button type="submit" disabled={busy||action==='link'&&!chosen}>{pending?'Retry save':action==='link'?'Confirm link':'Confirm unlink'}</button>
    <button type="button" className="prod-secondary" onClick={close}>{pending?'Keep for retry':'Cancel'}</button>
   </div>
  </form>
 </FundraisingDialog>;
}

// Amounts still owed on this event's tickets, by currency. Nothing is shown unless every figure is exact.
function charges({ticketTypes,registrations}){
 const tickets=new Map(ticketTypes.map(t=>[t.ticketTypeId,t])),sums=new Map();
 for(const {ticketTypeId,dueMinor} of registrations){
  const currency=tickets.get(ticketTypeId)?.currency;
  if(!currency)continue;
  const sum=(sums.get(currency)??0)+dueMinor;
  if(!Number.isSafeInteger(sum))return null;
  sums.set(currency,sum);
 }
 return [...sums].sort();
}

function received({currency,sponsorships}){
 const sum=sponsorships.reduce((total,row)=>total+row.receivedCents,0);
 return currency&&sum&&Number.isSafeInteger(sum)?amount(currency,sum):null;
}

function why(row){
 if(row.status!=='posted')return 'Not counted: '+row.status;
 return 'Not counted: now a '+(row.giftType==='fee_payment'?'fee payment':'sponsorship');
}

export function EventGifts({client,detail,access,changes}){
 const {event}=detail,{terms}=useWording(),one=lower(terms.gift.singular),many=lower(terms.gift.plural);
 const [view,setView]=useState({loading:true}),[dialog,setDialog]=useState(null),[pending,setPending]=useState(null);
 const flight=useRef(null),feedback=useRef(null);
 const hold=useLoadFocus();
 const enabled=!client?.synthetic;
 // A quiet load follows a change made elsewhere on the screen, so it never takes focus.
 async function load(page=1,notice='',quiet=false){
  flight.current?.abort();hold.start(!notice);
  const controller=new AbortController(),{signal}=controller;
  flight.current=controller;setView({loading:true,page,quiet});
  try{
   // Lost access clears everything; any other sponsorship failure is said under its own heading.
   const [data,sponsored]=await Promise.all([createEventGiftsApi(client).list(event,page,signal),
    createSponsorApi(client).list(event,signal).catch(err=>{if(gone(err?.status))throw err;return null;})]);
   if(signal.aborted)return;
   if(page>1&&!data.gifts.length)return load(page-1,notice,quiet);
   hold.settle();setView({data,sponsored,page,notice,quiet});
  }catch(err){
   if(signal.aborted)return;
   hold.settle();
   setView({page,quiet,error:(notice?'Change accepted. ':'')+(gone(err?.status)?ACCESS:`Could not load the ${many} for this event.`)});
  }
 }
 useEffect(()=>{if(enabled)load(view.page,'',changes>0);return ()=>flight.current?.abort();},[client,event.eventId,enabled,changes]);
 useEffect(()=>{if(hold.claim()&&!view.quiet&&!dialog&&(view.notice||view.error||pending))feedback.current?.focus();},[view,pending]);
 if(!enabled)return null;
 const {data,sponsored,page=1}=view,due=charges(detail),sponsorTotal=sponsored?received(sponsored):null;
 const title=`${terms.gift.plural} for this event`;
 return <section className="ev-panel ev-stack" aria-label={title}>
  <div className="ev-line">
   <h3>{title}</h3>
   <div className="ev-actions">
    <button type="button" className="prod-secondary" disabled={Boolean(pending)} onClick={()=>load(page)}>{`Refresh ${many}`}</button>
    {data&&!pending&&access.admin?<button type="button" onClick={()=>setDialog({action:'link'})}>{`Link ${one}`}</button>:null}
   </div>
  </div>
  <p>Ticket charges, sponsorship and {many} are shown separately and are not added together.</p>
  {view.loading?<p role="status">Loading {many}…</p>:null}
  {view.error?<div role="alert" className="prod-inline-error" tabIndex={-1} ref={feedback}>{view.error}</div>:null}
  {view.notice&&!pending?<p role="status" className="ev-notice" tabIndex={-1} ref={feedback}>{view.notice}</p>:null}
  {pending?<div className="ev-info fr-note" role="alert" ref={feedback} tabIndex={-1}>
   Save unconfirmed. Resume this request before leaving the event.
   <button type="button" onClick={()=>{setDialog(pending);setPending(null);}}>Resume save</button>
  </div>:null}
  {due?<div>
   <h4>Ticket charges</h4>
   {due.length?due.map(([currency,sum])=><p key={currency}>{money(currency,sum)}</p>):<p>No ticket charges.</p>}
   {due.length?<small>Ticket prices less credits. This is not money received.</small>:null}
  </div>:null}
  {data?<>
   <div>
    <h4>Sponsorship received</h4>
    <p>{sponsored?sponsorTotal??'No sponsorship received.':'Sponsorship could not be loaded.'}</p>
   </div>
   <div className="ev-stack">
    <h4>{terms.gift.plural}</h4>
    {data.totals.map(total=><dl className="ev-stats" key={total.currency}>
     <div><dt>Cash {many}</dt><dd>{amount(total.currency,total.cashCents)}</dd></div>
     <div><dt>In-kind value, not cash</dt><dd>{amount(total.currency,total.inKindCents)}</dd></div>
     <div><dt>{terms.gift.plural} counted</dt><dd>{total.count}</dd></div>
    </dl>)}
    {data.totals.length?<small>Totals include future-dated {many}.</small>:null}
    {!data.gifts.length?<p>No {many} linked to this event.</p>:null}
    <ul className="ev-list">{data.gifts.map(row=>{
     const rowId='event-gift-'+row.giftId;
     return <li className="ev-line" key={row.giftId}>
      <div className="ev-info" id={rowId}>
       <div className="ev-title">
        <strong>{row.displayName}</strong><span>{amount(row.currency,row.amountCents)}</span><time dateTime={row.giftDate}>{row.giftDate}</time>
        {row.giftType==='in_kind'?<span className="ev-badge">In-kind</span>:null}
       </div>
       {!row.counted?<span>{why(row)}</span>:null}
       <small>{terms.gift.singular} ID <code>{row.giftId}</code></small>
      </div>
      {access.admin&&!pending?<button type="button" className="prod-secondary" aria-describedby={rowId}
       onClick={()=>setDialog({action:'unlink',gift:row})}>{`Unlink ${one}`}</button>:null}
     </li>;
    })}</ul>
    {page>1||data.hasMore?<div className="ev-actions">
     {page>1?<button type="button" className="prod-secondary" onClick={()=>load(page-1)}>{`Previous ${many}`}</button>:null}
     {data.hasMore?<button type="button" className="prod-secondary" onClick={()=>load(page+1)}>{`More ${many}`}</button>:null}
    </div>:null}
   </div>
  </>:null}
  {dialog?<GiftDialog {...dialog} {...{client,event}} onClose={kept=>{setDialog(null);setPending(kept);}}
   onRefused={()=>{setDialog(null);setPending(null);setView({page,error:ACCESS});}}
   onSaved={command=>{setDialog(null);setPending(null);load(1,command.linked?`${terms.gift.singular} linked.`:`${terms.gift.singular} unlinked.`);}}/>:null}
 </section>;
}

export default EventGifts;
