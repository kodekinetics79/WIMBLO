import React,{useEffect,useRef,useState} from 'react';
import {signInAgain,unconfirmedSignIn} from '../../shared/signInAgain.js';
import {isSalesCurrency,salesScale,salesScaleFields,parseSalesAmount,formatSalesAmount} from '../../shared/salesMoney.js';
import SalesOwner from './SalesOwner.jsx';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import './LeadDesk.css';

const PAGE=6,SEARCH=10;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const statuses={new:'New',working:'Working',qualified:'Qualified',disqualified:'Disqualified'};
const transitions={
 new:['working','qualified','disqualified'],working:['qualified','disqualified'],
 qualified:['working','disqualified'],disqualified:['working']
};
// A null currency follows the workspace default until the person types one.
const initial=stage=>({source:'',amount:'',currency:null,probability:String(stage?.probability??''),closeDate:'',stageId:stage?.stageId??''});
const dateOk=value=>/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;
const active=party=>party?.status==='active'&&!party.importRetiredAt&&UUID.test(party.partyId)&&typeof party.displayName==='string'&&party.displayName.trim();
const ownerVersion=row=>row.ownerVersion===undefined?1:row.ownerVersion;
const validLead=row=>row&&UUID.test(row.leadId)&&UUID.test(row.partyId)&&UUID.test(row.stageId)&&UUID.test(row.pipelineId)&&
 Number.isSafeInteger(ownerVersion(row))&&ownerVersion(row)>0&&Number.isSafeInteger(row.version)&&row.version>0&&typeof row.source==='string'&&row.source.trim()&&
 Number.isSafeInteger(row.expectedValueCents)&&row.expectedValueCents>=0&&/^[A-Z]{3}$/.test(row.currency)&&
 Number.isInteger(row.probability)&&row.probability>=0&&row.probability<=100&&dateOk(row.expectedCloseDate);
const matches=(actual,fields)=>actual&&Object.entries(fields).every(([key,value])=>actual[key]===value);
function confirmed(request,result){
 const {lead,body}=request,saved=result?.lead;
 if(!validLead(saved)||!isSalesCurrency(saved.currency,saved.currencyScale))return false;
 if(!lead){
  const {expectedPipelineVersion,...fields}=body;
  return saved.status==='new'&&saved.version===1&&!saved.convertedOpportunityId&&matches(saved,fields);
 }
 const {expectedVersion,expectedOwnerVersion,...terms}=body;
 if(ownerVersion(saved)!==expectedOwnerVersion||!matches(saved,{leadId:lead.leadId,partyId:lead.partyId,pipelineId:lead.pipelineId,stageId:lead.stageId,
  source:lead.source,expectedValueCents:lead.expectedValueCents,currency:lead.currency,probability:lead.probability,expectedCloseDate:lead.expectedCloseDate,
  version:expectedVersion+1}))return false;
 if(request.action==='status')return saved.status===body.status&&!saved.convertedOpportunityId&&!result.opportunity;
 return saved.status==='converted'&&saved.convertedOpportunityId===body.opportunityId&&
  isSalesCurrency(result.opportunity?.currency,result.opportunity?.currencyScale)&&
  matches(result.opportunity,{...terms,leadId:lead.leadId,partyId:lead.partyId,pipelineId:lead.pipelineId,stageId:lead.stageId,status:'open'})&&
  Number.isSafeInteger(result.opportunity.version)&&result.opportunity.version>0;
}
function createTerms(draft,party,pipeline,stages,partyWords){
 if(!active(party))return 'Choose an active '+partyWords+'.';
 if(!draft.source.trim()||draft.source.trim().length>120)return 'Enter a source of up to 120 characters.';
 if(!stages.some(stage=>stage.stageId===draft.stageId))return 'Choose an open stage.';
 const currency=draft.currency.trim().toUpperCase(),scale=salesScale(currency);
 if(scale===null)return 'Choose a supported currency, such as USD, JPY or KWD.';
 const cents=parseSalesAmount(draft.amount,currency);
 if(cents===null)return scale===0?'Enter a whole amount for '+currency+'.':
  'Enter a value from 0 to '+formatSalesAmount(Number.MAX_SAFE_INTEGER,currency)+' with up to '+scale+' decimal places.';
 if(!/^\d{1,3}$/.test(draft.probability)||Number(draft.probability)>100)return 'Enter a whole probability from 0 to 100.';
 if(!dateOk(draft.closeDate))return 'Enter a valid expected close date.';
 return {leadId:crypto.randomUUID(),partyId:party.partyId,pipelineId:pipeline.pipelineId,stageId:draft.stageId,
  ...(pipeline.version===undefined?{}:{expectedPipelineVersion:pipeline.version}),
  source:draft.source.trim(),expectedValueCents:cents,currency,...salesScaleFields(currency),
  probability:Number(draft.probability),expectedCloseDate:draft.closeDate};
}

