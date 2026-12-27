import {membershipStatus,membershipAccess} from '../../shared/membershipStatus.js';
import {accessFor} from './MembershipApi.js';

const base='/member-self/enrollments';
const id=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const version=v=>Number.isSafeInteger(v)&&v>=0&&v<=2147483647;
const positive=v=>version(v)&&v>0;
const bool=v=>typeof v==='boolean';
const text=v=>typeof v==='string'&&Boolean(v.trim());
const date=s=>typeof s==='string'&&/^\d{4}-\d\d-\d\d$/.test(s)&&!s.startsWith('0000')&&Number.isFinite(Date.parse(s))&&new Date(s).toISOString().slice(0,10)===s;
function check(ok,message='Could not verify membership access.'){if(!ok)throw new Error(message);}
function path(enrollmentId,suffix){
 check(id(enrollmentId));return '/membership/enrollments/'+enrollmentId+'/'+suffix;
}
function validateMember({enrollmentId,assignmentVersion,version:term,planName,startsOn,endsOn,graceDays,renewable,requested,requestVersion}){
 check(id(enrollmentId)&&positive(assignmentVersion)&&positive(term)&&text(planName)&&date(startsOn)&&date(endsOn)&&startsOn<=endsOn&&
  Number.isInteger(graceDays)&&graceDays>=0&&graceDays<=90);
 check(bool(renewable)&&bool(requested)&&version(requestVersion)&&(!requested||requestVersion>0));
 return {enrollmentId,assignmentVersion,version:term,planName,startsOn,endsOn,graceDays,renewable,requested,requestVersion};
}
export function requestCommand(row){
 const {enrollmentId,assignmentVersion,version:expectedTermVersion,requested,renewable,requestVersion:expectedRequestVersion}=validateMember(row);
 check(requested||renewable,'This membership cannot accept a new request.');
 return {path:base+'/'+enrollmentId+'/renewal-request',enrollmentId,body:{requestId:crypto.randomUUID(),assignmentVersion,
  expectedTermVersion,expectedRequestVersion,requested:!requested}};
}
export function accessCommand(access,row,data,helper,value){
 const {identityId,version:expectedVersion,assigned}=helper;
 check(accessFor(access).plans&&positive(row.version)&&id(identityId)&&bool(assigned)&&version(expectedVersion));
 check(data.helpers.some(item=>item.identityId===identityId&&item.version===expectedVersion&&item.assigned===assigned));
 check(assigned||(data.canAssign&&row.access&&!data.helpers.some(item=>item.assigned)),'Choose an available account for an active individual enrollment.');
 check(text(value)&&value.isWellFormed()&&[...value.trim()].length>=3&&value.trim().length<=500&&
  !/[\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/u.test(value),
  'Enter a reason of 3 to 500 characters on one line.');
 return {path:path(row.enrollmentId,'access'),enrollmentId:row.enrollmentId,body:{requestId:crypto.randomUUID(),
  identityId,expectedVersion,expectedTermVersion:row.version,assigned:!assigned,reason:value.trim()}};
}
export function sameGrant(command,row){
 return Boolean(row&&command.enrollmentId===row.enrollmentId&&command.body.assignmentVersion===row.assignmentVersion&&
  command.body.expectedTermVersion===row.version);
}
export function createMemberSelfApi(client){
 return {
  async list(signal){
   const {asOf,enrollments}=await client.request(base,{signal});
   check(date(asOf)&&Array.isArray(enrollments)&&new Set(enrollments.map(r=>r.enrollmentId)).size===enrollments.length);
   const rows=enrollments.map(validateMember);
   // Only memberships with access are listed: inside the term or its grace period.
   check(rows.every(r=>membershipAccess(membershipStatus({cancelled:false,...r},asOf))));
   return {asOf,enrollments:rows};
  },
  async helpers(enrollmentId,signal){
   const {helpers,canAssign}=await client.request(path(enrollmentId,'access'),{signal});
   check(bool(canAssign)&&Array.isArray(helpers)&&new Set(helpers.map(r=>r.identityId)).size===helpers.length);
   check(helpers.filter(item=>item.assigned).length<=1);
   return {canAssign,helpers:helpers.map(({identityId,displayName,version:v,assigned})=>{
    check(id(identityId)&&text(displayName)&&version(v)&&bool(assigned)&&(!assigned||positive(v)));
    return {identityId,displayName,version:v,assigned};
   })};
  },
  async pending(row,signal){
   const {requested,version}=await client.request(path(row.enrollmentId,'renewal-request'),{signal});
   check(bool(requested)&&version===row.version);
   return requested;
  },
  async save({path,body,enrollmentId},signal){
   const r=await client.request(path,{method:'POST',body,signal});
   check(r.requestId===body.requestId&&r.enrollmentId===enrollmentId&&bool(r.replayed));
   if(body.identityId)check(r.identityId===body.identityId&&r.assigned===body.assigned&&r.version===body.expectedVersion+1);
   else check(r.requested===body.requested&&r.requestVersion===body.expectedRequestVersion+1);
   return r;
  }
 };
}
export function verifyRequest(data,{command,result}){
 const row=data.enrollments.find(item=>sameGrant(command,item));
 if(!row)return 'Your membership access or term changed. Check the current list.';
 check(row.requestVersion>=result.requestVersion);
 if(row.requestVersion>result.requestVersion)return 'A newer request decision is shown.';
 check(row.requested===result.requested);
 return row.requested?'Your request is awaiting staff review.':'Your request was withdrawn.';
}
