import React,{useEffect,useRef,useState} from 'react';
import {LoadMore,usePages} from './VolunteerPages.jsx';
import {actionLabels,createVolunteerApi,statusLabels,volunteerTime} from './VolunteerApi.js';

export function Time({value,locale,timeZone}){
 return <time dateTime={value}>{volunteerTime(value,locale,timeZone)}</time>;
}
export function Status({status}){
 return <span className={'ev-badge is-'+status}>{statusLabels[status]}</span>;
}

export function SignupList({shift,rows,write,act,label='Shift signups'}){
 return <ul className="ev-list" aria-label={label}>{rows.map(row=>{
  const rowId='vol-signup-'+row.signupId;
  const blocked=write&&row.status==='confirmed'&&row.hoursLocked;
  return <li className="ev-line" key={row.signupId}>
   <div className="ev-info" id={rowId}>
    <div className="ev-title"><strong>{row.displayName}</strong><Status status={row.status}/>
     {!row.eligible&&row.status!=='cancelled'?<span className="ev-badge is-waitlisted">Unavailable</span>:null}
     {row.qualificationNeeded?<span className="ev-badge is-waitlisted">Qualification needed</span>:null}
    </div>
    {row.recordedName?<div>Recorded under {row.recordedName}</div>:null}
    {!row.eligible&&row.status!=='cancelled'?<small>{row.status==='confirmed'?
     'This signup still counts toward capacity until cancelled.':'This place in the queue is retained. Promotion requires an eligible volunteer.'}</small>:null}
    <small>Record ID <code>{row.partyId}</code></small>
    <small>Signup ID <code>{row.signupId}</code></small>
   </div>
   {blocked?<small>Cancellation is blocked while service hours are pending or approved.</small>:
    write&&row.status!=='cancelled'?<button type="button" className="prod-secondary" aria-describedby={rowId}
     onClick={()=>act({action:'cancel',shift,signup:row})}>Cancel signup</button>:null}
  </li>;
 })}</ul>;
}

// Search and status filtering run on the server, over the whole roster.
export function Roster({client,opportunityId,shift,write,act,revision}){
 const [draft,setDraft]=useState({q:'',status:''}),[applied,setApplied]=useState({q:'',status:''});
 // The search whose rows are on screen, so a count is never read against a newer one.
 const answered=useRef(null);
 const pages=usePages(async(cursor,signal)=>{
  const page=await createVolunteerApi(client).signups(opportunityId,shift.shiftId,{cursor,...applied},signal);
  if(!signal.aborted)answered.current=applied;
  return page;
 },row=>row.signupId);
 // Saved hours change `revision`: the rows are read again and the search stays.
 useEffect(()=>{pages.reload();return pages.stop;},[client,shift.shiftId,applied,revision]);
 const filtering=Boolean(applied.q||applied.status),searchable=useRef(false);
 if(filtering||pages.nextCursor||pages.items.length>8)searchable.current=true;
 const count=pages.items.length;
 const summary=answered.current!==applied?'':!filtering?(count?'':'No signups for this shift.'):!count?'No matching signups.':
  count+' matching '+(count===1?'signup':'signups')+(pages.nextCursor?' shown. Load more for the rest.':'.');
 return <>
  {searchable.current?<form className="ev-split" role="search" aria-label={'Find a volunteer in '+shift.name}
   onSubmit={e=>{e.preventDefault();setApplied({q:draft.q.trim(),status:draft.status});}}>
   <label>Find a volunteer<input type="search" maxLength={100} value={draft.q} placeholder="Name, record ID or signup ID"
    onChange={e=>{const q=e.target.value;setDraft(old=>({...old,q}));}}/></label>
   <label>Signup status<select value={draft.status} onChange={e=>{const status=e.target.value;setDraft(old=>({...old,status}));}}>
    <option value="">All statuses</option>
    {['confirmed','waitlisted','cancelled'].map(status=><option key={status} value={status}>{statusLabels[status]}</option>)}
   </select></label>
   <div className="ev-actions"><button type="submit" className="prod-secondary">Search signups</button></div>
  </form>:null}
  <SignupList {...{shift,write,act}} rows={pages.items}/>
  <LoadMore pages={pages} noun="signups" one="signup" summary={summary}/>
 </>;
}

