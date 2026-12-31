import {SIGN_IN_AGAIN} from '../../shared/signInAgain.js';

let csrfToken='';
const sessionListeners=new Set();

export class ProductionApiError extends Error{
 constructor(message,{status=0,code='REQUEST_FAILED',survivorPartyId}={}){super(message);this.name='ProductionApiError';this.status=status;this.code=code;if(survivorPartyId)this.survivorPartyId=survivorPartyId;}
}

export const setProductionCsrf=value=>{csrfToken=typeof value==='string'?value:'';};
export const clearProductionSession=()=>{csrfToken='';wake('drop');};
export const hasProductionCsrf=()=>Boolean(csrfToken);
export const subscribeProductionSession=listener=>{sessionListeners.add(listener);return()=>sessionListeners.delete(listener);};

const mutation=method=>!['GET','HEAD','OPTIONS'].includes(method);
const emit=event=>{for(const listener of sessionListeners)listener(event);};
const aborted=()=>new DOMException('The operation was aborted.','AbortError');
function until(promise,signal){
 if(!signal)return promise;
 return new Promise((resolve,reject)=>{
  if(signal.aborted){reject(aborted());return;}
  const stop=()=>reject(aborted());
  signal.addEventListener('abort',stop,{once:true});
  promise.then(value=>{signal.removeEventListener('abort',stop);resolve(value);},error=>{signal.removeEventListener('abort',stop);reject(error);});
 });
}

// While a person confirms their sign-in, the cookie can briefly name a session in another workspace. Until that is put
// right, every request except the confirmation's own waits here, so nothing is read from or written to the wrong one.
let gate=null;
export function holdProductionRequests(){
 let open,cancel;
 const own=new Promise((resolve,reject)=>{open=resolve;cancel=reject;});
 own.catch(()=>{});
 gate=own;
 return (proceed=true)=>{if(gate===own)gate=null;if(proceed)open();else cancel(aborted());};
}

// The server refuses a stale sign-in before it does any work, so the same request can safely be sent again. While an
// open workspace offers to confirm the sign-in, a refused request waits here and is then sent once more. If the person
// declines, a save or a download fails so its screen keeps what was typed; a screen that is only loading keeps waiting.
let parking=false,confirmations=0,drops=0;
const waiting=new Set();
const wake=answer=>{if(answer==='drop')drops++;for(const item of [...waiting])if(answer!=='declined'||!item.loading){waiting.delete(item);item.resume(answer);}};
export function holdStaleProductionRequests(){parking=true;return()=>{parking=false;wake('drop');};}
export function productionSignInConfirmed(){confirmations++;wake('confirmed');}
export function productionSignInDeclined(){wake('declined');}
// A screen that gives up on a slow request must not give up on one that is only waiting for the person.
export const productionAwaitingSignIn=()=>waiting.size>0;
// A status no screen reads as "access removed", so a form refused this way is never closed or cleared.
const UNCONFIRMED=440;

export async function productionRequest(path,options={}){
 const {method='GET',body,headers={},signal,response='json',proof=false}=options;
 if(gate&&!proof)await until(gate,signal);
 const verb=String(method).toUpperCase(),requestHeaders={...headers};
 let payload=body;
 if(body!==undefined&&typeof body!=='string'&&!(body instanceof ArrayBuffer)&&!ArrayBuffer.isView(body)&&!(typeof Blob!=='undefined'&&body instanceof Blob)&&!(typeof FormData!=='undefined'&&body instanceof FormData)){
  requestHeaders['Content-Type']='application/json';payload=JSON.stringify(body);
 }
 if(mutation(verb)&&csrfToken)requestHeaders['X-CSRF-Token']=csrfToken;
 // A session is known by its token: a refusal that belongs to an earlier session must not end the current one.
 const sentUnder=csrfToken,seen=confirmations,dropped=drops;
 let result;
 try{result=await fetch(`/api${path}`,{method:verb,credentials:'same-origin',headers:requestHeaders,body:payload,signal});}
 catch(error){if(error?.name==='AbortError')throw error;throw new ProductionApiError('The workspace could not be reached.',{code:'NETWORK_ERROR'});}
 const type=result.headers.get('content-type')||'';
 let data=null;
 try{data=response==='blob'&&result.ok?await result.blob():response==='text'||type.includes('text/csv')?await result.text():result.status===204?null:await result.json();}
 catch{throw new ProductionApiError('The server returned an unreadable response.',{status:result.status,code:'UNREADABLE_RESPONSE'});}
 if(!result.ok){
  const refusal=new ProductionApiError(data?.error||'Request was refused.',{status:result.status,code:data?.code||'REQUEST_REFUSED',survivorPartyId:data?.code==='PARTY_MERGED'?data.survivorPartyId:undefined});
  // A refused proof is a wrong password or code. It says nothing about the session the page is using.
  if(proof)throw refusal;
  const stale=data?.code===SIGN_IN_AGAIN&&parking&&dropped===drops;
  // Sent before a confirmation and refused after it: simply send it again.
  if(stale&&seen!==confirmations)return productionRequest(path,options);
  if(result.status===401&&sentUnder&&sentUnder===csrfToken){clearProductionSession();emit({type:'expired'});}
  if(data?.code===SIGN_IN_AGAIN&&sentUnder===csrfToken){
   const later=stale&&new Promise(resume=>waiting.add({resume,loading:verb==='GET'&&response==='json'}));
   emit({type:'sign-in-again',write:mutation(verb)});
   if(later){
    const answer=await until(later,signal);
    if(answer==='confirmed')return productionRequest(path,options);
    if(answer==='drop')throw aborted();
    throw new ProductionApiError(refusal.message,{status:UNCONFIRMED,code:SIGN_IN_AGAIN});
   }
  }
  if(data?.code==='PARTY_MERGED'&&data.survivorPartyId&&sentUnder===csrfToken)emit({type:'party-merged',survivorPartyId:data.survivorPartyId});
  throw refusal;
 }
 if(data?.csrfToken)setProductionCsrf(data.csrfToken);
 return data;
}

export async function restoreProductionSession({signal}={}){
 const session=await productionRequest('/auth/me',{signal});
 if(!session?.csrfToken)throw new ProductionApiError('The session could not restore write protection.',{status:500,code:'CSRF_UNAVAILABLE'});
 setProductionCsrf(session.csrfToken);return session;
}

const uploadDocument=(path,{bytes,query={},signal}={})=>productionRequest(`${path}?${new URLSearchParams(query)}`,{method:'POST',body:bytes,headers:{'Content-Type':'application/octet-stream'},signal});
const downloadDocument=(path,{signal}={})=>productionRequest(path,{response:'blob',signal});

const listAuditEvents=({cursor,signal}={})=>productionRequest(`/crm/audit?limit=25${cursor?'&cursor='+encodeURIComponent(cursor):''}`,{signal});

const listPlatformActions=({signal}={})=>productionRequest('/crm/audit/platform',{signal});

export const productionApi=Object.freeze({request:productionRequest,listAuditEvents,listPlatformActions,upload:uploadDocument,download:downloadDocument,restore:restoreProductionSession,setCsrf:setProductionCsrf,clear:clearProductionSession,subscribeSession:subscribeProductionSession,holdRequests:holdProductionRequests,holdStale:holdStaleProductionRequests,confirmed:productionSignInConfirmed,declined:productionSignInDeclined,awaitingSignIn:productionAwaitingSignIn,synthetic:false});
