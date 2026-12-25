import React,{useCallback,useEffect,useMemo,useRef,useState} from 'react';
import {createVolunteerApi,describeVolunteerError} from './volunteerApi.js';
import {VolunteerForm,useVolunteerResource,volunteerTime,volunteerInstant,volunteerIsoInstant} from './VolunteerWorkspace.jsx';
export function takeVolunteerToken(location,history){
 const token=new URLSearchParams(location.hash.replace(/^#/, '')).get('token')||'';
 if(location.hash)history.replaceState(null,'',location.pathname+location.search);
 return token;
}
export default function VolunteerSelfService({client}){
 const [token,setToken]=useState(null),read=useRef(false);
 useEffect(()=>{if(read.current)return;read.current=true;setToken(takeVolunteerToken(window.location,window.history));},[]);
 if(token===null)return <p role="status">Opening volunteer link…</p>;
 if(!token)return <section className="fr-workspace"><h1>Volunteer link required</h1><p>Ask the organizer for a new private link. It may have expired or been revoked.</p></section>;
 return <VolunteerSelfSession client={client} token={token}/>;
}
export function VolunteerSelfSession({client,token}){
 const api=useMemo(()=>createVolunteerApi(client),[client]),load=useCallback(signal=>api.selfService(token,{signal}),[api,token]),resource=useVolunteerResource(load);
 const [notice,setNotice]=useState(''),[busy,setBusy]=useState(false),[failure,setFailure]=useState(null),lock=useRef(false),data=resource.data;
 const run=async work=>{
  if(lock.current||resource.error||resource.loading||failure?.kind==='conflict')throw new Error('Reload your records before retrying.');
  lock.current=true;setBusy(true);setNotice('');setFailure(null);
  try{await work();setNotice('Saved.');await resource.reload();}catch(error){setFailure(describeVolunteerError(error));throw error;}finally{lock.current=false;setBusy(false);}
 };
 const disabled=busy||resource.loading||!!resource.error||failure?.kind==='conflict';
 return <section className="fr-workspace"><h1>Your volunteer shifts</h1><p>This private link shows your reservations and attendance claims only.</p>
  <button type="button" disabled={busy||resource.loading} onClick={()=>{setFailure(null);resource.reload();}}>Reload your records</button>
  {resource.loading?<p role="status">Opening volunteer records…</p>:null}{resource.error?<p role="alert">{resource.error.message} If the link expired or was revoked, ask your organizer for a new link.</p>:null}{failure?<p role="alert">{failure.message}</p>:null}{notice?<p role="status">{notice}</p>:null}
  {data&&!resource.error?<><h2>{data.profile.displayName}</h2><p>{data.usesRemaining} requests remaining. Times are America/New_York.</p>
   <h2>Available shifts</h2>{data.shifts.length?<ul>{data.shifts.map(s=><li key={s.shiftId}>{s.opportunityName} · {volunteerTime(s.startsAt)} · {s.reservedCount}/{s.capacity} reserved</li>)}</ul>:<p>No open shifts available.</p>}
   <VolunteerForm title="Reserve a shift" disabled={disabled||!data.shifts.length||data.profile.status!=='active'} fields={[{name:'shiftId',label:'Shift',options:data.shifts.map(s=>[s.shiftId,`${s.opportunityName} · ${volunteerTime(s.startsAt)}`])}]} onSave={v=>run(()=>api.selfReserve(token,{...v,idempotencyKey:crypto.randomUUID()}))}/>
   <h2>Your reservations</h2>{data.reservations.length?<ul>{data.reservations.map(r=><li key={r.reservationId}>{data.shifts.find(s=>s.shiftId===r.shiftId)?.opportunityName||r.shiftId} — {r.status}</li>)}</ul>:<p>No reservations yet.</p>}
   <VolunteerForm title="Cancel your reservation" disabled={disabled} fields={[{name:'reservationId',label:'Reservation',options:data.reservations.filter(r=>['reserved','waitlisted'].includes(r.status)).map(r=>[r.reservationId,`${data.shifts.find(s=>s.shiftId===r.shiftId)?.opportunityName||r.shiftId} · ${r.status}`])},{name:'reason',label:'Reason',maxLength:1000}]} onSave={v=>run(()=>api.selfCancel(token,v.reservationId,{expectedVersion:data.reservations.find(r=>r.reservationId===v.reservationId).version,reason:v.reason}))}/>
   <h2>Your attendance claims</h2><p>Claims are self-reported. Only staff approval creates approved time.</p>{data.claims.length?<ul>{data.claims.map(c=><li key={c.claimId}>{volunteerTime(c.startedAt)}–{volunteerTime(c.endedAt)} — {c.status}</li>)}</ul>:<p>No attendance claims yet.</p>}
   <VolunteerForm title="Submit attendance claim" disabled={disabled} fields={[{name:'reservationId',label:'Confirmed reservation',options:data.reservations.filter(r=>r.status==='reserved'&&!data.claims.some(c=>c.reservationId===r.reservationId)).map(r=>[r.reservationId,data.shifts.find(s=>s.shiftId===r.shiftId)?.opportunityName||r.shiftId])},volunteerInstant('startedAt','Actual start'),volunteerInstant('endedAt','Actual end'),{name:'note',label:'Note',required:false,maxLength:2000}]} onSave={v=>run(()=>api.selfClaim(token,{...v,startedAt:volunteerIsoInstant(v.startedAt),endedAt:volunteerIsoInstant(v.endedAt),note:v.note||null}))}/>
   <p>Reminder consent is unavailable. Reminder delivery is disabled; nothing is sent.</p>
  </>:null}
 </section>;
}
