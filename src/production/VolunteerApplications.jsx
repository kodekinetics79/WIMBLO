import React,{useEffect,useRef,useState} from 'react';
import {PeopleSearch} from './EventsDialog.jsx';
import {zonedTime} from './workspaceTime.js';
import './Events.css';

const PATH='/volunteer/applications';
const listed=words=>words.join(' and ');
// One approved application: what was sent, and for an administrator, removing it. A plain function, like card().
function approvedRow({row,admin,busy,remove,choice,choose,received}){
 const open=choice?.id===row.applicationId&&choice.mode==='remove';
 return <li className="ev-stack" key={row.applicationId}>
  <div className="ev-info">
   <strong>{row.name}</strong><small>Approved {received(row.decidedAt)}</small>
   {row.detailsRemoved?<span>Details removed</span>:<>
    <span>{row.email}{row.phone?' · '+row.phone:''}</span>
    {row.message?<p className="vol-description">{row.message}</p>:null}
    {row.notAdded?.length?<span>{'Not on their person record: '+listed(row.notAdded)+'. Check it is theirs before adding it there.'}</span>:null}
   </>}
  </div>
  {!admin||row.detailsRemoved?null:open?<div className="ev-info" role="group" aria-label={'Remove details of '+row.name}>
   <p>Remove what {row.name} sent? The email, phone and message kept with this application are deleted. An email or phone that is not on their person record will be lost. Their person record stays. This cannot be undone.</p>
   <div className="ev-actions">
    <button type="button" disabled={busy} onClick={()=>remove(row)}>Remove what they sent</button>
    <button type="button" className="prod-secondary" disabled={busy} onClick={()=>choose(null)}>Keep details</button>
   </div>
  </div>:<div className="ev-actions"><button type="button" className="prod-secondary" disabled={busy} aria-label={'Remove details of '+row.name}
   onClick={()=>choose({id:row.applicationId,mode:'remove'})}>Remove details</button></div>}
 </li>;
}

// The server writes these sentences for the person reading them.
const SAID=['FUNCTION_OFF','FUNCTION_READ_ONLY','CONFLICT_REFUSED','PARTY_MERGED','SIGN_IN_AGAIN'];
const said=(err,otherwise)=>SAID.includes(err?.code)?err.message:otherwise;

// One application, and the choice of who it is. A plain function: the panel holds which one is being decided.
function card({client,application,write,busy,decide,choice,choose,received}){
 const open=choice?.id===application.applicationId?choice.mode:null,person=open==='find'?choice.person??null:null;
 const setOpen=mode=>choose(mode?{id:application.applicationId,mode}:null);
 const setPerson=next=>choose({id:application.applicationId,mode:'find',person:next});
 const name=application.firstName+' '+application.lastName,id='apply-'+application.applicationId;
 return <li className="ev-stack" key={application.applicationId}>
  <div className="ev-info" id={id}>
   <div className="ev-title"><h4>{name}</h4><span className="ev-badge">New</span></div>
   <span>{application.email}{application.phone?' · '+application.phone:''}</span>
   {application.message?<p className="vol-description">{application.message}</p>:null}
   <small>Sent {received(application.receivedAt)}</small>
  </div>
  {!write?null:open==='decline'?<div className="ev-info" role="group" aria-label={'Decline '+name}>
   <p>Decline {name}? What they sent is deleted. This cannot be undone.</p>
   <div className="ev-actions">
    <button type="button" disabled={busy} onClick={()=>decide(application,'decline',{})}>Decline and delete details</button>
    <button type="button" className="prod-secondary" disabled={busy} onClick={()=>setOpen(null)}>Keep application</button>
   </div>
  </div>:<>
   {application.matches.length?<p>Someone here already uses this email address. Choose them so they are not listed twice.</p>:null}
   {application.matches.length||open==='find'?<p>Approving onto an existing record does not add their email or phone to it. Anything it does not have stays under Approved applications, for you to check and add.</p>:null}
   <div className="ev-actions">
    {application.matches.map(match=><button type="button" key={match.partyId} disabled={busy}
     onClick={()=>decide(application,'approve',{partyId:match.partyId})}>{`Approve ${name} as ${match.displayName}`}</button>)}
    {application.matches.length?null:<button type="button" disabled={busy}
     onClick={()=>decide(application,'approve',{createRecord:true})}>{`Create a new record and approve ${name}`}</button>}
    <button type="button" className="prod-secondary" disabled={busy} aria-expanded={open==='find'} onClick={()=>setOpen(open==='find'?null:'find')}>Find an existing record</button>
    <button type="button" className="prod-secondary" disabled={busy} aria-label={'Decline '+name} onClick={()=>setOpen('decline')}>Decline</button>
   </div>
   {open==='find'?<div className="ev-stack">
    <PeopleSearch client={client} person={person} choose={setPerson}/>
    {person?<div className="ev-actions"><button type="button" disabled={busy}
     onClick={()=>decide(application,'approve',{partyId:person.partyId})}>{`Approve ${name} as ${person.displayName}`}</button></div>:null}
   </div>:null}
  </>}
 </li>;
}

