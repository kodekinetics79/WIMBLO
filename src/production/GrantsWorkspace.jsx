import React,{useMemo,useState} from 'react';
import GrantsCalendar from './GrantsCalendar.jsx';
import GrantsDetail from './GrantsDetail.jsx';
import GrantsPipeline from './GrantsPipeline.jsx';
import {errorState,useResource} from './FundraisingStates.jsx';
import {todayIso} from './fundraisingForms.js';
import {createGrantsApi,grantsAccess} from './grantsApi.js';
import './WorkspaceSystem.css';

const TABS=[['pipeline','Pipeline'],['calendar','Calendar']];
const focusLater=id=>{if(typeof document!=='undefined')setTimeout(()=>document.getElementById(id)?.focus(),0);};

// Grants: a pipeline table, an agenda calendar and one grant's detail. The pack gate is checked here as well as in the navigation, so a disabled pack
// renders nothing even when the screen is asked for directly.
export default function GrantsWorkspace(props){
  const access=useMemo(()=>grantsAccess(props.modules,props.role),[props.modules,props.role]);
  if(!access.visible)return <section className="fr-workspace gr-workspace">{errorState({kind:'unavailable',message:'Grants is not available for this organization.'},{title:'Grants unavailable'})}</section>;
  return <GrantsSession {...props} access={{...access,timeZone:props.timeZone}}/>;
}

export function GrantsSession({client,access,identityId=null,synthetic=false,seed=null,initialTab=null,initialGrantId=null,locale,today=todayIso()}){
  const api=useMemo(()=>createGrantsApi(client),[client]);
  const members=useResource(async signal=>{
    try{return await api.listMembers({signal});}
    catch(error){if(error?.name==='AbortError')throw error;return [];}
  },[client],seed?.members);
  const [tab,setTab]=useState(initialTab||'pipeline'),[grantId,setGrantId]=useState(initialGrantId),active=TABS.some(([key])=>key===tab)?tab:'pipeline';
  const header=<header className="fr-header prod-page-head"><div><span className="prod-eyebrow">Funding</span><h1 id="gr-title">Grants</h1></div>{access.readOnly?<span className="prod-readonly">Read-only</span>:null}</header>;
  const why=access.frozen?`Grants is ${access.state}: existing records stay visible; nothing can be added or changed until it is restored.`
    :['owner','admin','staff'].includes(access.role)?'Changes to grants are not enabled for this organization.':'Your role can view grants but not change them.';
  const banner=access.readOnly?<div className="prod-readonly-banner" role="status"><strong>Grants is read-only for this workspace.</strong> {why}</div>:null;
  const sample=synthetic?<p className="prod-notice" role="status">Sample grants data is read-only in this evaluation.</p>:null;
  const shared={client,access,locale,today,seed,members:members.data||[]};
  const open=id=>{setGrantId(id);focusLater('gr-detail-title');};
  const close=()=>{setGrantId(null);focusLater(`gr-tab-${active}`);};
  const move=(key,event)=>{
    const index=TABS.findIndex(([name])=>name===active),next=event.key==='ArrowRight'?(index+1)%TABS.length:event.key==='ArrowLeft'?(index-1+TABS.length)%TABS.length:event.key==='Home'?0:event.key==='End'?TABS.length-1:null;
    if(next===null)return;
    event.preventDefault();setTab(TABS[next][0]);focusLater(`gr-tab-${TABS[next][0]}`);
  };
  if(grantId){
    const detailSeed=seed?.detail?.grant?.grantId===grantId?{detail:seed.detail,reconciliation:seed.reconciliation}:null;
    return <section className="fr-workspace gr-workspace" aria-labelledby="gr-title">{header}{banner}{sample}
      <div className="fr-panel"><GrantsDetail key={grantId} client={client} access={access} grantId={grantId} identityId={identityId}
        members={shared.members} locale={locale} today={today} seed={detailSeed} onClose={close}/></div></section>;
  }
  return <section className="fr-workspace gr-workspace" aria-labelledby="gr-title">
    {header}{banner}{sample}
    <div role="tablist" aria-label="Grants sections" className="fr-tabs">
      {TABS.map(([key,label])=><button key={key} type="button" role="tab" id={`gr-tab-${key}`} aria-selected={active===key} aria-controls={`gr-panel-${key}`} tabIndex={active===key?0:-1}
        className={active===key?'is-active':''} onClick={()=>setTab(key)} onKeyDown={event=>move(key,event)}>{label}</button>)}
    </div>
    <div role="tabpanel" id={`gr-panel-${active}`} aria-labelledby={`gr-tab-${active}`} tabIndex={0} className="fr-panel">
      {active==='pipeline'?<GrantsPipeline {...shared} onOpen={open}/>:<GrantsCalendar {...shared} identityId={identityId} onOpen={open}/>}
    </div>
  </section>;
}
