import {serviceAccess} from './serviceRules.js';
const q=values=>{const p=new URLSearchParams();for(const [k,v] of Object.entries(values||{}))if(v!==undefined&&v!==null&&v!=='')p.set(k,String(v));return p.size?`?${p}`:'';};
export function createServiceApi(client){
 const get=(path,values,options={})=>client.request(`/service${path}${q(values)}`,options),send=(method,path,body,options={})=>client.request(`/service${path}`,{method,body,...options});
 return Object.freeze({
  async listQueues(options={}){return (await get('/queues',{},options)).queues||[];},
  createQueue:async(body,options)=>(await send('POST','/queues',body,options)).queue,
  updateQueue:async(id,body,options)=>(await send('PATCH',`/queues/${id}`,body,options)).queue,
  async listPolicies(options={}){return (await get('/policies',{},options)).policies||[];},
  createPolicy:async(body,options)=>(await send('POST','/policies',body,options)).policy,
  updatePolicy:async(id,body,options)=>(await send('PATCH',`/policies/${id}`,body,options)).policy,
  async listCases(values={},options={}){return (await get('/cases',values,options)).cases||[];},
  createCase:async(body,options)=>(await send('POST','/cases',body,options)).case,
  getCase:async(id,options)=>(await get(`/cases/${id}`,null,options)).case,
  updateCase:async(id,body,options)=>(await send('PATCH',`/cases/${id}`,body,options)).case,
  assignCase:async(id,body,options)=>(await send('POST',`/cases/${id}/assign`,body,options)).case,
  addNote:async(id,body,options)=>(await send('POST',`/cases/${id}/notes`,body,options)).note,
  transitionCase:async(id,body,options)=>(await send('POST',`/cases/${id}/transition`,body,options)).case
 });
}
export {serviceAccess};
