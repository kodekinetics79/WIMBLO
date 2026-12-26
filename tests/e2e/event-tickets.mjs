// Paid event tickets: price an event, book two guests, take one payment, credit the other, check in the unpaid guest,
// cancel the paid booking, and read it all as staff. Desktop window and 320 px, with a free event for contrast.
// A gift recorded in Fundraising is linked to the paid event by keyboard, read by staff, and unlinked.
import assert from 'node:assert/strict';
import {noOverflow,openPeople,responseFor} from './core-journey.mjs';
import {button,checkPanel,createParty,navigate,runWorkspace} from './core-workspace-browser.mjs';

const events='/api/events',payments='/api/payments/offline',fundraising='/api/fundraising';
const paidEvent='Harvest supper',freeEvent='Open garden morning';
const region=(page,name)=>page.getByRole('region',{name,exact:true});
const dialog=(page,name)=>page.getByRole('dialog',{name,exact:true});
const enter=(scope,label)=>button(scope,label).and(scope.locator('button:enabled')).press('Enter');
const show=(scope,text)=>scope.getByText(text,{exact:true}).first().waitFor();
const row=(page,person)=>region(page,'Attendees').getByRole('listitem').filter({hasText:person.displayName});
const charges=page=>region(page,'Payments and credits');
const chargesButton=person=>'Payments and credits for '+person.displayName;
const gifts=page=>region(page,'Gifts for this event');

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

async function recordGift(page,mobile,donor){
 await navigate(page,mobile,'Fundraising');
 const setup=page.getByRole('form',{name:'Fundraising setup'});
 await setup.getByLabel(/Organization currency/).fill('USD');
 const configuring=responseFor(page,fundraising+'/settings','PUT');
 await enter(setup,'Save setup');
 assert.equal((await configuring).status(),200);
 await page.getByRole('tab',{name:'Designations',exact:true}).press('Enter');
 await enter(page,'Add designation');
 await dialog(page,'Add designation').getByLabel(/Designation name/).fill('Education fund');
 await saved(page,fundraising+'/designations',dialog(page,'Add designation'),'Add designation',201);
 await button(page,'Edit designation Education fund').waitFor();
 await page.getByRole('tab',{name:'Gifts',exact:true}).press('Enter');
 await enter(page,'Record gift');
 const form=page.getByRole('form',{name:'Record gift',exact:true});
 await form.getByLabel(/^Donor/).fill(donor.displayName.split(' ')[0]);
 await form.getByRole('list',{name:'Matching donors'}).getByRole('button',{name:new RegExp(donor.displayName)}).press('Enter');
 await form.getByLabel(/Gift date/).fill('2026-03-01');
 await form.getByLabel(/Gift amount/).fill('300.75');
 await form.getByLabel(/Designation 1/).selectOption({label:'Education fund'});
 await enter(form,'Fill remainder 1');
 const recording=responseFor(page,fundraising+'/gifts','POST');
 await enter(form,'Record gift');
 const response=await recording;
 assert.equal(response.status(),201);
 const {gift}=await response.json();
 assert.equal(gift.amountCents,30075);
 await enter(page,'Done');
 return gift;
}

// Reach a control with Tab alone, from wherever focus is.
async function tabTo(page,target){
 for(let presses=0;presses<12;presses++){
  await page.keyboard.press('Tab');
  if(await target.and(page.locator(':focus')).count())return;
 }
 assert.fail('Tab did not reach '+target);
}
const focused=(page,target)=>target.and(page.locator(':focus')).waitFor();
const announced=(page,text)=>focused(page,gifts(page).getByRole('status').filter({hasText:text}));

// Ticket charges, sponsorship and gifts each keep their own figure; nothing adds them together.
async function showsGifts(page,linked){
 const section=gifts(page);
 await show(section,linked?'USD 300.75':'No gifts linked to this event.');
 await show(section,'USD 40.00');
 await show(section,'No sponsorship received.');
 assert.equal(await section.getByRole('listitem').count(),linked?1:0);
 assert.equal(await section.locator('dl').count(),linked?1:0);
 if(linked){
  const fact=label=>section.locator('dl > div').filter({has:page.getByText(label,{exact:true})}).locator('dd').innerText();
  assert.equal(await fact('Cash gifts'),'USD 300.75');
  assert.equal(await fact('In-kind value, not cash'),'USD 0.00');
  assert.equal(await fact('Gifts counted'),'1');
 }
 assert.doesNotMatch(await section.innerText(),/340\.75/);
}

