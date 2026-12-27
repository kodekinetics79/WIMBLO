import React,{useEffect,useMemo,useRef,useState} from 'react';
import {inlineError} from './FundraisingStates.jsx';
import {createFundraisingApi,describeFundraisingError} from './fundraisingApi.js';

const NOTES={
  held:'This receipt cannot be emailed: this donor is marked do not contact.',
  deceased:'This receipt cannot be emailed: this donor is recorded as deceased.',
  none:'This receipt cannot be emailed: there is no email address on file for this donor, or none is marked primary.'
};
const takeFocus=element=>element?.focus();

// Emails an issued receipt to the donor's address on file. The sender sees the address and confirms before anything leaves.
export default function FundraisingEmailReceipt({client,access,collection,documentId,seed}){
  const api=useMemo(()=>createFundraisingApi(client),[client]);
  const allowed=!client.synthetic&&access.canExport&&['owner','admin','staff'].includes(access.role);
  const [recipient,setRecipient]=useState(seed??null),[state,setState]=useState({confirming:false,answered:false,busy:false,message:'',error:null}),busyRef=useRef(false);
  useEffect(()=>{
    if(!allowed||seed)return undefined;
    let current=true;
    api.emailRecipient(collection,documentId).then(found=>{if(current)setRecipient(found);},error=>{
      // Not found: email is not set up for this workspace, so there is nothing to offer.
      const described=describeFundraisingError(error);
      if(current&&described.kind!=='not-found')setState(previous=>({...previous,error:described}));
    });
    return ()=>{current=false;};
  },[api,allowed,collection,documentId,seed]);
  if(!allowed)return null;
  if(!recipient)return state.error?<div className="fr-no-print">{inlineError(state.error)}</div>:null;
  const {confirming,answered,busy,message,error}=state;
  if(!recipient.email)return <div className="fr-no-print">
    {error?<div ref={takeFocus} tabIndex={-1}>{inlineError(error)}</div>:null}
    <p className="fr-note">{NOTES[recipient.reason]??NOTES.none}</p>
  </div>;
  async function send(){
    if(busyRef.current)return;
    busyRef.current=true;setState({confirming:true,busy:true,message:'Sending…',error:null});
    try{
      const sent=await api.emailDocument(collection,documentId,{contactId:recipient.contactId,contactVersion:recipient.contactVersion});
      setState({confirming:false,answered:true,busy:false,message:`Sent to ${sent.email}.`,error:null});
    }catch(failure){
      setState({confirming:false,answered:true,busy:false,message:'',error:describeFundraisingError(failure)});
      // The address may have changed since it was shown.
      api.emailRecipient(collection,documentId).then(setRecipient,()=>{});
    }finally{busyRef.current=false;}
  }
  return <div className="fr-actions fr-no-print">
    {confirming?<>
      <span>Email this receipt to <strong>{recipient.email}</strong>? The emailed copy is not signed.</span>
      <button type="button" className="prod-secondary" aria-disabled={busy} onClick={send}>Send</button>
      <button type="button" className="prod-secondary" autoFocus aria-disabled={busy} onClick={()=>{if(!busyRef.current)setState({confirming:false,answered:true,busy:false,message:'',error:null});}}>Cancel</button>
    </>:<button type="button" className="prod-secondary" autoFocus={answered} onClick={()=>setState({confirming:true,answered:false,busy:false,message:'',error:null})}>Email to donor</button>}
    <span role="status">{message}</span>
    {inlineError(error)}
  </div>;
}
