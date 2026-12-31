import React,{useEffect,useState} from 'react';
import {installHint} from './installHint.js';
import './InstallHint.css';

const DISMISSED='wimblo.installHint.dismissed';
// The browser offers installing once, early, often before the screen that shows the hint exists. Keep the offer.
let offer=null;
const listeners=new Set();
const announce=value=>{offer=value;listeners.forEach(listener=>listener(value));};
const matches=query=>typeof window!=='undefined'&&Boolean(window.matchMedia?.(query).matches);
if(typeof window!=='undefined'&&window.addEventListener){
 // The browser's own install banner is held back only where the hint below replaces it.
 window.addEventListener('beforeinstallprompt',event=>{if(!matches('(pointer: coarse)')||!matches('(max-width: 900px)'))return;event.preventDefault();announce(event);});
 window.addEventListener('appinstalled',()=>announce(null));
}
// A browser may refuse storage; the hint then returns next visit, which is harmless.
const stored=()=>{try{return window.localStorage.getItem(DISMISSED)==='1';}catch{return false;}};

export default function InstallHint(){
 const [prompt,setPrompt]=useState(offer),[dismissed,setDismissed]=useState(stored);
 useEffect(()=>{listeners.add(setPrompt);setPrompt(offer);return()=>listeners.delete(setPrompt);},[]);
 const hint=typeof window==='undefined'?null:installHint({userAgent:window.navigator?.userAgent||'',touch:matches('(pointer: coarse)'),narrow:matches('(max-width: 900px)'),
  installed:matches('(display-mode: standalone)')||window.navigator?.standalone===true,dismissed,canPrompt:Boolean(prompt)});
 if(!hint)return null;
 function dismiss(){try{window.localStorage.setItem(DISMISSED,'1');}catch{/* see stored */}setDismissed(true);}
 // An offer can be used once, whatever the answer.
 async function add(){const current=prompt;announce(null);await current.prompt();if((await current.userChoice)?.outcome==='accepted')dismiss();}
 return <aside className="install-hint" aria-label="Add Wimblo to your home screen">
  <p>{hint.text}</p>
  <div>{hint.button?<button type="button" className="prod-secondary" onClick={add}>Add to home screen</button>:null}
   <button type="button" className="prod-quiet" onClick={dismiss}>Not now</button></div>
 </aside>;
}
