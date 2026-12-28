import React,{useMemo,useRef,useState} from 'react';
import {selectField,textField} from './FundraisingFields.jsx';
import {emptyState,inlineError,resourceGate,useFocusFirstError,useResource} from './FundraisingStates.jsx';
import {createFundraisingApi} from './fundraisingApi.js';
import {formatMoney} from './fundraisingMoney.js';
import {linkPath} from './recordLink.js';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';

// Donor retention (GET /fundraising/retention): the server classifies and totals; this screen only shows the figures.
const BASES=[{value:'calendar',label:'Calendar year'},{value:'fiscal',label:'Fiscal year'}];
const GROUPS=[['retained','Retained','gave both years'],['new','New','first gift'],['reactivated','Reactivated','gave before, but not the year before'],['lapsed','Lapsed','gave the year before only']];
const PAGE=25;

export default function FundraisingRetention({client,locale,seed}){
  const api=useMemo(()=>createFundraisingApi(client),[client]);
  // An empty year asks the server for the current one in the workspace time zone.
  const [query,setQuery]=useState({basis:'calendar',year:'',offset:0}),[year,setYear]=useState(''),[error,setError]=useState(''),[tick,setTick]=useState(0);
  const formRef=useRef(null);
  useFocusFirstError(formRef,tick);
  const resource=useResource(signal=>api.donorRetention({...query,limit:PAGE},{signal}),[client,query],seed?.retention);
  const {terms}=useWording();
  const data=resource.data,gate=resourceGate(resource,{loading:'Calculating retention…'}),busy=resource.status==='loading';
  const show=event=>{
    event.preventDefault();
    if(busy)return;
    const text=year.trim();
    if(text&&!/^\d{4}$/.test(text)){setError('Enter a four-digit year.');setTick(count=>count+1);return;}
    setError('');setQuery(current=>({...current,year:text,offset:0}));
  };
  // Buttons stay focusable while unavailable (aria-disabled, not disabled), so keyboard focus is not dropped.
  const turn=(offset,unavailable)=>{if(!busy&&!unavailable)setQuery(current=>({...current,offset}));};
  const money=cents=>formatMoney(cents,data.currency,locale);
  const moneyHeads=()=>[data.priorYearLabel,data.yearLabel].flatMap(label=>[
    <th scope="col" className="fr-num" key={`${label}-cash`}>{label} cash</th>,<th scope="col" className="fr-num" key={`${label}-kind`}>{label} in-kind</th>]);
  const view=()=>{
    const {total,offset,rows}=data.lapsed,donor=lower(terms.donor.singular),donors=lower(terms.donor.plural);
    return <>
      {data.inProgress?<p className="prod-notice">{data.yearLabel} is not over. A lapsed {donor} may still give before it ends.</p>:null}
      <dl className="fr-facts"><div><dt>Retention rate</dt><dd className="fr-num">{data.retentionRatePercent===null
        ?`No rate: nobody gave in ${data.priorYearLabel}`:`${data.retentionRatePercent}% (${data.groups.retained.donors} of ${data.priorDonors} from ${data.priorYearLabel})`}</dd></div></dl>
      <div className="fr-table-wrap" tabIndex={0} role="region" aria-label="Retention groups table"><table className="fr-table">
        <caption>{data.yearLabel} compared with {data.priorYearLabel}</caption>
        <thead><tr><th scope="col">Group</th><th scope="col" className="fr-num">{terms.donor.plural}</th>{moneyHeads()}</tr></thead>
        <tbody>{GROUPS.map(([key,label,meaning])=>{const group=data.groups[key];return <tr key={key}><th scope="row">{label} <span className="sr-only">({meaning})</span></th>
          <td className="fr-num">{group.donors}</td><td className="fr-num">{money(group.priorCashCents)}</td><td className="fr-num">{money(group.priorNoncashCents)}</td>
          <td className="fr-num">{money(group.cashCents)}</td><td className="fr-num">{money(group.noncashCents)}</td></tr>;})}</tbody>
      </table></div>
      <h3>Lapsed {donors}</h3>
      {!total?emptyState(`No lapsed ${donors}`,`Everyone who gave in ${data.priorYearLabel} has given in ${data.yearLabel}, or nobody gave in ${data.priorYearLabel}.`):<>
        <div className="fr-table-wrap" tabIndex={0} role="region" aria-label={`Lapsed ${donors} table`}><table className="fr-table">
          <caption>Gave in {data.priorYearLabel} and not in {data.yearLabel}, largest first</caption>
          <thead><tr><th scope="col">{terms.donor.singular}</th><th scope="col">Last gift date</th><th scope="col" className="fr-num">{data.priorYearLabel} cash</th>
            <th scope="col" className="fr-num">{data.priorYearLabel} in-kind</th></tr></thead>
          <tbody>{rows.map(row=><tr key={row.partyId}><th scope="row"><a href={linkPath(globalThis.location?.href??'/','people',row.partyId)}>{row.displayName}</a></th>
            <td>{row.lastGiftDate}</td><td className="fr-num">{money(row.priorCashCents)}</td><td className="fr-num">{money(row.priorNoncashCents)}</td></tr>)}</tbody>
        </table></div>
        <p className="fr-help" role="status">{rows.length?`${offset+1}–${offset+rows.length} of ${total}`:`No rows on this page of ${total}`}</p>
        <div className="fr-actions">
          <button type="button" className="prod-secondary" aria-disabled={busy||offset===0} onClick={()=>turn(Math.max(0,offset-PAGE),offset===0)}>Previous page</button>
          <button type="button" className="prod-secondary" aria-disabled={busy||offset+rows.length>=total} onClick={()=>turn(offset+PAGE,offset+rows.length>=total)}>Next page</button>
        </div>
      </>}
      <p className="fr-basis">{data.basisText}</p>
    </>;
  };
  return <section className="fr-overview" aria-labelledby="fr-retention-title">
    <h2 id="fr-retention-title">Donor retention</h2>
    <form ref={formRef} className="fr-filters" aria-label="Retention year" noValidate onSubmit={show}>
      {selectField({prefix:'fr-retention',name:'basis',label:'Year type',value:query.basis,options:BASES,onChange:event=>setQuery({basis:event.target.value,year:query.year,offset:0})})}
      {textField({prefix:'fr-retention',name:'year',label:'Year',value:year,onChange:event=>setYear(event.target.value),inputMode:'numeric',maxLength:4,error:error||undefined,
        help:'Leave blank for the current year.'})}
      <div className="fr-actions"><button type="submit" aria-disabled={busy}>Show year</button></div>
    </form>
    <p className="sr-only" role="status">{!busy&&data?.currency?`Showing ${data.yearLabel} compared with ${data.priorYearLabel}, ${data.basis} year.`:''}</p>
    {gate||<>{resource.status==='error'?inlineError(resource.error,{onReload:resource.reload}):null}{data?.currency?view():data?<p className="fr-basis">{data.basisText}</p>:null}</>}
  </section>;
}
