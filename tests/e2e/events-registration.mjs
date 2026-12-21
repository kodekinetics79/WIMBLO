import assert from 'node:assert/strict';
import {noOverflow,openPeople,responseFor} from './core-journey.mjs';
import {button,checkPanel,createParty,navigate,runWorkspace} from './core-workspace-browser.mjs';

const root='/api/events';
const eventName='Local garden workshop';
const region=(page,name)=>page.getByRole('region',{name,exact:true});
const dialog=(page,name)=>page.getByRole('dialog',{name,exact:true});
const row=(page,person)=>region(page,'Attendees').getByRole('listitem').filter({hasText:person.displayName});
const attendee=(detail,person)=>detail.registrations.find(item=>item.partyId===person.partyId);

async function read(response,status=200){
 assert.equal(response.status(),status,new URL(response.url()).pathname);
 return response.json();
}

async function write(page,modal,label,path,status=200){
 // The create response supplies the event ID, so start watching for the detail GET before submitting.
 const refresh=page.waitForResponse(response=>response.request().method()==='GET'&&/^\/api\/events\/[0-9a-f-]+$/.test(new URL(response.url()).pathname));
 const pending=responseFor(page,path,'POST');
 await button(modal,label).press('Enter');
 const response=await pending;
 const body=response.request().postDataJSON();
 const result=await read(response,status);
 assert.ok(body.requestId);
 assert.equal(result.requestId,body.requestId);
 const detail=await read(await refresh);
 assert.equal(detail.event.eventId,result.eventId);
 await modal.waitFor({state:'hidden'});
 await noOverflow(page);
 return {body,result,detail};
}

function counts(detail,confirmed,waiting,checkedIn){
 const {event,ticketTypes}=detail;
 assert.equal(ticketTypes.length,1);
 for(const summary of [event,ticketTypes[0]]){
  assert.equal(summary.capacity,1);
  assert.equal(summary.confirmedCount,confirmed);
  assert.equal(summary.waitlistedCount,waiting);
 }
 assert.equal(event.checkedInCount,checkedIn);
}

async function create(page,mobile){
 const list=responseFor(page,root,'GET');
 await navigate(page,mobile,'Events');
 assert.deepEqual((await read(await list)).events,[]);
 await page.getByText('No events yet',{exact:true}).waitFor();
 await button(page,'New event').press('Enter');
 const form=dialog(page,'New event');
 await form.getByLabel(/^Event name/).fill(eventName);
 await page.keyboard.press('Tab');
 const location=form.getByLabel(/^Location/);
 await location.and(page.locator(':focus')).waitFor();
 await location.fill('Local community room');
 await form.getByLabel(/^Starts \(UTC\)/).fill('2027-05-12T14:30');
 await form.getByLabel(/^Ends \(UTC\)/).fill('2027-05-12T16:00');
 await form.getByLabel(/^Event capacity/).fill('1');
 await form.getByLabel(/^Ticket name 1/).fill('Workshop seat');
 await form.getByLabel(/^Ticket capacity 1/).fill('1');
 await checkPanel(page,form);
 const {detail,result}=await write(page,form,'Create event',root,201);
 assert.equal(result.replayed,false);
 assert.equal(detail.event.name,eventName);
 assert.equal(detail.event.status,'open');
 assert.equal(detail.event.location,'Local community room');
 assert.equal(Date.parse(detail.event.startsAt),Date.parse('2027-05-12T14:30:00Z'));
 assert.equal(Date.parse(detail.event.endsAt),Date.parse('2027-05-12T16:00:00Z'));
 assert.equal(detail.ticketTypes[0].name,'Workshop seat');
 counts(detail,0,0,0);
 await region(page,'Event details').getByRole('heading',{name:eventName,exact:true}).waitFor();
 return detail;
}

