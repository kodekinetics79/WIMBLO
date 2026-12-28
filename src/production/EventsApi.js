import {formatSalesAmount,parseSalesAmount,salesScale} from '../../shared/salesMoney.js';
import {PAYMENT_STATUS_CODES} from '../../shared/paymentStatus.js';
import {isBuiltIn,lower,resolveTerms,withArticle} from '../../shared/organizationWording.js';
export const registrationLabels={confirmed:'Confirmed',waitlisted:'Waitlisted',checked_in:'Checked in',cancelled:'Cancelled'};
export const onlineLabels={held:'Payment not finished',confirmed:'Confirmed, not yet added',full:'No place was left',review:'Refunded in full',released:'Released'};
export const activityLabels={created:'Event created',registered:'Registration confirmed',waitlisted:'Added to waitlist',promoted:'Promoted from waitlist',
 cancelled:'Registration cancelled',checked_in:'Checked in',closed:'Event closed'};

const id=value=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const text=value=>typeof value==='string'&&Boolean(value.trim());
const instant=value=>text(value)&&value.endsWith('Z')&&Number.isFinite(Date.parse(value));
const count=n=>Number.isSafeInteger(n)&&n>=0;
const positive=n=>count(n)&&n>0;
export const money=(currency,minor)=>currency+' '+formatSalesAmount(minor,currency);
// A free ticket has no currency; a priced one has a currency the app knows, with its own scale.
const priced=ticket=>ticket.priceMinor===0?ticket.currency===null&&ticket.currencyScale===null:
 positive(ticket.priceMinor)&&salesScale(ticket.currency)!==null&&salesScale(ticket.currency)===ticket.currencyScale;
// Owed is price less credits while the seat is confirmed, and nothing when waitlisted or cancelled.
function owes(row,price){
 const {creditMinor,creditVersion,dueMinor,status,onlineMinor=0}=row;
 return count(creditMinor)&&count(creditVersion)&&creditMinor<=price&&(creditVersion>0||creditMinor===0)&&(price>0||creditVersion===0)&&
  count(onlineMinor)&&dueMinor===(['confirmed','checked_in'].includes(status)?Math.max(price-creditMinor-onlineMinor,0):0);
}
function check(ok,message='Could not verify event data.'){if(!ok)throw new Error(message);}

export function eventAccess(session,readOnly){
 const {role,status}=session?.membership||{};
 const read=['owner','admin','staff','viewer'].includes(role)&&(!status||status==='active');
 const write=read&&!readOnly&&role!=='viewer';
 // Money stays readable to owners and administrators while Events is read-only.
 return {read,write,admin:write&&role!=='staff',charges:read&&['owner','admin'].includes(role)};
}

function summary(event){
 check(id(event.eventId)&&text(event.name)&&text(event.location)&&positive(event.version)&&['open','closed'].includes(event.status));
 check(instant(event.startsAt)&&instant(event.endsAt)&&Date.parse(event.startsAt)<Date.parse(event.endsAt));
 check(positive(event.capacity)&&event.capacity<=10000&&count(event.confirmedCount)&&event.confirmedCount<=event.capacity);
 check(count(event.waitlistedCount)&&count(event.checkedInCount)&&event.checkedInCount<=event.confirmedCount);
}

