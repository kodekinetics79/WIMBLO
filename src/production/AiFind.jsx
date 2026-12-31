import React,{useState} from 'react';
import {useAiRequest,useAiStatus} from './useAi.js';
import './AiHelp.css';

// A question in plain words becomes the same filters as the form below. The person sees them and chooses to use them.
export default function AiFind({client,labels,disabled,onApply}){
 const status=useAiStatus(client);
 const [{busy,result,error},ask]=useAiRequest(client);
 const [question,setQuestion]=useState('');
 if(!status)return null;
 const filters=Object.entries(result?.filters||{});
 return <section className="ai-help" aria-labelledby="ai-find-title">
  <h2 id="ai-find-title">Ask in plain words</h2>
  <form className="ai-actions" onSubmit={event=>{event.preventDefault();if(question.trim())ask('/ai/find',{question});}}>
   <label>Who are you looking for?<input value={question} maxLength={500} onChange={event=>setQuestion(event.target.value)}/></label>
   <button type="submit" disabled={busy||!question.trim()}>Suggest filters</button>
  </form>
  <p className="ai-hint">What you type here is sent to Anthropic, the company that runs Claude.</p>
  {busy?<p role="status">Thinking…</p>:null}
  {error?<p role="alert" className="prod-inline-error">{error}</p>:null}
  {result?<div className="ai-result">
   <p>{result.note}</p>
   {filters.length?<>
    <ul aria-label="Suggested filters">{filters.map(([key,value])=><li key={key}>{labels[key]}: <strong>{key==='type'?labels[value]:value}</strong></li>)}</ul>
    <button type="button" disabled={disabled} onClick={()=>onApply(result.filters)}>Use these filters</button>
   </>:<p>No filters match that question. Try asking by name, tag or list.</p>}
  </div>:null}
 </section>;
}
