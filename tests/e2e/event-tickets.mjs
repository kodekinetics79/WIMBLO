// Paid event tickets: price an event, book two guests, take one payment, credit the other, check in the unpaid guest,
// cancel the paid booking, and read it all as staff. Desktop window and 320 px, with a free event for contrast.
import assert from 'node:assert/strict';
import {noOverflow,openPeople,responseFor} from './core-journey.mjs';
import {button,checkPanel,createParty,navigate,runWorkspace} from './core-workspace-browser.mjs';

const events='/api/events',payments='/api/payments/offline';
const paidEvent='Harvest supper',freeEvent='Open garden morning';
const region=(page,name)=>page.getByRole('region',{name,exact:true});
const dialog=(page,name)=>page.getByRole('dialog',{name,exact:true});
const enter=(scope,label)=>button(scope,label).and(scope.locator('button:enabled')).press('Enter');
const show=(scope,text)=>scope.getByText(text,{exact:true}).first().waitFor();
const row=(page,person)=>region(page,'Attendees').getByRole('listitem').filter({hasText:person.displayName});
const charges=page=>region(page,'Payments and credits');
const chargesButton=person=>'Payments and credits for '+person.displayName;

async function saved(page,path,modal,label,status=200){
 const posting=responseFor(page,path,'POST');
 await enter(modal,label);
 const response=await posting;
 assert.equal(response.status(),status,path);
 await modal.waitFor({state:'hidden'});
 return {result:await response.json(),body:response.request().postDataJSON()};
}

// A tall window for the axe pass, at the same width: a form longer than a 320 px phone is otherwise half scrolled away.
async function checkDialog(page,form){
 const size=page.viewportSize();
 await page.setViewportSize({width:size.width,height:2000});
 await checkPanel(page,form);
 await page.setViewportSize(size);
}

async function createEvent(page,name,price){
 await enter(page,'New event');
 const form=dialog(page,'New event');
 await form.getByLabel(/^Event name/).fill(name);
 await form.getByLabel(/^Location/).fill('Community hall');
 await form.getByLabel(/^Starts \(UTC\)/).fill('2027-05-12T14:30');
 await form.getByLabel(/^Ends \(UTC\)/).fill('2027-05-12T16:00');
 await form.getByLabel(/^Event capacity/).fill('5');
 await form.getByLabel(/^Ticket name 1/).fill('Seat');
 await form.getByLabel(/^Ticket capacity 1/).fill('5');
 if(price){
  await form.getByLabel('Price (leave empty if free), ticket 1',{exact:true}).fill(price);
  await form.getByRole('combobox',{name:/^Ticket currency/}).selectOption('USD');
 }
 await checkDialog(page,form);
 const {result,body}=await saved(page,events,form,'Create event',201);
 await region(page,'Event details').getByRole('heading',{name,exact:true}).waitFor();
 return {path:events+'/'+result.eventId,body};
}

async function register(page,path,person){
 await enter(page,'Register attendee');
 const form=dialog(page,'Register attendee');
 await form.getByRole('searchbox',{name:/^Find a person/}).fill(person.displayName.split(' ')[0]);
 await form.getByRole('button',{name:new RegExp(person.displayName)}).filter({hasText:person.partyId}).press('Enter');
 await saved(page,path+'/registrations',form,'Register',201);
 await row(page,person).filter({hasText:'Confirmed'}).waitFor();
}

// The amount and the status are separate elements of the row.
async function shows(page,person,amount,status){
 await show(row(page,person),status);
 if(amount)await show(row(page,person),'Ticket '+amount);
 else assert.equal(await row(page,person).getByText(/^Ticket USD/).count(),0);
}

async function openCharges(page,person){
 await enter(row(page,person),chargesButton(person));
 await show(charges(page),'Price after credits');
}

async function backToAttendees(page,person){
 await enter(charges(page),'Back to attendees');
 await button(page,chargesButton(person)).and(page.locator(':focus')).waitFor();
}

async function takeMoney(page,paid,credited){
 await openCharges(page,paid);
 await show(charges(page),'Paid USD 0.00 of USD 25.00');
 await checkPanel(page,charges(page),{alignStart:true});
 await enter(charges(page),'Record payment');
 let form=dialog(page,'Record payment');
 assert.equal(await form.getByLabel(/^Amount/).inputValue(),'25.00');
 await form.getByRole('combobox',{name:'Method',exact:true}).selectOption('cash');
 await checkDialog(page,form);
 const payment=await saved(page,payments,form,'Record payment');
 assert.equal(payment.body.amountMinor,2500);
 await show(charges(page),'Paid USD 25.00 of USD 25.00');
 assert.equal(await button(charges(page),'Record payment').count(),0);
 await checkPanel(page,charges(page),{alignStart:true});
 await backToAttendees(page,paid);
 await shows(page,paid,'USD 25.00','Paid');

 await openCharges(page,credited);
 await enter(charges(page),'Give a credit');
 form=dialog(page,'Give a credit');
 await form.getByLabel(/^Amount to credit/).fill('10.00');
 await form.getByLabel(/^Reason/).fill('Volunteer discount');
 await checkDialog(page,form);
 const posting=page.waitForResponse(response=>response.request().method()==='POST'&&/\/registrations\/[0-9a-f-]+\/credits$/.test(new URL(response.url()).pathname));
 await enter(form,'Give credit');
 const response=await posting;
 assert.equal(response.status(),200);
 assert.equal(response.request().postDataJSON().amountMinor,1000);
 await show(charges(page),'Credit recorded.');
 await show(charges(page),'Paid USD 0.00 of USD 15.00');
 await checkPanel(page,charges(page),{alignStart:true});
 await backToAttendees(page,credited);
 await shows(page,credited,'USD 15.00','Not paid');
}

