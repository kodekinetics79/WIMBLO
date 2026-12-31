import React,{useEffect,useRef,useState} from 'react';
import FundraisingDialog from './FundraisingDialog.jsx';
import {PeopleSearch} from './EventsDialog.jsx';
import {createVolunteerApi,volunteerCommand,volunteerTime} from './VolunteerApi.js';
import {timeField,utcWall,zoneOf} from './workspaceTime.js';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import {signInAgain,notSent} from '../../shared/signInAgain.js';

const labels={
 create:['New opportunity','Create opportunity'],shift:['Add shift','Save shift'],signup:['Sign up','Confirm signup'],
 close:['Close opportunity','Confirm closure'],cancel:['Cancel signup','Confirm cancellation']
};
function refusal(action,status,terms,cause){
 const volunteer=lower(terms.volunteer.singular);
 if(status===401||status===403||signInAgain(cause))return signInAgain(cause)||`Sign out and sign in again, then check your access to ${terms.volunteer.singular}.`;
 if(status===404)return `The opportunity, shift or ${lower(terms.person.singular)} is unavailable. Reload the current schedule.`;
 if(status===409)return action==='signup'?
  `The ${volunteer} may already have a signup, an overlapping shift or an inactive record. Waitlisted shifts also count. Reload the schedule before trying again.`:
  'The schedule may have changed. Reload and check the current shift, signup and opportunity status.';
 return 'Check the entered details before submitting again.';
}

