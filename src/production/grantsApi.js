import {signInAgain} from '../../shared/signInAgain.js';
// Client for /api/grants. Every real route wraps its body ({grants,nextCursor}, {grant}, {milestone,events}...), so this module unwraps in one place
// and the screens never touch the envelope. It never makes a request itself: it only calls the injected client, which is the production
// client or the offline synthetic client.

const allows=(module,action)=>Array.isArray(module?.capabilities)?module.capabilities.includes(action):module?.capabilities?.[action]===true;
const STAFF=['owner','admin','staff'],ADMIN=['owner','admin'],FROZEN=['suspended','retiring'];

// What the signed-in member may do. `visible` needs read on grants and core and a pack that is not disabled. Writes also need write on both packs
// (the server checks both), a staff-or-above role and a pack that is neither suspended nor retiring. `admin` (owner/admin) only counts while writable.
export function grantsAccess(modules,role=null){
  const list=Array.isArray(modules)?modules:[],pack=list.find(item=>item.code==='grants'),core=list.find(item=>item.code==='core'),state=pack?.state??null;
  const visible=allows(pack,'read')&&allows(core,'read')&&state!=='disabled',frozen=visible&&FROZEN.includes(state);
  const writable=visible&&!frozen&&allows(pack,'write')&&allows(core,'write')&&STAFF.includes(role);
  return {visible,readOnly:visible&&!writable,writable,admin:writable&&ADMIN.includes(role),state,frozen,role};
}

export function describeGrantsError(error){
  const status=error?.status??0,message=typeof error?.message==='string'?error.message:'';
  if(error?.name==='AbortError')return {kind:'aborted',message:'',status};
  if(status===409)return {kind:'conflict',message:'This record changed; reload to see the current data.',status};
  if(status===403){
    if(signInAgain(error))return {kind:'reauth',message:signInAgain(error),status};
    if(String(error?.code).startsWith('FUNCTION_'))return {kind:'refused',message,status};
    if(error?.code==='MODULE_UNAVAILABLE')return {kind:'unavailable',message:'Grants is not available for this organization.',status};
    return {kind:'forbidden',message:'You do not have access.',status};
  }
  if(status===404)return {kind:'not-found',message:'Not found or not available to your role.',status};
  if(status===400)return {kind:'invalid',message:message||'The request was not accepted.',status};
  if(error?.code==='NETWORK_ERROR')return {kind:'network',message:message||'The workspace could not be reached.',status};
  return {kind:'error',message:message||'Something went wrong.',status};
}

const query=values=>{
  const params=new URLSearchParams();
  for(const [key,value] of Object.entries(values||{}))if(value!==undefined&&value!==null&&value!=='')params.set(key,String(value));
  const text=params.toString();
  return text?`?${text}`:'';
};

const workspaceCurrency=result=>result.baseCurrency?{baseCurrency:result.baseCurrency}:{};

