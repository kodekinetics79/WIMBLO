import React,{useEffect,useState} from 'react';
import {AI_NOTICE,NOTICE_VERSION} from '../../shared/aiNotice.js';
import {signInAgain} from '../../shared/signInAgain.js';
import {useAiRequest} from './useAi.js';
import './AiHelp.css';

const FEATURES={thank_you:'Thank-you notes',email:'Email drafts',summary:'Summaries',next_steps:'Next steps',find:'Plain-word searches',help:'How-to questions'};

export default function AiHelpWorkspace({client}){
 const [status,setStatus]=useState(null),[failure,setFailure]=useState(''),[reload,setReload]=useState(0);
 useEffect(()=>{
  let current=true;
  setFailure('');
  Promise.resolve(client.request('/ai/status')).then(result=>{if(current)setStatus(result);}).catch(error=>{if(current)setFailure(error.message||'AI help could not be loaded.');});
  return()=>{current=false;};
 },[client,reload]);
 return <section className="ai-help ai-workspace" aria-labelledby="ai-title">
  <header className="prod-page-head"><div><h1 id="ai-title">AI help</h1><p>Drafts, summaries and answers about Wimblo. A person always checks and sends.</p></div></header>
  {failure?<><p role="alert" className="prod-inline-error">{failure}</p><button type="button" onClick={()=>setReload(value=>value+1)}>Try again</button></>:
  !status?<p role="status">Loading…</p>:<>
   {!status.available?<p role="status">AI help is not set up on this service yet. Ask whoever runs your Wimblo to set it up.</p>:
    !status.enabled?<p role="status">AI help is off.{status.canManage?' You can turn it on below.':' The workspace owner can turn it on.'}</p>:
    <><p role="status">AI help is on. {status.used} of {Math.min(status.monthlyLimit,status.ceiling)} requests used this month.</p><HelpQuestion client={client}/></>}
   {status.canManage&&status.available?<Settings key={status.version} client={client} status={status} onSaved={()=>setReload(value=>value+1)}/>:null}
   {status.canSeeUsage?<Usage key={'usage-'+reload} client={client}/>:null}
  </>}
 </section>;
}

function HelpQuestion({client}){
 const [{busy,result,error},ask]=useAiRequest(client);
 const [question,setQuestion]=useState('');
 return <section aria-labelledby="ai-question-title">
  <h2 id="ai-question-title">Ask how to use Wimblo</h2>
  <form className="ai-actions" onSubmit={event=>{event.preventDefault();if(question.trim())ask('/ai/help',{question});}}>
   <label>Your question<input value={question} maxLength={500} onChange={event=>setQuestion(event.target.value)}/></label>
   <button type="submit" disabled={busy||!question.trim()}>Ask</button>
  </form>
  <p className="ai-hint">What you type here is sent to Anthropic, the company that runs Claude.</p>
  {busy?<p role="status">Thinking…</p>:null}
  {error?<p role="alert" className="prod-inline-error">{error}</p>:null}
  {result?<p className="ai-answer">{result.text}</p>:null}
 </section>;
}

function Settings({client,status,onSaved}){
 const [limit,setLimit]=useState(String(status.monthlyLimit)),[accepted,setAccepted]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('');
 // An owner who accepted an earlier notice has not accepted this one.
 const reaccept=status.enabled&&status.noticeVersion!==NOTICE_VERSION;
 async function save(enabled){
  setBusy(true);setError('');
  try{
   await client.request('/ai/settings',{method:'PUT',body:{enabled,...(enabled?{monthlyLimit:Number(limit),noticeVersion:NOTICE_VERSION}:{}),expectedVersion:status.version}});
   onSaved();
  }catch(cause){
   setError(signInAgain(cause)||cause.message||'The settings could not be saved.');
   setBusy(false);
  }
 }
 const valid=Number.isSafeInteger(Number(limit))&&Number(limit)>=1&&Number(limit)<=status.ceiling;
 return <form aria-label="AI help settings" onSubmit={event=>{event.preventDefault();if(accepted||(status.enabled&&!reaccept))save(true);}}>
  <h2>Settings</h2>
  <h3>What is sent</h3>
  <ul>{AI_NOTICE.map(line=><li key={line}>{line}</li>)}</ul>
  <label>Requests allowed each month (1 to {status.ceiling})<input type="number" min={1} max={status.ceiling} value={limit} onChange={event=>setLimit(event.target.value)}/></label>
  {reaccept?<p role="status">What is sent has changed since AI help was turned on. Read it and tick the box before saving.</p>:null}
  {!status.enabled||reaccept?<label className="ai-check"><input type="checkbox" checked={accepted} onChange={event=>setAccepted(event.target.checked)}/> I have read what is sent and I want AI help on for this workspace.</label>:null}
  {status.enabled?<div className="ai-actions">
    <button type="submit" disabled={busy||!valid||(reaccept&&!accepted)}>Save limit</button>
    <button type="button" className="prod-secondary" disabled={busy} onClick={()=>save(false)}>Turn AI help off</button>
   </div>:<button type="submit" disabled={busy||!valid||!accepted}>Turn AI help on</button>}
  {error?<p role="alert" className="prod-inline-error">{error}</p>:null}
 </form>;
}

function Usage({client}){
 const [data,setData]=useState(null),[failed,setFailed]=useState(false);
 useEffect(()=>{
  let current=true;
  Promise.all([client.request('/ai/usage'),Promise.resolve(client.request('/crm/members')).catch(()=>({members:[]}))])
   .then(([usage,{members}])=>{if(current)setData({...usage,names:new Map((members||[]).map(member=>[member.identityId,member.displayName]))});})
   .catch(()=>{if(current)setFailed(true);});
  return()=>{current=false;};
 },[client]);
 return <section aria-labelledby="ai-usage-title">
  <h2 id="ai-usage-title">Usage</h2>
  {failed?<p role="alert" className="prod-inline-error">Usage could not be loaded.</p>:!data?<p role="status">Loading usage…</p>:!data.months?.length?<p>Nobody has used AI help yet.</p>:<>
   <div className="ai-table" role="group" aria-label="Requests by month" tabIndex={0}><table><caption>Requests by month</caption><thead><tr><th scope="col">Month</th><th scope="col">Requests</th><th scope="col">Words in (tokens)</th><th scope="col">Words out (tokens)</th></tr></thead>
    <tbody>{data.months.map(row=><tr key={row.month}><th scope="row">{row.month}</th><td>{row.requests}</td><td>{row.inputUnits.toLocaleString()}</td><td>{row.outputUnits.toLocaleString()}</td></tr>)}</tbody></table></div>
   {data.members.length?<div className="ai-table" role="group" aria-label="This month, by person" tabIndex={0}><table><caption>This month, by person</caption><thead><tr><th scope="col">Person</th><th scope="col">Used for</th><th scope="col">Requests</th></tr></thead>
    <tbody>{data.members.map(row=><tr key={row.identityId+row.feature}><th scope="row">{data.names.get(row.identityId)||'Former member'}</th><td>{FEATURES[row.feature]||row.feature}</td><td>{row.requests}</td></tr>)}</tbody></table></div>:null}
  </>}
 </section>;
}
