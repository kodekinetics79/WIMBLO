import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import FundraisingDialog from './FundraisingDialog.jsx';
import {volunteerTime} from './VolunteerApi.js';
import {LoadMore,usePages} from './VolunteerPages.jsx';
import {canDecide,canSubmit,createHourApi,hourCommand,hourDuration,hourLabels,servicePeriod,verifyHourSave} from './VolunteerHourApi.js';
import {timeField,utcWall,zoneOf} from './workspaceTime.js';
import './VolunteerHours.css';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import {signInAgain,notSent} from '../../shared/signInAgain.js';

function Interval({row,locale,timeZone}){
 return <span><time dateTime={row.startsAt}>{volunteerTime(row.startsAt,locale,timeZone)}</time> – <time dateTime={row.endsAt}>{volunteerTime(row.endsAt,locale,timeZone)}</time></span>;
}

function ServiceDetails({record,locale,timeZone}){
 const last=record.history.at(-1);
 return <div className="ev-info">
  <strong>Actual service · {hourDuration(record.minutes)}</strong>
  <Interval row={record} {...{locale,timeZone}}/>
  <small>Submitted by <code>{record.submittedByIdentityId}</code></small>
  {last.action!=='submitted'?<small>{hourLabels[last.action]} by <code>{last.actorIdentityId}</code></small>:null}
  {last.reason?<div><strong>Reason</strong><p>{last.reason}</p></div>:null}
 </div>;
}

export function HourDialog(props){
 const {client,action,record,signup,shift,locale,identityId,recovery,onClose,onSaved,onRefused}=props;
 const [fields,setFields]=useState(()=>recovery?.fields||{startsAt:'',endsAt:'',reason:''});
 const [pending,setPending]=useState(recovery||null),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const [zone]=useState(()=>zoneOf(recovery?.zone??props.timeZone));
 const utcFields=()=>({...fields,startsAt:utcWall(fields.startsAt,zone),endsAt:utcWall(fields.endsAt,zone)});
 const flight=useRef(null),feedback=useRef(null);
 useEffect(()=>()=>flight.current?.controller.abort(),[client,signup.signupId]);
 useEffect(()=>{if(error)feedback.current?.focus();},[error]);
 const [title,label]={submit:[record?'Resubmit hours':'Record hours','Submit hours'],approve:['Approve hours','Confirm approval'],
  reject:['Reject hours','Confirm rejection'],reverse:['Reverse approval','Confirm reversal']}[action];
 function bind(name){
  return {name,value:fields[name],required:true,onChange:e=>{
   const value=e.target.value;setFields(old=>({...old,[name]:value}));setError('');
  }};
 }
 let duration='';
 if(action==='submit'&&fields.startsAt&&fields.endsAt){
  try{duration=hourDuration(servicePeriod(shift,utcFields()).minutes);}
  catch(err){duration=err.message;}
 }
 function close(){
  const request=flight.current?.request||pending;
  flight.current?.controller.abort();onClose(request);
 }
 async function submit(e){
  e.preventDefault();if(flight.current)return;
  let request;
  try{request=pending||{fields,zone,command:hourCommand(props,action==='submit'?utcFields():fields)};}
  catch(err){setError(err.message);return;}
  const controller=new AbortController(),{signal}=controller;
  flight.current={controller,request};setError('');setBusy(true);
  let result;
  try{
   result=await createHourApi(client).save(request.command,signal);
  }catch(err){
   if(signal.aborted)return;
   if([401,403,404,409].includes(err?.status)){onRefused(err.status,err);return;}
   if(err?.status===400){setPending(null);setError('Check the service dates, whole minutes and reason before submitting again.');}
   else{const held=notSent(err,pending);if(!held)setPending(request);setError(held||'Save unconfirmed. Retry this exact request to verify the result.');}
  }finally{if(!signal.aborted){flight.current=null;setBusy(false);}}
  if(result&&!signal.aborted)onSaved(request.command,result);
 }
 const starts=timeField('vol-hour-starts-note',fields.startsAt,zone),ends=timeField('vol-hour-ends-note',fields.endsAt,zone);
 return <FundraisingDialog title={title} idPrefix="vol-hour" onClose={close}>
  <form className="ev-form" aria-label={title} onSubmit={submit}>
   <div className="ev-info">
    <strong>{signup.displayName}</strong><small>Signup ID <code>{signup.signupId}</code></small>
    {signup.recordedName?<div>Recorded under {signup.recordedName}</div>:null}
    <span>Scheduled shift · {shift.name}</span><Interval row={shift} {...{locale}} timeZone={zone}/>
   </div>
   {record?<ServiceDetails {...{record,locale}} timeZone={zone}/>:null}
   <fieldset disabled={Boolean(pending||busy)}>
    {action==='submit'?<>
     <p>Enter completed service within the scheduled shift, in whole minutes. A different owner or administrator must review the submission.</p>
     <div className="ev-split">
      <div>
       <label>Actual start ({zone})<input type="datetime-local" data-autofocus="" {...bind('startsAt')} {...starts.input}/></label>
       {starts.note}
      </div>
      <div>
       <label>Actual end ({zone})<input type="datetime-local" {...bind('endsAt')} {...ends.input}/></label>
       {ends.note}
      </div>
     </div>
     <span role="status">{duration}</span>
    </>:<>
     <small>Reviewing as <code>{identityId}</code></small>
     <p>{action==='approve'?'Approval adds this service to the approved total.':action==='reject'?
      'The submitter can correct the record and resubmit.':'This removes the approved time from the total. The original approval stays in the history.'}</p>
     {action!=='approve'?<label>Reason<input data-autofocus="" minLength={3} maxLength={500} {...bind('reason')}/></label>:null}
    </>}
   </fieldset>
   {busy?<p role="status">Saving service record…</p>:null}
   {error?<p role="alert" className="prod-inline-error" ref={feedback} tabIndex={-1}>{error}</p>:null}
   <div className="fr-actions">
    <button type="submit" className={['reverse','reject'].includes(action)?'prod-danger':''} disabled={busy}>{pending?'Retry save':label}</button>
    <button type="button" className="prod-secondary" onClick={close}>{busy||pending?'Keep for retry':'Cancel'}</button>
   </div>
  </form>
 </FundraisingDialog>;
}

