import React,{useEffect,useRef,useState} from 'react';
import {formatMoney} from './fundraisingMoney.js';
import {dayOf} from './workspaceTime.js';
import './PersonSection.css';

// The rest of a person's page: which sections exist comes from the server, and each one then loads on its own,
// so a slow or broken module never holds up the others. Existing list endpoints supply the rows.
const FIRST=5,MORE=25;
const words=value=>String(value||'').replace(/_/g,' ');
const list=(path,filter)=>(client,partyId,limit,signal)=>client.request(`${path}?${filter}=${partyId}&limit=${limit}`,{signal});
const capped=field=>(data,limit)=>(data[field]||[]).length===limit;
const cursor=data=>Boolean(data.nextCursor);

// A row kept on an earlier, merged record says which name it was recorded under.
const under=name=>name?`, recorded under ${name}`:'';
export const LISTS={
 timeline:[{id:'timeline',title:'Timeline',noun:'timeline entries',info:'Timeline',
  load:(client,partyId,limit,signal)=>client.request(`/crm/subjects/${partyId}/timeline?limit=${limit}`,{signal}),
  rows:data=>data.items||[],more:cursor,key:item=>`${item.kind}-${item.id}-${item.version}`,
  row:(item,locale,timeZone)=>`${item.summary||words(item.kind)}${item.occurredAt?`, ${dayOf(item.occurredAt,timeZone)}`:''}`}],
 giving:[
  {id:'gifts',title:'Gifts',noun:'gifts',info:'Giving',load:list('/fundraising/gifts','partyId'),rows:data=>data.gifts||[],more:cursor,key:item=>item.giftId,
   row:(item,locale)=>`Gift, ${formatMoney(item.amountCents,item.currency,locale)}, ${item.giftDate}, ${words(item.status)}${under(item.recordedName)}`},
  {id:'pledges',title:'Pledges',noun:'pledges',info:'Giving',load:list('/fundraising/pledges','partyId'),rows:data=>data.pledges||[],more:capped('pledges'),key:item=>item.pledgeId,
   row:(item,locale)=>`${item.name||'Pledge'}, ${formatMoney(item.amountCents,item.currency,locale)} pledged, ${words(item.status)}${under(item.recordedName)}`},
  {id:'receipts',title:'Receipts',noun:'receipts',info:'Giving',load:list('/fundraising/receipts','partyId'),rows:data=>data.receipts||[],more:capped('receipts'),key:item=>item.receiptId,
   row:(item,locale)=>`Receipt ${item.receiptNumber||'not yet numbered'}, ${formatMoney(item.monetaryCents,item.currency,locale)}, ${words(item.status)}${under(item.recordedName)}`}],
 grants:[{id:'grants',title:'Grants',noun:'grant applications',info:'Grant',load:list('/grants','funderPartyId'),rows:data=>data.grants||[],more:cursor,key:item=>item.grantId,
  row:(item,locale)=>`${item.name}, ${formatMoney(item.requestedCents,item.currency,locale)} requested, ${words(item.stage)}${under(item.funderRecordedName)}`}]
};
// Lists for these arrive with their person filters. Until then a section is named only to say its module is paused.
const PAUSED_ONLY={sales:['Sales','Sales'],events:['Events','Event'],volunteering:['Volunteering','Volunteering'],memberships:['Memberships','Membership'],service:['Service cases','Service case'],payments:['Payments','Payment'],marketing:['Contact permission','Contact permission']};
const PAUSED_NAMES={timeline:['Timeline','Timeline'],giving:['Giving','Giving'],grants:['Grants','Grant']};
const ORDER=['timeline','sales','giving','grants','events','volunteering','memberships','service','payments','marketing'];

function blocksFor(sections){
 return ORDER.flatMap(key=>{
  const section=sections.find(item=>item.key===key);if(!section)return [];
  if(section.state==='available')return (LISTS[key]||[]).map(block=>({block,state:section.state}));
  const [title,info]=PAUSED_ONLY[key]||PAUSED_NAMES[key];
  return [{block:{id:key,title,info},state:'unavailable'}];
 });
}

