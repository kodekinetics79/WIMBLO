import React,{useEffect,useState} from 'react';

const CORE_SCREENS=['home','people','work','reports','directory','settings'];

// What an operator has restricted on this screen. Read again on each screen change; the server refuses regardless.
export default function FunctionNotice({client,route}){
 const [limits,setLimits]=useState([]);
 useEffect(()=>{
  let current=true;
  Promise.resolve(client.request('/function-controls')).then(result=>{if(current)setLimits(Array.isArray(result?.functions)?result.functions:[]);}).catch(()=>{});
  return()=>{current=false;};
 },[client,route]);
 const here=limits.filter(limit=>limit.module===(CORE_SCREENS.includes(route)?'core':route));
 const named=mode=>here.filter(limit=>limit.mode===mode).map(limit=>limit.label).join(', ');
 const off=named('off'),readOnly=named('read_only');
 if(!off&&!readOnly)return null;
 return <div className="prod-readonly-banner" role="status">{off?<div><strong>Turned off for your workspace:</strong> {off}.</div>:null}{readOnly?<div><strong>Read-only:</strong> {readOnly}. You can look but not change.</div>:null}</div>;
}
