import {SIGN_IN_AGAIN} from '../../shared/signInAgain.js';

let csrfToken='';
const sessionListeners=new Set();

export class ProductionApiError extends Error{
 constructor(message,{status=0,code='REQUEST_FAILED',survivorPartyId}={}){super(message);this.name='ProductionApiError';this.status=status;this.code=code;if(survivorPartyId)this.survivorPartyId=survivorPartyId;}
}

export const setProductionCsrf=value=>{csrfToken=typeof value==='string'?value:'';};
export const clearProductionSession=()=>{csrfToken='';};
export const hasProductionCsrf=()=>Boolean(csrfToken);
export const subscribeProductionSession=listener=>{sessionListeners.add(listener);return()=>sessionListeners.delete(listener);};

const mutation=method=>!['GET','HEAD','OPTIONS'].includes(method);

export async function productionRequest(path,{method='GET',body,headers={},signal,response='json'}={}){
 const verb=String(method).toUpperCase(),requestHeaders={...headers};
 let payload=body;
 if(body!==undefined&&typeof body!=='string'&&!(body instanceof ArrayBuffer)&&!ArrayBuffer.isView(body)&&!(typeof Blob!=='undefined'&&body instanceof Blob)&&!(typeof FormData!=='undefined'&&body instanceof FormData)){
  requestHeaders['Content-Type']='application/json';payload=JSON.stringify(body);
 }
 if(mutation(verb)&&csrfToken)requestHeaders['X-CSRF-Token']=csrfToken;
 // A session is known by its token: a refusal that belongs to an earlier session must not end the current one.
 const sentUnder=csrfToken;
 let result;
 try{result=await fetch(`/api${path}`,{method:verb,credentials:'same-origin',headers:requestHeaders,body:payload,signal});}
 catch(error){if(error?.name==='AbortError')throw error;throw new ProductionApiError('The workspace could not be reached.',{code:'NETWORK_ERROR'});}
 const type=result.headers.get('content-type')||'';
 let data=null;
 try{data=response==='blob'&&result.ok?await result.blob():response==='text'||type.includes('text/csv')?await result.text():result.status===204?null:await result.json();}
 catch{throw new ProductionApiError('The server returned an unreadable response.',{status:result.status,code:'UNREADABLE_RESPONSE'});}
 if(!result.ok){if(result.status===401&&sentUnder&&sentUnder===csrfToken){clearProductionSession();for(const listener of sessionListeners)listener({type:'expired'});}if(data?.code===SIGN_IN_AGAIN&&sentUnder===csrfToken)for(const listener of sessionListeners)listener({type:'sign-in-again'});if(data?.code==='PARTY_MERGED'&&data.survivorPartyId&&sentUnder===csrfToken)for(const listener of sessionListeners)listener({type:'party-merged',survivorPartyId:data.survivorPartyId});throw new ProductionApiError(data?.error||'Request was refused.',{status:result.status,code:data?.code||'REQUEST_REFUSED',survivorPartyId:data?.code==='PARTY_MERGED'?data.survivorPartyId:undefined});}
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

export const productionApi=Object.freeze({request:productionRequest,listAuditEvents,listPlatformActions,upload:uploadDocument,download:downloadDocument,restore:restoreProductionSession,setCsrf:setProductionCsrf,clear:clearProductionSession,subscribeSession:subscribeProductionSession,synthetic:false});
