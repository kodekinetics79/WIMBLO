import React,{useEffect,useRef,useState} from 'react';
import {PeopleSearch} from './EventsDialog.jsx';
import {zonedTime} from './workspaceTime.js';
import './Events.css';

const PATH='/volunteer/applications';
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
   <div className="ev-actions">
    {application.matches.map(match=><button type="button" key={match.partyId} disabled={busy}
     onClick={()=>decide(application,'approve',{partyId:match.partyId})}>{`Approve ${name} as ${match.displayName}`}</button>)}
    <button type="button" className={application.matches.length?'prod-secondary':undefined} disabled={busy}
     onClick={()=>decide(application,'approve',{createRecord:true})}>{`Create a new record and approve ${name}`}</button>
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
 const flight=useRef(false),feedback=useRef(null);
 async function load(){
  try{setView({data:await client.request(PATH)});}
  catch(err){setView({error:said(err,'Could not load the applications.')});}
 }
 useEffect(()=>{load();},[client]);
 useEffect(()=>{if(message)feedback.current?.focus();},[message]);
 async function send(path,body,done){
  if(flight.current)return;
  flight.current=true;setBusy(true);setMessage(null);
  try{await client.request(PATH+path,{method:'POST',body});await load();setMessage({text:done});}
  catch(err){
   // Someone else may have decided it, so the list is read again.
   await load();
   setMessage({error:true,text:said(err,'That could not be saved. Check the list below and try again.')});
  }finally{flight.current=false;setBusy(false);}
 }
 const decide=(application,action,body)=>send('/'+application.applicationId+'/'+action,body,action==='decline'?
  'Declined. Their details have been deleted.':`Approved. ${application.firstName} ${application.lastName} can now be signed up for shifts.`);
 const {data}=view,open=data?.page?.status==='open',href=data?.page?'/volunteer-apply/'+data.page.slug:null;
 return <section className="ev-panel ev-stack" aria-label="Volunteer applications">
  <div className="ev-line">
   <h2>Applications</h2>
   {data&&write&&admin?<button type="button" className="prod-secondary" disabled={busy}
    onClick={()=>send('/page',{status:open?'closed':'open',expectedVersion:data.page?.version??0},open?'The public page is now off.':'The public page is now on.')}>
    {open?'Turn off page':'Turn on page'}</button>:null}
  </div>
  {view.loading?<p role="status">Loading applications…</p>:null}
  {view.error?<div className="prod-inline-error" role="alert">{view.error} <button type="button" onClick={load}>Reload applications</button></div>:null}
  {message?<p role={message.error?'alert':'status'} className={message.error?'prod-inline-error':'ev-notice'} ref={feedback} tabIndex={-1}>{message.text}</p>:null}
  {data?<>
   {open?<p>Anyone with this address can apply to volunteer: <a href={href} target="_blank" rel="noreferrer">{(globalThis.location?.origin??'')+href}</a></p>:
    <p>The public application page is off.{write&&!admin?' An owner or administrator can turn it on.':''}</p>}
   {data.applications.length?<ul className="ev-list" aria-label="Waiting applications">{data.applications.map(application=>
    card({client,application,write,busy,decide,choice,choose,received}))}</ul>:<p>No applications are waiting.</p>}
   {data.more?<p className="fr-note">Only the oldest {data.applications.length} are shown. More appear as you decide these.</p>:null}
   {data.approved.length?<details><summary>Recently approved</summary><ul className="ev-list">{data.approved.map(row=>
    <li key={row.applicationId}>{row.name} · {received(row.decidedAt)}</li>)}</ul></details>:null}
  </>:null}
 </section>;
}
