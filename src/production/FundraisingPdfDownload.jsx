import React,{useMemo,useRef,useState} from 'react';
import {inlineError} from './FundraisingStates.jsx';
import {createFundraisingApi,describeFundraisingError} from './fundraisingApi.js';

// Downloads the stored PDF of an issued document. The server makes it once and returns the same bytes afterwards.
export default function FundraisingPdfDownload({client,access,collection,documentId,fileName}){
  const api=useMemo(()=>createFundraisingApi(client),[client]),[state,setState]=useState({busy:false,message:'',error:null}),busyRef=useRef(false);
  if(client.synthetic||!access.canExport||!['owner','admin','staff'].includes(access.role))return null;
  async function download(){
    if(busyRef.current)return;
    busyRef.current=true;setState({busy:true,message:'Preparing the PDF…',error:null});
    try{
      const url=URL.createObjectURL(await api.downloadPdf(collection,documentId)),anchor=document.createElement('a');
      anchor.href=url;anchor.download=fileName;document.body.append(anchor);anchor.click();anchor.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
      setState({busy:false,message:'PDF downloaded.',error:null});
    }catch(error){
      setState({busy:false,message:'',error:describeFundraisingError(error)});
    }finally{busyRef.current=false;}
  }
  return <div className="fr-actions fr-no-print">
    <button type="button" className="prod-secondary" aria-disabled={state.busy} onClick={download}>Download PDF</button>
    <span role="status">{state.message}</span>
    {inlineError(state.error)}
  </div>;
}