async function register(page,path,person,ticketTypeId,loseReply=false){
 await button(page,'Register attendee').press('Enter');
 const form=dialog(page,'Register attendee');
 const search=form.getByRole('searchbox',{name:/^Find a person/});
 await search.fill(person.displayName.split(' ')[0]);
 const choice=form.getByRole('button',{name:new RegExp(person.displayName)}).filter({hasText:person.partyId});
 await choice.waitFor();
 await search.press('Tab');
 await choice.and(page.locator(':focus')).waitFor();
 await page.keyboard.press('Enter');
 const ticket=form.getByRole('combobox',{name:/^Ticket type/});
 await ticket.selectOption(ticketTypeId);
 const endpoint=path+'/registrations';
 let original;
 if(loseReply){
  // Commit at the real service but interrupt delivery to the browser.
  await page.route('**'+endpoint,async route=>{
   const response=await route.fetch();
   original={body:route.request().postDataJSON(),status:response.status(),result:await response.json()};
   await route.abort('failed');
  },{times:1});
  await button(form,'Register').press('Enter');
  await form.getByRole('alert').waitFor();
  assert.equal(original.status,201);
  assert.equal(original.result.replayed,false);
  await noOverflow(page);
 }
 const {body,result,detail}=await write(page,form,loseReply?'Retry save':'Register',endpoint,loseReply?200:201);
 assert.equal(body.partyId,person.partyId);
 assert.equal(body.ticketTypeId,ticketTypeId);
 if(loseReply){
  assert.deepEqual(body,original.body);
  assert.deepEqual(result,{...original.result,replayed:true});
 }
 const saved=attendee(detail,person);
 assert.equal(saved.registrationId,result.registrationId);
 assert.equal(saved.ticketTypeId,ticketTypeId);
 assert.equal(saved.status,loseReply?'waitlisted':'confirmed');
 assert.equal(detail.registrations.length,loseReply?2:1);
 await row(page,person).filter({hasText:loseReply?'Waitlisted':'Confirmed'}).waitFor();
 return detail;
}

async function reopen(page,path){
 const reading=responseFor(page,path,'GET');
 await button(page,'Open '+eventName).press('Enter');
 const detail=await read(await reading);
 await region(page,'Event details').getByRole('heading',{name:eventName,exact:true}).waitFor();
 await noOverflow(page);
 return detail;
}

async function verifyViewer(viewer,mobile,path,person,expected){
 await navigate(viewer,mobile,'Events Read-only');
 const visible=await reopen(viewer,path);
 assert.deepEqual(visible,expected);
 await row(viewer,person).filter({hasText:'Confirmed'}).waitFor();
 for(const label of ['Register attendee','Close event','Cancel registration','Check in'])assert.equal(await button(viewer,label).count(),0);
 const denial=await viewer.evaluate(async({path,event,registration})=>{
  const me=await (await fetch('/api/auth/me')).json();
  const headers={'Content-Type':'application/json','X-CSRF-Token':me.csrfToken};
  const post=async(suffix,fields)=>(await fetch(path+suffix,{method:'POST',headers,body:JSON.stringify({requestId:crypto.randomUUID(),...fields})})).status;
  const target='/registrations/'+registration.registrationId;
  return [
   me.membership.role,Boolean(me.csrfToken),
   await post('/registrations',{ticketTypeId:registration.ticketTypeId,partyId:registration.partyId}),
   await post(target+'/check-in',{expectedVersion:registration.version}),
   await post(target+'/cancel',{expectedVersion:registration.version,reason:'Local role check'}),
   await post('/close',{expectedVersion:event.version})
  ];
 },{path,event:visible.event,registration:attendee(visible,person)});
 assert.deepEqual(denial,['viewer',true,403,403,403,403]);
 await noOverflow(viewer);
}