function verifyDetail(detail,eventId){
 const {event,ticketTypes,registrations,history}=detail;
 summary(event);
 check(event.eventId===eventId&&Array.isArray(ticketTypes)&&ticketTypes.length>0&&ticketTypes.length<=10);
 check(Array.isArray(registrations)&&Array.isArray(history));
 const tickets=new Map(),people=new Set(),ids=new Set(),activityIds=new Set();
 for(const ticket of ticketTypes){
  check(id(ticket.ticketTypeId)&&!tickets.has(ticket.ticketTypeId)&&text(ticket.name)&&positive(ticket.capacity)&&ticket.capacity<=event.capacity&&priced(ticket));
  tickets.set(ticket.ticketTypeId,{confirmed:0,waiting:0,price:ticket.priceMinor});
 }
 check(new Set(ticketTypes.filter(t=>t.priceMinor).map(t=>t.currency)).size<=1);
 let checkedIn=0,waiting=0;
 for(const row of registrations){
  check(id(row.registrationId)&&!ids.has(row.registrationId)&&id(row.partyId)&&text(row.displayName)&&positive(row.version)&&instant(row.createdAt));
  check(typeof row.status==='string'&&Object.hasOwn(registrationLabels,row.status)&&tickets.has(row.ticketTypeId));
  check(row.recordedName===undefined||text(row.recordedName)&&id(row.personPartyId));
  check(row.online===undefined||typeof row.online==='boolean');
  check(owes(row,tickets.get(row.ticketTypeId).price));
  ids.add(row.registrationId);
  check(row.status==='checked_in'?instant(row.checkedInAt):row.checkedInAt===null);
  check(row.status==='cancelled'?instant(row.cancelledAt):row.cancelledAt===null);
  if(row.status==='cancelled')continue;
  check(!people.has(row.partyId));people.add(row.partyId);
  const stats=tickets.get(row.ticketTypeId);
  if(row.status==='waitlisted'){stats.waiting++;waiting++;}
  else stats.confirmed++;
  if(row.status==='checked_in')checkedIn++;
 }
 check(event.confirmedCount===people.size-waiting&&event.waitlistedCount===waiting&&event.checkedInCount===checkedIn);
 for(const ticket of ticketTypes){
  const stats=tickets.get(ticket.ticketTypeId);
  check(ticket.confirmedCount===stats.confirmed&&ticket.confirmedCount<=ticket.capacity&&ticket.waitlistedCount===stats.waiting);
 }
 for(const item of history){
  check(id(item.activityId)&&!activityIds.has(item.activityId)&&id(item.actorIdentityId)&&instant(item.at));
  check(typeof item.action==='string'&&Object.hasOwn(activityLabels,item.action));
  check(['created','closed'].includes(item.action)?item.registrationId===null:ids.has(item.registrationId));
  activityIds.add(item.activityId);
 }
 const {publicPage=null,online=[]}=detail;
 check(publicPage===null||['open','closed'].includes(publicPage.status)&&/^[a-z0-9-]{8,80}$/.test(publicPage.slug)&&count(publicPage.dailyLimit));
 check(Array.isArray(online)&&online.every(row=>id(row.onlineId)&&tickets.has(row.ticketTypeId)&&text(row.name)&&typeof row.email==='string'&&
  Object.hasOwn(onlineLabels,row.status)&&count(row.amountMinor)&&typeof row.paid==='boolean'&&count(row.refundedMinor)&&typeof row.disputed==='boolean'&&typeof row.added==='boolean'&&(row.overdue===undefined||typeof row.overdue==='boolean')&&(row.amountMinor===0||salesScale(row.currency)!==null)));
 return detail;
}

function clean(value,title,max,min=1){
 const label=String(value??'').trim();
 check(label.length>=min&&label.length<=max&&!/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(label),
  'Enter '+min+' to '+max+' characters on one line for '+title+'.');
 return label;
}
function utc(value){
 const date=new Date(value+':00Z');
 check(Number.isFinite(date.getTime())&&!value.startsWith('0000')&&date.toISOString().slice(0,16)===value,'Enter valid start and end dates and times.');
 return date.toISOString();
}
function capacity(value,limit,label){
 check(/^[1-9]\d*$/.test(value)&&Number(value)<=limit,'Enter a whole number between 1 and '+limit+' for '+label+'.');
 return Number(value);
}
function price(ticket,currency,number){
 const typed=String(ticket.price??'').trim();
 if(!typed)return {priceMinor:0,currency:null,currencyScale:null};
 const scale=salesScale(currency);
 check(scale!==null,'Choose the ticket currency.');
 const priceMinor=parseSalesAmount(typed,currency);
 check(priceMinor!==null,'Enter a price for ticket '+number+' in '+currency+' '+(scale?'with up to '+scale+' decimal places.':'in whole units.'));
 return priceMinor?{priceMinor,currency,currencyScale:scale}:{priceMinor:0,currency:null,currencyScale:null};
}
function creation(fields){
 const name=clean(fields.name,'the event name',160),location=clean(fields.location,'the location',200);
 const startsAt=utc(fields.startsAt),endsAt=utc(fields.endsAt);
 check(startsAt<endsAt,'The end must be after the start.');
 const seats=capacity(fields.capacity,10000,'event capacity');
 const names=new Set();
 check(fields.ticketTypes.length>=1&&fields.ticketTypes.length<=10,'Add 1 to 10 ticket types.');
 const ticketTypes=fields.ticketTypes.map((ticket,index)=>{
  const name=clean(ticket.name,'ticket name '+(index+1),80),key=name.normalize('NFKC').toLowerCase();
  check(!names.has(key),'Give each ticket type a different name.');
  names.add(key);
  return {name,capacity:capacity(ticket.capacity,seats,'ticket capacity '+(index+1)),...price(ticket,fields.currency,index+1)};
 });
 return {name,location,startsAt,endsAt,capacity:seats,ticketTypes};
}

