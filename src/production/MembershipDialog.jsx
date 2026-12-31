import React,{useEffect,useRef,useState} from 'react';
import FundraisingDialog from './FundraisingDialog.jsx';
import {createMembershipApi,memberCommand,nextDay,actionTitles,renewable} from './MembershipApi.js';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import {notSent} from '../../shared/signInAgain.js';

const confirm={create:'Save plan',edit:'Save plan',retire:'Confirm retirement',reopen:'Confirm reopening',
 enroll:'Confirm enrollment',renew:'Confirm renewal',cancel:'Confirm cancellation'};
export function MemberPicker({client,party,onChange,onRefused,disabled}){
 const {terms}=useWording();
 const one=lower(terms.member.singular),many=lower(terms.member.plural);
 const [query,setQuery]=useState(''),[offset,setOffset]=useState(0),[view,setView]=useState(null);
 const input=useRef(null);
 const search=query.trim();
 useEffect(()=>{
  if(!search||party||disabled)return;
  const controller=new AbortController(),{signal}=controller;
  const timer=setTimeout(async()=>{
   try{
    const data=await createMembershipApi(client).search(search,offset,signal);
    if(!signal.aborted)setView(data);
   }catch(err){
    if(signal.aborted)return;
    if([401,403].includes(err?.status))onRefused(err.status,'',err);
    else setView({error:true});
   }
  },220);
  return ()=>{clearTimeout(timer);controller.abort();};
 },[client,search,offset,party,disabled]);
 function reset(next=''){setQuery(next);setOffset(0);setView(null);}
 function page(value){setView(null);setOffset(value);input.current?.focus();}
 if(party)return <div className="mb-identity">
  <strong>{party.displayName}</strong><small>CRM record ID <code>{party.partyId}</code></small>
  <div><button type="button" className="prod-secondary" disabled={disabled} onClick={()=>{reset();onChange(null);}}>{`Change ${one}`}</button></div>
 </div>;
 return <div className="mb-identity">
  <label>{terms.member.singular==='Member'?'Find a member':'Find '+many}<input ref={input} type="search" maxLength={100} autoComplete="off" disabled={disabled} value={query}
   placeholder={`${terms.person.singular} or ${lower(terms.organization.singular)}`} onChange={e=>{if(e.target.value.trim()!==search)reset(e.target.value);else setQuery(e.target.value);}}/></label>
  <small role="status">{!search?'Enter at least one character of a CRM name.':!view?'Searching…':view.error?'Search unavailable. Edit your search to try again.':
   view.rows.length?'Choose the matching record by name and ID.':'No active records on this page.'}</small>
  {view?.rows?.length?<ul className="mb-list mb-options" aria-label={`Matching ${many}`}>
   {view.rows.map(match=><li key={match.partyId}>
    <button type="button" disabled={disabled} className="prod-secondary" onClick={()=>{reset();onChange(match);}}>
     <strong>{match.displayName}</strong><small>{terms[match.partyType]?lower(terms[match.partyType].singular):match.partyType} · <code>{match.partyId}</code></small>
    </button>
   </li>)}
  </ul>:null}
  {offset||view?.next?<div className="fr-actions">
   {offset?<button type="button" className="prod-secondary" disabled={disabled} onClick={()=>page(offset-8)}>Previous matches</button>:null}
   {view?.next?<button type="button" className="prod-secondary" disabled={disabled} onClick={()=>page(offset+8)}>Next matches</button>:null}
  </div>:null}
 </div>;
}

