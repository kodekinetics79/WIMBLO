#!/usr/bin/env node
// Fills a demo workspace with made-up records, generated afresh on each run and saved through the same API the screens
// use, so every rule and audit entry applies. Nothing here is part of the app.
//
//   node scripts/demo-data.mjs https://your-wimblo-address
//
// It asks for your sign-in and does not store it. It refuses a workspace holding any person or organization it did not
// make (it knows its own by their @example.org address, a domain reserved for examples). A section that already has
// records is left alone, so after turning another module on you can run it again.
// A second staff member's sign-in is optional: without it volunteer hours stay waiting for approval. Donations can
// only be voided afterwards, never deleted.
import {randomUUID} from 'node:crypto';
import {createInterface} from 'node:readline';
import {Writable} from 'node:stream';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const words=text=>text.split(' ');
const FIRST=words('Ava Ben Carmen Deshawn Elena Farid Grace Hiro Imani Jonah Keisha Liam Mei Nadia Omar Priya Quentin Rosa Samuel Tanya Uri Valeria Wes Ximena Yusuf Zoe');
const LAST=words('Alvarez Bennett Chen Diallo Ellis Foster Gupta Haddad Iverson Jackson Kim Lopez Mbeki Nguyen Okafor Patel Quinn Reyes Silva Thompson Usman Vance Walsh Young');
const PLACE=words('Riverside Northgate Maple Harbor Cedar Lakeview Summit Prairie Orchard Fairfield');
const KIND=['Community Foundation','Credit Union','Family Fund','Library Friends','Neighborhood Alliance','Food Co-op','Arts Trust','Health Partners'];
const VENUE=['Community Hall','Public Library','Recreation Center','City Park Pavilion'];
const DAY=86_400_000;

