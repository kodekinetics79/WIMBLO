import React,{useState} from 'react';
import {useAiRequest,useAiStatus} from './useAi.js';
import './AiHelp.css';

const TITLES={thank_you:'Thank-you note',email:'Email',summary:'Summary of history',next_steps:'Suggested next steps'};

// Drafts and suggestions for one record. Nothing here saves or sends: the person copies what they want to keep.
export default function AiPersonAssist({client,partyId,name}){
 const status=useAiStatus(client);
 const [{busy,result,error},ask]=useAiRequest(client);
 const [kind,setKind]=useState(''),[purpose,setPurpose]=useState(''),[draft,setDraft]=useState(null),[copied,setCopied]=useState('');
 if(!status)return null;
 function run(next){
  setKind(next);setDraft(null);setCopied('');
  if(next==='summary')ask('/ai/summary',{partyId});
  else if(next==='next_steps')ask('/ai/next-steps',{partyId});
  else ask('/ai/draft',{partyId,kind:next,purpose});
 }
 const text=draft??result?.text??'';
 async function copy(){
  try{await navigator.clipboard.writeText(text);setCopied('Copied.');}
  catch{setCopied('Copying did not work. Select the text and copy it yourself.');}
 }
 return <section className="ai-help ai-person" aria-labelledby="ai-person-title">
  <h3 id="ai-person-title">AI help with {name}</h3>
  <p className="ai-hint">AI help writes drafts for you to check. It never sends or saves anything.</p>
  {status.canDraft?<label>What should an email or note say? <span className="ai-hint">Needed for an email. What you type here is sent to Anthropic, the company that runs Claude.</span>
   <input value={purpose} maxLength={500} onChange={event=>setPurpose(event.target.value)}/></label>:null}
  <div className="ai-actions">
   {status.canDraft?<>
    <button type="button" disabled={busy} onClick={()=>run('thank_you')}>Draft a thank-you</button>
    <button type="button" disabled={busy||!purpose.trim()} onClick={()=>run('email')}>Draft an email</button>
   </>:null}
   <button type="button" disabled={busy} onClick={()=>run('summary')}>Summarise history</button>
   {status.canDraft?<button type="button" disabled={busy} onClick={()=>run('next_steps')}>Suggest next steps</button>:null}
  </div>
  {busy?<p role="status">Writing…</p>:null}
  {error?<p role="alert" className="prod-inline-error">{error}</p>:null}
  {result?<div className="ai-result">
   <label>{TITLES[kind]}: check it before you use it
    <textarea rows={10} value={text} onChange={event=>{setDraft(event.target.value);setCopied('');}}/></label>
   <div className="ai-actions"><button type="button" onClick={copy}>Copy</button><span role="status">{copied}</span></div>
  </div>:null}
 </section>;
}
