import React,{useEffect,useRef,useState} from 'react';
import {money,REASONS,STOPPED,textingProblem} from './textingWords.js';
import {dayOf} from './workspaceTime.js';

// A text to a saved Marketing audience: check who would get it and what it costs, then send in batches.
const summary=counts=>[['Sent',counts.sent],['Delivered',counts.delivered],['Not delivered',counts.undelivered],['Refused',counts.failed],
 ['Unconfirmed',counts.unconfirmed],['Skipped',counts.skipped],['Waiting',counts.queued+counts.notSent]].filter(([,n])=>n).map(([label,n])=>`${label} ${n}`).join(', ');

export default function TextingCampaigns({client,timeZone,canWrite}){
 const [audiences,setAudiences]=useState([]),[list,setList]=useState(null),[attempt,setAttempt]=useState(0),[busy,setBusy]=useState(false),[problem,setProblem]=useState(''),[said,setSaid]=useState('');
 const [draft,setDraft]=useState({name:'',audience:'',body:''}),[preview,setPreview]=useState(null);
 const request=useRef(null),live=useRef(true);
 useEffect(()=>{live.current=true;return()=>{live.current=false;};},[]);
 useEffect(()=>{
  client.request('/marketing/audiences?page=1').then(data=>{if(live.current)setAudiences(data.audiences??[]);},error=>{if(live.current)setProblem(textingProblem(error));});
 },[client]);
 useEffect(()=>{
  client.request('/texting/campaigns').then(data=>{if(live.current)setList(data.campaigns??[]);},error=>{if(live.current)setProblem(textingProblem(error));});
 },[client,attempt]);
 const change=patch=>{setPreview(null);setSaid('');setDraft(current=>({...current,...patch}));};
 const audience=audiences.find(item=>item.audienceId===draft.audience);
 const command=()=>({audienceId:audience.audienceId,version:audience.version,body:draft.body.trim()});
 async function attemptTo(work){
  if(busy)return;
  setBusy(true);setProblem('');setSaid('');
  try{await work();}catch(error){if(live.current)setProblem(textingProblem(error));}
  finally{if(live.current){setBusy(false);setAttempt(value=>value+1);}}
 }
 // Goes on until everything has been tried, or quiet hours, the limit or the provider stop it.
 async function run(campaignId){
  let view;
  do{
   view=await client.request(`/texting/campaigns/${campaignId}/continue`,{method:'POST',body:{}});
   if(!live.current)return;
   setSaid(`${view.name}: ${summary(view.counts)}`);
  }while(!view.done&&!view.stopped);
  setSaid(view.stopped?STOPPED[view.stopped]:`Finished. ${summary(view.counts)}`);
 }
 const check=event=>{event.preventDefault();attemptTo(async()=>setPreview(await client.request('/texting/campaigns/preview',{method:'POST',body:command()})));};
 const start=()=>attemptTo(async()=>{
  const key=JSON.stringify([draft,preview.willReceive]);
  if(request.current?.key!==key)request.current={key,requestId:crypto.randomUUID()};
  const campaign=await client.request('/texting/campaigns',{method:'POST',body:{requestId:request.current.requestId,name:draft.name.trim(),...command(),expectedCount:preview.willReceive}});
  request.current=null;setPreview(null);setDraft({name:'',audience:'',body:''});
  await run(campaign.campaignId);
 });
 return <section aria-labelledby="texting-campaigns-title" className="texting">
  <h2 id="texting-campaigns-title">Text campaigns</h2>
  {problem?<p role="alert" className="prod-inline-error">{problem}</p>:null}
  {canWrite?<form onSubmit={check}>
   <label>Name<input value={draft.name} maxLength={100} required onChange={event=>change({name:event.target.value})}/></label>
   <label>Audience<select value={draft.audience} required onChange={event=>change({audience:event.target.value})}><option value="">Choose a saved audience</option>{audiences.map(item=><option key={item.audienceId} value={item.audienceId}>{item.name}</option>)}</select></label>
   {!audiences.length?<p className="texting-note">Save an audience in Marketing first.</p>:null}
   <label>Message<textarea value={draft.body} maxLength={1600} required onChange={event=>change({body:event.target.value})}/></label>
   <p className="texting-note">"Reply STOP to opt out." is added if your message does not say it.</p>
   <div className="texting-row"><button type="submit" className="prod-secondary" disabled={busy||!audience||!draft.name.trim()||!draft.body.trim()}>Check who gets it</button></div>
  </form>:<p className="texting-note">Only an owner or administrator can send a text campaign.</p>}
  {preview?<div>
   <p><strong>{preview.willReceive} of {preview.matched} will receive it.</strong> {preview.willReceive?`${preview.estimate.segments} text ${preview.estimate.segments===1?'part':'parts'} each, ${preview.estimate.totalSegments} in all, about ${money(preview.estimate.costMicros)}.`:''}</p>
   {preview.reasons.length?<ul>{preview.reasons.map(item=><li key={item.reason}>{REASONS[item.reason]??item.reason}: {item.count}</li>)}</ul>:null}
   {preview.quiet?<p className="texting-note">{preview.quiet}</p>:null}
   {preview.willReceive>preview.remainingToday?<p className="texting-note">Only {preview.remainingToday} can go today. The rest wait until you continue.</p>:null}
   {!preview.enabled?<p className="texting-note">Turn texting on in Workspace settings first.</p>:<div className="texting-row"><button type="button" disabled={busy||!preview.willReceive} onClick={start}>Send to {preview.willReceive} {preview.willReceive===1?'person':'people'}</button></div>}
  </div>:null}
  <p role="status">{said}</p>
  <h3>Sent campaigns</h3>
  {list===null?<p>Loading…</p>:list.length?<ul>{list.map(campaign=><li key={campaign.campaignId}>
   <strong>{campaign.name}</strong><p>{campaign.body}</p><p className="texting-note">{dayOf(campaign.at,timeZone)}. {summary(campaign.counts)}</p>
   {canWrite&&!campaign.done?<button type="button" className="prod-secondary" disabled={busy} onClick={()=>attemptTo(()=>run(campaign.campaignId))}>Continue sending</button>:null}
  </li>)}</ul>:<p className="texting-note">None yet.</p>}
 </section>;
}
