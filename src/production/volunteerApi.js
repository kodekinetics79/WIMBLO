const allows=(module,action)=>Array.isArray(module?.capabilities)?module.capabilities.includes(action):module?.capabilities?.[action]===true;
export function volunteerAccess(modules=[],role=null){
 const core=modules.find(item=>item.code==='core'),pack=modules.find(item=>item.code==='volunteer');
 const readable=module=>['enabled','suspended','retiring'].includes(module?.state)&&module?.implementationStatus!=='unavailable'&&allows(module,'read');
 const visible=['owner','admin','staff','viewer'].includes(role)&&readable(core)&&readable(pack);
 const frozen=visible&&[core,pack].some(item=>['suspended','retiring'].includes(item?.state));
 const writable=visible&&!frozen&&['owner','admin','staff'].includes(role)&&allows(core,'write')&&allows(pack,'write');
 return {visible,readOnly:visible&&!writable,writable,admin:writable&&['owner','admin'].includes(role)&&allows(pack,'admin')&&allows(core,'admin'),state:pack?.state??null,frozen,helper:role==='helper',role};
}
export function describeVolunteerError(error){
 const status=error?.status??0,code=error?.code??'';
 if(error?.name==='AbortError')return {kind:'aborted',message:''};
 if(status===409||code.endsWith('CONFLICT'))return {kind:'conflict',message:'This record changed. Reload the latest records before retrying.'};
 if(code==='MODULE_UNAVAILABLE')return {kind:'unavailable',message:'Volunteer is not available for this organization.'};
 if(status===401)return {kind:'denied',message:'Sign in again before continuing.'};
 if(status===403||code.endsWith('ISOLATION'))return {kind:'denied',message:error.message||'You do not have access to this Volunteer action.'};
 if(status===404||code.endsWith('NOT_FOUND'))return {kind:'not-found',message:'The record or volunteer link was not found. The link may have expired or been revoked.'};
 return {kind:status===400?'invalid':'error',message:error?.message||'Volunteer could not be loaded. Retry to check the latest records.'};
}
const incomplete=()=>{throw new Error('The server returned an incomplete Volunteer response.');};
const record=(value,key)=>value?.[key]&&typeof value[key]==='object'?value[key]:incomplete();
export function validateVolunteerWorkspace(value){
 for(const key of ['profiles','opportunities','shifts','reservations','claims','timeEntries','reminders','events'])if(!Array.isArray(value?.[key]))incomplete();
 return value;
}
export function createVolunteerApi(client){
 if(typeof client?.request!=='function')throw new TypeError('A production API client is required.');
 const send=(path,body,options={})=>client.request(`/volunteer${path}`,{...options,method:'POST',body});
 const self=(path,token,body,options={})=>client.request(`/volunteer/self${path}`,{...options,method:body===undefined?'GET':'POST',body,headers:{...options.headers,'X-Volunteer-Token':token}});
 const id=encodeURIComponent;
 return Object.freeze({
  workspace:async options=>validateVolunteerWorkspace(await client.request('/volunteer/workspace',options)),
  createProfile:async(body,options)=>record(await send('/profiles',body,options),'profile'),
  createOpportunity:async(body,options)=>record(await send('/opportunities',body,options),'opportunity'),
  createShift:async(body,options)=>record(await send('/shifts',body,options),'shift'),
  reserve:async(shiftId,body,options)=>record(await send(`/shifts/${id(shiftId)}/reservations`,body,options),'reservation'),
  cancelReservation:async(reservationId,body,options)=>record(await send(`/reservations/${id(reservationId)}/cancel`,body,options),'reservation'),
  promoteReservation:async(reservationId,body,options)=>record(await send(`/reservations/${id(reservationId)}/promote`,body,options),'reservation'),
  decideClaim:async(claimId,body,options)=>record(await send(`/claims/${id(claimId)}/decision`,body,options),'decision'),
  recordTime:async(body,options)=>record(await send('/time',body,options),'timeEntry'),
  configureReminders:async(shiftId,body,options)=>{const response=await send(`/shifts/${id(shiftId)}/reminders`,body,options);record(response,'shift');record(response,'provider');return response;},
  issueAccessLink:async(body,options)=>{const response=await send('/access-links',body,options);record(response,'accessLink');if(typeof response.linkPath!=='string')incomplete();return response;},
  revokeAccessLink:async(linkId,body,options)=>record(await send(`/access-links/${id(linkId)}/revoke`,body,options),'accessLink'),
  selfService:async(token,options)=>{const response=await self('',token,undefined,options);record(response,'profile');for(const key of ['reservations','shifts','claims','reminders'])if(!Array.isArray(response[key]))incomplete();return response;},
  selfReserve:async(token,body,options)=>record(await self('/reservations',token,body,options),'reservation'),
  selfCancel:async(token,reservationId,body,options)=>record(await self(`/reservations/${id(reservationId)}/cancel`,token,body,options),'reservation'),
  selfClaim:async(token,body,options)=>record(await self('/claims',token,body,options),'claim'),
  selfConsent:async(token,body,options)=>record(await self('/consent',token,body,options),'consent')
 });
}
