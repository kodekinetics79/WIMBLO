import {pageQuery} from './VolunteerApi.js';
const id=value=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const positive=value=>Number.isSafeInteger(value)&&value>0;
const reasonValid=reason=>typeof reason==='string'&&reason.trim().length>=3&&reason.length<=500&&!/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(reason);
const actions={submit:'submitted',approve:'approved',reject:'rejected',reverse:'reversed'};
const states={submitted:'pending',approved:'approved',rejected:'rejected',reversed:'reversed'};
export const hourLabels={pending:'Pending',approved:'Approved',rejected:'Rejected',reversed:'Reversed',submitted:'Submitted'};
function check(ok,message='Could not verify service hours.'){if(!ok)throw new Error(message);}
function root(detail){
 const {opportunityId}=detail.opportunity;
 check(id(opportunityId));return '/volunteer/opportunities/'+opportunityId+'/hours';
}
export function hourDuration(minutes){return Math.floor(minutes/60)+' hr '+minutes%60+' min';}

function minute(value){
 const date=new Date(value);
 check(typeof value==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::00(?:\.0{1,3})?)?Z$/.test(value)&&
  !value.startsWith('0000')&&Number.isFinite(date.getTime())&&date.toISOString().slice(0,16)===value.slice(0,16),
  'Enter valid dates and times using whole minutes.');
 return date;
}
function elapsed(shift,startsAt,endsAt){
 const start=minute(startsAt),end=minute(endsAt);
 check(start<end,'Actual service must end after it starts.');
 check(start>=Date.parse(shift.startsAt)&&end<=Date.parse(shift.endsAt),'Keep service within the scheduled shift. Do not round partial minutes.');
 return (end-start)/60000;
}
export function servicePeriod(shift,fields){
 const startsAt=fields.startsAt+'Z',endsAt=fields.endsAt+'Z';
 const minutes=elapsed(shift,startsAt,endsAt);
 check(Date.parse(endsAt)<=Date.now(),'Only completed service can be recorded. The end time is in the future.');
 return {startsAt:minute(startsAt).toISOString(),endsAt:minute(endsAt).toISOString(),minutes};
}
function equalPeriod(a,b){
 return a.minutes===b.minutes&&Date.parse(a.startsAt)===Date.parse(b.startsAt)&&Date.parse(a.endsAt)===Date.parse(b.endsAt);
}
function validate(data,complete){
 const seen=new Set();
 let pending=0,approved=0;
 check(Array.isArray(data.items)&&(data.nextCursor===null||typeof data.nextCursor==='string'&&Boolean(data.nextCursor)));
 for(const {signup:person,shift,record:row} of data.items){
  check(id(person?.signupId)&&id(person.partyId)&&typeof person.displayName==='string'&&Boolean(person.displayName.trim())&&
   positive(person.version)&&typeof person.eligible==='boolean'&&['confirmed','cancelled','waitlisted'].includes(person.status)&&
   id(shift?.shiftId)&&person.shiftId===shift.shiftId&&!seen.has(person.signupId));
  seen.add(person.signupId);
  check(person.recordedName===undefined||typeof person.recordedName==='string'&&Boolean(person.recordedName.trim())&&id(person.personPartyId));
  if(!row){check(row===null&&person.status==='confirmed');continue;}
  check(row.signupId===person.signupId&&row.shiftId===shift.shiftId&&person.status!=='waitlisted');
  check(positive(row.version)&&Array.isArray(row.history)&&row.history.length===row.version);
  let latest=null,status=null;
  for(const [i,revision] of row.history.entries()){
   const {action,actorIdentityId,at,reason}=revision;
   check(revision.version===i+1&&id(actorIdentityId)&&typeof at==='string'&&at.endsWith('Z')&&Number.isFinite(Date.parse(at)));
   check(elapsed(shift,revision.startsAt,revision.endsAt)===revision.minutes);
   if(action==='submitted'){
    check(status===null||status==='rejected'||status==='reversed');
    latest=revision;
   }else{
    check(latest&&latest.actorIdentityId!==actorIdentityId&&equalPeriod(revision,latest));
    check(status==='pending'&&['approved','rejected'].includes(action)||status==='approved'&&action==='reversed');
   }
   check(['rejected','reversed'].includes(action)?reasonValid(reason):reason===null);
   status=states[action];
  }
  check(row.status===status&&row.submittedByIdentityId===latest.actorIdentityId&&equalPeriod(row,latest));
  check(row.minutes===elapsed(shift,row.startsAt,row.endsAt));
  if(status==='pending'||status==='approved'){
   check(person.status==='confirmed');
   if(status==='pending')pending+=row.minutes;else approved+=row.minutes;
  }
 }
 // Totals cover the whole opportunity, so one page can only be checked against them as a part.
 for(const [total,part] of [[data.pendingMinutes,pending],[data.approvedMinutes,approved]]){
  check(Number.isSafeInteger(total)&&(complete?total===part:total>=part));
 }
 return data;
}
export function canSubmit(signup,record){
 return signup.status==='confirmed'&&signup.eligible===true&&(!record||['rejected','reversed'].includes(record.status));
}
export function canDecide(access,identityId,record){
 return access.write&&access.admin&&id(identityId)&&id(record?.submittedByIdentityId)&&record.submittedByIdentityId!==identityId;
}
export function hourCommand({access,detail,identityId,shift,signup,record,action},fields){
 const {shiftId}=shift,{signupId,version:signupVersion}=signup;
 check(access.write&&id(identityId)&&id(shiftId)&&id(signupId)&&signup.shiftId===shiftId&&positive(signupVersion)&&signup.status==='confirmed');
 check(!record||record.signupId===signupId&&record.shiftId===shiftId&&positive(record.version));
 const body={requestId:crypto.randomUUID(),shiftId,signupVersion,expectedVersion:record?.version||0};
 if(action==='submit'){
  check(canSubmit(signup,record),'This signup cannot accept a new service record.');
  const {startsAt,endsAt}=servicePeriod(shift,fields);
  Object.assign(body,{startsAt,endsAt});
 }else{
  check(canDecide(access,identityId,record),'A different owner or administrator must review this submission.');
  check(record.status==='pending'&&['approve','reject'].includes(action)||record.status==='approved'&&action==='reverse');
  if(action!=='approve'){
   body.reason=String(fields.reason??'').trim();
   check(reasonValid(body.reason),'Enter a reason of 3 to 500 characters on one line.');
  }
 }
 return {action,signupId,identityId,path:root(detail)+'/'+signupId+'/'+action,body};
}
export function createHourApi(client){
 return {
  async list(detail,{cursor,signupId}={},signal){
   const path=root(detail)+pageQuery({cursor,signupId}),data=await client.request(path,{signal});
   return validate(data,!cursor&&!signupId&&data.nextCursor===null);
  },
  async save({action,signupId,path,body},signal){
   const result=await client.request(path,{method:'POST',body,signal});
   check(result.requestId===body.requestId&&result.signupId===signupId&&result.version===body.expectedVersion+1&&
    result.status===states[actions[action]]&&typeof result.replayed==='boolean');
   return result;
  }
 };
}
export function verifyHourSave(data,{action,identityId,body},result){
 const row=data.records.find(r=>r.signupId===result.signupId),revision=row?.history[result.version-1];
 check(revision&&revision.action===actions[action]&&revision.actorIdentityId===identityId);
 if(action==='submit')check(Date.parse(revision.startsAt)===Date.parse(body.startsAt)&&Date.parse(revision.endsAt)===Date.parse(body.endsAt));
 else check(revision.reason===(body.reason??null));
 return 'Service record saved. Current status · '+hourLabels[row.status]+'.';
}
