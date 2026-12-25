import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
import {giftReaderFor} from './grantsService.js';
import * as rules from './eventsRules.js';

const READ_ROLES=new Set(['owner','admin','staff','viewer']);
const WRITE_ROLES=new Set(['owner','admin','staff']);
const ADMIN_ROLES=new Set(['owner','admin']);
const invalid=message=>persistenceFail(PERSISTENCE_CODES.INVALID,message);
const deny=message=>persistenceFail(PERSISTENCE_CODES.ISOLATION,message);

export function createEventsService({repository,moduleService,giftReader=null,clock=()=>new Date()}={}){
 if(!repository||typeof repository.createEvent!=='function'||typeof repository.getEvent!=='function')invalid('An Events repository is required.');
 if(!moduleService||typeof moduleService.authorize!=='function')invalid('A module service is required.');
 async function gate(input,action,roles){
  for(const code of ['events','core']){const result=await moduleService.authorize({tenantId:input?.tenantId,code,action});if(!result?.allowed)persistenceFail(PERSISTENCE_CODES.ISOLATION,'Capability is unavailable for this action.');}
  if(!roles.has(input?.actorRole))deny('An authorized Events role is required.');
 }
 const read=handler=>async input=>{await gate(input,'read',READ_ROLES);return handler(input);};
 const write=(handler,roles=WRITE_ROLES)=>async input=>{await gate(input,'write',roles);return handler(input);};
 const admin=handler=>write(handler,ADMIN_ROLES);
 const found=(value,message)=>{if(!value)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,message);return value;};
 async function linkPayment(input){
  if(rules.canAdmin(input.actorRole)!==true)deny('Only an owner or admin can link financial payment evidence.');
  if(!giftReader||typeof giftReader.getGift!=='function')persistenceFail(PERSISTENCE_CODES.UNAVAILABLE,'Posted gifts are unavailable because Fundraising is not configured or readable.');
  const detail=await giftReader.getGift({tenantId:input.tenantId,actorRole:input.actorRole,actorIdentityId:input.actorIdentityId,giftId:input.giftId});
  const gift=detail?.gift??detail;
  if(!gift)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Gift was not found.');
  return repository.createPaymentLink({...input,gift:{giftId:gift.giftId,partyId:gift.partyId,amountCents:gift.amountCents,currency:gift.currency,giftType:gift.giftType,status:gift.status,giftDate:gift.giftDate}});
 }
 return Object.freeze({
  listEvents:read(input=>repository.listEvents(input.tenantId,input)),getEvent:read(input=>repository.getEvent(input.tenantId,input.eventId)),
  createEvent:write(input=>repository.createEvent(input)),updateEvent:write(input=>repository.updateEvent(input)),publishEvent:write(input=>{if(input.registrationPolicyReviewed!==true)invalid('Publishing requires explicit review of the staff registration policy.');return repository.publishEvent(input);}),
  unpublishEvent:write(input=>repository.unpublishEvent(input)),closeEvent:write(input=>repository.closeEvent(input)),
  createTicketType:write(input=>repository.createTicketType(input)),updateTicketType:write(input=>repository.updateTicketType(input)),
  createRegistration:write(input=>repository.createRegistration(input)),cancelRegistration:write(input=>repository.cancelRegistration(input)),createWaitlistEntry:write(input=>repository.createWaitlistEntry(input)),
  issueTicket:write(input=>repository.issueTicket(input)),checkIn:write(input=>repository.checkIn(input)),reverseCheckIn:admin(input=>repository.reverseCheckIn(input)),
  createSponsorshipLevel:write(input=>repository.createSponsorshipLevel(input)),createSponsorship:write(input=>repository.createSponsorship(input)),createBenefit:write(input=>repository.createBenefit(input)),
  createPaymentLink:async input=>{if(input.actorRole!=='owner'&&input.actorRole!=='admin')deny('Only an owner or admin can link financial payment evidence.');return write(linkPayment)(input);},unlinkPayment:admin(input=>repository.unlinkPayment(input)),
  createTask:write(input=>repository.createTask(input)),updateTask:write(input=>repository.updateTask(input)),
  assignHelper:admin(input=>repository.createHelperAssignment(input)),
  listAssignedEvents:async input=>{if(input?.actorRole!=='helper'){await gate(input,'read',READ_ROLES);return repository.listEvents(input.tenantId,{limit:100});}const result=await moduleService.authorize({tenantId:input.tenantId,code:'events',action:'read'});if(result?.state==='disabled')persistenceFail(PERSISTENCE_CODES.ISOLATION,'Events is unavailable for this organization.');return repository.listAssignedEvents(input.tenantId,input.actorIdentityId);},
  helperCheckIn:async input=>{if(input?.actorRole!=='helper')deny('This route is reserved for assigned event helpers.');const result=await moduleService.authorize({tenantId:input.tenantId,code:'events',action:'read'});if(result?.state!=='enabled')persistenceFail(PERSISTENCE_CODES.ISOLATION,'Assigned event check-in is unavailable.');return repository.helperCheckIn(input);}
 });
}
