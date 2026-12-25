import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
const READ=new Set(['owner','admin','staff','viewer']);
export function createIntelligenceService({repository,moduleService}={}){
 if(!repository||typeof repository.priorities!=='function')throw new TypeError('Intelligence repository is required.');
 async function gate(input){for(const code of ['core','intelligence']){const r=await moduleService.authorize({tenantId:input.tenantId,code,action:'read'});if(!r?.allowed)persistenceFail(PERSISTENCE_CODES.ISOLATION,'Intelligence is unavailable for this action.');}if(!READ.has(input.actorRole))persistenceFail(PERSISTENCE_CODES.ISOLATION,'An authorized intelligence read role is required.');}
 return Object.freeze({
  priorities:async input=>{await gate(input);return {items:await repository.priorities(input),readOnly:true,mutation:'not permitted'};},
  policy:async input=>{await gate(input);const policy=await repository.policy(input);return {...policy,providerDisabled:policy.providerMode==='disabled'||!policy.enabled};}
 });
}