export function VolunteerApplications({client,write,admin,locale,timeZone}){
 const received=value=>zonedTime(value,timeZone,locale);
 const [view,setView]=useState({loading:true}),[busy,setBusy]=useState(false),[message,setMessage]=useState(null),[choice,choose]=useState(null);
 const [limit,setLimit]=useState(null);
 const flight=useRef(false),feedback=useRef(null),at=useRef({offset:0,approvedOffset:0});
 async function load(){
  const query=Object.entries(at.current).filter(([,value])=>value).map(([key,value])=>key+'='+value).join('&');
  try{
   const data=await client.request(PATH+(query?'?'+query:''));
   // Deciding the last one on a later page leaves it empty.
   if(at.current.offset&&!data.applications.length){at.current.offset=0;return load();}
   setView({data});
  }catch(err){setView({error:said(err,'Could not load the applications.')});}
 }
 useEffect(()=>{load();},[client]);
 useEffect(()=>{if(message)feedback.current?.focus();},[message]);
 const turn=(key,by)=>{at.current[key]=Math.max(0,at.current[key]+by);return load();};
 async function send(path,body,done){
  if(flight.current)return;
  flight.current=true;setBusy(true);setMessage(null);
  try{
   const result=await client.request(PATH+path,{method:'POST',body});
   choose(null);setLimit(null);await load();setMessage({text:typeof done==='function'?done(result):done});
  }catch(err){
   // Someone else may have decided it, so the list is read again.
   await load();
   setMessage({error:true,text:said(err,'That could not be saved. Check the list below and try again.')});
  }finally{flight.current=false;setBusy(false);}
 }
 const decide=(application,action,body)=>send('/'+application.applicationId+'/'+action,body,action==='decline'?
  'Declined. Their details have been deleted.':result=>`Approved. ${application.firstName} ${application.lastName} can now be signed up for shifts.`
   +(result?.notAdded?.length?` Not added to their record: ${listed(result.notAdded.map(type=>type+' '+application[type]))}. Check it is theirs before adding it there. You can still see it under Approved applications.`:''));
 const remove=row=>send('/'+row.applicationId+'/remove-details',{},'Removed what they sent.');
 const {data}=view,open=data?.page?.status==='open',href=data?.page?'/volunteer-apply/'+data.page.slug:null;
 const manage=data&&write&&admin;
 const setPage=(changes,done)=>send('/page',{status:data.page?.status??'closed',expectedVersion:data.page?.version??0,...changes},done);
 const {offset,approvedOffset}=at.current;
 return <section className="ev-panel ev-stack" aria-label="Volunteer applications">
  <div className="ev-line">
   <h2>Applications</h2>
   {manage?<button type="button" className="prod-secondary" disabled={busy}
    onClick={()=>setPage({status:open?'closed':'open'},open?'The public page is now off.':'The public page is now on.')}>
    {open?'Turn off page':'Turn on page'}</button>:null}
  </div>
  {view.loading?<p role="status">Loading applications…</p>:null}
  {view.error?<div className="prod-inline-error" role="alert">{view.error} <button type="button" onClick={load}>Reload applications</button></div>:null}
  {message?<p role={message.error?'alert':'status'} className={message.error?'prod-inline-error':'ev-notice'} ref={feedback} tabIndex={-1}>{message.text}</p>:null}
  {data?<>
   {open?<p>Anyone with this address can apply to volunteer: <a href={href} target="_blank" rel="noreferrer">{(globalThis.location?.origin??'')+href}</a></p>:
    <p>The public application page is off.{write&&!admin?' An owner or administrator can turn it on.':''}</p>}
   {manage&&data.page?<details><summary>Page settings</summary><div className="ev-stack">
    <form className="ev-actions" onSubmit={event=>{event.preventDefault();return setPage({dailyLimit:Number(limit??data.page.dailyLimit)},'Saved the daily limit.');}}>
     <label>Waiting applications to accept in a day
      <input type="number" inputMode="numeric" min="1" max="10000" required value={limit??data.page.dailyLimit??''} onChange={event=>setLimit(event.target.value)}/></label>
     <button type="submit" className="prod-secondary" disabled={busy}>Save limit</button>
    </form>
    {choice?.id==='address'?<div className="ev-info" role="group" aria-label="Get a new address">
     <p>The old address will stop working. Anyone you gave it to will need the new one.</p>
     <div className="ev-actions">
      <button type="button" disabled={busy} onClick={()=>setPage({newAddress:true},'The page has a new address.')}>Replace the address</button>
      <button type="button" className="prod-secondary" disabled={busy} onClick={()=>choose(null)}>Keep this address</button>
     </div>
    </div>:<div className="ev-actions"><button type="button" className="prod-secondary" disabled={busy} onClick={()=>choose({id:'address'})}>Get a new address</button></div>}
   </div></details>:null}
   {data.applications.length?<ul className="ev-list" aria-label="Waiting applications">{data.applications.map(application=>
    card({client,application,write,busy,decide,choice,choose,received}))}</ul>:<p>No applications are waiting.</p>}
   {offset||data.more?<div className="ev-actions">
    {offset?<button type="button" className="prod-secondary" disabled={busy} onClick={()=>turn('offset',-50)}>Older applications</button>:null}
    {data.more?<button type="button" className="prod-secondary" disabled={busy} onClick={()=>turn('offset',50)}>Newer applications</button>:null}
   </div>:null}
   {data.approved.length||data.approvedMore||approvedOffset?<details><summary>Approved applications</summary><div className="ev-stack">
    <ul className="ev-list">{data.approved.map(row=>approvedRow({row,admin:manage,busy,remove,choice,choose,received}))}</ul>
    <div className="ev-actions">
     {approvedOffset?<button type="button" className="prod-secondary" disabled={busy} onClick={()=>turn('approvedOffset',-20)}>Later approvals</button>:null}
     {data.approvedMore?<button type="button" className="prod-secondary" disabled={busy} onClick={()=>turn('approvedOffset',20)}>Earlier approvals</button>:null}
    </div>
   </div></details>:null}
  </>:null}
 </section>;
}