export function eventCommand(action,detail,registration,fields,terms=resolveTerms()){
 const event=detail?.event,eventId=event?.eventId,registrationId=registration?.registrationId;
 const command=(suffix,body)=>({action,eventId,registrationId,path:'/events'+(eventId?'/'+eventId:'')+suffix,body:{requestId:crypto.randomUUID(),...body}});
 if(action==='create')return command('',creation(fields));
 // People who registered on the public page are still added, released or cancelled after closing.
 check(id(eventId)&&(event.status==='open'||action==='add-online'||action==='release-online'||
  action==='cancel'&&detail.registrations.some(r=>r.registrationId===registrationId&&r.online)),'This event is closed.');
 if(action==='public-page'){
  const {status}=registration,limit=fields.dailyLimit;
  if(status!=='open'||limit===undefined||limit==='')return command('/public-page',{status});
  const dailyLimit=Number(limit);
  check(Number.isInteger(dailyLimit)&&dailyLimit>=1&&dailyLimit<=10000,'Enter a daily limit from 1 to 10,000.');
  return command('/public-page',{status,dailyLimit});
 }
 if(action==='add-online'||action==='release-online'){
  const row=detail.online.find(r=>r.onlineId===registration.onlineId);
  check(row,'Refresh this registration and try again.');
  const online=(suffix,body)=>({...command('/online/'+row.onlineId+suffix,body),registrationId:undefined});
  if(action==='release-online')return row.added&&row.status==='confirmed'?{...online('/release',{}),dismiss:true}:online('/release',fields.checked?{checked:true}:{});
  check(row.status==='confirmed','Only a confirmed registration can be added.');
  const partyId=fields.person?.partyId;
  check(id(partyId),isBuiltIn(terms.person.singular)?`Select ${withArticle(lower(terms.person.singular))} from the results.`:`Select one of the ${lower(terms.person.plural)} from the results.`);
  return online('/add',{partyId});
 }
 if(action==='close')return command('/close',{expectedVersion:event.version});
 if(action==='register'){
  const partyId=fields.person?.partyId,ticketTypeId=fields.ticketTypeId;
  check(id(partyId),isBuiltIn(terms.person.singular)?`Select ${withArticle(lower(terms.person.singular))} from the results.`:`Select one of the ${lower(terms.person.plural)} from the results.`);
  check(detail.ticketTypes.some(t=>t.ticketTypeId===ticketTypeId),'Select a ticket type.');
  check(!detail.registrations.some(r=>(r.personPartyId??r.partyId)===partyId&&r.status!=='cancelled'),`This ${lower(terms.person.singular)} is already registered or waitlisted.`);
  return command('/registrations',{partyId,ticketTypeId});
 }
 const entry=detail.registrations.find(r=>r.registrationId===registrationId);
 check(entry&&entry.version===registration.version,'Refresh this registration and try again.');
 const path='/registrations/'+registrationId+'/',expectedVersion=entry.version;
 if(action==='cancel'){
  check(['confirmed','waitlisted'].includes(entry.status),'This registration cannot be cancelled.');
  return command(path+'cancel',{expectedVersion,reason:clean(fields.reason,'the cancellation reason',500,3)});
 }
 check(action==='check-in'&&['confirmed','checked_in'].includes(entry.status),'Only confirmed attendees can check in.');
 return command(path+'check-in',{expectedVersion});
}

