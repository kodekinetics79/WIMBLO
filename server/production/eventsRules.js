import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
import {createHash} from 'node:crypto';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fail=(message,detail)=>persistenceFail(PERSISTENCE_CODES.INVALID,message,detail);
const deny=message=>persistenceFail(PERSISTENCE_CODES.ISOLATION,message);
const conflict=message=>persistenceFail(PERSISTENCE_CODES.CONFLICT,message);
export const EVENT_TYPES=Object.freeze(['Gala','Run','Golf','Auction','Other']);
export const EVENT_STATUSES=Object.freeze(['draft','published','unpublished','closed']);
export const REGISTRATION_STATUSES=Object.freeze(['pending','confirmed','cancelled']);
export const WAITLIST_STATUSES=Object.freeze(['waiting','offered','converted','cancelled','expired']);
export const TICKET_STATUSES=Object.freeze(['issued','reissued','cancelled']);
export const SPONSORSHIP_STATUSES=Object.freeze(['prospect','committed','cancelled']);
export const BENEFIT_STATUSES=Object.freeze(['open','fulfilled','waived']);
export const TASK_STATUSES=Object.freeze(['open','done','cancelled']);
export const MAX_CENTS=1000000000000;
export const assertUuid=(value,label)=>{const out=typeof value==='string'?value.toLowerCase():'';if(!UUID.test(out))fail(`${label} must be a UUID.`);return out;};
export const optionalUuid=(value,label)=>value===undefined||value===null?null:assertUuid(value,label);
export const expectedVersion=value=>{if(!Number.isSafeInteger(value)||value<1)fail('Expected version must be a positive integer.');return value;};
export const text=(value,label,max=200)=>{const out=typeof value==='string'?value.trim():'';if(!out||out.length>max)fail(`${label} must contain between 1 and ${max} characters.`);return out;};
export const optionalText=(value,label,max=2000)=>{if(value===undefined||value===null)return null;const out=typeof value==='string'?value.trim():'';if(!out||out.length>max)fail(`${label} must contain between 1 and ${max} characters.`);return out;};
export const integer=(value,label,min,max)=>{if(!Number.isSafeInteger(value)||value<min||value>max)fail(`${label} must be an integer between ${min} and ${max}.`);return value;};
export const cents=(value,label,{min=1,max=MAX_CENTS}={})=>integer(value,label,min,max);
export const isoTime=value=>{if(typeof value!=='string')fail('Timestamp must be an ISO date-time string.');const parsed=new Date(value);if(Number.isNaN(parsed.getTime())||!/^\d{4}-\d{2}-\d{2}T/.test(value))fail('Timestamp must be a valid ISO date-time.');return parsed.toISOString();};
export const isoDate=value=>{const out=typeof value==='string'?value:'';if(!/^\d{4}-\d{2}-\d{2}$/.test(out))fail('Date must use YYYY-MM-DD.');const [year,month,day]=out.split('-').map(Number),parsed=new Date(Date.UTC(year,month-1,day));if(parsed.getUTCFullYear()!==year||parsed.getUTCMonth()!==month-1||parsed.getUTCDate()!==day)fail('Date must be real.');return out;};
export const currency=value=>{const out=typeof value==='string'?value.trim().toUpperCase():'';if(!/^[A-Z]{3}$/.test(out))fail('Currency must be a three-letter ISO code.');return out;};
export const reason=value=>text(value,'Reason',2000);
export const digest=value=>createHash('sha256').update(text(value,'Credential',4096),'utf8').digest('hex');
export const canReadGeneral=role=>['owner','admin','staff','viewer'].includes(role);
export const canWrite=role=>['owner','admin','staff'].includes(role);
export const canAdmin=role=>['owner','admin'].includes(role);

