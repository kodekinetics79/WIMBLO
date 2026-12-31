import React,{useRef,useState} from 'react';
import {costLine,STATES,textingProblem} from './textingWords.js';
import {dayOf} from './workspaceTime.js';

export function Messages({messages,timeZone,empty='No texts yet.'}){
 if(!messages.length)return <p className="texting-note">{empty}</p>;
 return <ul>{messages.map(message=><li key={message.messageId} className={message.direction==='in'?'texting-in':'texting-out'}>
  <p>{message.body}</p>
  <p className="texting-note">{message.direction==='in'?'From them':STATES[message.status]??message.status}, {dayOf(message.at,timeZone)}</p>
 </li>)}</ul>;
}

// One message to one number. The request ID is kept until the text is confirmed, so trying again never sends twice.
export function Compose({client,target,priceMicros,onSent}){
 const [body,setBody]=useState(''),[busy,setBusy]=useState(false),[problem,setProblem]=useState(''),[said,setSaid]=useState('');
 const request=useRef(null);
 async function send(event){
  event.preventDefault();
  if(busy||!body.trim())return;
  const key=JSON.stringify([target,body.trim()]);
  if(request.current?.key!==key)request.current={key,requestId:crypto.randomUUID()};
  setBusy(true);setProblem('');setSaid('');
  try{
   const sent=await client.request('/texting/messages',{method:'POST',body:{requestId:request.current.requestId,...target,body:body.trim()}});
   request.current=null;setBody('');setSaid(STATES[sent.status]??'Saved');onSent?.();
  }catch(error){setProblem(textingProblem(error));}
  finally{setBusy(false);}
 }
 return <form onSubmit={send}>
  <label>Message<textarea value={body} maxLength={1600} required onChange={event=>{setBody(event.target.value);setSaid('');}}/></label>
  {body.trim()?<p className="texting-note">{costLine(body.trim(),1,priceMicros)}</p>:null}
  {problem?<p role="alert" className="prod-inline-error">{problem}</p>:null}
  <div className="texting-row"><button type="submit" disabled={busy||!body.trim()}>{busy?'Sending…':'Send text'}</button><span role="status">{said}</span></div>
 </form>;
}
