import React from 'react';
import {money,onlineLabels} from './EventsApi.js';

const paidWords=row=>row.amountMinor===0?'Free':money(row.currency,row.amountMinor)+(row.paid?' paid online':' not paid yet');

// The public page's switch, and the people who registered there and are not attendees yet.
export function EventOnlineRegistrations({detail,write,admin,act}){
 const {publicPage=null,online=[],ticketTypes}=detail;
 const open=publicPage?.status==='open',href=publicPage?'/register/'+publicPage.slug:null;
 if(!publicPage&&!write)return null;
 const tickets=new Map(ticketTypes.map(t=>[t.ticketTypeId,t.name]));
 return <section className="ev-panel" aria-label="Public registration">
  <div className="ev-line"><h3>Public registration</h3>
   {write&&admin?<button type="button" className="prod-secondary" onClick={()=>act('public-page',{status:open?'closed':'open'})}>{open?'Turn off page':'Turn on page'}</button>:null}
  </div>
  {open?<p>Anyone with this address can register: <a href={href} target="_blank" rel="noreferrer">{(globalThis.location?.origin??'')+href}</a></p>:<p>The public page is off.</p>}
  {online.length?<>
   <p>These people registered on the public page. They hold a place, but are not attendees until you add them to the event.</p>
   <ul className="ev-list">{online.map(row=>{
    const rowId='ev-online-'+row.onlineId;
    return <li key={row.onlineId} className="ev-line">
     <div className="ev-info" id={rowId}>
      <div className="ev-title"><strong>{row.name}</strong><span className="ev-badge">{onlineLabels[row.status]}</span></div>
      {row.email?<span>{row.email}</span>:null}
      <span>{tickets.get(row.ticketTypeId)} · {paidWords(row)}</span>
     </div>
     {write?<div className="ev-actions">
      {row.status==='confirmed'?<button type="button" aria-describedby={rowId} onClick={()=>act('add-online',row)}>Add to event</button>:null}
      {['held','confirmed','full'].includes(row.status)?<button type="button" aria-describedby={rowId} className="prod-secondary" onClick={()=>act('release-online',row)}>Release place</button>:null}
     </div>:null}
    </li>;
   })}</ul>
  </>:null}
 </section>;
}
