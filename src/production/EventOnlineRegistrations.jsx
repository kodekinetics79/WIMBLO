import React from 'react';
import {money,onlineLabels} from './EventsApi.js';

const paidWords=row=>row.amountMinor===0?'Free':money(row.currency,row.amountMinor)+(row.paid?' paid online':' not paid yet')+
 (row.refundedMinor?', '+money(row.currency,row.refundedMinor)+' refunded':'');

// The public page's switch, and the people who registered there whom staff still have something to do about.
export function EventOnlineRegistrations({detail,write,admin,act}){
 const {publicPage=null,online=[],ticketTypes}=detail;
 const eventOpen=detail.event.status==='open',open=eventOpen&&publicPage?.status==='open',href=publicPage?'/register/'+publicPage.slug:null;
 if(!publicPage&&!write)return null;
 const tickets=new Map(ticketTypes.map(t=>[t.ticketTypeId,t.name]));
 return <section className="ev-panel" aria-label="Public registration">
  <div className="ev-line"><h3>Public registration</h3>
   {write&&admin&&eventOpen?<div className="ev-actions">
    {open?<button type="button" className="prod-secondary" onClick={()=>act('public-page',{status:'open'})}>Change daily limit</button>:null}
    <button type="button" className="prod-secondary" onClick={()=>act('public-page',{status:open?'closed':'open'})}>{open?'Turn off page':'Turn on page'}</button>
   </div>:null}
  </div>
  {open?<><p>Anyone with this address can register: <a href={href} target="_blank" rel="noreferrer">{(globalThis.location?.origin??'')+href}</a></p>
   <p>Up to {publicPage.dailyLimit} unpaid or free registrations a day. Paid ones are not counted.</p></>:<p>The public page is off.</p>}
  {online.length?<>
   <p>These people registered on the public page. Add each one to the event to make them an attendee.</p>
   <ul className="ev-list">{online.map(row=>{
    const rowId='ev-online-'+row.onlineId;
    return <li key={row.onlineId} className="ev-line">
     <div className="ev-info" id={rowId}>
      <div className="ev-title"><strong>{row.name}</strong><span className="ev-badge">{row.added&&row.status==='confirmed'?'Attendee cancelled':row.status==='held'&&row.amountMinor===0?'Waiting for email confirmation':onlineLabels[row.status]}</span>
       {row.disputed?<span className="ev-badge">Disputed</span>:null}</div>
      {row.email?<span>{row.email}</span>:null}
      <span>{tickets.get(row.ticketTypeId)} · {paidWords(row)}</span>
     </div>
     {write?<div className="ev-actions">
      {row.status==='confirmed'?<button type="button" aria-describedby={rowId} onClick={()=>act('add-online',row)}>Add to event</button>:null}
      {!row.added&&['held','confirmed','full'].includes(row.status)?<button type="button" aria-describedby={rowId} className="prod-secondary" onClick={()=>act('release-online',row)}>Release place</button>:null}
      {row.added&&row.status==='confirmed'?<button type="button" aria-describedby={rowId} className="prod-secondary" onClick={()=>act('release-online',row)}>Dismiss</button>:null}
      {row.status==='review'?<button type="button" aria-describedby={rowId} className="prod-secondary" onClick={()=>act('release-online',row)}>Clear</button>:null}
     </div>:null}
    </li>;
   })}</ul>
  </>:null}
 </section>;
}
