import {repeatOffset,zoneOf} from './workspaceTime.js';
import {lower,resolveTerms} from '../../shared/organizationWording.js';
const base='/volunteer/opportunities';
const id=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const text=v=>typeof v==='string'&&Boolean(v.trim());
const count=n=>Number.isSafeInteger(n)&&n>=0;
const positive=n=>count(n)&&n>0;
const instant=v=>text(v)&&v.endsWith('Z')&&Number.isFinite(Date.parse(v));
function check(value,message='Could not verify volunteer data.'){if(!value)throw new Error(message);}
export const statusLabels={open:'Open',closed:'Closed',confirmed:'Confirmed',waitlisted:'Waitlisted',cancelled:'Cancelled'};
export const actionLabels={created:'Opportunity created',shift_added:'Shift added',closed:'Opportunity closed',
 confirmed:'Signup confirmed',waitlisted:'Joined waitlist',promoted:'Promoted from waitlist',cancelled:'Signup cancelled'};

export function volunteerTime(value,locale,timeZone){
 const date=new Date(value);
 const options=date.getSeconds()||date.getMilliseconds()?{
  year:'numeric',month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',
  ...(date.getMilliseconds()?{fractionalSecondDigits:3}:{})
 }:{dateStyle:'medium',timeStyle:'short'};
 return new Intl.DateTimeFormat(locale,{...options,timeZone:zoneOf(timeZone)}).format(date)+' '+zoneOf(timeZone)+repeatOffset(value,timeZone);
}

export function volunteerAccess(session,readOnly){
 const {role,status}=session?.membership||{};
 const read=['owner','admin','staff','viewer'].includes(role)&&status==='active';
 const write=read&&!readOnly&&role!=='viewer';
 return {read,write,admin:write&&role!=='staff'};
}
function records(rows,key){
 check(Array.isArray(rows)&&rows.every(row=>id(row[key]))&&new Set(rows.map(row=>row[key])).size===rows.length);
}
function summary(row){
 check(id(row.opportunityId)&&text(row.name)&&text(row.description)&&text(row.location)&&positive(row.version));
 check(['open','closed'].includes(row.status)&&count(row.shiftCount)&&count(row.confirmedCount)&&count(row.waitlistedCount));
}
function shiftRow(shift){
 check(text(shift.name)&&instant(shift.startsAt)&&instant(shift.endsAt)&&Date.parse(shift.startsAt)<Date.parse(shift.endsAt));
 check(positive(shift.capacity)&&shift.capacity<=10000&&count(shift.confirmedCount)&&shift.confirmedCount<=shift.capacity&&count(shift.waitlistedCount));
}
function signupRow(shiftId,people){
 return row=>{
  check(typeof row.eligible==='boolean'&&typeof row.hoursLocked==='boolean'&&id(row.partyId)&&text(row.displayName)&&
   instant(row.createdAt)&&positive(row.version)&&row.shiftId===shiftId);
  check(['confirmed','waitlisted','cancelled'].includes(row.status));
  check(row.recordedName===undefined||text(row.recordedName)&&id(row.personPartyId));
  if(row.status==='cancelled')return;
  check(!people.has(row.partyId));people.add(row.partyId);
 };
}
function historyRow({action,actorIdentityId,at,shiftId,signupId,shiftName,displayName,recordedName,personPartyId}){
 check(recordedName===undefined||text(recordedName)&&id(personPartyId));
 check(text(action)&&Object.hasOwn(actionLabels,action)&&id(actorIdentityId)&&instant(at));
 if(['created','closed'].includes(action))check(shiftId===null&&signupId===null);
 else check(id(shiftId)&&text(shiftName)&&(action==='shift_added'?signupId===null:id(signupId)&&text(displayName)));
}
export function readPage({items,nextCursor},key,verifyRow){
 records(items,key);items.forEach(verifyRow);
 check(nextCursor===null||text(nextCursor));
 return {items,nextCursor};
}
export function pageQuery(params={}){
 const query=new URLSearchParams(Object.entries(params).filter(([,value])=>value)).toString();
 return query?'?'+query:'';
}

