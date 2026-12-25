import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';

const READ=new Set(['owner','admin','staff','viewer']),WRITE=new Set(['owner','admin','staff']),ADMIN=new Set(['owner','admin']);
export function createMembershipService({repository,moduleService}={}){
 if(!repository||typeof repository.createPlan!=='function')persistenceFail(PERSISTENCE_CODES.INVALID,'A membership repository is required.');
 if(!moduleService||typeof moduleService.authorize!=='function')persistenceFail(PERSISTENCE_CODES.INVALID,'A module service is required.');
 async function gate(input,action,roles){for(const code of ['membership','core']){const result=await moduleService.authorize({tenantId:input?.tenantId,code,action});if(!result?.allowed)persistenceFail(PERSISTENCE_CODES.ISOLATION,'Capability is unavailable for this action.');}if(!roles.has(input?.actorRole))persistenceFail(PERSISTENCE_CODES.ISOLATION,'An authorized membership role is required.');}
 const read=handler=>async input=>{await gate(input,'read',READ);return handler(input);};
 const write=(handler,roles=WRITE)=>async input=>{await gate(input,'write',roles);return handler(input);};
 async function settle(input){
  const action=input.status==='applied'?'write':'write';
  await gate(input,action,ADMIN);
  return repository.reconcilePayment(input);
 }
 return Object.freeze({
  listPlans:read(i=>repository.listPlans(i.tenantId)),
  createPlan:write(i=>repository.createPlan(i),ADMIN),
  updatePlan:write(i=>repository.updatePlan(i),ADMIN),
  listTerms:read(i=>repository.listTerms(i.tenantId,i)),
  enroll:write(i=>repository.enroll(i)),
  getTerm:read(i=>repository.getTerm(i.tenantId,i.termId)),
  transitionTerm:write(i=>repository.transitionTerm(i)),
  createRenewalOffer:write(i=>repository.createOffer(i)),
  respondRenewal:write(i=>repository.respondOffer(i)),
  linkPayment:write(i=>repository.linkPayment(i)),
  reconcilePayment:settle
 });
}