// Nobody approves volunteer hours they entered themselves, so approved hours need a second person's client as recorder.
export async function loadDemoData({api,recorder=api,random=Math.random,now=new Date(),people=40,log=()=>{}}){
 const int=(low,high)=>low+Math.floor(random()*(high-low+1));
 const pick=list=>list[int(0,list.length-1)];
 const some=(list,count)=>[...list].map(item=>[random(),item]).sort((a,b)=>a[0]-b[0]).slice(0,count).map(entry=>entry[1]);
 const date=offset=>new Date(now.getTime()+offset*DAY).toISOString().slice(0,10);
 const instant=(offset,hour)=>`${date(offset)}T${String(hour).padStart(2,'0')}:00:00.000Z`;
 const id=()=>({requestId:randomUUID()});
 const rows=body=>Object.values(body).find(Array.isArray)??[];
 const reason='Sample record for a demonstration';

 const modules=rows(await api('/api/modules'));
 const on=code=>modules.some(module=>(module.code??module.moduleKey)===code&&module.state==='enabled');
 const has=async path=>rows(await api(path)).length>0;

 // People and organizations: our own from an earlier run, or new ones in an empty workspace.
 const existing=(await api('/api/crm/parties?limit=100')).parties;
 for(const party of existing){
  const {contacts}=await api(`/api/crm/parties/${party.partyId}/contacts`);
  if(!contacts.some(contact=>contact.normalizedValue?.endsWith('@example.org')))
   throw new Error(`This workspace holds "${party.displayName}", which the loader did not make. Nothing was added.`);
 }
 const persons=existing.filter(party=>(party.kind??party.partyType??party.type)==='person');
 const organizations=existing.filter(party=>!persons.includes(party));
 const contacts=async(party,local)=>{
  const add=(type,value)=>api(`/api/crm/parties/${party.partyId}/contacts`,{type,value,isPrimary:true});
  await add('email',`${local}@example.org`);
  // 555-0100 to 555-0199 are reserved for made-up telephone numbers.
  await add('phone',`+1 ${int(201,989)} 555 01${String(int(0,99)).padStart(2,'0')}`);
 };
 if(!existing.length){
  const used=new Set();
  while(persons.length<people){
   const firstName=pick(FIRST),lastName=pick(LAST),name=`${firstName} ${lastName}`;
   if(used.has(name))continue;
   used.add(name);
   const {party}=await api('/api/crm/people',{displayName:name,firstName,lastName,status:'active'});
   await contacts(party,`${firstName}.${lastName}`.toLowerCase());
   persons.push(party);
  }
  for(const [index,kind] of some(KIND,Math.ceil(people/5)).entries()){
   const name=`${PLACE[index%PLACE.length]} ${kind}`;
   const {party}=await api('/api/crm/organizations',{displayName:name,legalName:name,status:'active'});
   await contacts(party,`office.${index+1}`);
   organizations.push(party);
  }
  log(`Added ${persons.length} people and ${organizations.length} organizations.`);
  const {members}=await api('/api/crm/members');
  const me=(await api('/api/auth/me')).identity.identityId;
  const owner=members.find(member=>member.identityId===me)??members[0];
  for(const [index,party] of some(persons,12).entries()){
   const {task}=await api(`/api/crm/subjects/${party.partyId}/tasks`,{title:`${pick(['Call','Email','Meet','Thank'])} ${party.displayName}`,
    ownerIdentityId:owner.identityId,dueAt:instant(index<4?-int(1,10):int(0,14),int(14,21))});
   if(index%4===3)await api(`/api/crm/tasks/${task.taskId}`,{expectedVersion:task.version,status:'completed'},{method:'PATCH'});
   await api(`/api/crm/subjects/${party.partyId}/activities`,{activityType:pick(['call','meeting','email']),
    summary:pick(['Talked about volunteering','Asked about membership','Shared the event calendar','Followed up on a visit'])});
  }
  log('Added follow-ups and recent contact.');
 }

 if(on('service')&&!await has('/api/service/cases')){
  const queues=[];
  for(const [name,description] of [['Food support','Pantry and meal requests'],['Housing help','Rent and shelter questions'],['General enquiries','Everything else']]){
   const saved=await api('/api/service/queues',{...id(),expectedVersion:0,name,description,active:true});
   queues.push(saved.queue??saved);
  }
  const me=(await api('/api/auth/me')).identity.identityId;
  for(const [index,party] of some(persons,16).entries()){
   const queue=pick(queues);
   const saved=await api('/api/service/cases',{...id(),partyId:party.partyId,partyVersion:party.version,queueId:queue.queueId,
    queueVersion:queue.version,subject:pick(['Needs a food box','Asking about rent help','Transport to appointments','Winter coat request','Question about programs']),reason});
   let current=saved.case??saved;
   const step=async(action,extra={})=>{
    const next=await api(`/api/service/cases/${current.caseId}/${action}`,{...id(),expectedVersion:current.version,reason,...extra});
    current=next.case??next;
   };
   if(index<10)await step('deadline',{dueAt:instant(index<4?-int(1,8):int(1,20),17)});
   if(index%3===0)await step('assign',{ownerIdentityId:me});
   if(index%5===2)await step('wait');
   if(index>=12)await step('close');
  }
  log('Added service queues and cases.');
 }

 if(on('membership')&&!await has('/api/membership/enrollments')){
  const plans=[];
  for(const [name,description] of [['Individual','One person'],['Household','Everyone at one address']]){
   const saved=await api('/api/membership/plans',{...id(),expectedVersion:0,name,description,active:true,graceDays:30});
   plans.push(saved.plan??saved);
  }
  for(const [index,party] of some(persons,Math.ceil(persons.length*0.6)).entries()){
   // Mostly current, with a few in grace, lapsed, not started yet and cancelled.
   const kind=['grace','grace','lapsed','lapsed','lapsed','scheduled','cancelled'][index]??'active';
   const ends={grace:-int(2,25),lapsed:-int(60,200),scheduled:int(380,400)}[kind]??int(20,340);
   const plan=pick(plans);
   const saved=await api('/api/membership/enrollments',{...id(),partyId:party.partyId,partyVersion:party.version,planId:plan.planId,
    planVersion:plan.version,startsOn:date(kind==='scheduled'?int(10,30):ends-364),endsOn:date(ends),reason});
   if(kind==='cancelled')await api(`/api/membership/enrollments/${saved.enrollmentId}/cancel`,{...id(),expectedVersion:1,reason});
  }
  log('Added membership plans and members.');
 }

 if(on('events')&&!await has('/api/events')){
  for(const [index,name] of ['Spring Open House','Volunteer Appreciation Supper','Back to School Drive','Autumn Food Festival','Winter Giving Night'].entries()){
   const offset=[-120,-60,-21,18,45][index];
   const saved=await api('/api/events',{...id(),name,location:pick(VENUE),startsAt:instant(offset,17),endsAt:instant(offset,20),
    capacity:80,ticketTypes:[{name:'General',capacity:80}]});
   const {eventId}=saved;
   const {ticketTypes}=await api(`/api/events/${eventId}`);
   for(const party of some(persons,int(10,28))){
    const {registrationId}=await api(`/api/events/${eventId}/registrations`,{...id(),partyId:party.partyId,ticketTypeId:ticketTypes[0].ticketTypeId});
    // A new registration is at version 1.
    if(offset<0&&random()<0.8)await api(`/api/events/${eventId}/registrations/${registrationId}/check-in`,{...id(),expectedVersion:1});
   }
  }
  log('Added past and upcoming events with registrations.');
 }

 if(on('volunteer')&&!await has('/api/volunteer/opportunities')){
  for(const [program,[name,description]] of [['Food pantry','Sort and pack donations'],['Reading buddies','Read with children after school']].entries()){
   const saved=await api('/api/volunteer/opportunities',{...id(),name,description,location:pick(VENUE)});
   const base=`/api/volunteer/opportunities/${(saved.opportunity??saved).opportunityId}`;
   // One shift a month for eight months back, then two still to come.
   // Days apart per program: nobody can be signed up to two shifts at the same time.
   for(const [index,offset] of [-230,-200,-170,-140,-110,-80,-50,-20,9,23].map(day=>day+program*3).entries()){
    const times={startsAt:instant(offset,15),endsAt:instant(offset,15+int(2,4))};
    const made=await api(`${base}/shifts`,{...id(),name:`${name} shift ${index+1}`,capacity:8,...times});
    const {shiftId}=made.shift??made;
    for(const [place,party] of some(persons,int(3,6)).entries()){
     const signed=await api(`${base}/shifts/${shiftId}/signups`,{...id(),partyId:party.partyId});
     const signup=signed.signup??signed;
     if(offset>0)continue;
     const record=`${base}/hours/${signup.signupId}`,command={shiftId,signupVersion:signup.version??1};
     await recorder(`${record}/submit`,{...id(),...command,expectedVersion:0,...times});
     if(recorder!==api&&(offset<-30||place%2===0))await api(`${record}/approve`,{...id(),...command,expectedVersion:1});
    }
   }
  }
  log('Added volunteer opportunities, shifts and hours.');
  if(recorder===api)log('The hours are waiting for approval: a second staff member has to enter them before you can approve them.');
 }

 const currency=(await api('/api/crm/settings')).settings.defaultCurrency;

 // Currency and fiscal year are the workspace's own choice, so this never saves them.
 if(on('fundraising')&&!(await api('/api/fundraising/settings')).settings.configured)
  log('Skipped donations: open fundraising in the app, save its one-time setup, then run this again.');
 else if(on('fundraising')&&!await has('/api/fundraising/gifts')){
  const designations=[];
  for(const name of ['General operations','Food programs','Youth programs']){
   designations.push((await api('/api/fundraising/designations',{name,status:'active'})).designation);
  }
  const campaigns=[];
  for(const [name,campaignType,goalCents] of [['Annual Fund','annual',5_000_000],['New Kitchen','capital',8_000_000]]){
   campaigns.push((await api('/api/fundraising/campaigns',{name,campaignType,goalCents,currency,startDate:date(-300),status:'active'})).campaign);
  }
  const donors=[...some(persons,24),...organizations];
  for(let count=0;count<90;count+=1){
   const amountCents=int(2,100)*500*(count%15===0?10:1);
   await api('/api/fundraising/gifts',{partyId:pick(donors).partyId,giftDate:date(-int(0,360)),amountCents,currency,giftType:'cash',
    paymentMethod:pick(['check','cash','credit_card','ach']),campaignId:random()<0.6?pick(campaigns).campaignId:null,
    allocations:[{designationId:pick(designations).designationId,amountCents}]},{headers:{'Idempotency-Key':randomUUID()}});
  }
  for(const party of some(donors,4)){
   await api('/api/fundraising/pledges',{partyId:party.partyId,name:'Three-year pledge',amountCents:int(12,60)*10_000,currency,
    startDate:date(-int(30,200)),installments:12,frequency:'monthly',designationId:designations[0].designationId,status:'active'});
  }
  log('Added funds, campaigns, donations and pledges.');
 }

 if(on('grants')&&!await has('/api/grants')){
  const paths=[[],['preparing'],['preparing','submitted'],['preparing','submitted','awarded'],['preparing','submitted','declined']];
  for(const [index,path] of paths.entries()){
   const funder=organizations[index%organizations.length],requestedCents=int(5,80)*100_000;
   let {grant}=await api('/api/grants',{funderPartyId:funder.partyId,name:['Youth Literacy','Pantry Expansion','Volunteer Training','Winter Shelter','Arts Access'][index],
    currency,requestedCents,applicationDeadline:date(index<2?int(14,90):-int(30,150)),stage:'prospect'});
   for(const toStage of path){
    const extra=toStage==='submitted'?{submittedOn:date(-int(100,140))}:
     toStage==='awarded'?{decisionDate:date(-int(20,90)),awardedCents:requestedCents,awardPeriodStart:date(-30),awardPeriodEnd:date(335)}:
     toStage==='declined'?{decisionDate:date(-int(20,90)),reason}:{};
    ({grant}=await api(`/api/grants/${grant.grantId}/stage`,{expectedVersion:grant.version,toStage,...extra}));
   }
  }
  log('Added grants at different stages.');
 }
}

