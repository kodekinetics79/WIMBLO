import React,{useCallback,useEffect,useMemo,useRef,useState} from 'react';
import {createVolunteerApi,describeVolunteerError,volunteerAccess} from './volunteerApi.js';

export function useVolunteerResource(load,initialData=null){
 const [state,setState]=useState({data:initialData,loading:!initialData,error:null});
 const controller=useRef(null);
 const reload=useCallback(async()=>{
  controller.current?.abort();const request=new AbortController();controller.current=request;
  setState(current=>({...current,loading:true,error:null}));
  try{const data=await load(request.signal);if(!request.signal.aborted)setState({data,loading:false,error:null});return data;}
  catch(error){if(!request.signal.aborted)setState(current=>({...current,loading:false,error:describeVolunteerError(error)}));return null;}
 },[load]);
 useEffect(()=>{reload();return()=>controller.current?.abort();},[reload]);
 return {...state,reload};
}
export function VolunteerForm({title,fields,onSave,disabled=false,submitLabel='Save'}){
 const [error,setError]=useState(null),[busy,setBusy]=useState(false),lock=useRef(false);
 return <form className="prod-form" aria-label={title} onSubmit={async event=>{
  event.preventDefault();if(disabled||lock.current)return;lock.current=true;setBusy(true);setError(null);
  const form=event.currentTarget,values=Object.fromEntries(new FormData(form));
  try{await onSave(values);form.reset();}catch(cause){setError(describeVolunteerError(cause));}finally{lock.current=false;setBusy(false);}
 }}><h3>{title}</h3><fieldset disabled={disabled||busy}>
  {fields.map(field=><label key={field.name}>{field.label}{field.options?<select name={field.name} required={field.required!==false} defaultValue={field.value??''}><option value="">Choose…</option>{field.options.map(([value,label])=><option key={value} value={value}>{label}</option>)}</select>:field.type==='textarea'?<textarea name={field.name} required={field.required!==false} maxLength={field.maxLength??8000}/>:<input name={field.name} type={field.type??'text'} required={field.required!==false} defaultValue={field.value} min={field.min} max={field.max} maxLength={field.maxLength??200} placeholder={field.placeholder}/>}</label>)}
  <button type="submit">{busy?'Saving…':submitLabel}</button></fieldset>{error?<p role="alert">{error.message}</p>:null}</form>;
}
export const volunteerTime=value=>new Date(value).toLocaleString(undefined,{timeZone:'America/New_York',dateStyle:'medium',timeStyle:'short'});
export const volunteerInstant=(name,label,value)=>({name,label:`${label} (ISO timestamp with UTC offset)`,value,placeholder:'YYYY-MM-DDTHH:mm:ss-05:00'});
const choice=(name,label,rows,value)=>({name,label,options:rows,value});
const reason={name:'reason',label:'Reason',maxLength:1000};
const instant=value=>{if(!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value)||Number.isNaN(Date.parse(value)))throw new Error('Enter an ISO timestamp with Z or a UTC offset.');return new Date(value).toISOString();};
export {instant as volunteerIsoInstant};
export default function VolunteerWorkspace(props){
 const access=volunteerAccess(props.modules,props.role);
 if(!access.visible)return <section className="fr-workspace"><h1>Volunteer is not available</h1><p role="status">This capability is unavailable or your role does not have access.</p></section>;
 return <VolunteerSession {...props} access={access}/>;
}
export function VolunteerSession({client,access,initialSeed=null}){
 const api=useMemo(()=>createVolunteerApi(client),[client]);
 const load=useCallback(signal=>api.workspace({signal}),[api]),resource=useVolunteerResource(load,initialSeed);
 const [notice,setNotice]=useState(''),[failure,setFailure]=useState(null),[busy,setBusy]=useState(false),[issued,setIssued]=useState(null),lock=useRef(false);
 const run=async(action,message='Saved. The latest records are shown below.')=>{
  if(lock.current||!access.writable||resource.error||resource.loading||failure?.kind==='conflict')throw new Error('Reload the latest records before making changes.');
  lock.current=true;setBusy(true);setNotice('');setFailure(null);
  try{const result=await action();setNotice(message);await resource.reload();return result;}
  catch(error){setFailure(describeVolunteerError(error));throw error;}finally{lock.current=false;setBusy(false);}
 };
 const disabled=busy||resource.loading||!!resource.error||failure?.kind==='conflict',data=resource.data;
 const profiles=data?.profiles.map(p=>[p.profileId,p.displayName||p.profileId])??[],active=data?.profiles.filter(p=>p.status==='active').map(p=>[p.profileId,p.displayName||p.profileId])??[];
 const shifts=data?.shifts.filter(s=>s.status==='open').map(s=>[s.shiftId,`${s.opportunityName||'Shift'} · ${volunteerTime(s.startsAt)}`])??[];
 return <section className="fr-workspace" aria-labelledby="volunteer-title"><header className="fr-header"><h1 id="volunteer-title">Volunteer</h1>{access.readOnly?<span className="prod-readonly">Read-only</span>:null}</header>
  {access.readOnly?<p role="status">Volunteer is read-only. Existing records remain visible; changes require an authorized staff role and enabled modules.</p>:null}
  <p className="prod-notice">Reminder delivery is disabled. Nothing is sent. Self-service reminder consent and time corrections are unavailable pending retained-history support.</p>
  <button type="button" disabled={resource.loading||busy} onClick={async()=>{setFailure(null);setIssued(null);await resource.reload();}}>Reload latest records</button>
  {resource.loading?<p role="status">Opening volunteer records…</p>:null}
  {resource.error?<p role="alert">{resource.error.message} Retry by reloading the latest records.</p>:null}
  {failure?<p role="alert">{failure.message}</p>:null}{notice?<p role="status">{notice}</p>:null}
  {data?<>
   <section className="fr-panel"><h2>Profiles</h2>{data.profiles.length?<ul>{data.profiles.map(p=><li key={p.profileId}>{p.displayName||p.profileId} — {p.status}</li>)}</ul>:<p>No volunteer profiles yet.</p>}
    {access.writable?<VolunteerForm title="Add volunteer profile" disabled={disabled} fields={[{name:'partyId',label:'Existing person ID'},choice('status','Profile status',['active','applicant','inactive','ineligible'].map(s=>[s,s]),'active')]} onSave={v=>run(()=>api.createProfile(v))}/>:null}
   </section>
   <section className="fr-panel"><h2>Opportunities and shifts</h2>{data.opportunities.length?<ul>{data.opportunities.map(o=><li key={o.opportunityId}><strong>{o.name}</strong> — {o.status}<p>{o.description}</p></li>)}</ul>:<p>No volunteer opportunities yet.</p>}
    {access.writable?<VolunteerForm title="Create opportunity" disabled={disabled} fields={[{name:'name',label:'Opportunity name'},{name:'description',label:'Description',type:'textarea'},{name:'location',label:'Location',required:false,maxLength:300},choice('status','Opportunity status',['draft','open'].map(s=>[s,s]),'open')]} onSave={v=>run(()=>api.createOpportunity({...v,location:v.location||null}))}/>:null}
    <p>Shift times are displayed in America/New_York. Enter timestamps with their explicit UTC offset.</p>
    {data.shifts.length?<ul>{data.shifts.map(s=><li key={s.shiftId}><strong>{s.opportunityName}</strong> · {volunteerTime(s.startsAt)}–{volunteerTime(s.endsAt)} · {s.status}<p>{s.reservedCount} reserved / {s.capacity} places; {s.waitlistedCount} waiting.</p></li>)}</ul>:<p>No shifts yet.</p>}
    {access.writable?<VolunteerForm title="Create shift" disabled={disabled||!data.opportunities.length} fields={[choice('opportunityId','Opportunity',data.opportunities.map(o=>[o.opportunityId,o.name])),volunteerInstant('startsAt','Shift start'),volunteerInstant('endsAt','Shift end'),{name:'capacity',label:'Capacity',type:'number',min:1,max:10000,value:1}]} onSave={v=>run(()=>api.createShift({...v,startsAt:instant(v.startsAt),endsAt:instant(v.endsAt),capacity:Number(v.capacity),timezone:'America/New_York'}))}/>:null}
   </section>
   <section className="fr-panel"><h2>Reservations</h2>{data.reservations.length?<ul>{data.reservations.map(r=><li key={r.reservationId}>{r.profileName||r.profileId} — {r.status}{r.waitlistPosition?` · waiting position ${r.waitlistPosition}`:''}</li>)}</ul>:<p>No reservations yet.</p>}
    {access.writable?<>
     <VolunteerForm title="Reserve a place" disabled={disabled||!active.length||!shifts.length} fields={[choice('profileId','Volunteer',active),choice('shiftId','Shift',shifts)]} onSave={v=>run(()=>api.reserve(v.shiftId,{profileId:v.profileId,idempotencyKey:crypto.randomUUID()}))}/>
     <VolunteerForm title="Change reservation" disabled={disabled} fields={[choice('reservationId','Reservation',data.reservations.filter(r=>['reserved','waitlisted'].includes(r.status)).map(r=>[r.reservationId,`${r.profileName||r.profileId} · ${r.status}`])),choice('action','Action',[['cancel','Cancel'],['promote','Promote from waitlist']]),reason]} onSave={v=>{const record=data.reservations.find(r=>r.reservationId===v.reservationId);return run(()=>api[v.action==='cancel'?'cancelReservation':'promoteReservation'](record.reservationId,{expectedVersion:record.version,reason:v.reason}));}}/>
    </>:null}
   </section>
   <section className="fr-panel"><h2>Attendance claims</h2><p>Self-reported attendance does not count as approved time until a staff decision is saved.</p>{data.claims.length?<ul>{data.claims.map(c=><li key={c.claimId}>{profiles.find(([id])=>id===c.profileId)?.[1]||c.profileId} · {volunteerTime(c.startedAt)}–{volunteerTime(c.endedAt)} — {c.status}</li>)}</ul>:<p>No attendance claims yet.</p>}
    {access.writable?<VolunteerForm title="Review attendance claim" disabled={disabled||!data.claims.some(c=>c.status==='claimed')} fields={[choice('claimId','Claim',data.claims.filter(c=>c.status==='claimed').map(c=>[c.claimId,`${profiles.find(([id])=>id===c.profileId)?.[1]||c.profileId} · ${volunteerTime(c.startedAt)}`])),choice('status','Decision',[['approved','Approve'],['rejected','Reject'],['suppressed','Suppress']]),{...volunteerInstant('startedAt','Approved start'),required:false},{...volunteerInstant('endedAt','Approved end'),required:false},reason]} onSave={v=>{const c=data.claims.find(c=>c.claimId===v.claimId);return run(()=>api.decideClaim(c.claimId,{expectedVersion:c.version,status:v.status,reason:v.reason,startedAt:v.status==='approved'?instant(v.startedAt):null,endedAt:v.status==='approved'?instant(v.endedAt):null}));}}/>:null}
   </section>
   <section className="fr-panel"><h2>Approved time</h2>{data.timeEntries.length?<ul>{data.timeEntries.map(t=><li key={t.timeEntryId}>{profiles.find(([id])=>id===t.profileId)?.[1]||t.profileId} · {t.minutes} minutes · {t.source} · {volunteerTime(t.startsAt)}</li>)}</ul>:<p>No approved time recorded.</p>}
    {access.writable?<VolunteerForm title="Record completed time" disabled={disabled||!profiles.length} fields={[choice('profileId','Volunteer',profiles),volunteerInstant('startsAt','Completed start'),volunteerInstant('endsAt','Completed end'),reason]} onSave={v=>run(()=>api.recordTime({...v,startsAt:instant(v.startsAt),endsAt:instant(v.endsAt)}))}/>:null}
   </section>
   {access.admin?<section className="fr-panel"><h2>Private self-service links</h2><p>Links provide access only to the named volunteer. Copy a new link before leaving this screen. Each request consumes a use.</p>
    <VolunteerForm title="Issue private link" disabled={disabled||!active.length} fields={[choice('profileId','Volunteer',active),{name:'expiresInHours',label:'Expires after hours',type:'number',min:1,max:168,value:24},{name:'maxUses',label:'Maximum requests',type:'number',min:1,max:100,value:20}]} onSave={async v=>{const result=await run(()=>api.issueAccessLink({...v,expiresInHours:Number(v.expiresInHours),maxUses:Number(v.maxUses)}),'Private link created. Copy it now.');setIssued(result);}}/>
    {issued?<div><label>Private link<input readOnly value={issued.linkPath}/></label><p>Access link ID: {issued.accessLink.accessLinkId}; version {issued.accessLink.version}.</p><button type="button" onClick={()=>setIssued(null)}>Hide private link</button></div>:null}
    <VolunteerForm title="Revoke private link" disabled={disabled} fields={[{name:'accessLinkId',label:'Access link ID'},{name:'expectedVersion',label:'Current link version',type:'number',min:1},reason]} onSave={v=>run(()=>api.revokeAccessLink(v.accessLinkId,{expectedVersion:Number(v.expectedVersion),reason:v.reason}))}/>
   </section>:null}
   <section className="fr-panel"><h2>Reminders</h2><p>Scheduling retains pending records only. A delivery provider is not configured.</p>{data.reminders.length?<ul>{data.reminders.map(r=><li key={r.reminderId}>{volunteerTime(r.dueAt)} — {r.status}</li>)}</ul>:<p>No reminder records yet.</p>}
    {access.writable?<VolunteerForm title="Configure reminders" disabled={disabled||!data.shifts.length} fields={[choice('shiftId','Shift',data.shifts.map(s=>[s.shiftId,`${s.opportunityName} · ${volunteerTime(s.startsAt)}`])),choice('enabled','Scheduling',[['true','Enabled'],['false','Disabled']]),choice('lead','Lead time',[[60,'1 hour'],[120,'2 hours'],[1440,'1 day'],[2880,'2 days'],[10080,'1 week']])]} onSave={v=>{const s=data.shifts.find(s=>s.shiftId===v.shiftId);return run(()=>api.configureReminders(s.shiftId,{expectedVersion:s.version,enabled:v.enabled==='true',leadMinutes:[Number(v.lead)]}),'Reminder settings saved. Nothing has been sent.');}}/>:null}
   </section>
   <section className="fr-panel"><h2>Retained history</h2>{data.events.length?<ul>{data.events.map(e=><li key={e.eventId}>{e.action} · {e.actorType} · {volunteerTime(e.at)}</li>)}</ul>:<p>No retained volunteer history yet.</p>}<p>This view shows a bounded set of records; it is not an all-time report.</p></section>
  </>:null}
 </section>;
}
