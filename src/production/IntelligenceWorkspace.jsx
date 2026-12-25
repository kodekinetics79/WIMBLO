import React,{useEffect,useState} from 'react';
export default function IntelligenceWorkspace({client}){
 const [state,setState]=useState({kind:'loading'});
 useEffect(()=>{let live=true;Promise.all([client.request('/intelligence/priorities'),client.request('/intelligence/policy')]).then(([priorities,policy])=>{if(live)setState({kind:'ready',priorities,policy});}).catch(error=>{if(live)setState({kind:error.status===403?'denied':'error',message:error.message});});return()=>{live=false;};},[client]);
 if(state.kind==='loading')return <section className="prod-state" role="status"><h1>Intelligence</h1><p>Reading current priorities…</p></section>;
 if(state.kind==='denied')return <section className="prod-state"><h1>Intelligence unavailable</h1><p>An authorized role is required.</p></section>;
 if(state.kind==='error')return <section className="prod-state prod-error"><h1>Intelligence unavailable</h1><p role="alert">{state.message}</p></section>;
 const items=state.priorities.items||[];
 return <section className="fr-workspace"><header><span className="prod-eyebrow">Insight</span><h1>Intelligence</h1></header>{state.policy.providerDisabled?<div className="prod-readonly-banner" role="status"><strong>Model assistance is disabled.</strong><p>Deterministic priorities remain available from saved workspace records.</p></div>:null}{items.length?<ul>{items.map(item=><li key={item.sourceId}><strong>{item.title}</strong><small>{item.kind} · source {item.sourceId} · read-only</small></li>)}</ul>:<div className="prod-empty"><h2>No current priorities</h2><p>No open work matches the deterministic rules.</p></div>}<p className="table-note">Priorities cite saved records and never mutate them. Generated assistance is separate and requires an enabled provider policy.</p></section>;
}
