import React,{useState} from 'react';

// The codes shown once, with two ways to keep them. The file is made in the page; nothing is sent anywhere.
export default function RecoveryCodes({codes}){
 const [note,setNote]=useState('');
 const text=codes.join('\n')+'\n';
 async function copy(){
  try{await navigator.clipboard.writeText(text);setNote('Codes copied.');}
  catch{setNote('Copy failed. Select the codes and copy them.');}
 }
 function download(){
  const url=URL.createObjectURL(new Blob([text],{type:'text/plain;charset=utf-8'})),anchor=document.createElement('a');
  anchor.href=url;anchor.download='wimblo-recovery-codes.txt';anchor.click();
  setTimeout(()=>URL.revokeObjectURL(url),0);
 }
 return <>
  <ul className="recovery-codes">{codes.map(value=><li key={value}><code>{value}</code></li>)}</ul>
  <div className="recovery-actions">
   <button type="button" className="prod-secondary" onClick={copy}>Copy codes</button>
   <button type="button" className="prod-secondary" onClick={download}>Download codes</button>
   <span role="status">{note}</span>
  </div>
 </>;
}
