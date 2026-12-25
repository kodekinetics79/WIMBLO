import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';

const READ_ROLES=new Set(['owner','admin','staff','viewer']);
const WRITE_ROLES=new Set(['owner','admin','staff']);
const ADMIN_ROLES=new Set(['owner','admin']);
const invalid=message=>persistenceFail(PERSISTENCE_CODES.INVALID,message);
const refused=message=>persistenceFail(PERSISTENCE_CODES.ISOLATION,message);
const conflict=message=>persistenceFail(PERSISTENCE_CODES.CONFLICT,message);

export function createMarketingService({repository,moduleService,provider,giftReader=null}={}){
 if(!repository||typeof repository.overview!=='function')invalid('A Marketing repository is required.');
 if(!moduleService||typeof moduleService.authorize!=='function')invalid('A module service is required.');
 if(!provider||typeof provider.status!=='function'||typeof provider.handoff!=='function')invalid('A Marketing provider boundary is required.');
 async function gate(input,action,roles){
  for(const code of ['marketing','core']){const result=await moduleService.authorize({tenantId:input?.tenantId,code,action});if(!result?.allowed)refused('Marketing capability is unavailable for this action.');}
  if(!roles.has(input?.actorRole))refused('An authorized Marketing role is required.');
 }
 const read=fn=>async input=>{await gate(input,'read',READ_ROLES);return fn(input);};
 const write=(fn,roles=WRITE_ROLES)=>async input=>{await gate(input,'write',roles);return fn(input);};
 const admin=fn=>write(fn,ADMIN_ROLES);

 async function executeCampaign(input){
  await gate(input,'write',ADMIN_ROLES);
  if(input.confirmed!==true)invalid('Explicit confirmation is required to execute a reviewed campaign.');
  if(typeof input.reason!=='string'||input.reason.trim().length<3)invalid('A campaign execution reason is required.');
  if(typeof input.idempotencyKey!=='string'||!input.idempotencyKey.trim())invalid('An execution Idempotency-Key is required.');
  const providerStatus=provider.status();
  if(!providerStatus.configured){
   return repository.recordProviderDisabledExecution({...input,providerMode:providerStatus.mode});
  }
  const reservation=await repository.reserveExecution({...input,providerMode:providerStatus.mode});
  if(reservation.replay)return reservation;
  let handoff;
  try{handoff=await provider.handoff({executionId:reservation.execution.executionId,campaignId:reservation.execution.campaignId,recipients:reservation.recipients,idempotencyKey:input.idempotencyKey,configurationAuthorized:true});}
  catch(error){await repository.failExecution({tenantId:input.tenantId,executionId:reservation.execution.executionId,status:'reconciliation_required'}).catch(()=>{});throw error;}
  if(handoff.status==='provider_disabled')return repository.recordProviderDisabledExecution({...input,providerMode:'Disabled'});
  if(!['test_handoff_recorded','handoff_accepted'].includes(handoff.status)){await repository.failExecution({tenantId:input.tenantId,executionId:reservation.execution.executionId,status:'failed'});conflict('Provider handoff did not return a trustworthy outcome.');}
  const finalized=await repository.finalizeExecution({tenantId:input.tenantId,executionId:reservation.execution.executionId,status:handoff.status==='test_handoff_recorded'?'test_handoff_recorded':'completed',providerReference:handoff.providerReference??null});
  return {...finalized,handoff:{status:handoff.status,externalEffect:handoff.externalEffect,deliveryClaimed:false,reason:handoff.reason}};
 }
 async function linkAttribution(input){
  await gate(input,'write',WRITE_ROLES);
  if(!giftReader||typeof giftReader.getGift!=='function')conflict('Fundraising is not readable, so attribution cannot be linked.');
  const answer=await giftReader.getGift({tenantId:input.tenantId,actorRole:input.actorRole,actorIdentityId:input.actorIdentityId,giftId:input.giftId});
  const gift=answer?.gift??answer??null;
  if(!gift)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Attribution requires an existing posted gift.');
  if(gift.status!=='posted')conflict('Attribution requires an existing posted gift.');
  return repository.linkAttribution({...input,gift});
 }
 return Object.freeze({
  providerStatus:read(()=>provider.status()),
  overview:read(input=>repository.overview(input)),
  listAudiences:read(input=>repository.listAudiences(input.tenantId,input)),
  listTemplates:read(input=>repository.listTemplates(input.tenantId,input)),
  listCampaigns:read(input=>repository.listCampaigns(input.tenantId,input)),
  createAudience:write(input=>repository.createAudience(input)),
  updateAudience:write(input=>repository.updateAudience(input)),
  createTemplate:write(input=>repository.createTemplate(input)),
  reviseTemplate:write(input=>repository.reviseTemplate(input)),
  previewAudience:read(input=>repository.previewAudience(input)),
  recordConsent:write(input=>repository.recordConsent(input)),
  listConsent:read(input=>repository.listConsent(input)),
  recordSuppression:admin(input=>repository.recordSuppression(input)),
  createCampaign:write(input=>repository.createCampaign(input)),
  prepareCampaign:write(input=>repository.prepareCampaign(input)),
  getCampaign:read(input=>repository.getCampaign(input)),
  executeCampaign,
  linkAttribution,
  recordProviderEvent:admin(input=>repository.recordProviderEvent(input))
 });
}
