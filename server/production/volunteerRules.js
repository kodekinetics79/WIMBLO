import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';

export const PROFILE_STATUSES=Object.freeze(['applicant','active','inactive','ineligible']);
export const OPPORTUNITY_STATUSES=Object.freeze(['draft','open','closed','archived']);
export const SHIFT_STATUSES=Object.freeze(['draft','open','closed','cancelled']);
export const RESERVATION_STATUSES=Object.freeze(['reserved','waitlisted','cancelled','completed','no_show']);
export const CLAIM_STATUSES=Object.freeze(['claimed','approved','rejected','suppressed']);
export const REMINDER_LEADS=Object.freeze([60,120,1440,2880,10080]);
export const WRITE_ROLES=Object.freeze(['owner','admin','staff']);
export const ADMIN_ROLES=Object.freeze(['owner','admin']);
export const TOKEN=/^v1\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{32,180}$/;

const fail=message=>persistenceFail(PERSISTENCE_CODES.INVALID,message);
const deny=message=>persistenceFail(PERSISTENCE_CODES.ISOLATION,message);
const oneOf=(value,allowed,label)=>{if(!allowed.includes(value))fail(`${label} is invalid.`);return value;};
const text=(value,label,max)=>{const result=typeof value==='string'?value.trim():'';if(!result||result.length>max)fail(`${label} must contain between 1 and ${max} characters.`);return result;};
const optionalText=(value,label,max)=>value===undefined||value===null||value===''?null:text(value,label,max);
const instant=(value,label)=>{if(typeof value!=='string')fail(`${label} must be an ISO timestamp.`);const date=new Date(value);if(Number.isNaN(date.getTime()))fail(`${label} must be an ISO timestamp.`);return date;};
const uuid=value=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

export const canWrite=role=>WRITE_ROLES.includes(role);
export const canConfigure=role=>ADMIN_ROLES.includes(role);
export const requireWriter=role=>{if(!canWrite(role))deny('Volunteer management requires an owner, admin or staff role.');};
export const requireAdmin=role=>{if(!canConfigure(role))deny('Only an owner or admin can issue or revoke volunteer self-service links.');};

export function volunteerAccessFromToken({token,tenantId=null,tokenHash=null}={}){
 if(typeof token!=='string'||!TOKEN.test(token))return null;
 if(typeof tokenHash!=='function')return {token,tenantId};
 return {token,tokenHash:tokenHash(token),tenantId:typeof tenantId==='string'&&uuid(tenantId)?tenantId:null};
}

export function assertShift(input={}){
 const timezone=oneOf(input.timezone??'America/New_York',['America/New_York'],'Shift timezone');
 const starts=instant(input.startsAt,'Shift start'),ends=instant(input.endsAt,'Shift end');
 if(ends<=starts)fail('A shift must end after it starts.');
 const durationMinutes=Math.floor((ends-starts)/60000);
 if(durationMinutes>12*60)fail('A volunteer shift cannot exceed 12 hours.');
 const zone='America/New_York',parts=value=>new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'}).format(value);
 if(parts(starts)!==parts(ends))fail('A volunteer shift cannot cross midnight in the shift timezone.');
 const capacity=input.capacity;
 if(!Number.isSafeInteger(capacity)||capacity<1||capacity>10000)fail('Shift capacity must be an integer between 1 and 10000.');
 return {timezone,startsAt:starts.toISOString(),endsAt:ends.toISOString(),durationMinutes,capacity};
}

export function assertClaimDecision({status,startedAt,endedAt,reason}={}){
 const decision=oneOf(status,['approved','rejected','suppressed'],'Claim decision');
 if(decision!=='approved'){
  const clean=optionalText(reason,'Reason',1000);
  if(!clean)fail('Rejected or suppressed claims require a reason.');
  return {status:decision,reason:clean,minutes:null,startedAt:null,endedAt:null};
 }
 const start=instant(startedAt,'Approved start'),end=instant(endedAt,'Approved end');
 if(end<=start)fail('Approved time must end after it starts.');
 const minutes=Math.floor((end-start)/60000);
 if(minutes<1||minutes>1440)fail('Approved time must be between 1 and 1440 minutes.');
 return {status:decision,reason:optionalText(reason,'Reason',1000),minutes,startedAt:start.toISOString(),endedAt:end.toISOString()};
}

export function assertReminderConsent({granted,actorType,blocked=false}={}){
 if(typeof granted!=='boolean')fail('Reminder consent must be explicit.');
 if(!['volunteer','staff'].includes(actorType))fail('Reminder consent actor is invalid.');
 const allowed=granted===true&&actorType==='volunteer'&&blocked!==true;
 return {granted:typeof granted==='boolean'?granted:false,allowed,blocked:blocked===true};
}

export function normalizeProfile(input={}){
 return {
  partyId:uuid(input.partyId)?input.partyId.toLowerCase():fail('Volunteer profile party is required.'),
  status:oneOf(input.status??'active',PROFILE_STATUSES,'Volunteer profile status'),
  availability:input.availability===undefined?{}:input.availability&&typeof input.availability==='object'&&!Array.isArray(input.availability)?input.availability:fail('Availability must be an object.'),
  backgroundCheckStatus:input.backgroundCheckStatus===undefined||input.backgroundCheckStatus===null?null:oneOf(input.backgroundCheckStatus,['not_required','pending','clear','expired','failed'],'Background check status'),
  backgroundCheckOn:input.backgroundCheckOn??null,backgroundCheckExpiresOn:input.backgroundCheckExpiresOn??null,
  emergencyContactName:optionalText(input.emergencyContactName,'Emergency contact name',200),emergencyContactPhone:optionalText(input.emergencyContactPhone,'Emergency contact phone',40)
 };
}

export function normalizeOpportunity(input={}){
 return {name:text(input.name,'Opportunity name',200),description:text(input.description,'Opportunity description',8000),location:optionalText(input.location,'Location',300),slug:input.slug===undefined||input.slug===null?null:(String(input.slug).toLowerCase().match(/^[a-z0-9][a-z0-9-]{1,148}$/)?String(input.slug).toLowerCase():fail('Opportunity slug is invalid.')),status:oneOf(input.status??'draft',OPPORTUNITY_STATUSES,'Opportunity status')};
}

export function normalizeShift(input={}){
 const range=assertShift(input);
 return {...range,opportunityId:uuid(input.opportunityId)?input.opportunityId.toLowerCase():fail('Opportunity is required.'),status:oneOf(input.status??'open',SHIFT_STATUSES,'Shift status'),leadMinutes:input.leadMinutes===undefined?[1440,120]:Array.isArray(input.leadMinutes)&&input.leadMinutes.length<=5&&new Set(input.leadMinutes).size===input.leadMinutes.length&&input.leadMinutes.every(value=>REMINDER_LEADS.includes(value))?[...input.leadMinutes]:fail('Reminder lead times are invalid.')};
}

export function assertActiveProfile(profile){if(!profile||profile.status!=='active')fail('Only an active volunteer profile can hold a reservation.');}
export function assertOpenShift(shift){if(!shift||shift.status!=='open')fail('Only an open volunteer shift can be booked.');}
export function assertCancelable(reservation){if(!reservation||!['reserved','waitlisted'].includes(reservation.status))fail('Only an active reservation can be cancelled.');}
export function assertClaimable(reservation,profile){assertActiveProfile(profile);if(!reservation||reservation.status!=='reserved')fail('An attendance claim requires a confirmed reservation.');}