export default function LeadDesk({client,pipeline,onConverted,onDraftStateChange,ownerControls,interactionLocked=false}){
 const {terms,defaultCurrency}=useWording();
 const constituent=lower(terms.constituent.singular),opportunity=lower(terms.opportunity.singular);
 const partyWords=lower(terms.person.singular)+' or '+lower(terms.organization.singular);
 const stages=(pipeline?.stages??[]).filter(stage=>stage.kind==='open').sort((a,b)=>a.position-b.position);
 const pipelineId=pipeline?.pipelineId;
 const enabled=Boolean(client&&!client.synthetic&&UUID.test(pipelineId)&&pipeline.status!=='retired');
 const [edits,setEdits]=useState(null),[party,setParty]=useState(null);
 const defaults=initial(stages[0]),base=edits??defaults,draft={...base,currency:base.currency??defaultCurrency??''};
 const stageAvailable=stages.some(stage=>stage.stageId===draft.stageId);
 const [query,setQuery]=useState(''),[skip,setSkip]=useState(0),[search,setSearch]=useState({});
 const [page,setPage]=useState({status:'new',offset:0,rows:[]}),[names,setNames]=useState({});
 const [statusChange,setStatusChange]=useState(null);
 const [busy,setBusy]=useState(false),[replay,setReplay]=useState(null),[stale,setStale]=useState(false);
 const [error,setError]=useState(''),[notice,setNotice]=useState('');
 const [review,setReview]=useState(null),[conflict,setConflict]=useState(null);
 const needsPipelineRefresh=conflict===pipeline;
 const reading=useRef(null),writing=useRef(null),pending=useRef(null),feedback=useRef(null),searchInput=useRef(null),sourceInput=useRef(null),restoreFocus=useRef(false);
 const saving=busy||Boolean(replay),locked=interactionLocked||saving;
 const hasDraft=Boolean(edits||party||query);
 const conversionCount=Object.values(names).filter(Boolean).length;
 const dirty=hasDraft||conversionCount>0||Boolean(statusChange);
 const listLocked=locked||Boolean(statusChange);
 // Never echo the board's own interaction lock back as a save in progress.
 useEffect(()=>{
  if(enabled)onDraftStateChange?.({pipelineId,dirty,locked:saving});
 },[enabled,pipelineId,dirty,saving,onDraftStateChange]);
 const blocked=()=>!enabled||locked||writing.current||pending.current;
 async function load(status,offset,pinned=null){
  if(!enabled||writing.current||(pending.current&&!review)||!Object.hasOwn(statuses,status))return;
  reading.current?.abort();
  const controller=new AbortController();
  reading.current=controller;
  setPage({status,offset,rows:pinned?[pinned]:[],loading:true});
  try{
   const {leads}=await client.request('/crm/leads?pipelineId='+pipelineId+'&status='+status+'&limit='+(PAGE+1)+'&offset='+offset,{signal:controller.signal});
   if(controller.signal.aborted)return;
   if(!Array.isArray(leads)||leads.length>PAGE+1||leads.some(row=>!validLead(row)||row.convertedOpportunityId||row.status!==status||row.pipelineId!==pipelineId)||
    new Set(leads.map(row=>row.leadId)).size!==leads.length)throw new Error('Invalid leads');
   const rows=leads.slice(0,PAGE);
   if(pinned&&!rows.some(row=>row.leadId===pinned.leadId))rows.unshift(pinned);
   setPage({status,offset,rows,more:leads.length>PAGE});setStale(false);
  }catch{
   if(!controller.signal.aborted)setPage({status,offset,rows:pinned?[pinned]:[],failed:true});
  }finally{if(reading.current===controller)reading.current=null;}
 }
 useEffect(()=>{
  if(enabled)load('new',0);
  return ()=>{reading.current?.abort();writing.current?.abort();};
 },[client,pipelineId,enabled]);
 useEffect(()=>{
  const needle=query.trim();
  if(!enabled||party||needle.length<2){setSearch({});return;}
  const controller=new AbortController();
  setSearch({loading:true});
  const timer=setTimeout(async()=>{
   try{
    const result=await client.request('/crm/parties?search='+encodeURIComponent(needle)+'&limit='+(SEARCH+1)+'&offset='+skip,{signal:controller.signal});
    if(!controller.signal.aborted)setSearch({rows:result.parties.slice(0,SEARCH).filter(active),more:result.parties.length>SEARCH});
   }catch{if(!controller.signal.aborted)setSearch({failed:true});}
  },250);
  return ()=>{clearTimeout(timer);controller.abort();};
 },[client,pipelineId,query,skip,party,enabled]);
 useEffect(()=>{if(error||notice)feedback.current?.focus();},[error,notice]);
 useEffect(()=>{
  if(restoreFocus.current){(party?sourceInput:searchInput).current?.focus();restoreFocus.current=false;}
 },[party,query,edits]);
 function changePage(status,offset){
  if(blocked()||statusChange)return;
  setError('');setNotice('');
  return load(status,offset);
 }
 function update(patch){
  if(blocked())return;
  setEdits(value=>{
   const next={...(value??defaults),...patch};
   return matches(next,defaults)?null:next;
  });
  setError('');setNotice('');
 }
 function resetDraft(){
  setConflict(null);setParty(null);setQuery('');setSkip(0);setSearch({});setEdits(null);
 }
 function clearDraft(){
  if(blocked())return;
  restoreFocus.current=true;
  resetDraft();setError('');setNotice('');
 }
 function clearReviewed(){
  if(!enabled||interactionLocked||writing.current||review!=='checked'||!replay||pending.current!==replay)return;
  pending.current=null;setReplay(null);setReview(null);
  if(replay.action==='status')setStatusChange(null);
  else if(replay.lead)setNames(current=>({...current,[replay.lead.leadId]:''}));
  else resetDraft();
  setError('');setNotice('Request cleared without another save.');setStale(true);
  return load(page.status,page.offset);
 }
 async function submit(request,retrying=false){
  if(!enabled||interactionLocked||writing.current||(retrying&&reading.current)||pending.current!==(retrying?request:null))return;
  const {lead,body}=request,changing=request.action==='status',controller=new AbortController();
  writing.current=controller;setBusy(true);setReview(null);setError('');setNotice('');
  let result;
  try{
   const path=lead?'/crm/leads/'+lead.leadId+(changing?'/status':'/convert'):'/crm/leads';
   result=await client.request(path,{method:'POST',body,signal:controller.signal});
   if(controller.signal.aborted)return;
   if(!confirmed(request,result))throw new Error('Unconfirmed response');
  }catch(e){
   if(controller.signal.aborted)return;
   // A declined replay says nothing about the first save. Keep its exact ID until reviewed.
   if(retrying&&e?.status>=400&&e.status<500&&![408,425,429].includes(e.status)&&e.code!=='UNREADABLE_RESPONSE'){
    setReview('required');
    setError(unconfirmedSignIn(e)||'The retry was declined. The original request may have succeeded.');
   }else if(e?.status===409){
    if(!lead){
     setConflict(pipeline);
     setError('The lead could not be saved with these pipeline settings.');
    }else{
     if(changing)setStatusChange(null);
     setStale(true);
     setError('The record changed or was already saved. Refresh leads and review the latest details before trying again.');
    }
   }else if(pending.current||!e?.status||e.status>=500||e.status===408||e.code==='UNREADABLE_RESPONSE'){
    pending.current=request;setReplay(request);
    setError(unconfirmedSignIn(e)||'The save could not be confirmed. Keep this page open and retry the same request to check the result.');
   }else{
    setError(signInAgain(e)||(e.status===401||e.status===403?'Check your access and sign in again if needed.':'Could not save. Check the '+constituent+', stage and details, then try again.'));
   }
   return;
  }finally{
   if(writing.current===controller)writing.current=null;
   if(!controller.signal.aborted)setBusy(false);
  }
  pending.current=null;setReplay(null);
  if(lead){
   const rows=page.rows.filter(row=>row.leadId!==lead.leadId);
   setPage({...page,rows});
   if(changing){
    setStatusChange(null);
    setNotice('Moved '+(lead.partyDisplayName||'lead')+' to '+statuses[body.status]+'.');
   }else{
    setNames(current=>({...current,[lead.leadId]:''}));
    setNotice('Converted lead to '+result.opportunity.name+'.');
    onConverted?.(result.opportunity);
   }
   if(page.more||(!rows.length&&page.offset))load(page.status,rows.length?page.offset:Math.max(0,page.offset-PAGE));
  }else{
   resetDraft();
   setNotice('Lead created for '+request.party.displayName+'.');
   load('new',0,{...result.lead,partyDisplayName:request.party.displayName,partyStatus:request.party.status});
  }
 }
 function create(event){
  event.preventDefault();
  if(blocked()||statusChange||stale||needsPipelineRefresh)return;
  const body=createTerms(draft,party,pipeline,stages,partyWords);
  if(typeof body==='string'){setNotice('');setError(body);return;}
  return submit({party,body});
 }
 function canChangeStatus(lead,status){
  return !blocked()&&!stale&&!reading.current&&isSalesCurrency(lead.currency,lead.currencyScale)&&page.rows.includes(lead)&&lead.partyStatus==='active'&&
   stages.some(stage=>stage.stageId===lead.stageId)&&!names[lead.leadId]&&
   (!statusChange||statusChange.lead===lead)&&transitions[lead.status].includes(status);
 }
 function selectStatus(lead,status){
  if(!canChangeStatus(lead,status))return;
  setStatusChange({lead,status});setError('');setNotice('');
 }
 function applyStatus(event,lead){
  event.preventDefault();
  if(statusChange?.lead!==lead||!canChangeStatus(lead,statusChange.status))return;
  return submit({action:'status',lead,body:{status:statusChange.status,...salesScaleFields(lead.currency),expectedVersion:lead.version,expectedOwnerVersion:ownerVersion(lead)}});
 }
 function convert(event,lead){
  event.preventDefault();
  if(blocked()||statusChange||stale||reading.current||lead.status==='disqualified'||!page.rows.includes(lead)||!isSalesCurrency(lead.currency,lead.currencyScale)||lead.partyStatus!=='active'||!stages.some(s=>s.stageId===lead.stageId))return;
  const name=names[lead.leadId]?.trim();
  if(!name||name.length>200){setNotice('');setError('Enter a name of up to 200 characters for the '+opportunity+'.');return;}
  return submit({lead,body:{opportunityId:crypto.randomUUID(),expectedVersion:lead.version,expectedOwnerVersion:ownerVersion(lead),name,amountCents:lead.expectedValueCents,
   currency:lead.currency,...salesScaleFields(lead.currency),probability:lead.probability,expectedCloseDate:lead.expectedCloseDate}});
 }
 if(!enabled)return null;
 const searchRows=search.rows??[];
 return <section className="lead-desk" aria-labelledby="lead-title">
  <div className="lead-new">
   <h2 id="lead-title">Create a lead</h2>
   {conflict?<p className="prod-inline-error" role="alert">{needsPipelineRefresh?
    'Select Refresh pipeline above to load the current settings. Your draft will stay here.':
    'Review the stage and probability against the refreshed pipeline before creating this lead.'}</p>:null}
   {party?<div className="lead-choice"><strong>{party.displayName}</strong>
    <button type="button" className="lead-secondary" disabled={locked} onClick={()=>{if(!blocked()){restoreFocus.current=true;setParty(null);setQuery('');setSkip(0);}}}>Change {constituent}</button>
   </div>:<>
    <label>{terms.person.singular+' or '+lower(terms.organization.singular)}<input name="leadPartySearch" ref={searchInput} type="search" autoComplete="off" maxLength={100} placeholder="Search by name" value={query}
     disabled={locked} aria-describedby="lead-search-help" onChange={event=>{if(!blocked()){setQuery(event.target.value);setSkip(0);setSearch({});}}}/></label>
    <small id="lead-search-help" role="status">{search.loading?'Searching…':search.failed?'Search failed. Try again.':search.rows?
     searchRows.length?searchRows.length+' active matches on this page.':'No active matches on this page.':'Enter at least two characters to find an active '+constituent+'.'}</small>
    {searchRows.length?<ul className="lead-results" aria-label={'Matching '+lower(terms.constituent.plural)}>{searchRows.map(row=><li key={row.partyId}>
     <button type="button" className="lead-secondary" disabled={locked} onClick={()=>{if(!blocked()){restoreFocus.current=true;setParty(row);setError('');}}}>
      <strong>{row.displayName}</strong> · {terms[row.partyType]?lower(terms[row.partyType].singular):row.partyType} · {row.partyId.slice(-8)}
     </button></li>)}</ul>:null}
    {skip||search.more?<div className="lead-actions"><button type="button" className="lead-secondary" disabled={locked||!skip} onClick={()=>!blocked()&&setSkip(skip-SEARCH)}>Previous matches</button>
     <button type="button" className="lead-secondary" disabled={locked||!search.more} onClick={()=>!blocked()&&setSkip(skip+SEARCH)}>Next matches</button></div>:null}
   </>}
   <form onSubmit={create} aria-label="Create lead" className="lead-fields">
    <label>Lead source<input name="leadSource" ref={sourceInput} placeholder="e.g. Referral" maxLength={120} required disabled={locked} value={draft.source} onChange={e=>update({source:e.target.value})}/></label>
    <label>Open stage<select name="leadStage" disabled={locked} required value={stageAvailable?draft.stageId:''} onChange={e=>update({stageId:e.target.value})}>
     {!stageAvailable?<option value="" disabled>Choose an open stage</option>:null}
     {stages.map(s=><option key={s.stageId} value={s.stageId}>{s.name}</option>)}</select></label>
    <label>Expected value<input name="leadAmount" inputMode="decimal" required maxLength={20} placeholder={salesScale(draft.currency.trim().toUpperCase())===null?undefined:formatSalesAmount(0,draft.currency.trim().toUpperCase())} disabled={locked} value={draft.amount} onChange={e=>update({amount:e.target.value})}/></label>
    <label>Currency<input name="leadCurrency" autoCapitalize="characters" autoCorrect="off" aria-describedby="lead-currency-help" required maxLength={3} disabled={locked} value={draft.currency} onChange={e=>update({currency:e.target.value})}/></label>
    <label>Probability (%)<input name="leadProbability" type="number" inputMode="numeric" min="0" max="100" step="1" required disabled={locked} value={draft.probability} onChange={e=>update({probability:e.target.value})}/></label>
    <label>Expected close date<input name="leadCloseDate" type="date" required disabled={locked} value={draft.closeDate} onChange={e=>update({closeDate:e.target.value})}/></label>
    <button type="submit" disabled={listLocked||stale||needsPipelineRefresh||!party||!stageAvailable}>Create lead</button>
    {hasDraft?<button type="button" className="lead-secondary" disabled={locked} onClick={clearDraft}>Discard lead draft</button>:null}
   </form>
   <small id="lead-currency-help">Use the currency’s precision, for example JPY 100, USD 1.25 or KWD 1.250.</small>
   {!stages.length?<p>No open stage is available in this pipeline.</p>:!stageAvailable?<p role="alert">The selected stage is no longer available. Choose another open stage.</p>:null}
  </div>
  <div className="lead-pending">
   <div className="lead-actions"><h2>Lead queue</h2>
    <button type="button" className="lead-secondary" disabled={interactionLocked||busy||Boolean((replay||statusChange)&&!review)||page.loading}
     onClick={()=>review&&!interactionLocked?load(page.status,page.offset):changePage(page.status,page.offset)}>Refresh leads</button>
   </div>
   {conversionCount?<button type="button" className="lead-secondary" disabled={locked} onClick={()=>{if(!blocked())setNames({});}}>
    Discard conversion names ({conversionCount})
   </button>:null}
   <label>Lead status<select name="leadStatus" disabled={listLocked} value={page.status} onChange={e=>changePage(e.target.value,0)}>
    {Object.entries(statuses).map(([status,label])=><option key={status} value={status}>{label}</option>)}</select></label>
   {(error||notice||busy)?<div className={error?'prod-inline-error':'prod-notice'} ref={feedback} tabIndex={-1} role={error?'alert':'status'}>
    {busy?'Saving…':error||notice}
    {review&&replay?<div className="lead-review">
     <p>Check lead ID <code>{replay.lead?.leadId??replay.body.leadId}</code>
      {replay.body.opportunityId?<> and {opportunity} ID <code>{replay.body.opportunityId}</code></>:null} before entering it again.</p>
     <label><input type="checkbox" name="leadRequestReviewed" disabled={interactionLocked||busy}
      checked={review==='checked'} onChange={e=>setReview(e.target.checked?'checked':'required')}/>I checked or recorded the ID details for follow-up.</label>
     <button type="button" className="lead-secondary" disabled={interactionLocked||busy||review!=='checked'} onClick={clearReviewed}>Clear reviewed request</button>
    </div>:null}
    {replay?<button type="button" disabled={interactionLocked||busy||page.loading} onClick={()=>submit(replay,true)}>{replay.action==='status'?'Retry status change':replay.lead?'Retry conversion':'Retry create lead'}</button>:null}
   </div>:null}
   {page.loading?<p role="status">Loading leads…</p>:page.failed?<p role="alert">Could not load leads. Refresh leads to try again.</p>:!page.rows.length?<p role="status">No {statuses[page.status].toLowerCase()} leads for this pipeline on this page.</p>:null}
   <ul className="lead-list">{page.rows.map(row=>{
    const stage=stages.find(s=>s.stageId===row.stageId),supported=isSalesCurrency(row.currency,row.currencyScale);
    const selected=statusChange?.lead===row,eligible=stage&&row.partyStatus==='active';
    const statusDisabled=locked||stale||page.loading||!eligible||Boolean(names[row.leadId])||Boolean(statusChange&&!selected);
    return <li data-lead-id={row.leadId} key={row.leadId}>
     <h3>{row.partyDisplayName||terms.constituent.singular+' '+row.partyId.slice(-8)}</h3>
     {review&&row.leadId===replay?.body.leadId?<p>Lead ID <code>{row.leadId}</code></p>:null}
     <p>{row.source} · {stage?.name??'Unavailable stage'} · {supported?row.currency+' '+formatSalesAmount(row.expectedValueCents,row.currency):row.currency+' requires review. Value hidden.'}</p>
     <p>{row.probability}% probability · Expected close <time dateTime={row.expectedCloseDate}>{row.expectedCloseDate}</time></p>
     {ownerControls?<SalesOwner {...ownerControls} record={row} writable={Boolean(eligible)}
      disabled={ownerControls.blocked||listLocked||stale||page.loading||Boolean(page.failed)||Boolean(names[row.leadId])}
      onSaved={change=>setPage(current=>({...current,rows:current.rows.map(item=>item===row?{...item,...change}:item)}))}
      onRefresh={()=>{ownerControls.refreshMembers();load(page.status,page.offset);}}/>:null}
     {(eligible&&supported)||selected?<form className="lead-status-change" aria-label={'Change lead status for '+(row.partyDisplayName||row.partyId)} onSubmit={event=>applyStatus(event,row)}>
      <label>Next status<select name="nextLeadStatus" required value={selected?statusChange.status:''} disabled={statusDisabled} onChange={event=>selectStatus(row,event.target.value)}>
       <option value="" disabled>Choose a status</option>
       {transitions[row.status].map(value=><option key={value} value={value}>{row.status==='disqualified'?'Reopen as working':statuses[value]}</option>)}
      </select></label>
      <button type="submit" className="lead-secondary" disabled={statusDisabled||!selected}>Apply status</button>
      {selected?<button type="button" className="lead-secondary" disabled={locked} onClick={()=>{if(!blocked())setStatusChange(null);}}>Cancel status change</button>:null}
     </form>:null}
     {eligible&&names[row.leadId]?<small>Convert this lead or clear its {opportunity} name before changing status.</small>:null}
     {row.status==='disqualified'&&supported?<p>{eligible?'Reopen this lead before converting it.':'Reopening requires an active '+constituent+' and an open stage.'}</p>:
     !supported?<p>Conversion is unavailable. Check the original currency and amount.</p>:row.partyStatus!=='active'?<p>This {constituent} is inactive or unavailable.</p>:stage?<form onSubmit={event=>convert(event,row)} aria-label={'Convert lead for '+(row.partyDisplayName||row.partyId)}>
      <label>{terms.opportunity.singular} name<input name="opportunityName" required maxLength={200} value={names[row.leadId]??''} disabled={listLocked||stale||page.loading}
       onChange={e=>{if(!blocked()&&!statusChange&&!stale&&!reading.current){const value=e.target.value;setNames(current=>({...current,[row.leadId]:value}));}}}/></label>
      <button type="submit" disabled={listLocked||stale||page.loading}>Convert lead</button>
     </form>:<p>Conversion requires an open stage.</p>}
    </li>;
   })}</ul>
   {page.more||page.offset>0?<div className="lead-actions">
    <button type="button" className="lead-secondary" disabled={listLocked||page.loading||!page.offset} onClick={()=>changePage(page.status,page.offset-PAGE)}>Previous leads</button>
    <button type="button" className="lead-secondary" disabled={listLocked||page.loading||!page.more} onClick={()=>changePage(page.status,page.offset+PAGE)}>Next leads</button>
   </div>:null}
  </div>
 </section>;
}