async function exercise(page,viewer,account,mobile){
 await openPeople(page,mobile);
 const first=await createParty(page,'person','Riley Morgan');
 const next=await createParty(page,'person','Avery Brooks');
 const created=await create(page,mobile);
 const path=root+'/'+created.event.eventId;
 const {ticketTypeId}=created.ticketTypes[0];
 counts(await register(page,path,first,ticketTypeId),1,0,0);
 const full=await register(page,path,next,ticketTypeId,true);
 counts(full,1,1,0);
 const confirmed=attendee(full,first),waiting=attendee(full,next);
 await verifyViewer(viewer,mobile,path,first,full);

 await button(row(page,first),'Cancel registration').press('Enter');
 const cancellation=dialog(page,'Cancel registration');
 await cancellation.getByLabel(/^Cancellation reason/).fill('Attendee cannot attend');
 const cancelled=await write(page,cancellation,'Confirm cancellation',path+'/registrations/'+confirmed.registrationId+'/cancel');
 assert.equal(cancelled.body.expectedVersion,confirmed.version);
 assert.equal(cancelled.result.promotedRegistrationId,waiting.registrationId);
 assert.equal(attendee(cancelled.detail,first).status,'cancelled');
 assert.ok(attendee(cancelled.detail,first).cancelledAt);
 const promoted=attendee(cancelled.detail,next);
 assert.equal(promoted.registrationId,waiting.registrationId);
 assert.equal(promoted.status,'confirmed');
 assert.equal(promoted.version,waiting.version+1);
 counts(cancelled.detail,1,0,0);
 await row(page,first).filter({hasText:'Cancelled'}).waitFor();
 await row(page,next).filter({hasText:'Confirmed'}).waitFor();
 await page.getByRole('status').filter({hasText:'Promoted '+next.displayName}).waitFor();

 const scan=async label=>{
  await button(row(page,next),label).press('Enter');
  return write(page,dialog(page,'Check in'),'Confirm check-in',path+'/registrations/'+promoted.registrationId+'/check-in');
 };
 const checked=await scan('Check in');
 assert.equal(checked.body.expectedVersion,promoted.version);
 assert.equal(checked.result.alreadyCheckedIn,false);
 const admitted=attendee(checked.detail,next);
 assert.equal(admitted.status,'checked_in');
 assert.ok(admitted.checkedInAt);
 counts(checked.detail,1,0,1);
 await row(page,next).filter({hasText:'Checked in'}).waitFor();
 assert.equal(await button(row(page,next),'Cancel registration').count(),0);
 const duplicate=await scan('Check in again');
 assert.notEqual(duplicate.body.requestId,checked.body.requestId);
 assert.equal(duplicate.result.alreadyCheckedIn,true);
 assert.equal(duplicate.result.replayed,false);
 assert.deepEqual(duplicate.detail,checked.detail);
 await page.getByRole('status').filter({hasText:'Already checked in.'}).waitFor();
 await checkPanel(page,region(page,'Attendees'),{alignStart:true});

 await page.reload();
 const persisted=await reopen(page,path);
 assert.deepEqual(persisted,checked.detail);
 await row(page,next).filter({hasText:'Checked in'}).waitFor();
 await button(page,'Close event').press('Enter');
 const closed=await write(page,dialog(page,'Close event'),'Confirm closure',path+'/close');
 assert.equal(closed.detail.event.status,'closed');
 counts(closed.detail,1,0,1);
 assert.deepEqual(closed.detail.history.map(item=>item.action).sort(),['cancelled','checked_in','closed','created','promoted','registered','waitlisted']);
 await region(page,'Event details').getByText('Closed',{exact:true}).first().waitFor();
 for(const label of ['Register attendee','Close event','Check in again'])assert.equal(await button(page,label).count(),0);
 await noOverflow(page);
 return {empty:true,eventCreated:true,confirmed:true,waitlisted:true,exactRetry:true,cancelled:true,promoted:true,
  checkedIn:true,duplicateScan:true,reloaded:true,viewerDenied:true,closed:true,keyboard:true,noOverflow:true};
}

export function runEventsRegistration(options){
 return runWorkspace(options,exercise,{includeEvents:true});
}
