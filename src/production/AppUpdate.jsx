import React,{useEffect,useState} from 'react';
import {newerRelease} from './appRelease.js';
import './InstallHint.css';

// An installed app can stay open for days, across releases that change the database. It asks each time it is
// brought back to the front, and leaves reloading to the person, who may be halfway through typing.
export default function AppUpdate(){
 const [available,setAvailable]=useState(false);
 useEffect(()=>{
  // Keeps the offline page only: see public/sw.js. A browser that refuses simply has no offline page.
  globalThis.navigator?.serviceWorker?.register('/sw.js').catch(()=>{});
  const current=document.querySelector('script[type="module"][src^="/assets/"]')?.getAttribute('src');
  async function check(){
   if(document.visibilityState!=='visible')return;
   try{const response=await fetch('/',{cache:'no-store'});if(response.ok&&newerRelease(current,await response.text()))setAvailable(true);}
   catch{/* offline: asked again next time */}
  }
  document.addEventListener('visibilitychange',check);
  return()=>document.removeEventListener('visibilitychange',check);
 },[]);
 if(!available)return null;
 return <aside className="install-hint app-update" role="status">
  <p>Wimblo has been updated. Finish what you’re typing, then reload.</p>
  <div><button type="button" className="prod-secondary" onClick={()=>window.location.reload()}>Reload</button></div>
 </aside>;
}