export function createGrantsApi(client){
  const get=(path,values,options={})=>client.request(`/grants${path}${query(values)}`,options);
  const send=(method,path,body,options={})=>client.request(`/grants${path}`,{method,body,...options});
  return Object.freeze({
    async listGrants(values,options){
      const result=await get('',values,options);
      return {grants:result.grants||[],nextCursor:result.nextCursor??null,...workspaceCurrency(result)};
    },
    async getGrant(id,options){
      const result=await get(`/${id}`,null,options);
      return {grant:result.grant,milestones:result.milestones||[],documents:result.documents||[],giftLinks:result.giftLinks||[],
        expenditures:result.expenditures||[],outcomes:result.outcomes||[],events:result.events||[],eventsTruncated:result.eventsTruncated===true,...workspaceCurrency(result)};
    },
    createGrant:async(body,options)=>(await send('POST','',body,options)).grant,
    updateGrant:async(id,body,options)=>(await send('PATCH',`/${id}`,body,options)).grant,
    changeStage:async(id,body,options)=>(await send('POST',`/${id}/stage`,body,options)).grant,
    reopenGrant:async(id,body,options)=>(await send('POST',`/${id}/reopen`,body,options)).grant,
    amendAward:async(id,body,options)=>(await send('POST',`/${id}/award`,body,options)).grant,

    uploadAvailability:(grantId,{signal}={})=>client.request('/grants/'+encodeURIComponent(grantId)+'/evidence',{signal}),
    uploadEvidence:(grantId,bytes,query,{signal}={})=>client.upload('/grants/'+encodeURIComponent(grantId)+'/evidence',{bytes,query,signal}),
    downloadEvidence:(grantId,documentId,{signal}={})=>client.download('/grants/'+encodeURIComponent(grantId)+'/evidence/'+encodeURIComponent(documentId),{signal}),
    addDocument:async(grantId,body,options)=>(await send('POST',`/${grantId}/documents`,body,options)).document,
    archiveDocument:async(id,body,options)=>(await send('POST',`/documents/${id}/archive`,body,options)).document,

    async listMilestones(values,options){
      const result=await get('/milestones',values,options);
      return {milestones:result.milestones||[],nextCursor:result.nextCursor??null};
    },
    async getMilestone(id,options){
      const result=await get(`/milestones/${id}`,null,options);
      return {milestone:result.milestone,events:result.events||[]};
    },
    createMilestone:async(grantId,body,options)=>(await send('POST',`/${grantId}/milestones`,body,options)).milestone,
    updateMilestone:async(id,body,options)=>(await send('PATCH',`/milestones/${id}`,body,options)).milestone,
    completeMilestone:async(id,body,options)=>(await send('POST',`/milestones/${id}/complete`,body,options)).milestone,
    reopenMilestone:async(id,body,options)=>(await send('POST',`/milestones/${id}/reopen`,body,options)).milestone,

    linkGift:async(grantId,body,options)=>(await send('POST',`/${grantId}/gift-links`,body,options)).giftLink,
    unlinkGift:async(linkId,body,options)=>(await send('POST',`/gift-links/${linkId}/unlink`,body,options)).giftLink,
    recordExpenditure:async(grantId,body,options)=>(await send('POST',`/${grantId}/expenditures`,body,options)).expenditure,
    reverseExpenditure:async(id,body,options)=>(await send('POST',`/expenditures/${id}/reverse`,body,options)).expenditure,
    createOutcome:async(grantId,body,options)=>(await send('POST',`/${grantId}/outcomes`,body,options)).outcome,
    // Each outcome change answers with the outcome as it now stands, its results included.
    reviseOutcome:async(grantId,id,body,options)=>(await send('POST',`/${grantId}/outcomes/${id}/revise`,body,options)).outcome,
    retireOutcome:async(grantId,id,body,options)=>(await send('POST',`/${grantId}/outcomes/${id}/retire`,body,options)).outcome,
    submitResult:async(grantId,id,body,options)=>(await send('POST',`/${grantId}/outcomes/${id}/results`,body,options)).outcome,
    acceptResult:async(grantId,id,body,options)=>(await send('POST',`/${grantId}/results/${id}/accept`,body,options)).outcome,
    rejectResult:async(grantId,id,body,options)=>(await send('POST',`/${grantId}/results/${id}/reject`,body,options)).outcome,
    withdrawResult:async(grantId,id,body,options)=>(await send('POST',`/${grantId}/results/${id}/withdraw`,body,options)).outcome,
    async getReconciliation(grantId,values,options){
      const result=await get(`/${grantId}/reconciliation`,values,options);
      return result.reconciliation??result;
    },
    async getSummary(values,options){
      const result=await get('/summary',values,options);
      return result.summary??result;
    },
    // Milestone owners come from the CRM member list; callers filter it with eligibleOwners.
    listMembers:async options=>(await client.request('/crm/members',options)).members||[]
  });
}
