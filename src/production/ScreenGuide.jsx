import React,{useEffect,useRef,useState} from 'react';
import {guideTasks,screenGuide} from './screenGuide.js';
import {useWording} from './wording.jsx';
import './ScreenGuide.css';

export const GUIDE_EVENT='wimblo:guide';

export function findTarget(buttons,label){
 return [...buttons].find(button=>!button.closest('.prod-guide')&&button.textContent.trim()===label)??null;
}

// Walks one job a step at a time and outlines the button to press. It only points; the person presses.
export function Coach({task,step,onStep,onClose,away,takeMeThere}){
 const current=task.steps[step],last=step===task.steps.length-1;
 const [missing,setMissing]=useState(false);
 const card=useRef(null);
 // Starting a job usually removes the button that was pressed, so put the keyboard and screen reader on the steps.
 useEffect(()=>{card.current?.focus({preventScroll:true});},[]);
 useEffect(()=>{
  setMissing(false);
  const main=document.getElementById('production-main');
  if(!current.press||!main)return undefined;
  let target=null,timer;
  const mark=()=>{
   const next=findTarget(main.querySelectorAll('button'),current.press);
   clearTimeout(timer);
   // Screens load in pieces, so wait before saying the button is not there.
   if(!next)timer=setTimeout(()=>setMissing(true),2500);
   else setMissing(false);
   if(next===target)return;
   target?.removeAttribute('data-guide-target');
   target=next;
   target?.setAttribute('data-guide-target','');
   target?.scrollIntoView?.({block:'center'});
  };
  mark();
  const observer=new MutationObserver(mark);
  observer.observe(main,{childList:true,subtree:true,characterData:true});
  const pressed=event=>{if(!last&&target?.contains(event.target))onStep(step+1);};
  // Capture, so the press is seen before the screen reacts and the button is gone.
  document.addEventListener('click',pressed,true);
  return()=>{clearTimeout(timer);observer.disconnect();document.removeEventListener('click',pressed,true);target?.removeAttribute('data-guide-target');};
 },[task.id,step]);

 return <aside ref={card} tabIndex={-1} className="prod-guide prod-guide-coach" aria-label={`Help: ${task.label}`}>
  <header><strong>{task.label}</strong><button type="button" className="prod-quiet" onClick={onClose}>Close help</button></header>
  <div aria-live="polite">
   <p className="prod-guide-count">Step {step+1} of {task.steps.length}</p>
   <p>{current.text}</p>
   {away?<p className="prod-guide-note">You are on a different screen now.</p>
    :missing?<p className="prod-guide-note">That button is not on this screen. Your role may not include it, or this feature may still need to be set up.</p>:null}
  </div>
  <div className="prod-guide-actions">
   {away?<button type="button" className="prod-secondary" onClick={takeMeThere}>Take me back</button>:null}
   {step?<button type="button" className="prod-secondary" onClick={()=>onStep(step-1)}>Back</button>:null}
   {last?<button type="button" className="prod-primary" onClick={onClose}>Done</button>:<button type="button" className="prod-primary" onClick={()=>onStep(step+1)}>Next step</button>}
  </div>
 </aside>;
}

export default function ScreenGuide({route,navigation,role,canImport,navigate}){
 const {terms}=useWording();
 const [open,setOpen]=useState(false),[active,setActive]=useState(null);
 const toggle=useRef(null);
 const tasks=guideTasks(navigation,terms,{canImport,role});
 const here=screenGuide(terms)[route];
 const task=active?tasks.find(item=>item.id===active.id):null;
 const start=next=>{
  setOpen(false);
  if(next.screen!==route)navigate(next.screen,false);
  setActive({id:next.id,step:0});
 };
 // Home's job buttons ask for help by task id.
 const latest=useRef(null);
 latest.current=id=>{const next=tasks.find(item=>item.id===id);if(next)start(next);};
 useEffect(()=>{
  const asked=event=>latest.current(event.detail);
  window.addEventListener(GUIDE_EVENT,asked);
  return()=>window.removeEventListener(GUIDE_EVENT,asked);
 },[]);
 useEffect(()=>{setOpen(false);},[route]);

 const list=(title,items)=>items.length?<div>
  <h3>{title}</h3>
  <ul>{items.map(item=><li key={item.id}><button type="button" className="prod-secondary" onClick={()=>start(item)}>{item.label}</button></li>)}</ul>
 </div>:null;

 return <>
  {here?<div className="prod-guide prod-guide-bar">
   <p>{here.about}</p>
   {tasks.length?<button type="button" ref={toggle} className="prod-secondary" aria-expanded={open} aria-controls="prod-guide-panel" onClick={()=>setOpen(value=>!value)}>How do I…?</button>:null}
  </div>:null}
  {open?<section id="prod-guide-panel" className="prod-guide prod-guide-panel" aria-label="How do I…?"
   onKeyDown={event=>{if(event.key==='Escape'){setOpen(false);toggle.current?.focus();}}}>
   <p>Choose what you want to do. We will take you there and point to each button.</p>
   {list('On this screen',tasks.filter(item=>item.screen===route))}
   {list(tasks.some(item=>item.screen===route)?'Somewhere else':'What you can do',tasks.filter(item=>item.screen!==route))}
  </section>:null}
  {task?<Coach key={task.id} task={task} step={Math.min(active.step,task.steps.length-1)} onStep={step=>setActive({id:task.id,step})} onClose={()=>setActive(null)}
   away={task.screen!==route} takeMeThere={()=>navigate(task.screen,false)}/>:null}
 </>;
}