export function createEventsApi(client){
 return {
  async list(signal){
   const {events}=await client.request('/events',{signal});
   check(Array.isArray(events)&&new Set(events.map(e=>e.eventId)).size===events.length);
   events.forEach(summary);return events;
  },
  async detail(eventId,signal){
   check(id(eventId));
   return verifyDetail(await client.request('/events/'+eventId,{signal}),eventId);
  },
  // Codes for priced registrations that are not waitlisted.
  async paymentCodes(eventId,signal){
   check(id(eventId));
   const data=await client.request('/events/'+eventId+'/payment-status',{signal});
   check(data.eventId===eventId&&data.codes&&typeof data.codes==='object'&&Object.values(data.codes).every(code=>PAYMENT_STATUS_CODES.includes(code)));
   return data.codes;
  },
  async people(search,offset,signal){
   if(!search.trim())return {people:[],next:false};
   const query=new URLSearchParams({search:search.trim(),type:'person',limit:'8',offset:String(offset),excludeMerged:'true'});
   const {parties}=await client.request('/crm/parties?'+query,{signal});
   check(Array.isArray(parties));
   const people=parties.filter(p=>p.status==='active'&&p.partyType==='person'&&!p.importRetiredAt&&!p.person?.isDeceased&&text(p.displayName)&&id(p.partyId))
    .map(({partyId,displayName})=>({partyId,displayName}));
   return {people,next:parties.length===8};
  },
  async save({action,path,body,eventId,registrationId},signal){
   const result=await client.request(path,{method:'POST',body,signal});
   check(result.requestId===body.requestId&&id(result.eventId)&&(!eventId||eventId===result.eventId));
   check(typeof result.replayed==='boolean'&&typeof result.alreadyCheckedIn==='boolean'&&(action==='check-in'||!result.alreadyCheckedIn));
   check(['create','close','public-page','release-online'].includes(action)?result.registrationId===null:id(result.registrationId)&&(!registrationId||result.registrationId===registrationId));
   check(result.promotedRegistrationId===null||['cancel','register','release-online'].includes(action)&&id(result.promotedRegistrationId)&&result.promotedRegistrationId!==result.registrationId);
   return result;
  }
 };
}

// A request may be replayed after someone changes the roster. Read status from the refreshed record.
function identity(row){
 return row.displayName+' (record ID '+row.partyId+')';
}
function promotionMessage(result,detail){
 const id=result.promotedRegistrationId;
 if(!id)return '';
 const promoted=detail.registrations.find(r=>r.registrationId===id);
 check(promoted&&id!==result.registrationId&&promoted.status!=='waitlisted');
 if(promoted.status==='cancelled')check(detail.history.some(item=>item.registrationId===id&&item.action==='promoted'));
 return ' Promoted '+identity(promoted)+'. Current status · '+registrationLabels[promoted.status]+'. See event history for all promotions.';
}
export function saveMessage(command,result,detail){
 const {event,registrations}=detail;
 check(event.eventId===result.eventId);
 if(command.action==='create')return result.replayed?'Event already created.':'Event created.';
 if(command.action==='close'){check(event.status==='closed');return 'Event closed.';}
 if(command.action==='public-page'){
  // A replayed request may be older than the page's present state.
  check(detail.publicPage);
  return 'Public registration page turned '+(detail.publicPage.status==='open'?'on.':'off.');
 }
 if(command.action==='release-online')return command.dismiss?'Removed from the list.':'Place released.'+promotionMessage(result,detail);
 const row=registrations.find(r=>r.registrationId===result.registrationId);
 check(row);
 if(command.action==='add-online'){check(row.partyId===command.body.partyId);return identity(row)+' added to the event.';}
 if(command.action==='register'){
  check(row.partyId===command.body.partyId&&row.ticketTypeId===command.body.ticketTypeId);
  return identity(row)+' · '+registrationLabels[row.status]+'.'+promotionMessage(result,detail);
 }
 check(command.registrationId===row.registrationId);
 if(command.action==='check-in'){
  check(row.status==='checked_in');
  return result.alreadyCheckedIn?'Already checked in. '+identity(row):identity(row)+' checked in.';
 }
 check(row.status==='cancelled');
 return 'Registration cancelled for '+identity(row)+'.'+promotionMessage(result,detail);
}
