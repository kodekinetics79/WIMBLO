import React,{useState} from 'react';

// The record ID is only needed to link rows in a CSV import, so it stays out of sight until someone asks for it.
export default function CopyRecordId({recordId}){
 const [result,setResult]=useState('');
 async function copy(){
  try{await navigator.clipboard.writeText(recordId);setResult('copied');}
  catch{setResult('blocked');}
 }
 return <div className="constituent-party-id copy-record-id">
  <button type="button" className="prod-quiet" title="Use it to link rows in a CSV import" onClick={copy}>Copy record ID</button>
  <span role="status">{result==='copied'?'Record ID copied.':result==='blocked'?<>This browser did not allow copying. Select and copy this record ID: <code>{recordId}</code></>:null}</span>
 </div>;
}