export function HourCard({signup,shift,record,identityId,access,locale,timeZone,open}){
 const {terms}=useWording();
 const decide=canDecide(access,identityId,record);
 const act=action=>open({action,signup,shift,record});
 const heading='vol-service-'+signup.signupId;
 return <article className="ev-info vh-entry" aria-labelledby={heading}>
  <div className="ev-title">
   <h4 id={heading}>{signup.displayName}</h4>
   <span className="ev-badge">{record?hourLabels[record.status]:'Not recorded'}</span>
  </div>
  {signup.recordedName?<div>Recorded under {signup.recordedName}</div>:null}
  <span>Scheduled shift · {shift.name}</span><Interval row={shift} {...{locale,timeZone}}/>
  <small>Signup ID <code>{signup.signupId}</code></small>
  {record?<ServiceDetails {...{record,locale,timeZone}}/>:null}
  {signup.status==='cancelled'?<p>Signup cancelled. Previous service records remain available.</p>:!signup.eligible?<p>New submissions are unavailable for this {lower(terms.volunteer.singular)}.</p>:null}
  {record?.submittedByIdentityId===identityId&&record.status==='pending'?
   <p>A different owner or administrator must review your submission.</p>:null}
  <div className="ev-actions">
   {canSubmit(signup,record)?<button type="button" onClick={()=>act('submit')}>{record?'Resubmit hours':'Record hours'}</button>:null}
   {decide&&record.status==='pending'?<>
    <button type="button" onClick={()=>act('approve')}>Approve hours</button>
    <button type="button" className="prod-secondary" onClick={()=>act('reject')}>Reject hours</button>
   </>:null}
   {decide&&record.status==='approved'?<button type="button" className="prod-secondary" onClick={()=>act('reverse')}>Reverse approval</button>:null}
  </div>
  {record?<details>
   <summary>Service history</summary>
   <ol className="ev-list">{record.history.map(item=><li className="ev-info" key={item.version}>
    <strong>{item.version} · {hourLabels[item.action]} · {hourDuration(item.minutes)}</strong>
    <Interval row={item} {...{locale,timeZone}}/>
    <small>Recorded <time dateTime={item.at}>{volunteerTime(item.at,locale,timeZone)}</time> by <code>{item.actorIdentityId}</code></small>
    {item.reason?<p>{item.reason}</p>:null}
   </li>)}</ol>
  </details>:null}
 </article>;
}

function message(status,cause){
 if(status===401||status===403||signInAgain(cause))return signInAgain(cause)||'Sign out and sign in again, then check your access. Only a different owner or administrator can review a submission.';
 if(status===409)return 'Check that the service has ended and falls within the shift. Refresh the opportunity to verify the latest signup and review status.';
 return 'Could not verify service hours. Refresh the opportunity to check the latest signups.';
}

