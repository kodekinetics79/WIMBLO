import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import FundraisingDialog from './FundraisingDialog.jsx';
import {volunteerTime} from './VolunteerApi.js';
import {LoadMore,usePages} from './VolunteerPages.jsx';
import {createReminderApi,preferenceCommand,ruleCommand,verifyReminder} from './VolunteerReminderApi.js';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import {signInAgain,notSent} from '../../shared/signInAgain.js';

function interval(minutes){
 return minutes+(minutes===1?' minute':' minutes')+' before start';
}

export function ReminderDialog(props){
 const {terms}=useWording();
 const {client,opportunity,shift,rule,disable,preference,recovery,pendingWrite,timeZone,onSaved,onClose,onRefused}=props;
 const [value,setValue]=useState(()=>recovery?.value??String(rule?.leadMinutes??''));
 const [pending,setPending]=useState(recovery||null),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const flight=useRef(null),feedback=useRef(null);
 useEffect(()=>()=>flight.current?.controller.abort(),[client,opportunity.opportunityId]);
 useEffect(()=>{if(error)feedback.current?.focus();},[error]);
 const [title,button]=preference?
  preference.enabled?['Turn off reminders','Confirm withdrawal']:['Turn on reminders','Confirm opt-in']:
  disable?['Disable reminder','Confirm disable']:[rule.enabled?'Edit reminder':'Set reminder','Save reminder'];
 function close(){
  const request=flight.current?.request||pending;
  flight.current?.controller.abort();onClose(request);
 }
 async function submit(e){
  e.preventDefault();if(flight.current)return;
  let request;
  try{
   request=pending||{value,preference,command:preference?preferenceCommand(opportunity,preference):ruleCommand(props,value)};
  }catch(err){setError(err.message);return;}
  const controller=new AbortController(),{signal}=controller;
  flight.current={controller,request};
  if(pendingWrite)pendingWrite.current=flight.current;
  setBusy(true);setError('');
  let result;
  try{
   result=await createReminderApi(client).save(request.command,signal);
  }catch(err){
   if(signal.aborted)return;
   if([401,403,404,409].includes(err?.status)||err?.status===400&&(preference||disable)){onRefused(err.status,err);return;}
   if(err?.status===400){setPending(null);setError('Check the advance notice interval before saving again.');}
   else{
    const held=notSent(err,pending);if(!held)setPending(request);else if(!pending&&pendingWrite)pendingWrite.current=null;
    setError(held||'Save unconfirmed. Retry this exact request to verify your change.');
   }
  }finally{if(!signal.aborted){flight.current=null;setBusy(false);}}
  if(!signal.aborted&&result)onSaved(request.command,result);
 }
 return <FundraisingDialog title={title} idPrefix="vol-reminder" onClose={close}>
  <form className="ev-form" aria-label={title} onSubmit={submit}>
   <strong>{opportunity.name}</strong>
   {preference?<p>{preference.enabled?
    'Stop showing in-app reminders for this opportunity. Your signups will stay the same.':
    'Show private reminders here for my confirmed shifts when the coordinator’s reminder interval begins. I can turn them off at any time. No email, text or browser notification will be sent.'}</p>:<>
    <div className="ev-info">
     <strong>{shift.name}</strong><span>Starts {volunteerTime(shift.startsAt,undefined,timeZone)}</span>
     <small>Shift ID <code>{shift.shiftId}</code></small>
    </div>
    {disable?<p>Stop showing this reminder for the shift. {terms.volunteer.plural} keep their own settings.</p>:<>
     <label>Minutes before start<input data-autofocus="" name="leadMinutes" inputMode="numeric" maxLength={5}
      required disabled={Boolean(busy||pending)} value={value} onChange={e=>{setValue(e.target.value);setError('');}}/></label>
     <p>Choose 1 to 10080 minutes (7 days). The reminder appears in the app for confirmed {lower(terms.volunteer.plural)} who opted in.</p>
    </>}
   </>}
   {busy?<p role="status">Saving…</p>:null}
   {error?<p role="alert" className="prod-inline-error" ref={feedback} tabIndex={-1}>{error}</p>:null}
   <div className="fr-actions">
    <button type="submit" disabled={busy}>{pending?'Retry save':button}</button>
    <button type="button" className="prod-secondary" onClick={close}>{busy||pending?'Keep for retry':'Go back'}</button>
   </div>
  </form>
 </FundraisingDialog>;
}

function explanation(status,terms,cause){
 if(status===401||status===403||signInAgain(cause))return signInAgain(cause)||`Sign out and sign in again, then check your access to ${terms.volunteer.singular}.`;
 if(status===409||status===404)return 'The shift may have started or the schedule changed. Refresh the opportunity to verify the current rules.';
 return 'Could not verify the shift reminders. Refresh the opportunity for the latest schedule.';
}

