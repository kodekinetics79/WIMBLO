import React,{useEffect,useState} from 'react';
import './StageHistory.css';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';
import {zonedTime} from './workspaceTime.js';

function Timeline({client,opportunity,stages,timeZone,locale}){
 const {terms}=useWording();
 const [page,setPage]=useState(null),[offset,setOffset]=useState(0),[retry,setRetry]=useState(0);
 const {opportunityId,version}=opportunity;
 useEffect(()=>{
  const controller=new AbortController();
  const path='/crm/opportunities/'+opportunityId+'/history?expectedVersion='+version+'&offset='+offset;
  client.request(path,{signal:controller.signal}).then(result=>{
   if(!controller.signal.aborted)setPage({events:result.events,hasMore:result.hasMore});
  }).catch(error=>{
   if(!controller.signal.aborted)setPage({stale:error.status===409,error:true});
  });
  return ()=>controller.abort();
 },[client,opportunityId,version,offset,retry]);
 const name=id=>stages.find(stage=>stage.stageId===id)?.name??'Previous stage';
 const changePage=value=>{setPage(null);setOffset(value);};
 if(!page)return <p role="status">Loading stage history…</p>;
 if(page.stale)return <p role="alert">This {lower(terms.opportunity.singular)} changed. Reload the board for its latest history.</p>;
 if(page.error)return <div><p role="alert">Stage history is unavailable.</p><button type="button" onClick={()=>{setPage(null);setRetry(retry+1);}}>Try history again</button></div>;
 return <>
  {page.events.length?<ol aria-label="Stage changes" start={offset+1}>{page.events.map(event=><li key={event.eventId}>
   {event.fromStageId?name(event.fromStageId)+' → '+name(event.toStageId):'Created in '+name(event.toStageId)}
   <time dateTime={event.at}>{zonedTime(event.at,timeZone,locale)}</time>
  </li>)}</ol>:<p>No stage changes recorded.</p>}
  {offset>0?<button type="button" onClick={()=>changePage(offset-10)}>Newer changes</button>:null}
  {page.hasMore?<button type="button" onClick={()=>changePage(offset+10)}>Older changes</button>:null}
 </>;
}

export default function StageHistory(props){
 const [open,setOpen]=useState(false);
 return <details className="stage-history" onToggle={event=>setOpen(event.currentTarget.open)}>
  <summary>Stage history</summary>
  {open?<Timeline key={props.opportunity.opportunityId+'-'+props.opportunity.version} {...props}/>:null}
 </details>;
}
