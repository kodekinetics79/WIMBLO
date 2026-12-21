import React,{useEffect,useRef,useState} from 'react';
import FundraisingDialog from './FundraisingDialog.jsx';
import {amount,available,createSponsorApi,sponsorCommand} from './EventSponsorApi.js';

export function SponsorOrganization({client,org,select}){
 const [query,setQuery]=useState(''),[offset,setOffset]=useState(0),[view,setView]=useState({});
 const needle=query.trim();
 useEffect(()=>{
  if(!needle||org)return;
  const controller=new AbortController(),{signal}=controller;
  const timer=setTimeout(async()=>{
   try{
    const result=await createSponsorApi(client).organizations(needle,offset,signal);
    if(!signal.aborted)setView(result);
   }catch{if(!signal.aborted)setView({error:true});}
  },200);
  return ()=>{clearTimeout(timer);controller.abort();};
 },[client,needle,offset,org]);
 function move(next){setView({});setOffset(next);}
 if(org)return <div className="ev-info">
  <strong>{org.displayName}</strong><small>Organization ID <code>{org.partyId}</code></small>
  <button type="button" className="prod-secondary" onClick={()=>{setQuery('');move(0);select(null);}}>Change organization</button>
 </div>;
 return <div className="ev-info">
  <label>Find an organization<input type="search" autoComplete="off" data-autofocus="" value={query} maxLength={100}
   onChange={e=>{if(e.target.value.trim()!==needle)move(0);setQuery(e.target.value);}}/></label>
  {!needle?<small>Enter an organization name, then choose an active record.</small>:view.error?
   <p role="alert">Search unavailable. Check your access and search again.</p>:!view.organizations?
   <p role="status">Searching…</p>:<>
    {!view.organizations.length?<p role="status">No active organizations on this page.</p>:null}
    <ul className="ev-matches" aria-label="Matching organizations">{view.organizations.map(row=>
     <li key={row.partyId}><button type="button" className="prod-secondary" onClick={()=>select(row)}>
      <strong>{row.displayName}</strong><small>Organization ID <code>{row.partyId}</code></small>
     </button></li>)}</ul>
    <div className="ev-actions">
     {offset>0?<button type="button" className="prod-secondary" onClick={()=>move(offset-8)}>Previous organizations</button>:null}
     {view.next?<button type="button" className="prod-secondary" onClick={()=>move(offset+8)}>More organizations</button>:null}
    </div>
   </>}
 </div>;
}

function Agreement({client,currency,fields,change}){
 const {title,amount:commitment,benefits,org}=fields;
 return <>
  <SponsorOrganization client={client} org={org} select={org=>change({org})}/>
  <label>Agreement title<input required maxLength={160} value={title} onChange={e=>change({title:e.target.value})}/></label>
  <label>Commitment ({currency})<input inputMode="decimal" required maxLength={40} placeholder="0.00"
   value={commitment} onChange={e=>change({amount:e.target.value})}/></label>
  <p>This records a commitment only. No payment or gift will be created.</p>
  {benefits.map((name,index)=><div className="es-benefit" key={index}>
   <label>Benefit {index+1}<input required maxLength={160} value={name}
    onChange={e=>change({benefits:benefits.map((v,i)=>i===index?e.target.value:v)})}/></label>
   {benefits.length>1?<button type="button" className="prod-secondary" aria-label={'Remove benefit '+(index+1)}
    onClick={()=>change({benefits:benefits.filter((_,i)=>i!==index)})}>Remove</button>:null}
  </div>)}
  {benefits.length<20?<button type="button" className="prod-secondary" onClick={()=>change({benefits:[...benefits,'']})}>Add benefit</button>:null}
 </>;
}

function GiftLabel({gift,currency}){
 return <span className="ev-info"><strong>{amount(currency,gift.amountCents)} · <time dateTime={gift.giftDate}>{gift.giftDate}</time></strong>
  <small>Gift ID <code>{gift.giftId}</code></small>
 </span>;
}

