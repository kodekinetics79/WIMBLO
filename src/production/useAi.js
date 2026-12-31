import {useEffect,useRef,useState} from 'react';

// Whether AI help can be used here. Null while unknown, and when the server refuses: the screen then shows nothing extra.
export function useAiStatus(client){
 const [status,setStatus]=useState(null);
 useEffect(()=>{
  let current=true;
  setStatus(null);
  if(client.synthetic!==true)Promise.resolve(client.request('/ai/status')).then(result=>{if(current&&result?.enabled&&result.available)setStatus(result);}).catch(()=>{});
  return()=>{current=false;};
 },[client]);
 return status;
}

// One request at a time. An answer that arrives after the screen has moved on is dropped.
export function useAiRequest(client){
 const [state,setState]=useState({busy:false,result:null,error:''});
 const controller=useRef(null);
 useEffect(()=>()=>controller.current?.abort(),[client]);
 async function ask(path,body){
  controller.current?.abort();
  const own=new AbortController();controller.current=own;
  setState({busy:true,result:null,error:''});
  try{
   const result=await client.request(path,{method:'POST',body,signal:own.signal});
   if(controller.current===own)setState({busy:false,result,error:''});
  }catch(error){
   if(controller.current===own&&!own.signal.aborted)setState({busy:false,result:null,error:error.message||'AI help could not answer. Try again.'});
  }
 }
 return [state,ask];
}