// A hidden question keeps the password off the screen and out of the terminal's history.
function ask(question,{hidden=false}={}){
 let muted=false;
 const output=new Writable({write(chunk,encoding,done){if(!muted)process.stdout.write(chunk,encoding);done();}});
 const lines=createInterface({input:process.stdin,output,terminal:true});
 return new Promise(answer=>{
  lines.question(question,value=>{lines.close();if(hidden)process.stdout.write('\n');answer(value.trim());});
  muted=hidden;
 });
}

export function createClient(origin,send=fetch){
 let cookie='',csrf='';
 return async function api(path,body,{method=body===undefined?'GET':'POST',headers={}}={}){
  const response=await send(origin+path,{method,redirect:'error',body:body===undefined?undefined:JSON.stringify(body),
   // The server takes a save only from its own address.
   headers:{Origin:origin,...(body===undefined?{}:{'Content-Type':'application/json'}),...(cookie?{Cookie:cookie}:{}),...(csrf?{'X-CSRF-Token':csrf}:{}),...headers}});
  const set=response.headers.get('set-cookie');
  if(set)cookie=set.split(';')[0];
  const data=await response.json().catch(()=>({}));
  if(!response.ok)throw new Error(`${method} ${path} was refused (${response.status}): ${data.error??'no reason given'}`);
  if(data.csrfToken)csrf=data.csrfToken;
  return data;
 };
}

