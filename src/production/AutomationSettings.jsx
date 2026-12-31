import React,{useEffect,useState} from 'react';
import {signInAgain} from '../../shared/signInAgain.js';

// Owners and administrators switch the three fixed rules on or off and say who gets each task.
const RULES={
 gift_thank_you:{title:'Thank-you task after a gift',help:'For each gift recorded from now on. Imported gifts and gifts already acknowledged are left out.',
  field:{name:'minimumCents',label:'Minimum gift amount',scale:100,min:0,step:'0.01'}},
 payment_failed:{title:'Task when a monthly payment fails',help:'When an online monthly gift starts failing. The donor is found from their gifts or checkout email.'},
 membership_lapsing:{title:'Task for a membership about to lapse',help:'One task for each membership period that is close to its end date.',
  field:{name:'daysBefore',label:'Days before the end date',scale:1,min:1,max:120,step:'1'}}
};
const PROBLEMS={setter_inactive:'the person who saved it is no longer an administrator. Save it again.',
 assignee_inactive:'the person who gets the tasks can no longer receive them. Choose someone else.',
 module_off:'a module it needs is not available.'};
const refusal=error=>signInAgain(error)||(error?.code==='CONFLICT_REFUSED'?error.message
 :error?.status===409?'The rule changed or that person cannot receive tasks. Reload and try again.'
 :error?.status===403?'You do not have access to automation.':'Automation could not be reached. Try again.');
const draftOf=rule=>{
 const field=RULES[rule.rule].field;
 return {enabled:rule.enabled,assigneeIdentityId:rule.assigneeIdentityId??'',amount:field?String(rule[field.name]/field.scale):''};
};

export default function AutomationSettings({client,canWrite}){
 const [data,setData]=useState(null),[drafts,setDrafts]=useState({}),[problem,setProblem]=useState(''),[busy,setBusy]=useState(''),[attempt,setAttempt]=useState(0),[saved,setSaved]=useState('');
 const load=next=>{setData(next);setDrafts(Object.fromEntries(next.rules.map(rule=>[rule.rule,draftOf(rule)])));setProblem('');};
 useEffect(()=>{
  let live=true;
  client.request('/automation').then(next=>{if(live)load(next);},error=>{if(live)setProblem(refusal(error));});
  return ()=>{live=false;};
 },[client,attempt]);
 async function save(event,rule){
  event.preventDefault();
  if(busy)return;
  const draft=drafts[rule.rule],field=RULES[rule.rule].field;
  setBusy(rule.rule);setProblem('');setSaved('');
  try{
   await client.request(`/automation/${rule.rule}`,{method:'PUT',body:{enabled:draft.enabled,assigneeIdentityId:draft.assigneeIdentityId,expectedVersion:rule.version,
    ...field?{[field.name]:Math.round(Number(draft.amount)*field.scale)}:{}}});
   load(await client.request('/automation'));setSaved(rule.rule);
  }catch(error){setProblem(refusal(error));}
  finally{setBusy('');}
 }
 const change=(rule,patch)=>{setSaved('');setDrafts(current=>({...current,[rule]:{...current[rule],...patch}}));};
 return <section className="workspace-settings" aria-labelledby="automation-title">
  <h2 id="automation-title">Automation</h2>
  <p>Each rule creates a follow-up task for a person to do. Nothing is sent and no money is changed. Tasks are created while your team is using Wimblo.</p>
  {problem?<p role="alert" className="prod-inline-error">{problem}</p>:null}
  {data?data.rules.map(rule=>{
   const {title,help,field}=RULES[rule.rule],draft=drafts[rule.rule]??draftOf(rule),id=`automation-${rule.rule}`;
   return <form key={rule.rule} onSubmit={event=>save(event,rule)} aria-labelledby={`${id}-title`}>
    <h3 id={`${id}-title`}>{title}</h3>
    <p>{help}</p>
    {rule.problem?<p className="fr-note">Paused: {PROBLEMS[rule.problem]}</p>:null}
    {rule.rule==='payment_failed'&&data.unmatchedPayments?<p className="fr-note">{data.unmatchedPayments} failing monthly gift(s) could not be matched to one person, so they have no task.</p>:null}
    <label><input type="checkbox" checked={draft.enabled} disabled={!canWrite} onChange={event=>change(rule.rule,{enabled:event.target.checked})}/> On</label>
    <label>Give the task to
     <select value={draft.assigneeIdentityId} required disabled={!canWrite} onChange={event=>change(rule.rule,{assigneeIdentityId:event.target.value})}>
      <option value="">Choose a person</option>
      {data.members.map(member=><option key={member.identityId} value={member.identityId}>{member.displayName}</option>)}
     </select>
    </label>
    {field?<label>{field.label}<input type="number" inputMode="decimal" required min={field.min} max={field.max} step={field.step} value={draft.amount} disabled={!canWrite} onChange={event=>change(rule.rule,{amount:event.target.value})}/></label>:null}
    {canWrite?<button type="submit" disabled={Boolean(busy)}>Save</button>:null}
    <p role="status">{saved===rule.rule?'Saved.':''}</p>
   </form>;
  }):problem?<button type="button" onClick={()=>{setProblem('');setAttempt(attempt+1);}}>Try again</button>:<p role="status">Loading…</p>}
 </section>;
}
