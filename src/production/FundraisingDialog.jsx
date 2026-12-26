import React,{useEffect,useRef,useState} from 'react';
import {subscribeProductionSession} from './productionApi.js';
import {linkPath,readLink} from './recordLink.js';

// Accessible modal built on the native <dialog>: showModal() makes the rest of the page inert (focus is trapped),
// Escape raises `cancel` which we route to onClose, and focus returns to whatever opened it. No blocking browser prompts.
export default function FundraisingDialog({title,description,onClose,children,idPrefix='fr-dialog'}){
  const ref=useRef(null),titleId=`${idPrefix}-title`,descriptionId=`${idPrefix}-description`;
  // A save refused for a merged person: offer the survivor in a new tab, so what was typed here stays.
  const [survivor,setSurvivor]=useState(null);
  useEffect(()=>subscribeProductionSession(event=>{
    if(event.type==='party-merged')setSurvivor(readLink(`?id=${encodeURIComponent(event.survivorPartyId)}`).id);
  }),[]);
  useEffect(()=>{
    const node=ref.current;
    if(!node)return undefined;
    const opener=typeof document!=='undefined'?document.activeElement:null;
    if(typeof node.showModal==='function'){if(!node.open)node.showModal();}else node.setAttribute('open','');
    (node.querySelector('[data-autofocus]')||node.querySelector('textarea,input,select,button'))?.focus?.();
    return()=>{
      if(node.open&&typeof node.close==='function')node.close();
      if(opener?.isConnected)opener.focus?.();
    };
  },[]);
  return <dialog ref={ref} className="fr-dialog" aria-labelledby={titleId} aria-describedby={description?descriptionId:undefined}
    onSubmitCapture={()=>setSurvivor(null)} onCancel={event=>{event.preventDefault();onClose?.();}}>
    <header className="fr-dialog-head"><h2 id={titleId}>{title}</h2><button type="button" className="fr-close" aria-label="Close dialog" onClick={()=>onClose?.()}>Close</button></header>
    {description?<p id={descriptionId}>{description}</p>:null}
    {children}
    {survivor?<p><a href={linkPath(globalThis.location?.href??'/','people',survivor)} target="_blank" rel="noopener">Open the current record (opens in a new tab)</a></p>:null}
  </dialog>;
}
