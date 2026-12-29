import {lower,resolveTerms} from '../../shared/organizationWording.js';
import {membershipStatus,membershipAccess,renewalOpen} from '../../shared/membershipStatus.js';
const planBase='/membership/plans',base='/membership/enrollments';
const id=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const version=n=>Number.isSafeInteger(n)&&n>0&&n<=2147483647;
const text=v=>typeof v==='string'&&Boolean(v.trim());
const bool=v=>typeof v==='boolean';
const line=(v,min,max)=>typeof v==='string'&&v.isWellFormed()&&!/[\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/u.test(v)&&
 [...v.trim()].length>=min&&v.trim().length<=max;
const date=s=>typeof s==='string'&&/^\d{4}-\d\d-\d\d$/.test(s)&&!s.startsWith('0000')&&Number.isFinite(Date.parse(s))&&new Date(s).toISOString().slice(0,10)===s;
const actions=['enroll','renew','cancel'];
export const actionTitles=(terms=resolveTerms())=>({create:'New plan',edit:'Edit plan',retire:'Retire plan',reopen:'Reopen plan',
 enroll:`Enroll ${lower(terms.member.singular)}`,renew:'Renew membership',cancel:'Cancel membership'});
export const titles=actionTitles();
export const attentionViews={ending:'Ending within 30 days',grace:'In grace period',lapsed:'Lapsed',overdue:'Unpaid dues'};
const graceValid=n=>Number.isInteger(n)&&n>=0&&n<=90;
function check(ok,message='Could not verify membership data.'){if(!ok)throw new Error(message);}
export function nextDay(s){
 if(!date(s)||s==='9999-12-31')return null;
 return new Date(Date.parse(s)+86400000).toISOString().slice(0,10);
}
export function accessFor(access){
 const read=['owner','admin','staff'].includes(access?.role),write=Boolean(read&&access.writable);
 return {read,write,plans:Boolean(write&&access.admin&&access.role!=='staff')};
}
function planValid(row){
 check(id(row.planId)&&line(row.name,1,120)&&line(row.description,0,500)&&bool(row.active)&&graceValid(row.graceDays)&&version(row.version));
}
function validTerm(row,asOf){
 check(id(row.enrollmentId)&&id(row.planId)&&id(row.partyId)&&line(row.planName,1,120)&&text(row.partyName));
 check(row.recordedName===undefined||text(row.recordedName)&&id(row.personPartyId));
 check(version(row.version)&&version(row.planVersion)&&version(row.partyVersion)&&bool(row.renewalRequested)&&bool(row.partyActive));
 check(date(asOf)&&date(row.startsOn)&&date(row.endsOn)&&row.startsOn<=row.endsOn);
 check(row.cancelledOn===null||(date(row.cancelledOn)&&row.cancelledOn<=asOf&&row.cancelledOn<=row.endsOn));
 check(graceValid(row.graceDays)&&(row.dueOn===null||date(row.dueOn)));
 const status=membershipStatus({cancelled:Boolean(row.cancelledOn),startsOn:row.startsOn,endsOn:row.endsOn,graceDays:row.graceDays},asOf);
 check(row.status===status&&row.access===(membershipAccess(status)&&row.partyActive));
}
function validHistory({enrollment,events,asOf,page,hasMore},enrollmentId,requested){
 validTerm(enrollment,asOf);check(enrollment.enrollmentId===enrollmentId&&page===requested&&Array.isArray(events));
 const top=enrollment.version-25*(page-1);
 check(top>0&&events.length===Math.min(25,top)&&hasMore===(top>25));
 for(const [index,item] of events.entries()){
  const previous=events[index+1],latest=item.version===enrollment.version;
  const expected=latest&&enrollment.cancelledOn?'cancel':item.version===1?'enroll':'renew';
  check(item.version===top-index&&item.action===expected&&line(item.reason,3,500)&&id(item.actorIdentityId));
  check(text(item.at)&&item.at.endsWith('Z')&&Number.isFinite(Date.parse(item.at))&&version(item.planVersion)&&line(item.planName,1,120));
  check(date(item.startsOn)&&date(item.endsOn)&&item.startsOn>=enrollment.startsOn&&item.startsOn<=item.endsOn&&item.endsOn<=enrollment.endsOn);
  if(latest)check(item.planVersion===enrollment.planVersion&&item.planName===enrollment.planName&&item.endsOn===enrollment.endsOn);
  if(item.version===1)check(item.startsOn===enrollment.startsOn);
  if(item.action==='cancel'){
   check(item.at.slice(0,10)===enrollment.cancelledOn&&item.version>1);
   if(previous)check(previous.startsOn===item.startsOn&&previous.endsOn===item.endsOn&&previous.planVersion===item.planVersion);
  }else if(previous)check(nextDay(previous.endsOn)===item.startsOn);
 }
 return {enrollment,events,asOf,page,hasMore};
}
function activeParty(p){
 return p?.status==='active'&&['person','organization'].includes(p.partyType)&&!p.importRetiredAt&&!p.person?.isDeceased&&
  id(p.partyId)&&version(p.version)&&text(p.displayName);
}
export function renewable(row,asOf,plan){
 const start=nextDay(row.endsOn);
 return Boolean(row.partyActive&&row.status!=='cancelled'&&start&&renewalOpen(row.endsOn,row.graceDays,asOf)&&plan?.planId===row.planId&&plan.active&&plan.version>=row.planVersion);
}
export function memberCommand(access,action,row,fields,terms=resolveTerms()){
 const rights=accessFor(access);
 check(rights.write&&Object.hasOwn(titles,action),'This action is unavailable.');
 const requestId=crypto.randomUUID(),isPlan=!actions.includes(action);
 if(isPlan){
  check(rights.plans&&(action==='create'?!row:Boolean(row)),'Plan changes require administrator access.');
  if(row)planValid(row);
  const edit=action==='edit'||action==='create',source=edit?fields:row;
  check(line(source.name,1,120)&&line(source.description,0,500),'Enter a name of up to 120 characters and a description of up to 500 characters, each on one line.');
  const name=source.name.trim(),description=source.description.trim();
  const active=edit?row?.active??true:action==='reopen';
  const days=String(source.graceDays??0).trim(),graceDays=/^\d{1,2}$/.test(days)?Number(days):NaN;
  check(graceValid(graceDays),'Enter a grace period of 0 to 90 days.');
  check(!row||name!==row.name||description!==row.description||active!==row.active||graceDays!==row.graceDays,'Change the plan before saving.');
  return {isPlan,action,row,path:planBase+(row?'/'+row.planId:''),body:{requestId,expectedVersion:row?.version||0,name,description,active,graceDays}};
 }
 check(line(fields.reason,3,500),'Enter a reason of 3 to 500 characters on one line.');
 const {party,plan,startsOn,endsOn}=fields,reason=fields.reason.trim();
 if(action==='enroll'){
  check(activeParty(party),`Choose an active CRM ${lower(terms.person.singular)} or ${lower(terms.organization.singular)}.`);
  check(plan?.active,'Choose an active plan.');planValid(plan);
  check(date(startsOn)&&date(endsOn)&&startsOn<=endsOn,'Choose real dates. The end date must be on or after the start date.');
  return {isPlan,action,path:base,party,plan,body:{requestId,planId:plan.planId,planVersion:plan.version,
   partyId:party.partyId,partyVersion:party.version,startsOn,endsOn,reason}};
 }
 validTerm(row,row.asOf);
 const path=base+'/'+row.enrollmentId+'/'+action,body={requestId,expectedVersion:row.version,reason};
 if(action==='renew'){
  check(renewable(row,row.asOf,plan),'The membership or plan is unavailable for renewal. Refresh this enrollment.');
  check(date(endsOn)&&endsOn>row.endsOn,'Choose a new end date later than the current end date.');
  Object.assign(body,{planVersion:plan.version,partyVersion:row.partyVersion,endsOn});
 }else check(['active','scheduled'].includes(row.status),'Only active and scheduled memberships can be cancelled.');
 return {isPlan,action,row,plan,path,body};
}
function pageNumber(n){check(version(n)&&n<=9999999);}
function collection(data,kind,key,page){
 const rows=data[kind];check(Array.isArray(rows)&&rows.length<=25&&data.page===page&&bool(data.hasMore)&&(!data.hasMore||rows.length===25));
 check(new Set(rows.map(row=>row[key])).size===rows.length);
 return rows;
}
export function createMembershipApi(client){
 async function plans(page,signal){
  pageNumber(page);
  const data=await client.request(planBase+'?page='+page,{signal});
  collection(data,'plans','planId',page).forEach(planValid);return data;
 }
 return {
  plans,
  async currentPlan(row,signal){
   for(let page=1;;page++){
    signal?.throwIfAborted();
    const data=await plans(page,signal);
    const found=data.plans.find(p=>p.planId===row.planId);
    if(found){check(found.version>=row.planVersion);return found;}
    if(!data.hasMore)throw new Error('Plan unavailable.');
   }
  },
  async search(query,offset,signal){
   check(line(query,1,100)&&Number.isSafeInteger(offset)&&offset>=0);
   const params=new URLSearchParams({search:query.trim(),limit:'8',offset:String(offset),excludeMerged:'true'});
   const {parties}=await client.request('/crm/parties?'+params,{signal});
   check(Array.isArray(parties)&&parties.length<=8);
   const rows=parties.filter(activeParty).map(({partyId,partyType,status,version,displayName})=>({partyId,partyType,status,version,displayName}));
   check(new Set(rows.map(p=>p.partyId)).size===rows.length);return {rows,next:parties.length===8};
  },
  async list(query,page,signal){
   pageNumber(page);check(line(query,0,200));
   const data=await client.request(base+'?'+new URLSearchParams({q:query.trim(),page:String(page)}),{signal});
   check(date(data.asOf));collection(data,'enrollments','enrollmentId',page).forEach(row=>validTerm(row,data.asOf));return data;
  },
  async attention(view,page,signal){
   pageNumber(page);check(Object.hasOwn(attentionViews,view));
   const data=await client.request('/membership/attention?'+new URLSearchParams({view,page:String(page)}),{signal});
   check(data.view===view&&date(data.asOf));
   if(view==='overdue')check(bool(data.paymentsKnown)&&(data.paymentsKnown||data.enrollments?.length===0));
   collection(data,'enrollments','enrollmentId',page).forEach(row=>{
    validTerm(row,data.asOf);
    check(view==='overdue'?date(row.overdueSince):row.status===(view==='ending'?'active':view));
   });
   return data;
  },
  async followUp({enrollmentId,version:expectedVersion},signal){
   check(id(enrollmentId)&&version(expectedVersion));
   const result=await client.request(base+'/'+enrollmentId+'/follow-up',{method:'POST',body:{expectedVersion},signal});
   check(result.enrollmentId===enrollmentId&&id(result.taskId));
   check(result.version===expectedVersion&&bool(result.created));
   return result;
  },
  async detail(enrollmentId,page,signal){
   pageNumber(page);check(id(enrollmentId));
   return validHistory(await client.request(base+'/'+enrollmentId+'?page='+page,{signal}),enrollmentId,page);
  },
  async save({path,body,row,isPlan,action},signal){
   const result=await client.request(path,{method:'POST',body,signal});
   const key=isPlan?'planId':'enrollmentId';
   check(id(result[key])&&(!row||row[key]===result[key])&&result.requestId===body.requestId&&bool(result.replayed));
   check(result.version===(body.expectedVersion||0)+1&&(isPlan?result.active===body.active:result.action===action));
   return result;
  }
 };
}
export function verifySaved(data,{command,result}){
 const {body,action,row}=command;
 if(command.isPlan){
  const plan=data.plans.find(p=>p.planId===result.planId);
  if(!plan)return 'Plan saved. Browse the list for its latest version.';
  check(plan.version>=result.version);
  if(plan.version>result.version)return 'Plan saved. A newer version is shown.';
  check(plan.active===result.active&&plan.name===body.name&&plan.description===body.description&&plan.graceDays===body.graceDays);
  return 'Plan saved.';
 }
 const {enrollment:term,events}=data;
 check(term.version>=result.version&&term.planId===(row?.planId||body.planId)&&term.partyId===(row?.partyId||body.partyId));
 const event=events.find(item=>item.version===result.version);
 if(term.version-result.version<25){
  check(event?.action===action&&event.reason===body.reason);
  if(action!=='cancel')check(event.planVersion===body.planVersion&&event.endsOn===body.endsOn&&event.startsOn===(row?nextDay(row.endsOn):body.startsOn));
 }
 return term.version>result.version?'Change saved. A newer membership decision is shown.':'Membership saved.';
}