export function MembershipDialog({client,access,action,row,recovery,onClose,onRefused,onSaved}){
 const {terms}=useWording();
 const enroll=action==='enroll',renew=action==='renew',term=enroll||renew||action==='cancel';
 const [fields,setFields]=useState({name:row?.name||'',description:row?.description||'',graceDays:String(row?.graceDays??0),reason:'',startsOn:'',endsOn:'',party:null,plan:null});
 const [pending,setPending]=useState(recovery),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const [options,setOptions]=useState({loading:enroll||renew});
 const flight=useRef(null),read=useRef(null),feedback=useRef(null);
 const blocked=Boolean(busy||pending);
 async function load(page=1){
  read.current?.abort();setError('');setOptions({loading:true});setFields(old=>({...old,plan:null}));
  const controller=new AbortController(),{signal}=controller;
  read.current=controller;
  try{
   const api=createMembershipApi(client);
   if(renew){
    const plan=await api.currentPlan(row,signal);if(signal.aborted)return;
    if(!renewable(row,row.asOf,plan)){onRefused(409);return;}
    setFields(old=>({...old,plan}));setOptions({});
   }else{
    const data=await api.plans(page,signal);
    if(!signal.aborted)setOptions({...data,plans:data.plans.filter(p=>p.active)});
   }
  }catch(err){
   if(signal.aborted)return;
   if([401,403,404].includes(err?.status)){onRefused(err.status,'',err);return;}
   setOptions({failed:true,page});setError('The current plans could not be verified.');
  }
 }
 useEffect(()=>{
  if(!recovery&&(renew||enroll))load();
  return ()=>{flight.current?.controller.abort();read.current?.abort();};
 },[client]);
 useEffect(()=>{if(error)feedback.current?.focus();},[error]);
 function update(name,value){setFields(old=>({...old,[name]:value}));setError('');}
 function bind(name){return {name,required:true,disabled:blocked,value:fields[name],onChange:e=>update(name,e.target.value)};}
 function close(){
  const command=flight.current?.command||pending;
  flight.current?.controller.abort();read.current?.abort();onClose(command);
 }
 async function submit(e){
  e.preventDefault();if(flight.current)return;
  let command;
  try{command=pending||memberCommand(access,action,row,fields,terms);}
  catch(err){setError(err.message);return;}
  const controller=new AbortController(),{signal}=controller;
  flight.current={command,controller};setBusy(true);setError('');
  let result;
  try{
   result=await createMembershipApi(client).save(command,signal);
  }catch(err){
   if(signal.aborted)return;
   // Refused for a merged record: the sentence says what to do, and the form keeps what was typed.
   if(err?.code==='PARTY_MERGED'){setPending(null);setError(err.message);}
   else if([401,403,404,409].includes(err?.status)){onRefused(err.status,'',err);return;}
   else if(err?.status===400&&!pending)setError('Check the fields and dates before saving again.');
   else if(err?.status===400){onRefused(400);return;}
   else{const held=notSent(err,pending);if(!held)setPending(command);setError(held||'Save unconfirmed. Retry this exact request to verify the result.');}
  }finally{if(!signal.aborted){flight.current=null;setBusy(false);}}
  if(result&&!signal.aborted)onSaved({command,result});
 }
 const member=pending?.party||fields.party;
 const plan=pending?.plan||fields.plan;
 const values=pending?.body||fields;
 const destructive=action==='retire'||action==='cancel';
 return <FundraisingDialog title={actionTitles(terms)[action]} idPrefix="mb-change" onClose={close}>
  <form aria-label={actionTitles(terms)[action]} className="mb-form" onSubmit={submit}>
   {row?<div className="mb-identity">
    <strong>{row.partyName||row.name}</strong>
    {row.recordedName?<div>Recorded under {row.recordedName}</div>:null}
    {row.partyId?<><small>CRM record ID <code>{row.partyId}</code></small>
     <span>{row.planName} · {row.startsOn} through {row.endsOn} inclusive</span></>:null}
    <small>{row.enrollmentId?'Enrollment':'Plan'} ID <code>{row.enrollmentId||row.planId}</code> · Version {row.version}</small>
   </div>:null}
   {pending?<div className="mb-identity">
    {member?<><strong>{member.displayName}</strong><small>CRM record ID <code>{member.partyId}</code></small></>:null}
    {plan?<span>{plan.name} · Plan version {plan.version} · <code>{plan.planId}</code></span>:null}
    {values.name?<><strong>{values.name}</strong><p>{values.description}</p><span>Grace period: {values.graceDays} days</span></>:null}
    {values.endsOn?<span>{values.startsOn||nextDay(row.endsOn)} through {values.endsOn} inclusive</span>:null}
    {values.reason?<p>{values.reason}</p>:null}
   </div>:<>
    {action==='create'||action==='edit'?<>
     <label>Plan name<input data-autofocus="" maxLength={120} {...bind('name')}/></label>
     <label>Description<input maxLength={500} {...bind('description')} required={false}/></label>
     <label>Grace period (days)<input type="number" inputMode="numeric" min="0" max="90" step="1" aria-describedby="mb-grace-help" {...bind('graceDays')}/></label>
     <small id="mb-grace-help">Days of continued access after a term ends, 0 to 90. A change applies to terms recorded from now on.</small>
     <small>Choose dates for each {lower(terms.member.singular)} when enrolling. No fee or automatic renewal is set here.</small>
    </>:null}
    {action==='retire'?<p>Retiring this plan blocks new enrollments and renewals. Existing terms keep their original dates and access.</p>:null}
    {action==='reopen'?<p>Reopening makes this plan available for new enrollments and renewals. Existing terms stay unchanged.</p>:null}
    {options.loading?<p role="status">Checking current plans…</p>:null}
    {options.failed?<button type="button" onClick={()=>load(options.page)}>Reload plans</button>:null}
    {enroll?<>
     <label>Plan<select data-autofocus="" name="planId" required aria-label="Plan" disabled={blocked||!options.plans} value={plan?.planId||''}
      onChange={e=>update('plan',options.plans.find(p=>p.planId===e.target.value))}>
      <option value="">Choose a plan</option>
      {options.plans?.map(p=><option value={p.planId} key={p.planId}>{p.name} · v{p.version}</option>)}
     </select></label>
     {options.plans?<small>Page {options.page} · {options.plans.length?'Active plans only.':'No active plans on this page.'}</small>:null}
     {options.page>1||options.hasMore?<div className="fr-actions">
      {options.page>1?<button type="button" disabled={busy} className="prod-secondary" onClick={()=>load(options.page-1)}>Previous plans</button>:null}
      {options.hasMore?<button type="button" disabled={busy} className="prod-secondary" onClick={()=>load(options.page+1)}>Next plans</button>:null}
     </div>:null}
     {plan?<small>{plan.description} · Plan ID <code>{plan.planId}</code></small>:null}
     <MemberPicker client={client} party={member} onChange={value=>update('party',value)} disabled={blocked} onRefused={onRefused}/>
     <label>Start date<input type="date" min="0001-01-01" max="9999-12-31" {...bind('startsOn')}/></label>
    </>:null}
    {renew?<div className="mb-identity">
     {plan?<><strong>{plan.name} · Current plan version {plan.version}</strong><span>{plan.description}</span></>:null}
     <p>The new term starts {nextDay(row.endsOn)}, the day after the last covered day.</p>
    </div>:null}
    {enroll||renew?<>
     <label>{enroll?'End date':'New end date'}<input type="date" min={renew?nextDay(row.endsOn):fields.startsOn||'0001-01-01'}
      max="9999-12-31" {...bind('endsOn')}/></label>
     <small>Start and end dates are inclusive. Program access follows UTC calendar days.</small>
    </>:null}
    {action==='cancel'?<p>Cancel immediately. Program access ends today in UTC. The term and reason stay in history.</p>:null}
    {term?<><label>Reason<input minLength={3} maxLength={500} {...bind('reason')}/></label>
     <small>Use 3 to 500 characters. This entry stays in the term history.</small></>:null}
   </>}
   {busy?<p role="status">Saving…</p>:null}
   {error?<div role="alert" className="prod-inline-error" tabIndex={-1} ref={feedback}>{error}</div>:null}
   <div className="fr-actions">
    <button type="submit" className={destructive?'prod-danger':''} disabled={busy||(!pending&&(options.loading||options.failed))}>{pending?'Retry save':confirm[action]}</button>
    <button type="button" className="prod-secondary" onClick={close}>{pending||busy?'Keep for retry':'Go back'}</button>
   </div>
  </form>
 </FundraisingDialog>;
}