export function PersonSection({block,state:sectionState,client,partyId,locale,timeZone,revision,announce,onLostAccess}){
 const [request,setRequest]=useState({limit:FIRST,attempt:0}),[result,setResult]=useState({partyId,status:'loading',data:null});
 const sectionRef=useRef(null),listRef=useRef(null),shown=useRef(null),headingId=`person-${block.id}`;
 useEffect(()=>{
  if(sectionState!=='available')return;
  const controller=new AbortController();
  setResult(current=>current.partyId===partyId?{...current,status:'loading'}:{partyId,status:'loading',data:null});
  (async()=>{
   try{
    const data=await block.load(client,partyId,request.limit,controller.signal);
    if(!controller.signal.aborted)setResult({partyId,status:'ready',data,limit:request.limit});
   }catch(error){
    if(controller.signal.aborted)return;
    const status=error?.status!==403?'error':error.code==='MODULE_UNAVAILABLE'?'unavailable':'denied';
    setResult(current=>status==='error'&&current.partyId===partyId?{...current,status}:{partyId,status,data:null});
    if(status==='denied')onLostAccess();
   }
  })();
  return()=>controller.abort();
 },[client,partyId,sectionState,request,revision]);
 const data=result.partyId===partyId?result.data:null,rows=data?block.rows(data):[];
 // Rows reloaded by a save are not the answer to an earlier Show more.
 useEffect(()=>{shown.current=null;},[revision]);
 // After Show more, focus moves to the first new row and the change is announced once.
 useEffect(()=>{
  if(shown.current===null||result.status!=='ready')return;
  const before=shown.current,added=rows.length-before;shown.current=null;
  // Only while the user is still here: rows that arrive late must not pull focus back.
  const active=globalThis.document?.activeElement;
  if(added>0&&(!active||active===document.body||sectionRef.current?.contains(active)))listRef.current?.children[before]?.focus();
  announce(added>0?`${added} more ${block.noun} shown`:`No more ${block.noun}`);
 },[result]);
 if(result.status==='denied')return null;
 const unavailable=sectionState!=='available'||result.status==='unavailable',loading=!unavailable&&result.status==='loading';
 let body;
 if(unavailable)body=<p>{block.info} information is unavailable while the module is paused.</p>;
 else{
  body=<>
   {rows.length?<ul ref={listRef}>{rows.map(item=><li key={block.key(item)} tabIndex={-1}>{block.row(item,locale,timeZone)}</li>)}</ul>:null}
   {loading?<p>Loading {block.noun}…</p>:null}
   {result.status==='error'?<div className="prod-inline-error" role="alert">Could not load {block.noun}. <button type="button" onClick={()=>setRequest(current=>({...current,attempt:current.attempt+1}))}>Try again</button></div>:null}
   {result.status==='ready'&&!rows.length?<p>No {block.noun} recorded.</p>:null}
   {data&&result.limit===FIRST&&block.more(data,FIRST)?<button type="button" className="prod-secondary" aria-label={`Show more ${block.noun}`} onClick={()=>{if(loading)return;shown.current=rows.length;setRequest({limit:MORE,attempt:0});}}>Show more</button>:null}
  </>;
 }
 return <section ref={sectionRef} className="person-section" aria-labelledby={headingId} aria-busy={loading}><h3 id={headingId} tabIndex={-1}>{block.title}</h3>{body}</section>;
}

export default function PersonSections({client,partyId,locale,timeZone,revision,onSections}){
 const [attempt,setAttempt]=useState(0),[result,setResult]=useState({partyId,status:'loading',sections:[]}),[announcement,setAnnouncement]=useState('');
 useEffect(()=>{
  const controller=new AbortController();
  // A reload after lost access keeps the list on screen, so the sections that still work are not fetched again.
  setResult(current=>current.partyId===partyId&&current.status==='ready'?current:{partyId,status:'loading',sections:[]});
  setAnnouncement('');
  (async()=>{
   try{
    const value=await client.request(`/crm/parties/${partyId}/sections`,{signal:controller.signal});
    if(controller.signal.aborted)return;
    const sections=value.sections||[];
    setResult({partyId,status:'ready',sections});onSections?.(sections);
   }catch(error){
    if(controller.signal.aborted)return;
    setResult({partyId,status:error?.status===403?'denied':error?.status===404?'missing':'error',sections:[]});
    // Nothing is known to be paused, so the rest of the record is shown as usual.
    onSections?.([]);
   }
  })();
  return()=>controller.abort();
 },[client,partyId,attempt]);
 const current=result.partyId===partyId?result:{status:'loading',sections:[]};
 if(current.status==='denied')return null;
 if(current.status==='missing')return <p role="alert" className="prod-inline-error">This record is not available.</p>;
 if(current.status==='error')return <div className="prod-inline-error" role="alert">Could not load the sections for this record. <button type="button" onClick={()=>setAttempt(value=>value+1)}>Try again</button></div>;
 if(current.status==='loading')return <p aria-busy="true">Loading record sections…</p>;
 const blocks=blocksFor(current.sections);
 const jump=id=>{const heading=document.getElementById(`person-${id}`);heading?.focus();heading?.scrollIntoView?.({block:'start'});};
 return <div className="person-sections">
  {blocks.length?<nav className="person-jump" aria-label="Jump to"><span aria-hidden="true">Jump to:</span>{blocks.map(({block})=><button key={block.id} type="button" onClick={()=>jump(block.id)}>{block.title}</button>)}</nav>:null}
  {blocks.map(({block,state})=><PersonSection key={`${partyId}-${block.id}`} block={block} state={state} client={client} partyId={partyId} locale={locale} timeZone={timeZone} revision={revision} announce={setAnnouncement} onLostAccess={()=>setAttempt(value=>value+1)}/>)}
  <p className="sr-only" role="status">{announcement}</p>
 </div>;
}
