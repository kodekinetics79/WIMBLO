import React,{useEffect,useRef,useState} from 'react';

const PAGE_SIZE=20;
const TYPES=['employee','owner','member','parent','partner','other'];
const emptyDraft={type:'employee',effectiveFrom:'',effectiveTo:'',status:'active'};
const emptySearch={status:'idle',rows:[],offset:0,query:'',count:0,error:''};
const validDate=value=>/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number(value.slice(0,4))>0&&Number.isFinite(Date.parse(`${value}T00:00:00Z`))&&new Date(`${value}T00:00:00Z`).toISOString().slice(0,10)===value;
function dateError(from,to,ended){
 if(!validDate(from))return 'Enter a valid start date.';
 if((ended&&!to)||(to&&(!validDate(to)||to<from)))return 'End date must be a valid date on or after the start date.';
 return '';
}

export default function RelationshipLinks({client,party,writable=false}){
 const [list,setList]=useState({status:'loading',rows:[],names:{},offset:0,error:''});
 const [search,setSearch]=useState(emptySearch),[query,setQuery]=useState(''),[chosen,setChosen]=useState(null);
 const [draft,setDraft]=useState(emptyDraft),[edit,setEdit]=useState(null);
 const [saving,setSaving]=useState(false),[error,setError]=useState(''),[saved,setSaved]=useState('');
 const scope=useRef(0),listRequest=useRef(0),searchRequest=useRef(0),busy=useRef(false);
 const active=useRef(null);active.current={client,partyId:party.partyId,writable};
 const current=token=>scope.current===token&&active.current.client===client&&active.current.partyId===party.partyId;
 const canWrite=token=>current(token)&&active.current.writable&&!busy.current;

 async function loadLinks(offset=0,review=false){
  const token=scope.current,request=++listRequest.current;
  if(!current(token))return;
  setList(value=>({...value,status:'loading',offset,error:''}));
  try{
   const result=await client.request(`/crm/relationships?partyId=${encodeURIComponent(party.partyId)}&direction=both&limit=${PAGE_SIZE}&offset=${offset}`);
   if(!current(token)||request!==listRequest.current)return;
   if(!Array.isArray(result.relationships))throw new Error('Relationship links could not be read. Please retry.');
   const rows=result.relationships;
   const ids=[...new Set(rows.flatMap(row=>[row.fromPartyId,row.toPartyId]))].filter(id=>id!==party.partyId);
   const parties=await Promise.all(ids.map(async id=>{
    const result=await client.request(`/crm/parties/${encodeURIComponent(id)}`);
    if(!result.party||result.party.partyId!==id)throw new Error('A linked party could not be read. Please retry.');
    return result.party;
   }));
   if(!current(token)||request!==listRequest.current)return;
   setList({status:'ready',rows,names:Object.fromEntries([party,...parties].map(item=>[item.partyId,item.displayName])),offset,error:''});
   if(review)setEdit(value=>{
    if(!value)return value;
    const latest=rows.find(row=>row.relationshipId===value.link.relationshipId);
    return {...value,link:latest||value.link,review:latest?'required':'missing'};
   });
  }catch(e){if(current(token)&&request===listRequest.current)setList(value=>({...value,status:'error',error:e.message}));}
 }
 async function searchParties(offset=0,term=query){
  const token=scope.current,request=++searchRequest.current;
  if(!current(token)||!active.current.writable)return;
  setSearch(value=>({...value,status:'loading',offset,query:term,error:''}));
  try{
   const result=await client.request(`/crm/parties?search=${encodeURIComponent(term.trim())}&limit=${PAGE_SIZE}&offset=${offset}`);
   if(!current(token)||request!==searchRequest.current)return;
   if(!Array.isArray(result.parties))throw new Error('Party search could not be read. Please retry.');
   setSearch({status:'ready',rows:result.parties.filter(item=>item.partyId!==party.partyId&&!item.importRetiredAt&&item.status!=='merged'),count:result.parties.length,offset,query:term,error:''});
  }catch(e){if(current(token)&&request===searchRequest.current)setSearch(value=>({...value,status:'error',error:e.message}));}
 }
 useEffect(()=>{
  ++scope.current;busy.current=false;setSaving(false);setError('');setSaved('');setEdit(null);setDraft(emptyDraft);setChosen(null);setQuery('');setSearch(emptySearch);
  setList({status:'loading',rows:[],names:{},offset:0,error:''});loadLinks();
  return()=>{++scope.current;++listRequest.current;++searchRequest.current;};
 },[client,party.partyId]);

 async function createLink(event){
  event.preventDefault();const token=scope.current;
  if(!canWrite(token)||list.status!=='ready')return;
  setError('');setSaved('');
  const invalid=dateError(draft.effectiveFrom,draft.effectiveTo,draft.status==='ended');
  if(!chosen||chosen.partyId===party.partyId){setError('Choose another party from the authenticated search results.');return;}
  if(invalid){setError(invalid);return;}
  if(!TYPES.includes(draft.type)||!['active','ended'].includes(draft.status)){setError('Choose a valid link type and status.');return;}
  busy.current=true;setSaving(true);
  try{
   const body={fromPartyId:party.partyId,toPartyId:chosen.partyId,type:draft.type,effectiveFrom:draft.effectiveFrom,status:draft.status,...(draft.effectiveTo?{effectiveTo:draft.effectiveTo}:{})};
   await client.request('/crm/relationships',{method:'POST',body});
   if(!current(token))return;
   setDraft(emptyDraft);setChosen(null);setSaved('Relationship link created.');await loadLinks(0);
  }catch(e){if(current(token))setError(e.status===409?'This link could not be created because the saved records changed. Your draft is preserved. Reload links and review before trying again.':e.message);}
  finally{if(current(token)){busy.current=false;setSaving(false);}}
 }
 function startChange(link){
  if(link.importRetiredAt||!canWrite(scope.current)||!['active','ended'].includes(link.status))return;
  setError('');setSaved('');setEdit({link,status:link.status==='active'?'ended':'active',endDate:'',reason:'',review:null});
 }
 async function changeLink(event){
  event.preventDefault();const token=scope.current;
  if(!canWrite(token)||!edit||edit.review||list.status!=='ready')return;
  setError('');setSaved('');
  const effectiveTo=edit.status==='ended'?edit.endDate:null;
  const invalid=dateError(edit.link.effectiveFrom,effectiveTo,edit.status==='ended');
  if(invalid){setError(invalid);return;}
  if(edit.reason.trim().length<10||edit.reason.trim().length>1000){setError('Explain this change in 10 to 1000 characters.');return;}
  if(edit.link.status===edit.status||!['active','ended'].includes(edit.link.status)){setError('The current link no longer supports this change. Cancel and choose an available action.');return;}
  busy.current=true;setSaving(true);
  try{
   const result=await client.request(`/crm/relationships/${encodeURIComponent(edit.link.relationshipId)}`,{method:'PATCH',body:{expectedVersion:edit.link.version,status:edit.status,effectiveTo,reason:edit.reason.trim()}});
   if(!current(token))return;
   setList(value=>({...value,rows:value.rows.map(row=>row.relationshipId===result.relationship.relationshipId?result.relationship:row)}));
   setEdit(null);setSaved(edit.status==='ended'?'Relationship link ended.':'Relationship link reactivated.');
  }catch(e){if(current(token)){
   if(e.status===409){setEdit(value=>({...value,review:'stale'}));setError('This link changed elsewhere or is locked. Your input is preserved. Reload links and review before trying again.');}
   else setError(e.message);
  }}finally{if(current(token)){busy.current=false;setSaving(false);}}
 }
 const draftChange=event=>setDraft(value=>({...value,[event.target.name]:event.target.value}));
 const editChange=event=>setEdit(value=>({...value,[event.target.name]:event.target.value}));
 const options=chosen&&!search.rows.some(item=>item.partyId===chosen.partyId)?[chosen,...search.rows]:search.rows;
 const names={...list.names,[party.partyId]:party.displayName};
 const changing=Boolean(edit),unavailable=saving||list.status!=='ready';
 return <section className="relationship-links" aria-label="Relationship links">
  <h3>Relationship links</h3>
  <p>Typed links from and to {party.displayName}.</p>
  {!writable?<p>Relationship links are read-only.</p>:null}
  {saving?<p role="status">Saving relationship link…</p>:null}
  {error?<p role="alert" className="prod-inline-error">{error}</p>:null}
  {saved?<p role="status">{saved}</p>:null}
  {list.status==='loading'?<p role="status">Loading relationship links…</p>:null}
  {list.status==='error'?<div><p role="alert">{list.error}</p><button type="button" onClick={()=>loadLinks(list.offset,Boolean(edit?.review))}>Retry links</button></div>:null}
  {list.status==='ready'?<>
   {!list.rows.length?<p>{list.offset?'No links on this page. Return to the previous page.':'No relationship links saved.'}</p>:<ul aria-label="Saved relationship links">{list.rows.map(link=><li key={link.relationshipId} data-relationship-id={link.relationshipId}>
    <strong>{link.fromPartyId===party.partyId?'Outgoing':'Incoming'} · {link.type}</strong>
    <p>From {names[link.fromPartyId]} to {names[link.toPartyId]}</p>
    <p>Start {link.effectiveFrom} · End {link.effectiveTo||'Not set'} · {link.status} · Version {link.version}</p>
    {link.importRetiredAt?<p>Import reversed. This link is retained for its history.</p>:writable&&['active','ended'].includes(link.status)?<button type="button" disabled={saving||changing} onClick={()=>startChange(link)}>{link.status==='active'?'End link':'Reactivate link'}</button>:null}
   </li>)}</ul>}
   <p>Link page {Math.floor(list.offset/PAGE_SIZE)+1} · Up to {PAGE_SIZE} links per page</p>
   <button type="button" disabled={saving||changing||list.offset===0} onClick={()=>loadLinks(Math.max(0,list.offset-PAGE_SIZE))}>Previous links</button>{' '}
   <button type="button" disabled={saving||changing||list.rows.length<PAGE_SIZE} onClick={()=>loadLinks(list.offset+PAGE_SIZE)}>Next links</button>{' '}
   {!edit?.review?<button type="button" disabled={saving||changing} onClick={()=>loadLinks(list.offset)}>Reload links</button>:null}
  </>:null}
  {writable&&edit?<form className="relationship-form" aria-label="Change relationship link" onSubmit={changeLink}>
   <h4>{edit.status==='ended'?'End relationship link':'Reactivate relationship link'}</h4>
   <p>Saved {edit.link.type} link · {edit.link.status} · Start {edit.link.effectiveFrom} · End {edit.link.effectiveTo||'Not set'} · Version {edit.link.version}</p>
   {edit.review==='stale'?<button type="button" disabled={saving||list.status==='loading'} onClick={()=>loadLinks(list.offset,true)}>Reload links for review</button>:null}
   {edit.review==='required'?<><p>Review the current link above and your preserved draft before retrying.</p><button type="button" disabled={unavailable||edit.link.status===edit.status||!['active','ended'].includes(edit.link.status)} onClick={()=>{setEdit(value=>({...value,review:null}));setError('');}}>I reviewed the current link</button></>:null}
   {edit.review==='missing'?<p role="alert">This link is no longer on the current page. Cancel this change and find the current link before trying again.</p>:null}
   {edit.review==='required'&&(edit.link.status===edit.status||!['active','ended'].includes(edit.link.status))?<p role="alert">The current link no longer supports this change. Cancel and choose an available action.</p>:null}
   <fieldset style={{minInlineSize:0,display:'grid',gap:'.75rem'}} disabled={saving}><legend>Change details</legend>
    {edit.status==='ended'?<label>End date<input name="endDate" type="date" required min={edit.link.effectiveFrom} value={edit.endDate} onChange={editChange}/></label>:<p>Reactivation clears the end date and preserves the original start date.</p>}
    <label>Reason<textarea style={{width:'100%',minWidth:0}} name="reason" required minLength={10} maxLength={1000} value={edit.reason} onChange={editChange}/></label>
    <button disabled={unavailable||Boolean(edit.review)}>{edit.status==='ended'?'Confirm end link':'Confirm reactivate link'}</button>{' '}
    <button type="button" onClick={()=>{setEdit(null);setError('');}}>Cancel link change</button>
   </fieldset>
  </form>:null}
  {writable?<>
   <form className="relationship-form" aria-label="Search link parties" onSubmit={event=>{event.preventDefault();return searchParties();}}>
    <h4>Choose a party to link</h4>
    <label>Search parties<input name="partySearch" type="search" maxLength={200} value={query} onChange={event=>setQuery(event.target.value)}/></label>
    <button disabled={saving||search.status==='loading'}>Search parties</button>
   </form>
   {search.status==='loading'?<p role="status">Searching parties…</p>:null}
   {search.status==='error'?<div><p role="alert">{search.error}</p><button type="button" onClick={()=>searchParties(search.offset,search.query)}>Retry party search</button></div>:null}
   {search.status==='ready'?<>
    {!search.rows.length?<p>No eligible parties on this page. Try another search or page.</p>:null}
    <p>Party search page {Math.floor(search.offset/PAGE_SIZE)+1} · Up to {PAGE_SIZE} results per page</p>
    <button type="button" disabled={saving||search.offset===0} onClick={()=>searchParties(Math.max(0,search.offset-PAGE_SIZE),search.query)}>Previous parties</button>{' '}
    <button type="button" disabled={saving||search.count<PAGE_SIZE} onClick={()=>searchParties(search.offset+PAGE_SIZE,search.query)}>Next parties</button>
   </>:null}
   <form className="relationship-form" aria-label="Create relationship link" onSubmit={createLink}>
    <h4>Create relationship link</h4><p>From {party.displayName} to the chosen party.</p>
    <fieldset style={{minInlineSize:0,display:'grid',gap:'.75rem'}} disabled={unavailable||changing}><legend>New link details</legend>
     <label>Linked party<select style={{minWidth:0,maxWidth:'100%'}} name="toPartyId" required value={chosen?.partyId||''} onChange={event=>setChosen(options.find(item=>item.partyId===event.target.value)||null)}><option value="">Choose a party from search</option>{(search.status==='ready'?options:chosen?[chosen]:[]).map(item=><option key={item.partyId} value={item.partyId}>{item.displayName} · {item.partyType}</option>)}</select></label>
     {chosen?<p>Selected party: {chosen.displayName}</p>:null}
     <label>Link type<select name="type" value={draft.type} onChange={draftChange}>{TYPES.map(type=><option key={type} value={type}>{type}</option>)}</select></label>
     <label>Start date<input name="effectiveFrom" type="date" required value={draft.effectiveFrom} onChange={draftChange}/></label>
     <label>Link status<select name="status" value={draft.status} onChange={draftChange}><option value="active">Active</option><option value="ended">Ended</option></select></label>
     <label>End date (required for ended links)<input name="effectiveTo" type="date" required={draft.status==='ended'} min={draft.effectiveFrom||undefined} value={draft.effectiveTo} onChange={draftChange}/></label>
     <p>An active link with an end date records a scheduled end. Use End link to change its status.</p><button>Create link</button>
    </fieldset>
   </form>
  </>:null}
 </section>;
}
