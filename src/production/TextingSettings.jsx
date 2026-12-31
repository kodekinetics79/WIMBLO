import React,{useEffect,useState} from 'react';
import {money,textingProblem} from './textingWords.js';
import './Texting.css';

// Owners and administrators connect the workspace's own Twilio account. The auth token is write-only.
const clock=minutes=>`${String(Math.floor(minutes/60)).padStart(2,'0')}:${String(minutes%60).padStart(2,'0')}`;
const minutes=value=>{const [h,m]=value.split(':').map(Number);return h*60+m;};
const draftOf=data=>({enabled:data.enabled,accountSid:data.accountSid,authToken:'',fromNumber:data.fromNumber,messagingServiceSid:data.messagingServiceSid,
 countryCode:data.countryCode,quietStart:clock(data.quietStart),quietEnd:clock(data.quietEnd),dailyLimit:String(data.dailyLimit),price:String(data.priceMicros/1_000_000),helpReply:data.helpReply});

export default function TextingSettings({client,canWrite}){
 const [data,setData]=useState(null),[draft,setDraft]=useState(null),[problem,setProblem]=useState(''),[busy,setBusy]=useState(false),[saved,setSaved]=useState(false),[attempt,setAttempt]=useState(0);
 useEffect(()=>{
  let live=true;
  client.request('/texting/settings').then(next=>{if(live&&next?.version!==undefined){setData(next);setDraft(draftOf(next));setProblem('');}},
   error=>{if(live)setProblem(textingProblem(error));});
  return ()=>{live=false;};
 },[client,attempt]);
 const change=patch=>{setSaved(false);setDraft(current=>({...current,...patch}));};
 async function save(event){
  event.preventDefault();
  if(busy)return;
  setBusy(true);setProblem('');setSaved(false);
  const {authToken,price,quietStart,quietEnd,dailyLimit,...rest}=draft;
  try{
   const next=await client.request('/texting/settings',{method:'PUT',body:{...rest,...authToken?{authToken:authToken.trim()}:{},expectedVersion:data.version,
    quietStart:minutes(quietStart),quietEnd:minutes(quietEnd),dailyLimit:Number(dailyLimit),priceMicros:Math.round(Number(price)*1_000_000)}});
   setData(next);setDraft(draftOf(next));setSaved(true);
  }catch(error){setProblem(textingProblem(error));}
  finally{setBusy(false);}
 }
 const field=(label,name,props={})=><label>{label}<input value={draft[name]} disabled={!canWrite} onChange={event=>change({[name]:event.target.value})} {...props}/></label>;
 return <section className="texting workspace-settings" aria-labelledby="texting-settings-title">
  <h2 id="texting-settings-title">Texting</h2>
  <p>Send texts from your own Twilio account. Only people who agreed to be texted can be sent to, and anyone can reply STOP.</p>
  {problem?<p role="alert" className="prod-inline-error">{problem}</p>:null}
  {data&&draft?data.available?<form onSubmit={save}>
   {field('Twilio account SID','accountSid',{autoComplete:'off',placeholder:'AC…'})}
   <label>Twilio auth token<input type="password" autoComplete="new-password" value={draft.authToken} disabled={!canWrite} placeholder={data.hasToken?'Saved. Leave empty to keep it.':''} onChange={event=>change({authToken:event.target.value})}/></label>
   {field('Sending number, with country code','fromNumber',{placeholder:'+15550101234',inputMode:'tel'})}
   {field('Messaging service SID (instead of a number)','messagingServiceSid',{autoComplete:'off',placeholder:'MG…'})}
   {field('Country code for numbers typed without one','countryCode',{inputMode:'numeric'})}
   {field('Quiet hours start','quietStart',{type:'time',required:true})}
   {field('Quiet hours end','quietEnd',{type:'time',required:true})}
   <p className="texting-note">{data.timeZone?`No texts are sent between these times in your workspace's time zone, ${data.timeZone}, wherever the recipient is. Set both the same for none.`
    :'Set your workspace time zone in Workspace settings before turning texting on. Quiet hours follow it.'}</p>
   {field('Most texts in 24 hours','dailyLimit',{type:'number',min:1,max:100000,required:true})}
   {field('Cost of one text part, in US dollars','price',{type:'number',min:0,max:10,step:'0.0001',required:true})}
   <label>Reply to HELP<textarea value={draft.helpReply} maxLength={320} disabled={!canWrite} onChange={event=>change({helpReply:event.target.value})}/></label>
   <label className="texting-check"><input type="checkbox" checked={draft.enabled} disabled={!canWrite} onChange={event=>change({enabled:event.target.checked})}/> Texting is on</label>
   {data.inboundUrl?<p className="texting-note">In Twilio, set the address for incoming messages (HTTP POST) to <code>{data.inboundUrl}</code></p>:null}
   <p className="texting-note">{data.usedToday} of {data.dailyLimit} used in the last 24 hours, at {money(data.priceMicros)} each part.</p>
   <div className="texting-row">{canWrite?<button type="submit" disabled={busy}>{busy?'Saving…':'Save texting settings'}</button>:null}<span role="status">{saved?'Saved':''}</span></div>
  </form>:<p className="texting-note">Texting cannot be set up until the server has its encryption key.</p>:problem?<div><button type="button" onClick={()=>setAttempt(attempt+1)}>Try again</button></div>:<p role="status">Loading…</p>}
 </section>;
}
