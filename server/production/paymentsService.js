import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
const READ=new Set(['owner','admin','staff','viewer']),WRITE=new Set(['owner','admin']);
export function createPaymentsService({repository,moduleService}={}){
 if(!repository||typeof repository.connection!=='function'||typeof repository.createIntent!=='function')throw new TypeError('Payments repository is required.');
 if(!moduleService||typeof moduleService.authorize!=='function')throw new TypeError('Module service is required.');
 async function gate(input,action,roles){for(const code of ['core','payments']){const r=await moduleService.authorize({tenantId:input.tenantId,code,action});if(!r?.allowed)persistenceFail(PERSISTENCE_CODES.ISOLATION,'Payments is unavailable for this action.');}if(!roles.has(input.actorRole))persistenceFail(PERSISTENCE_CODES.ISOLATION,'An authorized payments role is required.');}
 return Object.freeze({
  getConnection:async input=>{await gate({...input,actorRole:input.actorRole??'viewer'},'read',READ);return repository.connection(input.tenantId);},
  createIntent:async input=>{await gate(input,'write',WRITE);const connection=await repository.connection(input.tenantId);if(!connection.configured)return {state:'provider_disabled',providerDisabled:true,attempted:false,message:'Payment provider is not configured. No payment was attempted.'};return repository.createIntent(input);}
 });
}