export function VolunteerHours({client,access,detail,locale,timeZone,identityId,onChanged,onRecovery}){
 const [view,setView]=useState({}),[dialog,setDialog]=useState(null),[pending,setPending]=useState(null);
 const [totals,setTotals]=useState(null);
 const flight=useRef(null),feedback=useRef(null);
 const hold=useLoadFocus();
 const enabled=Boolean(access.write&&identityId&&!client?.synthetic);
 const pages=usePages(async(cursor,signal)=>{
  const page=await createHourApi(client).list(detail,{cursor},signal);
  if(!signal.aborted)setTotals(page);
  return page;
 },item=>item.signup.signupId);
 function clear(next){
  onRecovery?.(false);setPending(null);setDialog(null);setView(next);
 }
 // A saved change is checked against its own record before the list is shown.
 async function load(saved=null){
  flight.current?.abort();pages.stop();hold.start(!saved||saved===view.saved);
  const controller=new AbortController(),{signal}=controller;
  flight.current=controller;clear({saved,checking:Boolean(saved)});
  try{
   if(saved){
    const {items}=await createHourApi(client).list(detail,{signupId:saved.result.signupId},signal);
    if(signal.aborted)return;
    const notice=verifyHourSave({records:items.map(item=>item.record).filter(Boolean)},saved.command,saved.result);
    hold.settle();setView({notice,pinned:items[0]});
   }
   await pages.reload();
  }catch(err){
   if(signal.aborted)return;
   hold.settle();setView({saved,error:(saved?'Change accepted. ':'')+message(err?.status,err)});
  }finally{if(flight.current===controller)flight.current=null;}
 }
 useEffect(()=>{
  if(enabled)load();
  return ()=>{flight.current?.abort();pages.stop();};
 },[client,detail.opportunity.opportunityId,identityId,enabled]);
 useEffect(()=>{if(hold.claim())feedback.current?.focus();},[view,pending]);
 if(!enabled)return null;
 function close(request){
  onRecovery?.(Boolean(request));
  setPending(request?{...dialog,recovery:request}:null);setDialog(null);
 }
 const {pinned}=view;
 const items=pinned&&pages.loaded&&!pages.items.some(item=>item.signup.signupId===pinned.signup.signupId)?[pinned,...pages.items]:pages.items;
 const shown=!view.error&&!view.checking;
 return <section className="ev-panel ev-stack vh-panel" aria-label="Service hours">
  <div className="ev-line">
   <h3>Service hours</h3>
   <button type="button" className="prod-secondary" disabled={Boolean(pending)} onClick={()=>load(view.saved)}>Refresh hours</button>
  </div>
  <p>Only recorded service counts here. A scheduled shift alone adds no time. Totals cover this opportunity.</p>
  {view.checking?<p role="status">Checking the saved record…</p>:null}
  {view.notice&&!pending?<p role="status" className="ev-notice" ref={feedback} tabIndex={-1}>{view.notice}</p>:null}
  {view.error?<p role="alert" className="prod-inline-error" ref={feedback} tabIndex={-1}>{view.error}</p>:null}
  {pending?<div className="fr-note ev-info" ref={feedback} tabIndex={-1} role="alert">
   Save unconfirmed. Resume this request before leaving the opportunity.
   <button type="button" onClick={()=>setDialog(pending)}>Resume save</button>
  </div>:shown?<>
   {pages.loaded&&totals?<dl className="ev-stats">
    <div><dt>Approved time</dt><dd>{hourDuration(totals.approvedMinutes)}</dd></div>
    <div><dt>Pending time</dt><dd>{hourDuration(totals.pendingMinutes)}</dd></div>
   </dl>:null}
   {pages.loaded&&!items.length?<p>No recorded service for this opportunity.</p>:null}
   {items.map(({signup,shift,record})=><HourCard key={signup.signupId} {...{signup,shift,identityId,access,locale}}
    record={record??undefined} open={setDialog}/>)}
   <LoadMore pages={pages} noun="service records" one="service record" explain={message}/>
  </>:null}
  {dialog?<HourDialog {...dialog} {...{detail,identityId,access,locale,client}} onClose={close}
   onSaved={(command,result)=>{onChanged?.();return load({command,result});}} onRefused={(status,cause)=>clear({error:message(status,cause)})}/>:null}
 </section>;
}