export function VolunteerReminders({access,client,opportunity,timeZone,onRecovery}){
 const {terms}=useWording();
 const [view,setView]=useState({}),[dialog,setDialog]=useState(null),[pending,setPending]=useState(null);
 const [now,setNow]=useState(()=>Date.now());
 const flight=useRef(null),feedback=useRef(null);
 const hold=useLoadFocus();
 const enabled=access.write&&!client?.synthetic&&opportunity.shiftCount>0;
 const pages=usePages((cursor,signal)=>createReminderApi(client).list(opportunity,{cursor},signal),row=>row.shiftId);
 function clear(next){
  setDialog(null);setPending(null);onRecovery?.(false);setView(next);
 }
 // A saved change is checked against its own rule before the list is shown.
 async function load(saved=null){
  flight.current?.abort();pages.stop();hold.start(!saved||saved===view.saved);
  const controller=new AbortController(),{signal}=controller;
  flight.current=controller;clear({saved,checking:Boolean(saved)});
  try{
   if(saved){
    const {items}=await createReminderApi(client).list(opportunity,{shiftId:saved.command.shiftId},signal);
    if(signal.aborted)return;
    const notice=verifyReminder(items,saved.command,saved.result);
    hold.settle();setView({notice,pinned:items[0]});
   }
   await pages.reload();
  }catch(err){
   if(signal.aborted)return;
   hold.settle();setView({saved,error:(saved?'Change accepted. ':'')+explanation(err?.status,terms,err)});
  }
 }
 useEffect(()=>{
  if(enabled)load();
  return ()=>{flight.current?.abort();pages.stop();};
 },[client,opportunity.opportunityId,enabled]);
 const {pinned}=view;
 const rows=pinned&&pages.loaded&&!pages.items.some(row=>row.shiftId===pinned.shiftId)?[pinned,...pages.items]:pages.items;
 useEffect(()=>{
  if(!enabled||opportunity.status!=='open'||typeof window==='undefined')return;
  const starts=rows.map(s=>Date.parse(s.startsAt)).filter(value=>value>now);
  if(!starts.length)return;
  const timer=setTimeout(()=>setNow(Date.now()),Math.min(2147483647,Math.max(1,Math.min(...starts)-Date.now())));
  return ()=>clearTimeout(timer);
 },[enabled,pages.items,view.pinned,pages.loaded,now,opportunity.status]);
 useEffect(()=>{if(hold.claim())feedback.current?.focus();},[view,pending]);
 if(!enabled)return null;
 function close(request){
  onRecovery?.(Boolean(request));setPending(request?{...dialog,recovery:request}:null);setDialog(null);
 }
 const shown=!view.error&&!view.checking;
 return <section className="ev-panel ev-stack" aria-label="Shift reminders">
  <div className="ev-line">
   <h3>Shift reminders</h3>
   <button type="button" className="prod-secondary" disabled={Boolean(pending)} onClick={()=>load(view.saved)}>Refresh reminders</button>
  </div>
  <p>Set advance notice for each upcoming shift. {terms.volunteer.plural} choose whether to see reminders in the app. This does not send messages.</p>
  {view.checking?<p role="status">Checking the saved rule…</p>:null}
  {view.error?<p role="alert" className="prod-inline-error" ref={feedback} tabIndex={-1}>{view.error}</p>:null}
  {view.notice&&!pending?<p role="status" className="ev-notice" ref={feedback} tabIndex={-1}>{view.notice}</p>:null}
  {pending?<div role="alert" ref={feedback} tabIndex={-1} className="fr-note ev-info">
   Save unconfirmed. Resume this request before leaving the opportunity.
   <button type="button" onClick={()=>setDialog(pending)}>Resume save</button>
  </div>:shown?<><ul className="ev-list">
   {rows.map(rule=>{
    const shift=rule,editable=opportunity.status==='open'&&Date.parse(shift.startsAt)>now;
    const key='v-rule-'+shift.shiftId;
    return <li className="ev-line" key={key}>
     <div className="ev-info" id={key}>
      <strong>{shift.name}</strong><time dateTime={shift.startsAt}>{volunteerTime(shift.startsAt,undefined,timeZone)}</time>
      <small>Shift ID <code>{shift.shiftId}</code></small>
      <span>{rule.enabled?interval(rule.leadMinutes):'Off'}</span>
      {!editable?<small>{opportunity.status==='closed'?'Opportunity closed':'Shift started'} · Historical setting</small>:null}
     </div>
     {editable?<div className="ev-actions">
      <button type="button" aria-describedby={key} onClick={()=>setDialog({shift,rule})}>{rule.enabled?'Edit reminder':'Set reminder'}</button>
      {rule.enabled?<button type="button" className="prod-secondary" aria-describedby={key}
       onClick={()=>setDialog({shift,rule,disable:true})}>Disable reminder</button>:null}
     </div>:null}
    </li>;
   })}
  </ul>
  <LoadMore pages={pages} noun="reminders" one="reminder" explain={(status,cause)=>explanation(status,terms,cause)}/>
  </>:null}
  {dialog?<ReminderDialog {...dialog} {...{client,access,opportunity,timeZone}} onClose={close} onSaved={(command,result)=>load({command,result})}
   onRefused={(status,cause)=>clear({error:explanation(status,terms,cause)})}/>:null}
 </section>;
}
