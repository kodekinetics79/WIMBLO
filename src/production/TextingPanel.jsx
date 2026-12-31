import React,{useEffect,useState} from 'react';
import {Compose,Messages} from './TextingMessage.jsx';
import {REASONS,textingProblem} from './textingWords.js';
import './Texting.css';

// Texts on one person's page: who may be texted, recording their answer, sending, and what was said. Shown only when
// the workspace has set texting up, so nothing changes until then.
export default function TextingPanel({client,partyId,timeZone,writable}){
 const [data,setData]=useState(null),[attempt,setAttempt]=useState(0),[picked,setPicked]=useState(''),[reason,setReason]=useState(''),[busy,setBusy]=useState(false),[problem,setProblem]=useState('');
 useEffect(()=>{
  let live=true;
  client.request(`/texting/people/${partyId}`).then(next=>{if(live)setData(next);},()=>{if(live)setData(current=>current);});
  return ()=>{live=false;};
 },[client,partyId,attempt]);
 if(!data?.numbers||!data.enabled&&!data.messages.length||!data.numbers.length&&!data.messages.length)return null;
 const number=data.numbers.find(item=>item.contactId===picked)??data.numbers.find(item=>item.allowed)??data.numbers[0];
 const reload=()=>setAttempt(value=>value+1);
 async function answer(action){
  if(busy||!reason.trim()){setProblem('Say how you know, for example "Ticked the box on our sign-up form".');return;}
  setBusy(true);setProblem('');
  try{await client.request('/texting/consent',{method:'POST',body:{contactId:number.contactId,action,reason:reason.trim()}});setReason('');reload();}
  catch(error){setProblem(textingProblem(error));}
  finally{setBusy(false);}
 }
 return <section className="texting texting-panel" aria-labelledby="texting-person-title">
  <h3 id="texting-person-title">Text messages</h3>
  {data.numbers.length>1?<label>Number<select value={number.contactId} onChange={event=>setPicked(event.target.value)}>{data.numbers.map(item=><option key={item.contactId} value={item.contactId}>{item.display}</option>)}</select></label>:null}
  {number?<p>{number.display}: {number.allowed?'May be texted':REASONS[number.reason]??'May not be texted'}</p>:<p className="texting-note">Add a phone number to text this person.</p>}
  {number&&writable&&data.enabled?<>
   {number.allowed?<Compose key={number.contactId} client={client} target={{contactId:number.contactId}} priceMicros={data.priceMicros} onSent={reload}/>:null}
   {number.stopped?<p className="texting-note">They asked to stop by text. Only they can turn texts back on, by texting START to your number.</p>:null}
   {number.phone&&!number.stopped&&!['held','inactive'].includes(number.reason)?<div className="texting-row">
    <label>{number.allowed?'They asked to stop. How do you know?':'They agreed to get texts. How do you know?'}<input value={reason} maxLength={300} onChange={event=>setReason(event.target.value)}/></label>
    <button type="button" className="prod-secondary" disabled={busy} onClick={()=>answer(number.allowed?'withdraw':'grant')}>{number.allowed?'Record that they said no':'Record their consent'}</button>
   </div>:null}
   {problem?<p role="alert" className="prod-inline-error">{problem}</p>:null}
  </>:null}
  <Messages messages={data.messages} timeZone={timeZone}/>
 </section>;
}