export function ShiftCard({shift,write,open,act,locale,timeZone,expanded,toggle,children}){
 const heading='vol-'+shift.shiftId,roster='vol-roster-'+shift.shiftId;
 return <article aria-labelledby={heading} className="ev-panel ev-stack vol-shift">
  <div className="ev-line">
   <div className="ev-info">
    <h4 id={heading}>{shift.name}</h4>
    <span><Time value={shift.startsAt} {...{locale,timeZone}}/> – <Time value={shift.endsAt} {...{locale,timeZone}}/></span>
    <small>Shift ID <code>{shift.shiftId}</code></small>
   </div>
   {write&&open?<button type="button" aria-describedby={heading} onClick={()=>act({action:'signup',shift})}>Sign up volunteer</button>:null}
  </div>
  <dl className="ev-stats">
   <div><dt>Capacity</dt><dd>{shift.capacity}</dd></div>
   <div><dt>Confirmed</dt><dd>{shift.confirmedCount}</dd></div>
   <div><dt>Waitlisted</dt><dd>{shift.waitlistedCount}</dd></div>
  </dl>
  <div className="ev-actions">
   <button type="button" className="prod-secondary" aria-expanded={expanded} aria-controls={roster} aria-describedby={heading}
    onClick={toggle}>{expanded?'Hide signups':'Show signups'}</button>
  </div>
  <div id={roster} className="ev-stack" hidden={!expanded}>{children}</div>
 </article>;
}

// `pinned` is the shift just saved. It is shown first until its page loads.
export function ShiftList({client,opportunity,pinned,revision,write,act,locale,timeZone}){
 const {opportunityId}=opportunity;
 const [expanded,setExpanded]=useState(()=>new Set(pinned?[pinned.shiftId]:[]));
 const pages=usePages((cursor,signal)=>createVolunteerApi(client).shifts(opportunityId,{cursor},signal),row=>row.shiftId);
 useEffect(()=>{pages.reload();return pages.stop;},[client,opportunityId]);
 const rows=pinned&&pages.loaded&&!pages.items.some(row=>row.shiftId===pinned.shiftId)?[pinned,...pages.items]:pages.items;
 const toggle=id=>setExpanded(old=>{const next=new Set(old);if(!next.delete(id))next.add(id);return next;});
 return <>
  {pages.loaded&&!rows.length?<p className="ev-panel">No shifts scheduled.</p>:rows.map(shift=>
   <ShiftCard key={shift.shiftId} {...{shift,write,act,locale,timeZone}} open={opportunity.status==='open'}
    expanded={expanded.has(shift.shiftId)} toggle={()=>toggle(shift.shiftId)}>
    {expanded.has(shift.shiftId)?<Roster {...{client,opportunityId,shift,write,act,revision}}/>:null}
   </ShiftCard>)}
  <LoadMore pages={pages} noun="shifts" one="shift"/>
 </>;
}

export function HistoryEntries({items,locale}){
 return <ol className="ev-list">{items.map(item=><li className="ev-line" key={item.activityId}>
  <div className="ev-info">
   <strong>{actionLabels[item.action]}{item.displayName?' · '+item.displayName:''}</strong>
   {item.recordedName?<div>Recorded under {item.recordedName}</div>:null}
   {item.shiftName?<small>{item.shiftName} · Shift ID <code>{item.shiftId}</code></small>:null}
   {item.signupId?<small>Signup ID <code>{item.signupId}</code></small>:null}
   <small>Recorded by <code>{item.actorIdentityId}</code></small>
  </div>
  <Time value={item.at} locale={locale}/>
 </li>)}</ol>;
}

export function HistoryList({client,opportunityId,locale}){
 const pages=usePages((cursor,signal)=>createVolunteerApi(client).history(opportunityId,{cursor},signal),row=>row.activityId);
 useEffect(()=>{pages.reload();return pages.stop;},[client,opportunityId]);
 return <section className="ev-panel" aria-label="Opportunity history">
  <h3>Opportunity history</h3>
  <HistoryEntries items={pages.items} locale={locale}/>
  <LoadMore pages={pages} noun="history entries" one="history entry"/>
 </section>;
}
