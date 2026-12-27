import {readPreference,validLead} from './VolunteerReminderApi.js';
import {lower,resolveTerms} from '../../shared/organizationWording.js';
const base='/volunteer-self/opportunities';
const id=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const text=v=>typeof v==='string'&&Boolean(v.trim());
const positive=n=>Number.isSafeInteger(n)&&n>0;
const instant=v=>text(v)&&v.endsWith('Z')&&Number.isFinite(Date.parse(v));
function check(ok,message='Could not verify volunteer access.'){if(!ok)throw new Error(message);}
function rows(items,key){
 check(Array.isArray(items)&&items.every(item=>id(item[key]))&&new Set(items.map(item=>item[key])).size===items.length);
}
function reason(value){
 const s=String(value??'').trim();
 check(s.length>=3&&s.length<=500&&!/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(s),'Enter a reason of 3 to 500 characters on one line.');
 return s;
}
// The workspace zone travels with the helper's own opportunity; helpers read no settings.
function summary({opportunityId,name,location,assignmentVersion,timeZone}){
 check(id(opportunityId)&&text(name)&&text(location)&&positive(assignmentVersion));
 return {opportunityId,name,location,assignmentVersion,...(text(timeZone)?{timeZone}:{})};
}
function shiftView({shiftId,name,startsAt,endsAt,capacity,available,signup,leadMinutes,reminderDue}){
 check((leadMinutes===null||validLead(leadMinutes))&&typeof reminderDue==='boolean');
 check(!reminderDue||signup?.status==='confirmed'&&leadMinutes!==null);
 check(id(shiftId)&&text(name)&&instant(startsAt)&&instant(endsAt)&&Date.parse(endsAt)>Date.parse(startsAt));
 check(positive(capacity)&&capacity<=10000&&Number.isSafeInteger(available)&&available>=0&&available<=capacity);
 if(signup!==null){
  check(id(signup?.signupId)&&positive(signup.version)&&['confirmed','waitlisted'].includes(signup.status));
  signup={signupId:signup.signupId,status:signup.status,version:signup.version};
 }
 return {shiftId,name,startsAt,endsAt,capacity,available,signup,leadMinutes,reminderDue};
}
function accessPath({opportunityId}){
 check(id(opportunityId));return '/volunteer/opportunities/'+opportunityId+'/access';
}
export function grantCommand(opportunity,helper,person,value,terms=resolveTerms()){
 const {identityId,assigned,version}=helper;
 check(id(identityId)&&typeof assigned==='boolean'&&(positive(version)||!assigned&&version===0));
 check(assigned||opportunity.status==='open','Access can only be granted for an open opportunity.');
 const partyId=assigned?helper.partyId:person?.partyId;
 check(id(partyId),`Choose the matching ${lower(terms.person.singular)} from the results.`);
 return {opportunityId:opportunity.opportunityId,path:accessPath(opportunity),
  body:{requestId:crypto.randomUUID(),identityId,expectedVersion:version,assigned:!assigned,partyId,reason:reason(value)}};
}
export function selfCommand(opportunity,shift,value){
 const {opportunityId,assignmentVersion}=summary(opportunity);
 const {shiftId,startsAt,signup}=shiftView(shift);
 check(Date.parse(startsAt)>Date.now(),'This shift has started. Refresh your shifts.');
 const root=base+'/'+opportunityId+'/shifts/'+shiftId;
 const body={requestId:crypto.randomUUID(),assignmentVersion};
 if(!signup)return {opportunityId,shiftId,path:root+'/signup',body};
 return {opportunityId,shiftId,signupId:signup.signupId,path:root+'/signups/'+signup.signupId+'/cancel',
  body:{...body,expectedVersion:signup.version,reason:reason(value)}};
}

export function createSelfApi(client){
 return {
  async helpers(opportunity,signal){
   const {helpers}=await client.request(accessPath(opportunity),{signal});
   rows(helpers,'identityId');
   return helpers.map(({identityId,displayName,assigned,version,partyId,partyName})=>{
    check(text(displayName)&&typeof assigned==='boolean'&&(positive(version)||!assigned&&version===0));
    check(assigned?id(partyId)&&text(partyName):partyId===null&&partyName===null);
    return {identityId,displayName,assigned,version,partyId,partyName};
   });
  },
  async list(signal){
   const {opportunities}=await client.request(base,{signal});
   rows(opportunities,'opportunityId');
   return opportunities.map(item=>{
    const {reminderCount,nextReminderAt}=item;
    check(reminderCount===0?nextReminderAt===null:positive(reminderCount)&&instant(nextReminderAt));
    return {...summary(item),reminderCount,nextReminderAt};
   });
  },
  async detail({opportunityId,assignmentVersion},signal){
   check(id(opportunityId)&&positive(assignmentVersion));
   const result=await client.request(base+'/'+opportunityId+'?assignmentVersion='+assignmentVersion,{signal});
   const opportunity=summary(result.opportunity);
   check(opportunity.opportunityId===opportunityId&&opportunity.assignmentVersion===assignmentVersion);
   rows(result.shifts,'shiftId');
   const shifts=result.shifts.map(shiftView),preference=readPreference(result.preference);
   check(preference.enabled||shifts.every(s=>!s.reminderDue));
   rows(shifts.filter(s=>s.signup).map(s=>s.signup),'signupId');
   return {opportunity,preference,shifts:shifts.filter(s=>Date.parse(s.startsAt)>Date.now())};
  },
  async save({path,body,opportunityId,shiftId,signupId},signal){
   const result=await client.request(path,{method:'POST',body,signal});
   check(result.requestId===body.requestId&&result.opportunityId===opportunityId&&typeof result.replayed==='boolean');
   if(body.identityId){
    check(result.identityId===body.identityId&&result.assigned===body.assigned&&result.version===body.expectedVersion+1);
    return {identityId:result.identityId,assigned:result.assigned,version:result.version,replayed:result.replayed};
   }
   check(result.shiftId===shiftId&&id(result.signupId));
   check(signupId?result.signupId===signupId&&result.status==='cancelled':['confirmed','waitlisted'].includes(result.status));
   return {opportunityId,shiftId,signupId:result.signupId,status:result.status,replayed:result.replayed};
  }
 };
}

export function verifySelfSave({opportunity,shifts},command,result){
 check(command.opportunityId===opportunity.opportunityId&&command.body.assignmentVersion===opportunity.assignmentVersion);
 const row=shifts.find(item=>item.shiftId===result.shiftId);
 if(!row)return 'Change accepted. This shift is no longer upcoming.';
 if(command.signupId){
  check(row.signup?.signupId!==command.signupId);
  return row.signup?'Signup cancelled. A newer signup is shown.':'Signup cancelled.';
 }
 if(!row.signup)return 'Signup accepted. There is no current signup for this shift.';
 if(row.signup.signupId!==result.signupId)return 'Signup accepted. A newer signup is shown.';
 return row.signup.status==='confirmed'?'Signup confirmed.':'You joined the waitlist.';
}
