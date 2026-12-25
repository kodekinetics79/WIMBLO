import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
const READ=new Set(['owner','admin','staff','viewer']),WRITE=new Set(['owner','admin','staff']),ADMIN=new Set(['owner','admin']);
export function createServiceService({repository,moduleService}={}){
 if(!repository||typeof repository.createCase!=='function')persistenceFail(PERSISTENCE_CODES.INVALID,'A service repository is required.');
 if(!moduleService||typeof moduleService.authorize!=='function')persistenceFail(PERSISTENCE_CODES.INVALID,'A module service is required.');
 async function gate(input,action,roles){for(const code of ['service','core']){const result=await moduleService.authorize({tenantId:input?.tenantId,code,action});if(!result?.allowed)persistenceFail(PERSISTENCE_CODES.ISOLATION,'Capability is unavailable for this action.');}if(!roles.has(input?.actorRole))persistenceFail(PERSISTENCE_CODES.ISOLATION,'An authorized service role is required.');}
 const read=fn=>async input=>{await gate(input,'read',READ);return fn(input);};
 const write=(fn,roles=WRITE)=>async input=>{await gate(input,'write',roles);return fn(input);};
 const includeInternal=input=>input.actorRole!=='viewer';
 return Object.freeze({
  listQueues:read(i=>repository.listQueues(i.tenantId)),createQueue:write(i=>repository.createQueue(i),ADMIN),updateQueue:write(i=>repository.updateQueue(i),ADMIN),
  listPolicies:read(i=>repository.listPolicies(i.tenantId)),createPolicy:write(i=>repository.createPolicy(i),ADMIN),updatePolicy:write(i=>repository.updatePolicy(i),ADMIN),
  listCases:read(i=>repository.listCases(i.tenantId,i)),createCase:write(i=>repository.createCase(i)),getCase:read(i=>repository.getCase(i.tenantId,i.caseId,{includeInternal:includeInternal(i)})),updateCase:write(i=>repository.updateCase(i)),assignCase:write(i=>repository.assignCase(i)),addNote:write(i=>repository.addNote(i)),transitionCase:write(i=>repository.transitionCase(i))
 });
}
