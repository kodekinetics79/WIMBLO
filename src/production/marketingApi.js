const allows=(module,action)=>Array.isArray(module?.capabilities)?module.capabilities.includes(action):module?.capabilities?.[action]===true;
export function marketingAccess(modules=[],role=null){
 const marketing=modules.find(item=>item.code==='marketing'),core=modules.find(item=>item.code==='core');
 const canRead=allows(marketing,'read')&&allows(core,'read'),frozen=canRead&&['suspended','retiring'].includes(marketing?.state),staff=['owner','admin','staff'].includes(role),admin=['owner','admin'].includes(role);
 return {canRead,canWrite:canRead&&!frozen&&staff&&allows(marketing,'write')&&allows(core,'write'),canAdmin:canRead&&!frozen&&admin&&allows(marketing,'write')&&allows(core,'write'),readOnly:canRead&&(!staff||frozen),state:marketing?.state??null};
}
export function describeMarketingError(error){
 const status=error?.status??0,message=typeof error?.message==='string'?error.message:'';
 if(error?.name==='AbortError')return {kind:'aborted',message:'',status};
 if(status===409||error?.code==='CONFLICT')return {kind:'conflict',message:'The reviewed campaign or source changed. Reload before retrying.',status};
 if(status===403||error?.code==='ISOLATION')
  return error?.code==='MODULE_UNAVAILABLE'?{kind:'unavailable',message:'Marketing is not available for this organization.',status}:{kind:'forbidden',message:'You do not have access to this Marketing action.',status};
 if(status===404)return {kind:'not-found',message:'The requested Marketing record was not found.',status};
 if(status===400)return {kind:'invalid',message:message||'The request was not accepted.',status};
 return {kind:'error',message:message||'Marketing is temporarily unavailable.',status};
}
const query=values=>{const params=new URLSearchParams();for(const [key,value] of Object.entries(values||{}))if(value!==undefined&&value!==null&&value!=='')params.set(key,String(value));const text=params.toString();return text?`?${text}`:'';};
export function createMarketingApi(client){
 const get=(path,values,options={})=>client.request(`/marketing${path}${query(values)}`,options);
 const send=(method,path,body,options)=>client.request(`/marketing${path}`,{method,body,...options});
 return Object.freeze({
  overview:async options=>get('/',null,options),
  providerStatus:async options=>(await get('/provider',null,options)).provider,
  listAudiences:async(options={})=>(await get('/audiences',{limit:100},options)).audiences||[],
  createAudience:async(body,options)=>(await send('POST','/audiences',body,options)).audience,
  updateAudience:async(id,body,options)=>(await send('PATCH',`/audiences/${id}`,body,options)).audience,
  previewAudience:async(id,values,options)=>get(`/audiences/${id}/preview`,values,options),
  listTemplates:async(options={})=>(await get('/templates',{limit:100},options)).templates||[],
  createTemplate:async(body,options)=>(await send('POST','/templates',body,options)).template,
  createCampaign:async(body,options)=>(await send('POST','/campaigns',body,options)).campaign,
  prepareCampaign:async(id,body,options)=>send('POST',`/campaigns/${id}/prepare`,body,options),
  getCampaign:async(id,options)=>get(`/campaigns/${id}`,null,options),
  executeCampaign:async(id,body,idempotencyKey,options={})=>send('POST',`/campaigns/${id}/execute`,body,{...options,headers:{...options.headers,'Idempotency-Key':idempotencyKey}}),
  recordConsent:async(body,options)=>(await send('POST','/consent',body,options)).consent,
  recordSuppression:async(body,options)=>(await send('POST','/suppressions',body,options)).suppression
 });
}