async function linkGift(page,path,donor,gift){
 const section=gifts(page),link=button(section,'Link gift');
 await showsGifts(page,false);
 await checkPanel(page,section,{alignStart:true});
 await button(section,'Refresh gifts').focus();
 await tabTo(page,link);
 await page.keyboard.press('Enter');
 const form=dialog(page,'Link gift'),search=form.getByRole('searchbox',{name:/^Find a person or organization/});
 await focused(page,search);
 await page.keyboard.press('Escape');
 await form.waitFor({state:'hidden'});
 await focused(page,link);
 await page.keyboard.press('Enter');
 await focused(page,search);
 await page.keyboard.type(donor.displayName.split(' ')[0]);
 await page.keyboard.press('Enter');
 const match=form.getByRole('list',{name:'Matching records'}).getByRole('button').filter({has:page.getByText(donor.displayName,{exact:true})});
 await match.waitFor();
 await tabTo(page,match);
 await page.keyboard.press('Enter');
 const choice=form.getByRole('radio');
 await choice.waitFor();
 await tabTo(page,choice);
 await page.keyboard.press('Space');
 assert.equal(await choice.isChecked(),true);
 await checkDialog(page,form);
 await tabTo(page,button(form,'Confirm link'));
 const posting=responseFor(page,path+'/gifts','POST');
 await page.keyboard.press('Enter');
 const response=await posting;
 assert.equal(response.status(),200);
 assert.equal(response.request().postDataJSON().giftId,gift.giftId);
 await form.waitFor({state:'hidden'});
 await announced(page,'Gift linked.');
 await section.getByRole('listitem').filter({hasText:gift.giftId}).filter({hasText:donor.displayName}).filter({hasText:'USD 300.75'}).waitFor();
 await showsGifts(page,true);
 await checkPanel(page,section,{alignStart:true});
}

async function unlinkGift(page,path,gift){
 const section=gifts(page);
 // The staff pages ran in between, so put focus back on the section before using Tab.
 await button(section,'Refresh gifts').focus();
 await tabTo(page,button(section,'Unlink gift'));
 await page.keyboard.press('Enter');
 const form=dialog(page,'Unlink gift');
 await focused(page,form.getByLabel(/^Reason/));
 await page.keyboard.type('Linked to the wrong event');
 await checkDialog(page,form);
 await tabTo(page,button(form,'Confirm unlink'));
 const posting=responseFor(page,path+'/gifts/'+gift.giftId+'/unlink','POST');
 await page.keyboard.press('Enter');
 assert.equal((await posting).status(),200);
 await form.waitFor({state:'hidden'});
 await announced(page,'Gift unlinked.');
 await showsGifts(page,false);
 await checkPanel(page,section,{alignStart:true});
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

async function readGiftsAsStaff(staff,gift){
 // Reopen the event so the read follows the link.
 await enter(staff,'Back to events');
 await enter(staff,'Open '+paidEvent);
 await gifts(staff).getByRole('listitem').filter({hasText:gift.giftId}).waitFor();
 await showsGifts(staff,true);
 assert.equal(await button(gifts(staff),'Link gift').count(),0);
 assert.equal(await button(gifts(staff),'Unlink gift').count(),0);
 await button(gifts(staff),'Refresh gifts').waitFor();
 await checkPanel(staff,gifts(staff),{alignStart:true});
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
 const donor=await createParty(page,'person','Casey Rivers');
 const gift=await recordGift(page,mobile,donor);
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
 await linkGift(page,path,donor,gift);
 await readGiftsAsStaff(staff,gift);
 await unlinkGift(page,path,gift);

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
  freeEvent:true,giftLinked:true,giftStaffReadOnly:true,giftUnlinked:true,accessibility:true,keyboard:true,noOverflow:true};
}

export async function runEventTickets(options){
 const journeys=[];
 let schemaVersion;
 // Three signed-in roles per viewport need independent local sign-in budgets.
 for(const viewport of ['desktop','mobile']){
  const result=await runWorkspace(options,exercise,{includeEvents:true,includePayments:true,includeFundraising:true,includeStaff:true,includeStaffPage:true,
   failOnConsoleError:true,viewports:[viewport]});
  assert.equal(result.cleanup,true);
  journeys.push(...result.journeys);
  schemaVersion=result.schemaVersion;
 }
 return {journeys,cleanup:true,schemaVersion};
}