export function GiftPicker({client,event,sponsor,currency,gift,select,onRefused}){
 const [view,setView]=useState({loading:true}),[offset,setOffset]=useState(0);
 const flight=useRef(null);
 async function load(start){
  flight.current?.abort();
  const controller=new AbortController(),{signal}=controller;
  flight.current=controller;setView({loading:true});setOffset(start);
  try{
   const page=await createSponsorApi(client).eligible(event,sponsor,start,signal);
   if(!signal.aborted)setView(page);
  }catch(err){
   if(signal.aborted)return;
   if([401,403,404,409].includes(err?.status))onRefused(err.status);
   else setView({error:true});
  }
 }
 useEffect(()=>{load(0);return ()=>flight.current?.abort();},[client,event.eventId,sponsor.sponsorshipId]);
 function move(start){select(null);load(start);}
 return <div className="ev-info">
  <p>Choose a posted sponsorship gift that fits the remaining capacity of {amount(currency,available(sponsor))}. Each gift is linked in full.</p>
  {view.loading?<p role="status">Loading eligible gifts…</p>:view.error?<div role="alert">Could not verify gifts.
   <button type="button" className="prod-secondary" onClick={()=>move(offset)}>Retry gifts</button></div>:<>
   {!view.gifts.length?<p role="status">No eligible gifts on this page. Check the organization, gift type and amount in Fundraising.</p>:null}
   {view.gifts.map(row=><label className="es-choice" key={row.giftId}>
    <input type="radio" name="giftId" required checked={gift?.giftId===row.giftId} value={row.giftId} onChange={()=>select(row)}/>
    <GiftLabel gift={row} currency={currency}/>
   </label>)}
   <div className="ev-actions">
    {offset>0?<button className="prod-secondary" type="button" onClick={()=>move(offset-50)}>Previous gifts</button>:null}
    {view.nextOffset!==null?<button className="prod-secondary" type="button" onClick={()=>move(view.nextOffset)}>More gifts</button>:null}
   </div>
  </>}
 </div>;
}

export function SponsorDialog(props){
 const {client,event,currency,sponsor,index,link,action,recovery,onSaved,onClose,onRefused}=props;
 const [fields,setFields]=useState(()=>recovery?.fields||{org:null,title:'',amount:'',benefits:[''],reason:'',gift:null});
 const [pending,setPending]=useState(recovery||null),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const flight=useRef(null),feedback=useRef(null);
 useEffect(()=>()=>flight.current?.controller.abort(),[client,event.eventId]);
 useEffect(()=>{if(error)feedback.current?.focus();},[error]);
 const change=values=>{setFields(old=>({...old,...values}));setError('');};
 const benefit=sponsor?.benefits[index];
 const [title,button]={create:['New sponsorship','Create sponsorship'],link:['Link gift','Confirm link'],unlink:['Unlink gift','Confirm unlink'],
  benefit:benefit?.completed?['Reopen benefit','Confirm reopening']:['Complete benefit','Confirm completion']}[action];
 function close(){
  const request=flight.current?.request||pending;
  flight.current?.controller.abort();onClose(request);
 }
 async function submit(e){
  e.preventDefault();
  if(flight.current)return;
  let request;
  try{request=pending||{command:sponsorCommand(props,fields),fields};}
  catch(err){setError(err.message);return;}
  const controller=new AbortController(),{signal}=controller;
  flight.current={controller,request};setBusy(true);setError('');
  let saved;
  try{
   saved=await createSponsorApi(client).save(request.command,signal);
  }catch(err){
   if(signal.aborted)return;
   if([401,403,404,409].includes(err?.status)){onRefused(err.status);return;}
   if(err?.status===400){
    setPending(null);setError('Check the agreement details and amounts before trying again.');
   }else{
    setPending(request);setError('Save unconfirmed. Retry this exact request to verify the change.');
   }
  }finally{
   if(!signal.aborted){flight.current=null;setBusy(false);}
  }
  if(saved&&!signal.aborted)onSaved(request.command,saved);
 }
 return <FundraisingDialog title={title} idPrefix="event-sponsor" onClose={close}>
  <form className="ev-form" aria-label={title} onSubmit={submit}>
   <strong>{event.name}</strong>
   {sponsor?<div className="ev-info">
    <strong>{sponsor.title} · {sponsor.displayName}</strong><small>Organization ID <code>{sponsor.partyId}</code></small>
   </div>:null}
   <fieldset disabled={Boolean(pending||busy)}>
    {action==='create'?<Agreement {...{client,currency,fields,change}}/>:null}
    {action==='benefit'?<p>{benefit.completed?'Reopen':'Mark complete'} · <strong>{benefit.name}</strong></p>:null}
    {action==='link'?pending?<GiftLabel gift={fields.gift} currency={currency}/>:<GiftPicker {...{client,event,sponsor,currency,onRefused}}
     gift={fields.gift} select={gift=>change({gift})}/>:null}
    {action==='unlink'?<>
     <GiftLabel gift={link} currency={currency}/>
     <p>Remove this link from the agreement. The original gift and its history stay in Fundraising.</p>
     <label>Reason<input data-autofocus="" value={fields.reason} required minLength={3} maxLength={500}
      onChange={e=>change({reason:e.target.value})}/></label>
    </>:null}
   </fieldset>
   {busy?<p role="status">Saving…</p>:null}
   {error?<p role="alert" className="prod-inline-error" ref={feedback} tabIndex={-1}>{error}</p>:null}
   <div className="fr-actions">
    <button type="submit" disabled={busy||action==='link'&&!fields.gift||action==='create'&&!fields.org}>{pending?'Retry save':button}</button>
    <button type="button" className="prod-secondary" onClick={close}>{busy||pending?'Keep for retry':'Cancel'}</button>
   </div>
  </form>
 </FundraisingDialog>;
}
