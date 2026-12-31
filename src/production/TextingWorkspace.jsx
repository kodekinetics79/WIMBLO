import React,{useEffect,useState} from 'react';
import {Compose,Messages} from './TextingMessage.jsx';
import TextingCampaigns from './TextingCampaigns.jsx';
import {REASONS,textingProblem} from './textingWords.js';
import './Texting.css';

// The replies inbox, and text campaigns when Marketing is on.
export default function TextingWorkspace({client,timeZone,admin,writable,campaigns}){
 const [tab,setTab]=useState('inbox');
 return <section className="texting" aria-labelledby="texting-title">
  <h1 id="texting-title">Texts</h1>
  {campaigns?<div className="texting-row" role="group" aria-label="Texts view">
   {[['inbox','Replies'],['campaigns','Campaigns']].map(([key,label])=><button key={key} type="button" className="prod-secondary" aria-pressed={tab===key} onClick={()=>setTab(key)}>{label}</button>)}
  </div>:null}
  {tab==='campaigns'&&campaigns?<TextingCampaigns client={client} timeZone={timeZone} canWrite={admin&&writable}/>:<Inbox client={client} timeZone={timeZone} writable={writable}/>}
 </section>;
}

function Inbox({client,timeZone,writable}){
 const [page,setPage]=useState(1),[box,setBox]=useState(null),[settings,setSettings]=useState(null),[phone,setPhone]=useState(''),[thread,setThread]=useState(null),[problem,setProblem]=useState(''),[attempt,setAttempt]=useState(0);
 useEffect(()=>{
  let live=true;
  Promise.all([client.request('/texting/inbox?page='+page),client.request('/texting/settings')]).then(([data,current])=>{if(live){setBox(data);setSettings(current);setProblem('');}},
   error=>{if(live)setProblem(textingProblem(error));});
  return()=>{live=false;};
 },[client,page,attempt]);
 useEffect(()=>{
  if(!phone||!writable)return;
  let live=true;
  client.request('/texting/threads',{method:'POST',body:{phone}}).then(data=>{if(live)setThread(data);},error=>{if(live)setProblem(textingProblem(error));});
  return()=>{live=false;};
 },[client,phone,attempt]);
 const open=thread?.phone===phone?thread:null;
 return <section aria-label="Replies" className="texting">
  {problem?<div className="prod-inline-error" role="alert">{problem} <button type="button" onClick={()=>{setProblem('');setAttempt(value=>value+1);}}>Try again</button></div>:null}
  {settings&&!settings.enabled?<p className="texting-note">Texting is turned off. An owner or administrator can set it up in Workspace settings.</p>:null}
  {!box?<p role="status">Loading…</p>:box.conversations.length?<ul>{box.conversations.map(item=><li key={item.phone}>
   <button type="button" className="prod-secondary" aria-expanded={phone===item.phone} onClick={()=>setPhone(phone===item.phone?'':item.phone)}>{item.partyName??item.phone}{item.unread?` (${item.unread} new)`:''}</button>
   <p className="texting-note">{item.last.body}</p>
   {phone===item.phone&&open?<div>
    <Messages messages={open.messages} timeZone={timeZone}/>
    {!open.allowed?<p className="texting-note">{REASONS[open.reason]??'This number may not be texted.'}</p>:settings?.enabled?<Compose client={client} target={{phone:item.phone}} priceMicros={settings.priceMicros} onSent={()=>setAttempt(value=>value+1)}/>:null}
   </div>:null}
  </li>)}</ul>:<p className="texting-note">No replies yet.</p>}
  <div className="texting-row">
   {page>1?<button type="button" className="prod-secondary" onClick={()=>setPage(page-1)}>Newer</button>:null}
   {box?.hasMore?<button type="button" className="prod-secondary" onClick={()=>setPage(page+1)}>Older</button>:null}
  </div>
 </section>;
}