export function VolunteerDialog(props){
 const {action,client,detail,shift,signup,recovery,onClose,onSaved,onReload}=props;
 const [fields,setFields]=useState(()=>recovery?.fields||{name:'',description:'',location:'',startsAt:'',endsAt:'',capacity:'',person:null,reason:''});
 const [pending,setPending]=useState(recovery||null),[busy,setBusy]=useState(false),[error,setError]=useState(''),[conflict,setConflict]=useState(false);
 const [zone]=useState(()=>zoneOf(recovery?.zone??props.timeZone));
 const flight=useRef(null),feedback=useRef(null);
 useEffect(()=>()=>flight.current?.controller.abort(),[client,action]);
 useEffect(()=>{if(error)feedback.current?.focus();},[error]);
 const {terms}=useWording(),volunteers=lower(terms.volunteer.plural);
 const [heading,button]=labels[action],title=action==='signup'?`${heading} ${lower(terms.volunteer.singular)}`:heading;
 function set(name,value){setFields(old=>({...old,[name]:value}));setError('');}
 const bind=name=>({value:fields[name],onChange:e=>set(name,e.target.value),required:true,name});
 function close(){
  const request=flight.current?.request||pending;
  flight.current?.controller.abort();onClose(request);
 }
 async function submit(e){
  e.preventDefault();
  if(flight.current||conflict)return;
  let request;
  try{
   request=pending||{fields,zone,command:volunteerCommand(props,
    action==='shift'?{...fields,startsAt:utcWall(fields.startsAt,zone),endsAt:utcWall(fields.endsAt,zone)}:fields,terms)};
  }
  catch(err){setError(err.message);return;}
  const controller=new AbortController(),{signal}=controller;
  flight.current={controller,request};setBusy(true);setError('');
  let saved;
  try{
   saved=await createVolunteerApi(client).save(request.command,signal);
  }catch(err){
   if(signal.aborted)return;
   const status=err?.status;
   if(err?.code==='PARTY_MERGED'){setPending(null);setError(err.message);}
   else if([400,401,403,404,409].includes(status)){
    setPending(null);setConflict(status!==400);setError(refusal(action,status,terms,err));
   }else{
    const held=notSent(err,pending);if(!held)setPending(request);setError(held||'Save unconfirmed. Retry this exact request to check the result.');
   }
  }finally{if(!signal.aborted){flight.current=null;setBusy(false);}}
  if(saved&&!signal.aborted)onSaved(request.command,saved);
 }
 const starts=timeField('volunteer-starts-note',fields.startsAt,zone),ends=timeField('volunteer-ends-note',fields.endsAt,zone);
 return <FundraisingDialog title={title} idPrefix="volunteer-dialog" onClose={close}>
  <form className="ev-form" aria-label={title} onSubmit={submit}>
   {detail?<div className="ev-info"><strong>{detail.opportunity.name}</strong>
    {shift?<><span>{shift.name} · {volunteerTime(shift.startsAt,props.locale,zone)} – {volunteerTime(shift.endsAt,props.locale,zone)}</span>
     <small>Shift ID <code>{shift.shiftId}</code></small></>:null}
   </div>:null}
   <fieldset disabled={Boolean(pending||busy||conflict)}>
    {action==='create'?<>
     <label>Opportunity name<input data-autofocus="" maxLength={160} {...bind('name')}/></label>
     <label>Location<input maxLength={200} {...bind('location')}/></label>
     <label>Description<textarea rows={4} maxLength={1000} {...bind('description')}/></label>
    </>:null}
    {action==='shift'?<>
     <label>Shift name<input data-autofocus="" maxLength={120} {...bind('name')}/></label>
     <div className="ev-split">
      <div>
       <label>Starts ({zone})<input type="datetime-local" {...bind('startsAt')} {...starts.input}/></label>
       {starts.note}
      </div>
      <div>
       <label>Ends ({zone})<input type="datetime-local" {...bind('endsAt')} {...ends.input}/></label>
       {ends.note}
      </div>
     </div>
     <label>Capacity<input inputMode="numeric" maxLength={5} {...bind('capacity')}/></label>
     <p>Enter 1 to 10000 places. Additional {volunteers} join the waitlist.</p>
    </>:null}
    {action==='signup'?<>
     <PeopleSearch client={client} person={fields.person} choose={person=>set('person',person)}/>
     <p className="fr-note">{shift.confirmedCount>=shift.capacity?`This shift is full. New ${volunteers} join the waitlist.`:
      `Availability is checked when you save. Earlier eligible ${volunteers} on the waitlist have priority.`}</p>
     <small>Confirmed and waitlisted shifts cannot overlap. Signing up does not send a message or record hours.</small>
    </>:null}
    {action==='cancel'?<>
     <div className="ev-info">
      <strong>{signup.displayName}</strong>
      {signup.recordedName?<div>Recorded under {signup.recordedName}</div>:null}
      <small>Record ID <code>{signup.partyId}</code></small>
      <small>Signup ID <code>{signup.signupId}</code></small>
     </div>
     <p>{detail.opportunity.status==='closed'?'This opportunity is closed. No one will be promoted.':signup.status==='confirmed'?
      `Available places will go to eligible ${volunteers} in waitlist order.`:`This removes the signup. Eligible ${volunteers} may move into vacant places in waitlist order.`}</p>
     <label>Reason<input data-autofocus="" minLength={3} maxLength={500} {...bind('reason')}/></label>
    </>:null}
    {action==='close'?<p>Closing stops new shifts, signups and waitlist promotions. Existing assignments and history stay available. You can still cancel a signup with a reason.</p>:null}
   </fieldset>
   {busy?<p role="status">Saving…</p>:null}
   {error?<p role="alert" className="prod-inline-error" ref={feedback} tabIndex={-1}>{error}</p>:null}
   <div className="fr-actions">
    {conflict?<button type="button" onClick={onReload}>Reload schedule</button>:
     <button type="submit" className={['cancel','close'].includes(action)?'prod-danger':''}
      disabled={busy||action==='signup'&&!fields.person}>{pending?'Retry save':button}</button>}
    <button type="button" className="prod-secondary" onClick={close}>{pending||busy?'Keep for retry':'Go back'}</button>
   </div>
  </form>
 </FundraisingDialog>;
}
