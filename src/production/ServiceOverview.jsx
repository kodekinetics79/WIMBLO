import React from 'react';
import {metrics,overviewFilters} from './ServiceAttention.js';
import {zonedTime} from './workspaceTime.js';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';

export function ServiceOverview({data,onRefresh,onFilter,heading,timeZone,locale}){
 const {terms}=useWording(),items=lower(terms.case.plural);
 function group(name,counts,queueId){
  return <div role="group" aria-label={name} className="svc-stack svc-group" key={queueId||'all'}>
   <div className="svc-line">
    <h3>{name}</h3>
    {queueId&&!counts.queueActive?<span>Retired</span>:null}
   </div>
   {queueId?<small>Queue ID <code>{queueId}</code></small>:null}
   <div className="svc-metrics">{Object.entries(metrics).map(([key,label])=>
    <button key={key} type="button" aria-label={label+' '+counts[key]} data-metric={key} className="prod-secondary"
     onClick={()=>onFilter(overviewFilters(key,queueId))}>
     <span>{label}</span><strong>{counts[key]}</strong>
    </button>)}</div>
  </div>;
 }
 return <section className="svc-panel svc-stack" aria-label="Service overview">
  <div className="svc-line">
   <h2 ref={heading} tabIndex={-1}>Service overview</h2>
   <button className="prod-secondary" type="button" onClick={onRefresh}>Refresh overview</button>
  </div>
  <p>As of <time dateTime={data.asOf}>{zonedTime(data.asOf,timeZone,locale)}</time>. Select a count to see the matching {items}.</p>
  <p>Owner, overdue and escalation counts cover open and waiting {items}. Waiting does not pause deadlines. {terms.case.singular==='Case'?'A case':`One ${lower(terms.case.singular)}`} can appear in several counts.</p>
  {group('All queues',data.totals)}
  {data.queues.map(row=>group(row.queueName,row,row.queueId))}
  {!data.queues.length?<p>No active queues or recorded {items}.</p>:null}
 </section>;
}