function validTimezone(timezone){
 try{new Intl.DateTimeFormat('en-US',{timeZone:timezone}).format(new Date());return true;}catch{return false;}
}
export function normalizeEventInput(input={}){
 const startsAt=isoTime(input.startsAt),endsAt=input.endsAt==null?null:isoTime(input.endsAt),registrationOpensAt=isoTime(input.registrationOpensAt),registrationClosesAt=isoTime(input.registrationClosesAt);
 if(endsAt&&new Date(endsAt)<=new Date(startsAt))fail('Event end must be after its start.');
 if(new Date(registrationClosesAt)<=new Date(registrationOpensAt))fail('Registration close must be after registration open.');
 if(new Date(registrationClosesAt)>new Date(startsAt))fail('Registration must close by the event start.');
 if(!validTimezone(text(input.timezone,'Timezone',80)))fail('Timezone must be a valid IANA timezone.');
 if(input.publicVisibility===true)conflict('Public registration is not available in this production build. Staff registration remains available.');
 return {name:text(input.name,'Event name',200),eventType:text(input.eventType,'Event type',30),timezone:input.timezone.trim(),startsAt,endsAt,
  venue:optionalText(input.venue,'Venue',200),address:optionalText(input.address,'Address',2000),capacity:integer(input.capacity,'Capacity',1,100000),
  registrationOpensAt,registrationClosesAt,publicVisibility:false,campaignId:optionalUuid(input.campaignId,'Campaign ID'),designationId:optionalUuid(input.designationId,'Designation ID'),
  ownerIdentityId:optionalUuid(input.ownerIdentityId,'Owner identity ID')};
}
export function assertPublishable(event,at=new Date().toISOString(),{registrationPolicyValid=true}={}){
 if(!event)fail('Event is required.');
 if(!registrationPolicyValid)conflict('A published event requires a valid staff registration policy and at least one ticket type.');
 if(!event.registrationOpensAt||!event.registrationClosesAt||new Date(event.registrationClosesAt)<=new Date(event.registrationOpensAt))conflict('A published event requires a valid registration window.');
 if(new Date(event.registrationClosesAt)>new Date(event.startsAt))conflict('Registration must close by the event start.');
 if(event.publicVisibility)conflict('Public registration is not implemented; staff-only publication is required.');
 return true;
}
export function normalizeTicketTypeInput(input={}){
 const priceCents=cents(input.priceCents,'Price',{min:0}),fairMarketValueCents=cents(input.fairMarketValueCents??0,'Fair-market value',{min:0});
 if(fairMarketValueCents>priceCents)fail('Fair-market value cannot exceed the ticket price.');
 const salesOpenAt=isoTime(input.salesOpenAt),salesCloseAt=isoTime(input.salesCloseAt);if(new Date(salesCloseAt)<=new Date(salesOpenAt))fail('Ticket sales close must be after ticket sales open.');
 return {name:text(input.name,'Ticket type name',120),priceCents,currency:currency(input.currency),quantity:integer(input.quantity,'Quantity',1,100000),
  salesOpenAt,salesCloseAt,seatsPerTicket:integer(input.seatsPerTicket??1,'Seats per ticket',1,20),fairMarketValueCents};
}
function normalizeAttendee(input={}){
 const partyId=optionalUuid(input.partyId,'Attendee party ID'),guestName=optionalText(input.guestName,'Guest name',200),approved=optionalUuid(input.guestApprovedByIdentityId,'Guest approver');
 if((partyId===null)===(guestName===null))fail('Each attendee needs exactly one party identity or approved guest name.');
 if(guestName!==null&&approved===null)fail('A guest attendee requires an approving staff identity.');
 return {partyId,guestName,guestApprovedByIdentityId:approved,ticketTypeId:assertUuid(input.ticketTypeId,'Ticket type ID'),seatNumber:input.seatNumber==null?null:integer(input.seatNumber,'Seat number',1,100000)};
}
export function normalizeRegistrationInput(input={}){
 if(!Array.isArray(input.attendees)||input.attendees.length<1||input.attendees.length>20)fail('A registration needs between 1 and 20 attendees.');
 if(input.answers!==undefined&&(input.answers===null||typeof input.answers!=='object'||Array.isArray(input.answers)))fail('Answers must be an object.');
 const idempotencyKey=text(input.idempotencyKey,'Idempotency key',200);
 return {purchaserPartyId:assertUuid(input.purchaserPartyId,'Purchaser party ID'),attendees:input.attendees.map(normalizeAttendee),answers:input.answers??{},idempotencyKey};
}
export function normalizeWaitlistInput(input={}){return {purchaserPartyId:assertUuid(input.purchaserPartyId,'Purchaser party ID'),idempotencyKey:text(input.idempotencyKey,'Idempotency key',200),answers:input.answers??{}};}
export function normalizeSponsorshipLevelInput(input={}){return {name:text(input.name,'Level name',120),amountCents:cents(input.amountCents,'Level amount'),currency:currency(input.currency),maxSponsors:input.maxSponsors==null?null:integer(input.maxSponsors,'Maximum sponsors',1,10000)};}
export function normalizeSponsorshipInput(input={}){return {levelId:optionalUuid(input.levelId,'Level ID'),sponsorPartyId:assertUuid(input.sponsorPartyId,'Sponsor party ID'),amountCents:cents(input.amountCents,'Sponsorship commitment'),currency:currency(input.currency),notes:optionalText(input.notes,'Notes',8000)};}
export function normalizeBenefitInput(input={}){return {description:text(input.description,'Benefit description',500),dueAt:input.dueAt==null?null:isoTime(input.dueAt)};}
export function normalizeTaskInput(input={}){return {title:text(input.title,'Task title',200),description:optionalText(input.description,'Task description',4000),assigneeIdentityId:optionalUuid(input.assigneeIdentityId,'Assignee identity ID'),dueAt:input.dueAt==null?null:isoTime(input.dueAt)};}
export function assertPaymentLinkable({gift,targetType,targetCents,existingActiveCents=0,alreadyLinked=false}){
 if(!gift||gift.status!=='posted')conflict('Only an existing posted gift can be linked to an event.');
 if(!['registration','sponsorship'].includes(targetType))fail('Payment target type is invalid.');
 if(alreadyLinked)conflict('This gift is already linked to an active event allocation.');
 if(!Number.isSafeInteger(gift.amountCents)||gift.amountCents<1||existingActiveCents+gift.amountCents>targetCents)conflict('The payment would exceed the event commitment.');
 return true;
}
export function assertCheckInAllowed({role,assigned}){if(role==='helper'&&!assigned)deny('This helper is not assigned to the event.');return true;}
export function assertCheckInReversalAllowed(role){if(!canAdmin(role))deny('Only an owner or admin can reverse a check-in.');return true;}
