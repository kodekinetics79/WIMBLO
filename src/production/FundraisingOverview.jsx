import React,{useMemo,useState} from 'react';
import {emptyState,resourceGate,useResource} from './FundraisingStates.jsx';
import {checkField,selectField,textField} from './FundraisingFields.jsx';
import {createFundraisingApi} from './fundraisingApi.js';
import {SUMMARY_GROUPS,labelOf} from './fundraisingLabels.js';
import {formatMoney} from './fundraisingMoney.js';
import {useWording} from './wording.jsx';
import {isBuiltIn,lower,withArticle as an} from '../../shared/organizationWording.js';


// Giving summary (GET /fundraising/summary): posted gifts only, fee payments excluded unless asked, cash and in-kind apart.
export default function FundraisingOverview({client,currency,seed=null,locale}){
  const api=useMemo(()=>createFundraisingApi(client),[client]);
  const [filters,setFilters]=useState({groupBy:'campaign',from:'',to:'',includeFees:false});
  const rangeError=filters.from&&filters.to&&filters.from>filters.to?'The start date must be on or before the end date.':'';
  const resource=useResource(signal=>rangeError?Promise.reject(Object.assign(new Error(rangeError),{status:400})):api.givingSummary(filters,{signal}),
    [client,filters.groupBy,filters.from,filters.to,filters.includeFees],seed?.summary);
  const set=event=>{const {name,type,checked,value}=event.target;setFilters(current=>({...current,[name]:type==='checkbox'?checked:value}));};
  const money=cents=>formatMoney(cents,currency,locale),summary=resource.data,gate=resourceGate(resource,{loading:'Calculating giving…'});
  const group=labelOf(SUMMARY_GROUPS,filters.groupBy);
  const {terms}=useWording();
  const newGift=isBuiltIn(terms.gift.singular)?an(lower(terms.gift.singular)):`new ${lower(terms.gift.plural)}`;
  return <section className="fr-overview" aria-labelledby="fr-overview-title">
    <h2 id="fr-overview-title">Giving summary</h2>
    <form className="fr-filters" aria-label="Summary filters" onSubmit={event=>event.preventDefault()}>
      {selectField({prefix:'fr-sum',name:'groupBy',label:'Group by',value:filters.groupBy,onChange:set,options:SUMMARY_GROUPS})}
      {textField({prefix:'fr-sum',name:'from',label:'From',type:'date',value:filters.from,onChange:set,max:filters.to||undefined})}
      {textField({prefix:'fr-sum',name:'to',label:'To',type:'date',value:filters.to,onChange:set,min:filters.from||undefined,error:rangeError||undefined})}
      {checkField({prefix:'fr-sum',name:'includeFees',label:'Include fee payments',checked:filters.includeFees,onChange:set})}
    </form>
    {gate||(!summary?.rows?.length?emptyState(`No posted ${lower(terms.gift.plural)} in this range`,`Change the dates or grouping, or record ${newGift}.`)
      :<div className="fr-table-wrap" tabIndex={0} role="region" aria-label="Giving summary table"><table className="fr-table">
        <caption>Giving by {group.toLowerCase()}</caption>
        <thead><tr><th scope="col">{group}</th><th scope="col">{terms.gift.plural}</th><th scope="col">{terms.donor.plural}</th><th scope="col">Cash</th><th scope="col">In-kind</th><th scope="col">Total</th></tr></thead>
        <tbody>{summary.rows.map(row=><tr key={row.key}><th scope="row">{row.label||row.key}</th><td className="fr-num">{row.giftCount}</td><td className="fr-num">{row.donorCount}</td>
          <td className="fr-num">{money(row.cashCents)}</td><td className="fr-num">{money(row.noncashCents)}</td><td className="fr-num">{money(row.totalCents)}</td></tr>)}</tbody>
        <tfoot><tr><th scope="row">Total</th><td className="fr-num">{summary.totals?.giftCount}</td><td className="fr-num">{summary.totals?.donorCount}</td>
          <td className="fr-num">{money(summary.totals?.cashCents)}</td><td className="fr-num">{money(summary.totals?.noncashCents)}</td><td className="fr-num">{money(summary.totals?.totalCents)}</td></tr></tfoot>
      </table></div>)}
    {summary?.basis?<p className="fr-basis">{summary.basis}</p>:null}
  </section>;
}
