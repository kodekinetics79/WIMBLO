import React,{useEffect,useRef,useState} from 'react';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';

// Funder search over the existing CRM endpoint (/api/crm/parties?search=). A funder must already be an Organization party, so the request asks for
// organizations and the list is filtered again here; there is deliberately no way to create a party from this screen. Results are plain buttons.
export default function GrantsFunderPicker({client,value,onChange,error,errorId,describedBy,disabled=false,required=true,label='Funder',inputId='gr-funder-search',delay=250}){
  const {terms}=useWording(),organizations=lower(terms.organization.plural),organization=lower(terms.organization.singular);
  const [query,setQuery]=useState(''),[results,setResults]=useState([]),[status,setStatus]=useState('idle'),generation=useRef(0);
  useEffect(()=>{
    const needle=query.trim();
    generation.current++;
    const current=generation.current;
    if(needle.length<2){setResults([]);setStatus('idle');return undefined;}
    const controller=new AbortController();
    setStatus('loading');
    const timer=setTimeout(async()=>{
      try{
        const result=await client.request(`/crm/parties?search=${encodeURIComponent(needle)}&type=organization&limit=8&excludeMerged=true`,{signal:controller.signal});
        if(current===generation.current){setResults((result.parties||[]).filter(party=>party.partyType==='organization'&&party.status!=='merged'));setStatus('ready');}
      }catch(caught){if(caught?.name!=='AbortError'&&current===generation.current)setStatus('error');}
    },delay);
    return()=>{clearTimeout(timer);controller.abort();};
  },[client,query]);
  if(value?.partyId){
    return <div className="fr-donor-chosen"><p><span className="fr-label-text">{label}</span> <strong>{value.displayName||'Selected funder'}</strong></p>
      {disabled?null:<button type="button" className="prod-secondary" onClick={()=>onChange(null)}>Change funder</button>}</div>;
  }
  return <div className="fr-donor-picker">
    <label htmlFor={inputId}>{label}{required?<span className="fr-required"> (required)</span>:null}</label>
    <input id={inputId} name="funderSearch" type="search" autoComplete="off" value={query} onChange={event=>setQuery(event.target.value)} aria-required={required?'true':undefined}
      aria-invalid={error?'true':undefined} aria-describedby={[errorId,`${inputId}-status`,`${inputId}-note`,describedBy].filter(Boolean).join(' ')} placeholder={`Search ${organizations} by name`}/>
    <small id={`${inputId}-status`} className="fr-help" role="status">
      {status==='loading'?'Searching…':status==='error'?'Search failed. Try again.':status==='ready'?(results.length?`${results.length} match${results.length===1?'':'es'}`:`No matching ${organizations}.`):'Type at least two letters.'}
    </small>
    {results.length?<ul className="fr-picker-results" aria-label={`Matching ${organizations}`}>{results.map(party=>
      <li key={party.partyId}>
        <button type="button" onClick={()=>{onChange({partyId:party.partyId,displayName:party.displayName,partyType:party.partyType});setQuery('');}}>
          <strong>{party.displayName}</strong> <small>{party.partyType==='organization'?organization:party.partyType}</small></button></li>)}</ul>:null}
    <small id={`${inputId}-note`} className="fr-help">Funders come from existing {organization} records. Find or add one in{' '}
      <a href="?view=people" target="_blank" rel="noopener">{`${terms.person.plural} & ${lower(terms.organization.plural)} (opens in a new tab)`}</a>.</small>
    {error?<small id={errorId} className="fr-error">{error}</small>:null}
  </div>;
}