async function readAsStaff(staff,mobile,paid,unpaid){
 await navigate(staff,mobile,'Events');
 await enter(staff,'Open '+paidEvent);
 await shows(staff,unpaid,'USD 15.00','Not paid');
 await shows(staff,paid,'USD 25.00','Paid');
 // Staff work the door but see no money controls anywhere on the event.
 await button(row(staff,unpaid),'Check in').waitFor();
 for(const label of [chargesButton(paid),chargesButton(unpaid),'Record payment','Give a credit','Reverse','Record money returned','Correct','Void'])
  assert.equal(await button(staff,label).count(),0,label);
 await checkPanel(staff,region(staff,'Event details'),{alignStart:true});
}

async function freeEventShowsNoMoney(page,person){
 await enter(page,'Back to events');
 const {path,body}=await createEvent(page,freeEvent);
 assert.ok(!body.ticketTypes[0].priceMinor);
 await register(page,path,person);
 await show(region(page,'Event details'),'Free');
 assert.doesNotMatch(await region(page,'Event details').innerText(),/USD|Not paid|Ticket \d/);
 assert.equal(await region(page,'Attendees').getByRole('combobox',{name:/^Payment/}).count(),0);
 assert.equal(await button(page,chargesButton(person)).count(),0);
 await checkPanel(page,region(page,'Event details'),{alignStart:true});
 await enter(row(page,person),'Check in');
 const form=dialog(page,'Check in');
 await show(form,'After check-in, this registration cannot be cancelled.');
 assert.doesNotMatch(await form.innerText(),/not fully paid|Payment status/);
 await enter(form,'Go back');
}

async function exercise(page,viewer,account,mobile,recipient,inbox,worker,helper,staff){
 await openPeople(page,mobile);
 const paid=await createParty(page,'person','Riley Morgan');
 const unpaid=await createParty(page,'person','Avery Brooks');
 await navigate(page,mobile,'Events');
 const {path,body}=await createEvent(page,paidEvent,'25.00');
 assert.equal(body.ticketTypes[0].priceMinor,2500);
 await show(region(page,'Event details'),'USD 25.00');
 await register(page,path,paid);
 await register(page,path,unpaid);
 await shows(page,paid,'USD 25.00','Not paid');
 await shows(page,unpaid,'USD 25.00','Not paid');
 await takeMoney(page,paid,unpaid);
 await checkPanel(page,region(page,'Attendees'),{alignStart:true});
 await readAsStaff(staff,mobile,paid,unpaid);

 await enter(row(page,unpaid),'Check in');
 let form=dialog(page,'Check in');
 await show(form,'This ticket is not fully paid. You can still check this person in.');
 await checkDialog(page,form);
 const scanning=page.waitForResponse(response=>response.request().method()==='POST'&&new URL(response.url()).pathname.endsWith('/check-in'));
 await enter(form,'Confirm check-in');
 assert.equal((await scanning).status(),200);
 await form.waitFor({state:'hidden'});
 await row(page,unpaid).filter({hasText:'Checked in'}).waitFor();
 await shows(page,unpaid,'USD 15.00','Not paid');

 await enter(row(page,paid),'Cancel registration');
 form=dialog(page,'Cancel registration');
 await show(form,'This frees the seat. It does not return money. If money was paid, record the return under Payments and credits.');
 await form.getByLabel(/^Cancellation reason/).fill('Guest cannot attend');
 await checkDialog(page,form);
 const cancelling=page.waitForResponse(response=>response.request().method()==='POST'&&new URL(response.url()).pathname.endsWith('/cancel'));
 await enter(form,'Confirm cancellation');
 assert.equal((await cancelling).status(),200);
 await form.waitFor({state:'hidden'});
 await row(page,paid).filter({hasText:'Cancelled'}).waitFor();
 await shows(page,paid,null,'Holding more than is owed');
 await checkPanel(page,region(page,'Attendees'),{alignStart:true});
 await openCharges(page,paid);
 await show(charges(page),'You are holding USD 25.00 more than is owed. Record money returned if you give it back.');
 await checkPanel(page,charges(page),{alignStart:true});
 await backToAttendees(page,paid);

 await freeEventShowsNoMoney(page,paid);
 await noOverflow(page);
 return {priced:true,booked:true,paid:true,credited:true,staffReadOnly:true,unpaidWarning:true,refundDue:true,
  freeEvent:true,accessibility:true,keyboard:true,noOverflow:true};
}

export async function runEventTickets(options){
 const journeys=[];
 let schemaVersion;
 // Three signed-in roles per viewport need independent local sign-in budgets.
 for(const viewport of ['desktop','mobile']){
  const result=await runWorkspace(options,exercise,{includeEvents:true,includePayments:true,includeStaff:true,includeStaffPage:true,
   failOnConsoleError:true,viewports:[viewport]});
  assert.equal(result.cleanup,true);
  journeys.push(...result.journeys);
  schemaVersion=result.schemaVersion;
 }
 return {journeys,cleanup:true,schemaVersion};
}
