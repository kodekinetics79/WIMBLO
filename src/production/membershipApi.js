import {membershipAccess} from './membershipRules.js';
const q=values=>{const p=new URLSearchParams();for(const [k,v] of Object.entries(values||{}))if(v!==undefined&&v!==null&&v!=='')p.set(k,String(v));return p.size?`?${p}`:'';};
export function createMembershipApi(client){
 const get=(path,values,options={})=>client.request(`/membership${path}${q(values)}`,options),send=(method,path,body,options={})=>client.request(`/membership${path}`,{method,body,...options});
 return Object.freeze({
  async listPlans(values={},options={}){return (await get('/plans',values,options)).plans||[];},
  createPlan:async(body,options)=>(await send('POST','/plans',body,options)).plan,
  updatePlan:async(id,body,options)=>(await send('PATCH',`/plans/${id}`,body,options)).plan,
  async listTerms(values={},options={}){return (await get('/terms',values,options)).terms||[];},
  enroll:async(body,options)=>(await send('POST','/terms',body,options)).term,
  getTerm:async(id,options)=>(await get(`/terms/${id}`,null,options)).term,
  transitionTerm:async(id,body,options)=>(await send('POST',`/terms/${id}/transition`,body,options)).term,
  createOffer:async(body,options)=>(await send('POST','/offers',body,options)).offer,
  respondOffer:async(id,body,options)=>(await send('POST',`/offers/${id}/respond`,body,options)).offer,
  linkPayment:async(body,options)=>(await send('POST','/payment-links',body,options)).paymentLink,
  reconcilePayment:async(id,body,options)=>(await send('POST',`/payment-links/${id}/reconcile`,body,options)).paymentLink
 });
}
export {membershipAccess};
