import React,{useEffect,useRef,useState} from 'react';
import {describeFundraisingError} from './fundraisingApi.js';
import {STATUS_GLYPH,labelOf} from './fundraisingLabels.js';

// Loading, error and empty views are plain functions so a screen's whole element tree stays inspectable in tests.

export const loadingState=(label='Opening this view…')=> <section className="prod-loading fr-state" role="status">
 <span className="sr-only">{label}</span><span className="prod-loading-title" aria-hidden="true"/>
 {[1,2,3].map(row=><span className="prod-loading-row" aria-hidden="true" key={row}/>)}</section>;

// 409 asks for a reload (the data moved under the user); 403 is a plain refusal with no retry; everything else offers a retry.
export function errorState(error,{onRetry,title}={}){
  const kind=error?.kind||'error',heading=title||(kind==='forbidden'?'Access required':kind==='conflict'?'Reload needed':kind==='unavailable'?'Fundraising unavailable':'This view could not load');
  const action=kind==='conflict'?'Reload':kind==='forbidden'||kind==='unavailable'?null:'Try again';
  return <section className="prod-state prod-error fr-state" role="alert"><h2>{heading}</h2><p>{error?.message||'Something went wrong.'}</p>{action&&onRetry?<button type="button" onClick={onRetry}>{action}</button>:null}</section>;
}

// Status is text plus a glyph, never colour alone.
export const statusBadge=(status,options)=> <span className={`fr-status is-${String(status).toLowerCase().replace(/\s+/g,'-')}`}><span aria-hidden="true">{STATUS_GLYPH[status]||'•'}</span> {labelOf(options,status)}</span>;

export const emptyState=(title,message,action=null)=> <section className="prod-empty fr-state"><h2>{title}</h2>{message?<p>{message}</p>:null}{action}</section>;

export const inlineError=(error,{onReload}={})=>error?<div className="prod-inline-error fr-inline-error" role="alert" tabIndex={-1}>
  {error.message}
  {error.kind==='conflict'&&onReload?<> <button type="button" onClick={onReload}>Reload</button></>:null}</div>:null;

// Loads one resource. `seed` pre-fills it (used by tests and by callers that already hold the data) and skips the first fetch.
export function useResource(load,deps,seed){
  const seeded=seed!==undefined;
  const [state,setState]=useState(()=>seeded?{status:'ready',data:seed,error:null}:{status:'loading',data:null,error:null});
  const generation=useRef(0),skip=useRef(seeded);
  async function run(signal){
    const token=++generation.current;
    setState(current=>({...current,status:'loading',error:null}));
    try{
      const data=await load(signal);
      if(token===generation.current)setState({status:'ready',data,error:null});
    }catch(error){
      if(error?.name==='AbortError')return;
      if(token===generation.current)setState(current=>({status:'error',data:current.data,error:describeFundraisingError(error)}));
    }
  }
  useEffect(()=>{
    if(skip.current){skip.current=false;return undefined;}
    const controller=new AbortController();
    run(controller.signal);
    return()=>{controller.abort();generation.current++;};
  },deps);
  return {...state,reload:()=>run(),setData:data=>setState({status:'ready',data,error:null})};
}

// Shared gate: returns the element to show while there is nothing usable to render, otherwise null.
export function resourceGate(resource,{loading,onRetry}={}){
  if(resource.status==='loading'&&resource.data===null)return loadingState(loading);
  if(resource.status==='error'&&resource.data===null)return errorState(resource.error,{onRetry:onRetry||resource.reload});
  return null;
}

// After a failed submit, move focus to the first invalid control. `tick` changes on every failed submit.
export function useFocusFirstError(formRef,tick){
  useEffect(()=>{
    if(!tick)return;
    (formRef.current?.querySelector('[aria-invalid="true"]')||formRef.current?.querySelector('[role="alert"]'))?.focus?.();
  },[tick]);
}

// A dialog that changes a record removes the button that opened it, so focus would fall to <body>. Call expect(key) with
// the key the saved record will have; once that record is on screen, focus moves to the element holding the ref.
export function useFocusOnArrival(currentKey){
  const ref=useRef(null),pending=useRef(null);
  useEffect(()=>{if(pending.current===currentKey&&currentKey&&ref.current){pending.current=null;ref.current.focus();}},[currentKey]);
  return [ref,key=>{pending.current=key;}];
}

// Warnings returned by an approval. The region is always there, so a warning that arrives is announced.
export const approvalWarnings=warnings=><div role="status">{(warnings||[]).map(text=><p key={text} className="prod-notice">{text}</p>)}</div>;
