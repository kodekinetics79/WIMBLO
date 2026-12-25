import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
import * as rules from './volunteerRules.js';

const READ_ROLES=new Set(['owner','admin','staff','viewer']);
const WRITE_ROLES=new Set(rules.WRITE_ROLES);
const ADMIN_ROLES=new Set(rules.ADMIN_ROLES);
const invalid=message=>persistenceFail(PERSISTENCE_CODES.INVALID,message);

function tenantFromToken(token){
 if(typeof token!=='string')return null;
 const match=/^v1\.([A-Za-z0-9_-]{22,44})\.([A-Za-z0-9_-]{32,180})$/.exec(token);
 if(!match)return null;
 try{
  const hex=Buffer.from(match[1],'base64url').toString('hex');
  if(!/^[a-f0-9]{32}$/.test(hex))return null;
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
 }catch{return null;}
}

export function makeVolunteerToken({tenantId,secret}){
 const compact=String(tenantId??'').replace(/-/g,'');
 if(!/^[a-f0-9]{32}$/.test(compact))invalid('Tenant ID is invalid.');
 if(typeof secret!=='string'||!/^[A-Za-z0-9_-]{32,180}$/.test(secret))invalid('A secure random secret is required.');
 return `v1.${Buffer.from(compact,'hex').toString('base64url')}.${secret}`;
}

export function createVolunteerService({repository,moduleService}={}){
 if(!repository||typeof repository.listWorkspace!=='function'||typeof repository.selfService!=='function')invalid('A Volunteer repository is required.');
 if(!moduleService||typeof moduleService.authorize!=='function')invalid('A module service is required.');
 async function gate(input,action,roles=null){
  for(const code of ['core','volunteer']){
   const result=await moduleService.authorize({tenantId:input?.tenantId,code,action});
   if(!result?.allowed)persistenceFail(PERSISTENCE_CODES.ISOLATION,'Volunteer capability is unavailable for this action.');
  }
  if(roles&&!roles.has(input?.actorRole))persistenceFail(PERSISTENCE_CODES.ISOLATION,'An authorized Volunteer role is required.');
 }
 const read=handler=>async input=>{await gate(input,'read',READ_ROLES);return handler(input);};
 const write=(handler,roles=WRITE_ROLES)=>async input=>{await gate(input,'write',roles);return handler(input);};
 const admin=handler=>async input=>{await gate(input,'admin',ADMIN_ROLES);return handler(input);};
 async function selfGate(token,action){
  const tenantId=tenantFromToken(token);
  if(!tenantId)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'This volunteer link is not valid.');
  await gate({tenantId},action,null);
  return tenantId;
 }
 return Object.freeze({
  listWorkspace:read(input=>repository.listWorkspace(input.tenantId)),
  createProfile:write(input=>repository.createProfile(input)),
  createOpportunity:write(input=>repository.createOpportunity(input)),
  createShift:write(input=>repository.createShift(input)),
  reserve:write(input=>repository.reserve(input)),
  cancelReservation:write(input=>repository.cancelReservation(input)),
  promoteReservation:write(input=>repository.promoteReservation(input)),
  issueAccessLink:admin(input=>repository.issueAccessLink(input)),
  revokeAccessLink:admin(input=>repository.revokeAccessLink(input)),
  decideClaim:write(input=>repository.decideClaim(input)),
  recordTime:write(input=>repository.recordTime(input)),
  configureReminders:write(async input=>{
   const result=await repository.configureReminders(input);
   return {...result,provider:{status:'disabled',message:'A reminder delivery provider is not configured. Reminders remain pending and nothing has been sent.'}};
  }),
  async selfService({token}={}){const tenantId=await selfGate(token,'read');return repository.selfService({token,tenantId});},
  async selfReserve({token,shiftId,idempotencyKey}={}){const tenantId=await selfGate(token,'write');return repository.selfReserve({token,tenantId,shiftId,idempotencyKey});},
  async selfCancel({token,reservationId,expectedVersion,reason}={}){const tenantId=await selfGate(token,'write');return repository.selfCancel({token,tenantId,reservationId,expectedVersion,reason});},
  async selfClaim({token,reservationId,startedAt,endedAt,note}={}){const tenantId=await selfGate(token,'write');return repository.selfClaim({token,tenantId,reservationId,startedAt,endedAt,note});},
  async selfConsent({token,granted}={}){const tenantId=await selfGate(token,'write');return repository.selfConsent({token,tenantId,granted});}
 });
}