function label(input,name,max,min=1,lines=false){
 const value=String(input??'').replace(/\r\n/g,'\n').trim();
 check(value.length>=min&&value.length<=max&&!/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(lines?value.replaceAll('\n',''):value),
  'Enter '+min+' to '+max+' characters for '+name+'.'+(lines?'':' Use one line.'));
 return value;
}
function utc(value){
 const date=new Date(value+':00Z');
 check(Number.isFinite(date.getTime())&&!value.startsWith('0000')&&date.toISOString().slice(0,16)===value,'Enter a valid date and time.');
 return date.toISOString();
}
export function volunteerCommand({action,access,detail,shift,signup},fields,terms=resolveTerms()){
 check(access.write,`${terms.volunteer.singular} scheduling is read-only.`);
 const requestId=crypto.randomUUID();
 if(action==='create')return {action,path:base,body:{requestId,name:label(fields.name,'the opportunity name',160),
  location:label(fields.location,'the location',200),description:label(fields.description,'the description',1000,1,true)}};
 const {opportunity}=detail,{opportunityId}=opportunity;
 check(id(opportunityId)&&(action==='cancel'||opportunity.status==='open'));
 const root=base+'/'+opportunityId;
 if(action==='close'){
  check(access.admin&&positive(opportunity.version));
  return {action,opportunityId,path:root+'/close',body:{requestId,expectedVersion:opportunity.version}};
 }
 if(action==='shift'){
  const startsAt=utc(fields.startsAt),endsAt=utc(fields.endsAt);
  check(endsAt>startsAt,'The shift must end after it starts.');
  check(/^[1-9]\d{0,4}$/.test(fields.capacity)&&Number(fields.capacity)<=10000,'Enter a whole capacity from 1 to 10000.');
  return {action,opportunityId,path:root+'/shifts',body:{requestId,name:label(fields.name,'the shift name',120),startsAt,endsAt,capacity:Number(fields.capacity)}};
 }
 const shiftId=shift?.shiftId;
 check(id(shiftId)&&detail.shifts.some(row=>row.shiftId===shiftId));
 const path=root+'/shifts/'+shiftId+'/signups';
 if(action==='signup'){
  check(id(fields.person?.partyId),`Choose an active ${lower(terms.person.singular)} from the results.`);
  return {action,opportunityId,shiftId,path,body:{requestId,partyId:fields.person.partyId}};
 }
 check(action==='cancel'&&id(signup.signupId)&&positive(signup.version)&&signup.shiftId===shiftId&&
  ['confirmed','waitlisted'].includes(signup.status)&&detail.signups.some(s=>s.signupId===signup.signupId&&s.version===signup.version&&s.shiftId===shiftId&&s.status===signup.status));
 return {action,opportunityId,shiftId,signupId:signup.signupId,path:path+'/'+signup.signupId+'/cancel',
  body:{requestId,expectedVersion:signup.version,reason:label(fields.reason,'the reason',500,3)}};
}

export function createVolunteerApi(client){
 const at=key=>{check(id(key));return base+'/'+key;};
 const get=(path,params,signal)=>client.request(path+pageQuery(params),{signal});
 const api={
  async list(cursor,signal){
   return readPage(await get(base,{cursor},signal),'opportunityId',summary);
  },
  async opportunity(key,signal){
   const {opportunity}=await get(at(key),{},signal);
   summary(opportunity);check(opportunity.opportunityId===key);return opportunity;
  },
  async shifts(key,params,signal){
   return readPage(await get(at(key)+'/shifts',params,signal),'shiftId',shiftRow);
  },
  async signups(key,shiftId,params,signal){
   check(id(shiftId));
   return readPage(await get(at(key)+'/shifts/'+shiftId+'/signups',params,signal),'signupId',signupRow(shiftId,new Set()));
  },
  async history(key,params,signal){
   return readPage(await get(at(key)+'/history',params,signal),'activityId',historyRow);
  },
  // The current rows named by a save receipt, whichever page they are on.
  async evidence(opportunity,{shiftId,signupId,promotedSignupId},signal){
   const key=opportunity.opportunityId,signups=[];
   const shifts=shiftId?(await api.shifts(key,{shiftId},signal)).items:[];
   for(const q of [signupId,promotedSignupId]){
    if(q)signups.push(...(await api.signups(key,shiftId,{q},signal)).items);
   }
   return {opportunity,shifts,signups};
  },
  async save({path,body,action,opportunityId,shiftId,signupId},signal){
   const result=await client.request(path,{method:'POST',body,signal});
   check(result.requestId===body.requestId&&id(result.opportunityId)&&(!opportunityId||opportunityId===result.opportunityId)&&typeof result.replayed==='boolean');
   if(['shift','signup','cancel'].includes(action))check(id(result.shiftId)&&(!shiftId||result.shiftId===shiftId));
   if(action==='signup')check(id(result.signupId)&&['confirmed','waitlisted'].includes(result.status));
   if(action==='cancel')check(result.signupId===signupId&&(result.promotedSignupId===null||id(result.promotedSignupId)&&result.promotedSignupId!==signupId));
   return result;
  }
 };
 return api;
}

export function verifyVolunteerSave({opportunity,shifts,signups},{action,body},result,terms=resolveTerms()){
 check(result.opportunityId===opportunity.opportunityId);
 if(action==='create'){
  check(opportunity.name===body.name&&opportunity.description===body.description&&opportunity.location===body.location);
  return 'Opportunity created.';
 }
 if(action==='close'){check(opportunity.status==='closed');return 'Opportunity closed.';}
 const shift=shifts.find(row=>row.shiftId===result.shiftId);
 check(shift);
 if(action==='shift'){
  check(shift.name===body.name&&shift.capacity===body.capacity&&Date.parse(shift.startsAt)===Date.parse(body.startsAt)&&Date.parse(shift.endsAt)===Date.parse(body.endsAt));
  return 'Shift added.';
 }
 const row=signups.find(item=>item.signupId===result.signupId&&item.shiftId===shift.shiftId);
 check(row);
 if(action==='signup'){
  check(row.partyId===body.partyId&&(row.status===result.status||row.status==='cancelled'||result.status==='waitlisted'&&row.status==='confirmed'));
  return 'Signup saved. Current status for '+row.displayName+' is '+statusLabels[row.status].toLowerCase()+'.';
 }
 check(row.status==='cancelled');
 if(result.promotedSignupId){
  const next=signups.find(item=>item.signupId===result.promotedSignupId&&item.shiftId===shift.shiftId);
  check(next&&next.signupId!==row.signupId&&next.status!=='waitlisted');
  return next.status==='confirmed'?'Signup cancelled. '+next.displayName+` was promoted from the waitlist. Check the roster for all confirmed ${lower(terms.volunteer.plural)}.`:'Signup cancelled. The promoted signup has since been cancelled. Check the current roster.';
 }
 return 'Signup cancelled.';
}
