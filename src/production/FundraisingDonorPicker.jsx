import React,{useEffect,useRef,useState} from 'react';

// Donor search over the existing CRM endpoint (/api/crm/parties?search=), the same call the workspace search box makes.
// Results are plain buttons in a list: keyboard operable, no custom listbox semantics to get wrong.
export default function FundraisingDonorPicker({client,value,onChange,error,errorId,describedBy,disabled=false,required=true,label='Donor',inputId='fr-donor-search',delay=250}){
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
        const result=await client.request(`/crm/parties?search=${encodeURIComponent(needle)}&limit=8&excludeMerged=true`,{signal:controller.signal});
        if(current===generation.current){setResults((result.parties||[]).filter(party=>party.status!=='merged'));setStatus('ready');}
      }catch(caught){if(caught?.name!=='AbortError'&&current===generation.current)setStatus('error');}
    },delay);
    return()=>{clearTimeout(timer);controller.abort();};
  },[client,query]);
  if(value?.partyId){
    return <div className="fr-donor-chosen"><p><span className="fr-label-text">{label}</span> <strong>{value.displayName||'Selected donor'}</strong></p>
      {disabled?null:<button type="button" className="prod-secondary" onClick={()=>onChange(null)}>Change donor</button>}</div>;
  }
  return <div className="fr-donor-picker">
    <label htmlFor={inputId}>{label}{required?<span className="fr-required"> (required)</span>:null}</label>
    <input id={inputId} name="donorSearch" type="search" autoComplete="off" value={query} onChange={event=>setQuery(event.target.value)} aria-required={required?'true':undefined}
      aria-invalid={error?'true':undefined} aria-describedby={[errorId,`${inputId}-status`,describedBy].filter(Boolean).join(' ')} placeholder="Search by name"/>
    <small id={`${inputId}-status`} className="fr-help" role="status">
      {status==='loading'?'Searching…':status==='error'?'Search failed. Try again.':status==='ready'?(results.length?`${results.length} match${results.length===1?'':'es'}`:'No matching donors.'):'Type at least two letters.'}
    </small>
    {results.length?<ul className="fr-picker-results" aria-label="Matching donors">{results.map(party=>
      <li key={party.partyId}>
      <button type="button" onClick={()=>{onChange({partyId:party.partyId,displayName:party.displayName,partyType:party.partyType});setQuery('');}}>
      <strong>{party.displayName}</strong> <small>{party.partyType}</small></button></li>)}</ul>:null}
    {error?<small id={errorId} className="fr-error">{error}</small>:null}
  </div>;
}
