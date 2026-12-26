import React,{useMemo,useState} from 'react';
import GrantsEditDialog from './GrantsEditDialog.jsx';
import GrantsFunderPicker from './GrantsFunderPicker.jsx';
import {selectField,textField} from './FundraisingFields.jsx';
import {emptyState,inlineError,statusBadge,useResource} from './FundraisingStates.jsx';
import {grantsGate} from './GrantsStates.jsx';
import {createGrantsApi,describeGrantsError} from './grantsApi.js';
import {GRANT_STAGES} from './grantsLabels.js';
import {formatMoney} from './fundraisingMoney.js';

const PAGE=25,NONE={stage:'',funder:null,deadlineFrom:'',deadlineTo:''};
const queryOf=({funder,...rest})=>({...rest,...(funder?.partyId?{funderPartyId:funder.partyId}:{}),limit:PAGE});

// The pipeline is a table, never a drag-and-drop board, so every action is a labelled button a keyboard can reach. The server pages by an opaque cursor.
export default function GrantsPipeline({client,access,locale,today,seed=null,onOpen}){
  const api=useMemo(()=>createGrantsApi(client),[client]);
  const [filters,setFilters]=useState(NONE),[applied,setApplied]=useState(NONE),[more,setMore]=useState({busy:false,error:null}),[creating,setCreating]=useState(false);
  const rangeError=filters.deadlineFrom&&filters.deadlineTo&&filters.deadlineFrom>filters.deadlineTo?'The start date must be on or before the end date.':'';
  const resource=useResource(signal=>api.listGrants(queryOf(applied),{signal}),[client,applied],seed?.pipeline);
  const set=event=>setFilters(current=>({...current,[event.target.name]:event.target.value}));
  const apply=event=>{event.preventDefault();if(!rangeError){setMore({busy:false,error:null});setApplied({...filters});}};
  const clear=()=>{setFilters(NONE);setApplied(NONE);};
  async function loadMore(){
    if(more.busy||!resource.data?.nextCursor)return;
    setMore({busy:true,error:null});
    try{
      const page=await api.listGrants({...queryOf(applied),cursor:resource.data.nextCursor});
      resource.setData({grants:[...resource.data.grants,...page.grants.filter(item=>!resource.data.grants.some(known=>known.grantId===item.grantId))],nextCursor:page.nextCursor,baseCurrency:resource.data.baseCurrency});
      setMore({busy:false,error:null});
    }catch(error){setMore({busy:false,error:describeGrantsError(error)});}
  }
  const gate=grantsGate(resource,{loading:'Opening grants…'}),grants=resource.data?.grants||[],filtered=Boolean(applied.stage||applied.funder||applied.deadlineFrom||applied.deadlineTo);
  const money=(cents,currency)=>formatMoney(cents,currency,locale);
  const created=(message,grant)=>{setCreating(false);onOpen(grant.grantId);};
  return <section className="fr-gifts gr-pipeline" aria-labelledby="gr-pipeline-title">
    <header className="fr-panel-head"><h2 id="gr-pipeline-title">Grant pipeline</h2>{access.writable?<button type="button" onClick={()=>setCreating(true)}>New grant</button>:null}</header>
    {creating?<GrantsEditDialog client={client} today={today} defaultCurrency={grants[0]?.currency||''} baseCurrency={resource.data?.baseCurrency} onClose={()=>setCreating(false)} onDone={created} onReload={resource.reload}/>:null}
    <form className="fr-filters" aria-label="Grant filters" noValidate onSubmit={apply}>
      {selectField({prefix:'gr-pipeline',name:'stage',label:'Stage',value:filters.stage,onChange:set,placeholder:'Any stage',options:GRANT_STAGES})}
      <GrantsFunderPicker client={client} value={filters.funder} required={false} label="Funder" inputId="gr-pipeline-funder" onChange={funder=>setFilters(current=>({...current,funder}))}/>
      {textField({prefix:'gr-pipeline',name:'deadlineFrom',label:'Deadline from',type:'date',value:filters.deadlineFrom,onChange:set})}
      {textField({prefix:'gr-pipeline',name:'deadlineTo',label:'Deadline to',type:'date',value:filters.deadlineTo,onChange:set,error:rangeError||undefined})}
      <div className="fr-actions"><button type="submit">Apply filters</button>{filtered?<button type="button" className="prod-secondary" onClick={clear}>Clear filters</button>:null}</div>
    </form>
    {gate||(resource.status==='error'?inlineError(resource.error,{onReload:resource.reload}):null)}
    {!gate&&!grants.length?emptyState(filtered?'No grants match':'No grants yet',filtered?'Try different filters.':'Record the first application to start the pipeline.'):null}
    {!gate&&grants.length?<div className="fr-table-wrap"><table className="fr-table">
      <caption>Grants by application deadline</caption>
      <thead><tr>
        <th scope="col">Grant</th>
        <th scope="col">Funder</th>
        <th scope="col">Stage</th>
        <th scope="col">Requested</th>
        <th scope="col">Awarded</th>
        <th scope="col">Deadline</th>
        <th scope="col">Next milestone</th>
        <th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
      <tbody>{grants.map(item=><tr key={item.grantId}>
        <th scope="row">{item.name}</th><td>{item.funderPersonName??item.funderName}{item.funderRecordedName?<div>Recorded under {item.funderRecordedName}</div>:null}</td><td>{statusBadge(item.stage,GRANT_STAGES)}</td>
        <td className="fr-num">{money(item.requestedCents,item.currency)}</td><td className="fr-num">{Number.isSafeInteger(item.awardedCents)?money(item.awardedCents,item.currency):'Not awarded'}</td>
        <td>{item.applicationDeadline}{['prospect','preparing'].includes(item.stage)&&item.applicationDeadline<today?<> <span className="fr-flag"><span aria-hidden="true">!</span> Deadline passed</span></>:null}</td>
        <td>{item.nextMilestoneDue?`${item.nextMilestoneDue}${item.openMilestoneCount?` (${item.openMilestoneCount} open)`:''}`:'None'}</td>
        <td><button type="button" className="prod-secondary" aria-label={`View grant ${item.name}`} onClick={()=>onOpen(item.grantId)}>View</button></td></tr>)}</tbody>
    </table></div>:null}
    {grants.length?<p role="status">Showing {grants.length} grant{grants.length===1?'':'s'}.</p>:null}
    {inlineError(more.error)}
    {resource.data?.nextCursor?<button type="button" className="prod-secondary" disabled={more.busy} onClick={loadMore}>{more.busy?'Loading…':'Load more grants'}</button>:null}
  </section>;
}