async function signIn(origin,who){
 const api=createClient(origin);
 const email=await ask(`${who} email${who==='Your'?'':' (press Enter to skip)'}: `);
 if(!email)return null;
 const signedIn=await api('/api/auth/login',{email,password:await ask('Password: ',{hidden:true})});
 if(signedIn.mfaRequired)await api('/api/auth/mfa/verify',{challengeToken:signedIn.challengeToken,code:await ask('Six-digit code: ')});
 if(signedIn.mfaEnrollmentRequired)throw new Error('Finish setting up two-step verification in the browser, then run this again.');
 return api;
}

async function main(address){
 const url=new URL(address);
 if(url.protocol!=='https:')throw new Error('Use the https:// address of your workspace.');
 const api=await signIn(url.origin,'Your');
 if(!api)throw new Error('An email is needed.');
 let recorder=null;
 try{
  const {membership}=await api('/api/auth/me');
  const name=membership.tenantName??membership.tenant?.name??url.host;
  console.log('Volunteer hours can only be approved if a second staff member enters them.');
  recorder=await signIn(url.origin,"Second person's");
  if(recorder&&(await recorder('/api/auth/me')).membership.tenantId!==membership.tenantId)
   throw new Error('The second person belongs to another workspace. Nothing was added.');
  if(await ask(`Type LOAD to add made-up records to ${name}: `)!=='LOAD')return console.log('Nothing was added.');
  await loadDemoData({api,recorder:recorder??api,log:line=>console.log(line)});
  console.log('Done.');
 }finally{for(const client of [api,recorder])await client?.('/api/auth/logout',{}).catch(()=>{});}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 const address=process.argv[2];
 if(!address){console.error('Usage: node scripts/demo-data.mjs https://your-wimblo-address');process.exit(2);}
 main(address).catch(error=>{console.error(error.message);process.exitCode=1;});
}
