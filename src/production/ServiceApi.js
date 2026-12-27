import {checkAttention,checkDecision,parseDeadline,verifyOverview} from './ServiceAttention.js';
import {lower,resolveTerms} from '../../shared/organizationWording.js';
const base='/service/cases',queueBase='/service/queues';
const id=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const version=n=>Number.isSafeInteger(n)&&n>0&&n<=2147483647;
const text=v=>typeof v==='string'&&Boolean(v.trim());
const bool=v=>typeof v==='boolean';
const line=(v,min,max)=>typeof v==='string'&&v.isWellFormed()&&!/[\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/u.test(v)&&
 [...v.trim()].length>=min&&v.trim().length<=max;
const actionTitles=terms=>{
 const one=lower(terms.case.singular);
 return {newQueue:'New queue',editQueue:'Edit queue',retireQueue:'Retire queue',reopenQueue:'Reopen queue',
  create:`New ${one}`,assign:'Assign owner',move:`Move ${one}`,wait:'Mark waiting',resume:`Resume ${one}`,close:`Close ${one}`,reopen:`Reopen ${one}`,
  deadline:'Set deadline',removeDeadline:'Remove deadline',escalate:`Escalate ${one}`,'resolve-escalation':'Resolve escalation'};
};
export const titles=actionTitles(resolveTerms());
export const actionTitle=(action,row,terms=resolveTerms())=>action==='deadline'&&row?.dueAt?'Change deadline':actionTitles(terms)[action];
export const states={open:'Open',waiting:'Waiting',closed:'Closed'};
const stamp=v=>text(v)&&v.endsWith('Z')&&Number.isFinite(Date.parse(v));
const eligible=v=>v&&id(v.identityId)&&text(v.displayName)&&['owner','admin','staff'].includes(v.role)&&(!('status' in v)||v.status==='active');
function check(ok,message='Could not verify service data.'){if(!ok)throw new Error(message);}
export function accessFor(access){
 const read=['owner','admin','staff'].includes(access?.role),write=Boolean(read&&access.writable);
 return {read,write,queues:Boolean(write&&access.admin&&access.role!=='staff')};
}
function validQueue(row){
 check(id(row.queueId)&&line(row.name,1,120)&&line(row.description,0,500)&&bool(row.active)&&version(row.version));
 check(row.targetHours===null||Number.isSafeInteger(row.targetHours)&&row.targetHours>=1&&row.targetHours<=8760);
}
function validCase(row){
 checkAttention(row);
 check(id(row.caseId)&&version(row.version)&&line(row.subject,1,160)&&stamp(row.updatedAt));
 check(id(row.queueId)&&version(row.queueVersion)&&line(row.queueName,1,120)&&bool(row.queueActive));
 check(id(row.partyId)&&text(row.partyName)&&bool(row.partyActive)&&Object.hasOwn(states,row.status));
 check(row.recordedName===undefined||text(row.recordedName)&&id(row.personPartyId));
 check((row.ownerIdentityId===null||id(row.ownerIdentityId))&&bool(row.ownerActive)&&(!row.ownerActive||row.ownerIdentityId));
}
function transition(item,prior){
 checkDecision(item,prior);
 const {action,status,ownerIdentityId,queueId}=item;
 if(action==='create'){check(item.version===1&&status==='open'&&ownerIdentityId===null);return;}
 check(item.version>1);
 if(action==='wait')check(status==='waiting');
 else if(action==='close')check(status==='closed');
 else if(action==='resume'||action==='reopen')check(status==='open');
 else check(['move','assign','deadline','escalate','resolve-escalation'].includes(action)&&status!=='closed');
 if(!prior)return;
 check((action==='assign')===(ownerIdentityId!==prior.ownerIdentityId));
 check((action==='move')===(queueId!==prior.queueId));
 if(action==='reopen')check(prior.status==='closed');
 else check(prior.status!=='closed');
 if(action==='wait')check(prior.status==='open');
 if(action==='resume')check(prior.status==='waiting');
 if(['move','assign','deadline','escalate','resolve-escalation'].includes(action))check(status===prior.status);
}
function history({case:row,events,page,hasMore},caseId,requested){
 validCase(row);check(row.caseId===caseId&&page===requested&&Array.isArray(events));
 const top=row.version-25*(page-1);
 check(top>0&&events.length===Math.min(top,25)&&hasMore===(top>25));
 for(const [index,item] of events.entries()){
  check(item.version===top-index&&Object.hasOwn(states,item.status)&&line(item.reason,3,500)&&id(item.actorIdentityId)&&stamp(item.at));
  check(id(item.queueId)&&version(item.queueVersion)&&line(item.queueName,1,120)&&(id(item.ownerIdentityId)||item.ownerIdentityId===null));
  if(item.version===row.version){
   check(item.dueAt===row.dueAt&&item.escalated===row.escalated);
   check(item.queueId===row.queueId&&item.queueVersion<=row.queueVersion&&item.status===row.status&&item.ownerIdentityId===row.ownerIdentityId);
   if(item.queueVersion===row.queueVersion)check(item.queueName===row.queueName);
  }
  transition(item,events[index+1]);
 }
 return {case:row,events,page,hasMore};
}
function activeParty(p){
 return p?.status==='active'&&['person','organization'].includes(p.partyType)&&!p.importRetiredAt&&!p.person?.isDeceased&&
  id(p.partyId)&&version(p.version)&&text(p.displayName);
}

export function caseActions(row,access){
 if(!accessFor(access).write)return [];
 if(row.status==='closed')return row.partyActive?['reopen']:[];
 return ['assign','move',row.status==='open'?'wait':'resume','deadline',...(row.dueAt?['removeDeadline']:[]),
  row.escalated?'resolve-escalation':'escalate','close'];
}
export function serviceCommand(access,action,row,fields,terms=resolveTerms()){
 const rights=accessFor(access);
 check(rights.write&&Object.hasOwn(titles,action),'This action is unavailable.');
 const requestId=crypto.randomUUID(),isQueue=action.endsWith('Queue');
 if(isQueue){
  check(rights.queues&&(action==='newQueue'?!row:Boolean(row)),'Queue changes require administrator access.');
  if(row)validQueue(row);
  const edit=action==='editQueue'||action==='newQueue',source=edit?fields:row;
  check(line(source.name,1,120)&&line(source.description,0,500),'Enter a name of up to 120 characters and a description of up to 500 characters, each on one line.');
  const name=source.name.trim(),description=source.description.trim(),active=edit?row?.active??true:action==='reopenQueue';
  const hours=String(source.targetHours??'').trim();
  check(hours===''||/^[1-9]\d{0,3}$/.test(hours)&&Number(hours)<=8760,'Enter a response target of 1 to 8760 whole hours, or leave it empty.');
  const targetHours=hours===''?null:Number(hours);
  check(!row||name!==row.name||description!==row.description||active!==row.active||targetHours!==row.targetHours,'Change the queue before saving.');
  return {isQueue,action,row,path:queueBase+(row?'/'+row.queueId:''),body:{requestId,expectedVersion:row?.version||0,name,description,active,targetHours}};
 }
 check(line(fields.reason,3,500),'Enter a reason of 3 to 500 characters on one line.');
 const {party,queue,owner}=fields,reason=fields.reason.trim();
 const body={requestId,reason};
 if(action==='create'){
  check(!row&&activeParty(party),`Choose an active CRM ${lower(terms.person.singular)} or ${lower(terms.organization.singular)}.`);
  check(line(fields.subject,1,160),'Enter a subject of 1 to 160 characters on one line.');
  Object.assign(body,{subject:fields.subject.trim(),partyId:party.partyId,partyVersion:party.version});
 }else{
  validCase(row);check(caseActions(row,access).includes(action),`Refresh the current ${lower(terms.case.singular)} before continuing.`);
  body.expectedVersion=row.version;
 }
 if(action==='create'||action==='move'){
  check(queue?.active&&row?.queueId!==queue.queueId,'Choose a different active queue.');
  validQueue(queue);Object.assign(body,{queueId:queue.queueId,queueVersion:queue.version});
 }
 if(action==='assign'){
  check(owner===null||eligible(owner),'Choose an active owner or explicitly remove the assignment.');
  body.ownerIdentityId=owner?.identityId||null;
  check(row.ownerIdentityId!==body.ownerIdentityId,'Choose a different owner.');
 }
 const operation=action==='removeDeadline'?'deadline':action;
 if(operation==='deadline'){
  body.dueAt=action==='removeDeadline'?null:parseDeadline(fields.dueAt);
  check(body.dueAt!==row.dueAt,'Choose a different deadline or remove the existing one.');
 }
 return {isQueue,action:operation,dialogAction:action,row,party,queue,owner,body,path:row?base+'/'+row.caseId+'/'+operation:base};
}
function pageNumber(n){check(version(n)&&n<=9999999);}
function collection(data,kind,key,page){
 const rows=data[kind];check(Array.isArray(rows)&&rows.length<=25&&data.page===page&&bool(data.hasMore)&&(!data.hasMore||rows.length===25));
 check(new Set(rows.map(row=>row[key])).size===rows.length);
 return rows;
}

export function createServiceApi(client){
 async function queues(page,signal){
  pageNumber(page);
  const data=await client.request(queueBase+'?page='+page,{signal});
  collection(data,'queues','queueId',page).forEach(validQueue);return data;
 }
 return {
  queues,
  async allQueues(signal){
   const choices=new Map();
   for(let page=1;;page++){
    signal?.throwIfAborted();
    const data=await queues(page,signal);
    for(const item of data.queues){
     check(!choices.has(item.queueId));choices.set(item.queueId,item);
    }
    if(!data.hasMore)return [...choices.values()];
   }
  },
  async members(signal){
   const {members}=await client.request('/crm/members',{signal});
   check(Array.isArray(members)&&new Set(members.map(m=>m.identityId)).size===members.length);
   return members.filter(eligible).map(({identityId,displayName,role})=>({identityId,displayName,role}));
  },
  async search(query,offset,signal){
   check(line(query,1,100)&&Number.isSafeInteger(offset)&&offset>=0);
   const params=new URLSearchParams({search:query.trim(),limit:'8',offset:String(offset),excludeMerged:'true'});
   const {parties}=await client.request('/crm/parties?'+params,{signal});
   check(Array.isArray(parties)&&parties.length<=8);
   const rows=parties.filter(activeParty).map(({partyId,partyType,status,version,displayName})=>({partyId,partyType,status,version,displayName}));
   check(new Set(rows.map(p=>p.partyId)).size===rows.length);return {rows,next:parties.length===8};
  },
  async overview(signal){return verifyOverview(await client.request('/service/overview',{signal}));},
  async list({q='',queueId,status,owner,attention},page,signal){
   pageNumber(page);check(line(q,0,200));
   const params=new URLSearchParams({q:q.trim(),page:String(page)});
   if(queueId){check(id(queueId));params.set('queueId',queueId);}
   if(attention&&!status)status='unresolved';
   if(status){check(status==='unresolved'||Object.hasOwn(states,status));params.set('status',status);}
   if(attention){check(['overdue','escalated'].includes(attention));params.set('attention',attention);}
   if(owner){check(['mine','unassigned'].includes(owner));params.set('owner',owner);}
   const data=await client.request(base+'?'+params,{signal});
   collection(data,'cases','caseId',page).forEach(row=>{
    validCase(row);check(!queueId||queueId===row.queueId);
    if(status)check(status==='unresolved'?row.status!=='closed':row.status===status);
    if(attention)check(row[attention]&&row.status!=='closed');
    if(owner==='unassigned')check(row.ownerIdentityId===null);
   });
   return data;
  },
  async detail(caseId,page,signal){
   pageNumber(page);check(id(caseId));
   return history(await client.request(base+'/'+caseId+'?page='+page,{signal}),caseId,page);
  },
  async save({path,body,row,isQueue,action},signal){
   const result=await client.request(path,{method:'POST',body,signal});
   const key=isQueue?'queueId':'caseId';
   check(id(result[key])&&(!row||row[key]===result[key])&&result.requestId===body.requestId&&bool(result.replayed));
   check(result.version===(body.expectedVersion||0)+1&&(isQueue?result.active===body.active:result.action===action));
   return result;
  }
 };
}
export function verifySaved(data,{command,result},terms=resolveTerms()){
 const {body,action,row}=command;
 if(command.isQueue){
  const queue=data.queues.find(q=>q.queueId===result.queueId);
  if(!queue)return 'Queue saved. Browse the list for its latest version.';
  check(queue.version>=result.version);
  if(queue.version>result.version)return 'Queue saved. A newer version is shown.';
  check(queue.active===result.active&&queue.name===body.name&&queue.description===body.description&&queue.targetHours===body.targetHours);
  return 'Queue saved.';
 }
 const {case:item,events}=data;
 check(item.version>=result.version&&item.partyId===(row?.partyId||body.partyId)&&item.subject===(row?.subject||body.subject));
 const event=events.find(e=>e.version===result.version);
 if(item.version-result.version<25){
  check(event?.action===action&&event.reason===body.reason);
  if(action==='create'||action==='move')check(event.queueId===body.queueId&&event.queueVersion===body.queueVersion);
  if(action==='assign')check(event.ownerIdentityId===body.ownerIdentityId);
  if(action==='deadline')check(event.dueAt===body.dueAt);
 }
 return item.version>result.version?`Change saved. A newer ${lower(terms.case.singular)} decision is shown.`:`${terms.case.singular} saved.`;
}
