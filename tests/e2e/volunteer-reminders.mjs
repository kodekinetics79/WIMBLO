import assert from 'node:assert/strict';
import {noOverflow,responseFor} from './core-journey.mjs';
import {button,checkPanel,createParty,navigate,runWorkspace} from './core-workspace-browser.mjs';
import {listResponse} from './volunteer-reads.mjs';

const root='/api/volunteer/opportunities',self='/api/volunteer-self/opportunities';
const name='Garden orientation',shiftName='Welcome crew',leadMinutes=3*24*60;
const dialog=(page,name)=>page.getByRole('dialog',{name,exact:true});
const region=(page,name)=>page.getByRole('region',{name,exact:true});
const shift=page=>page.getByRole('article',{name:shiftName,exact:true});
const enter=(scope,label)=>button(scope,label).press('Enter');

async function read(pending,status=200){
 const response=await pending;
 assert.equal(response.status(),status,new URL(response.url()).pathname);
 return response.json();
}

async function send(page,scope,label,path,method='GET',status=200){
 const pending=responseFor(page,path,method);
 await enter(scope,label);
 return read(pending,status);
}

async function rulesOf(pending){
 const {items,nextCursor}=await pending;
 assert.equal(nextCursor,null);
 return {rules:items.map(({shiftId,version,enabled,leadMinutes})=>({shiftId,version,enabled,leadMinutes}))};
}

async function schedule(page,account,mobile){
 await navigate(page,mobile,'People & organizations');
 const person=await createParty(page,'person','Avery Brooks');
 await navigate(page,mobile,'Volunteer');
 await enter(page,'New opportunity');
 const form=dialog(page,'New opportunity');
 await form.getByLabel(/^Opportunity name/).fill(name);
 await form.getByLabel(/^Location/).fill('Garden entrance');
 await form.getByLabel(/^Description/).fill('Prepare the welcome table.');
 const {opportunityId}=await send(page,form,'Create opportunity',root,'POST',201);
 const path=root+'/'+opportunityId,personal=self+'/'+opportunityId;
 await enter(page,'Add shift');
 const add=dialog(page,'Add shift');
 // Use the real clock. Start two days from now, inside a three-day notice window.
 const date=new Date(Date.now()+48*60*60*1000);
 date.setUTCSeconds(0,0);
 const startsAt=date.toISOString(),endsAt=new Date(date.getTime()+90*60000).toISOString();
 await add.getByLabel(/^Shift name/).fill(shiftName);
 await add.getByLabel(/^Starts \(UTC\)/).fill(startsAt.slice(0,16));
 await add.getByLabel(/^Ends \(UTC\)/).fill(endsAt.slice(0,16));
 await add.getByLabel(/^Capacity/).fill('1');
 const {shiftId}=await send(page,add,'Save shift',path+'/shifts','POST',201);
 await enter(page,'Manage volunteer access');
 const member=region(page,'Volunteer access').getByRole('listitem').filter({hasText:account.helper.identityId});
 await enter(member,'Grant access');
 const grant=dialog(page,'Grant access');
 const search=grant.getByRole('searchbox',{name:/^Find a person/});
 await search.fill('Avery');
 const match=grant.getByRole('button',{name:/Avery Brooks/}).filter({hasText:person.partyId});
 await match.waitFor();
 await search.press('Tab');
 await match.and(page.locator(':focus')).waitFor();
 await page.keyboard.press('Enter');
 await grant.getByLabel(/^Reason/).fill('Volunteer requested personal shift access');
 const access=await send(page,grant,'Confirm grant',path+'/access','POST');
 assert.equal(access.assigned,true);
 await button(member,'Revoke access').waitFor();
 return {path,personal,opportunityId,shiftId,startsAt,assignmentVersion:access.version};
}

async function configure(staff,mobile,{path,shiftId,personal,assignmentVersion}){
 await navigate(staff,mobile,'Volunteer');
 const list=path+'/reminders',endpoint=path+'/shifts/'+shiftId+'/reminders';
 const initial=await rulesOf(send(staff,staff,'Open '+name,list));
 assert.deepEqual(initial,{rules:[{shiftId,version:0,enabled:false,leadMinutes:null}]});
 const rules=region(staff,'Shift reminders');
 const rule=rules.getByRole('listitem').filter({hasText:shiftId}).filter({hasText:shiftName});
 await enter(rule,'Set reminder');
 const form=dialog(staff,'Set reminder');
 await form.getByLabel(/^Minutes before start/).fill(String(leadMinutes));
 await checkPanel(staff,form);
 const refresh=listResponse(staff,list);
 const result=await send(staff,form,'Save reminder',endpoint,'POST');
 assert.deepEqual(result,{requestId:result.requestId,version:1,shiftId,enabled:true,leadMinutes,replayed:false});
 const saved=await rulesOf(read(refresh));
 assert.deepEqual(saved,{rules:[{shiftId,version:1,enabled:true,leadMinutes}]});
 await rule.filter({hasText:'4320 minutes before start'}).waitFor();
 assert.equal(await button(staff,'Turn on reminders').count(),0);
 // Staff can set timing but cannot opt an individual into reminders.
 const refused=await staff.evaluate(async({personal,assignmentVersion})=>{
  const me=await (await fetch('/api/auth/me')).json();
  const headers={'Content-Type':'application/json','X-CSRF-Token':me.csrfToken};
  const body={requestId:crypto.randomUUID(),assignmentVersion,expectedVersion:0,enabled:true};
  const result=await fetch(personal+'/reminders',{method:'POST',headers,body:JSON.stringify(body)});
  return [me.membership.role,Boolean(me.csrfToken),result.status];
 },{personal,assignmentVersion});
 assert.deepEqual(refused,['staff',true,403]);
 await noOverflow(staff);
 return saved;
}

async function listView(helper,fixture,label,due,activate=()=>enter(helper,label)){
 const pending=responseFor(helper,self,'GET');
 await activate();
 const result=await read(pending);
 assert.equal(result.opportunities.length,1);
 const [item]=result.opportunities;
 assert.equal(item.opportunityId,fixture.opportunityId);
 assert.equal(item.reminderCount,due?1:0);
 assert.equal(item.nextReminderAt,due?fixture.startsAt:null);
 const row=region(helper,'My opportunities').getByRole('listitem').filter({hasText:name});
 await row.waitFor();
 if(due){
  await row.getByText('1 shift reminder',{exact:true}).waitFor();
  assert.equal(new Date(await row.locator('time').getAttribute('datetime')).toISOString(),fixture.startsAt);
 }else assert.equal(await row.getByText(/shift reminders?/i).count(),0);
 await noOverflow(helper);
}

// The person can reach a button before the screen has finished loading. The load
// must leave focus there, so that the next key press does what they meant.
async function reloadAndReach(helper,label){
 let release;
 const held=new Promise(done=>{release=done;});
 await helper.route('**/api/event-checkin/events',async route=>{await held;await route.continue();},{times:1});
 await helper.reload();
 await button(helper,label).focus();
 release();
 await helper.getByRole('heading',{level:2,name:/assigned events/i}).waitFor();
 // The focus effect runs after the result is drawn.
 await helper.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
 assert.equal(await helper.evaluate(()=>document.activeElement.textContent),label);
}

async function verify(helper,fixture,data,signupId,version,enabled){
 assert.deepEqual(data.preference,{enabled,version});
 assert.equal(data.shifts.length,1);
 const [current]=data.shifts;
 assert.equal(current.shiftId,fixture.shiftId);
 assert.equal(current.signup.signupId,signupId);
 assert.equal(current.signup.status,'confirmed');
 assert.equal(current.leadMinutes,leadMinutes);
 assert.equal(current.reminderDue,enabled);
 await shift(helper).getByText('Confirmed',{exact:true}).waitFor();
 await button(helper,enabled?'Turn off reminders':'Turn on reminders').waitFor();
 const badge=shift(helper).getByText('Shift reminder',{exact:true});
 if(enabled)await badge.waitFor();
 else assert.equal(await badge.count(),0);
 await noOverflow(helper);
}

async function preference(helper,fixture,enabled){
 const {personal,assignmentVersion}=fixture;
 const label=enabled?'Turn on reminders':'Turn off reminders';
 await enter(helper,label);
 const form=dialog(helper,label);
 const endpoint=personal+'/reminders';
 let first;
 if(enabled){
  // Lose the acknowledgement only after the service has committed the preference.
  await helper.route('**'+endpoint,async route=>{
   const response=await route.fetch();
   first={status:response.status(),body:route.request().postDataJSON(),result:await response.json()};
   await route.abort('failed');
  },{times:1});
  await enter(form,'Confirm opt-in');
  await form.getByRole('alert').filter({hasText:'Save unconfirmed.'}).waitFor();
  assert.equal(first.status,200);
  assert.equal(first.result.replayed,false);
 }
 const refresh=responseFor(helper,personal,'GET'),posting=responseFor(helper,endpoint,'POST');
 await enter(form,enabled?'Retry save':'Confirm withdrawal');
 const response=await posting;
 const body=response.request().postDataJSON();
 const result=await read(response);
 assert.deepEqual(body,{requestId:result.requestId,assignmentVersion,expectedVersion:enabled?0:1,enabled});
 assert.deepEqual(result,{requestId:body.requestId,version:enabled?1:2,enabled,replayed:enabled});
 if(enabled){
  assert.deepEqual(first.body,body);
  assert.deepEqual(result,{...first.result,replayed:true});
 }
 await form.waitFor({state:'hidden'});
 return read(refresh);
}

async function viewerDenied(viewer,mobile,{path,shiftId}){
 await navigate(viewer,mobile,'Volunteer Read-only');
 await enter(viewer,'Open '+name);
 await shift(viewer).waitFor();
 assert.equal(await region(viewer,'Shift reminders').count(),0);
 const statuses=await viewer.evaluate(async({path,shiftId})=>{
  const me=await (await fetch('/api/auth/me')).json();
  const headers={'Content-Type':'application/json','X-CSRF-Token':me.csrfToken};
  const body={requestId:crypto.randomUUID(),expectedVersion:1,enabled:false,leadMinutes:4320};
  const get=await fetch(path+'/reminders');
  const post=await fetch(path+'/shifts/'+shiftId+'/reminders',{method:'POST',headers,body:JSON.stringify(body)});
  return [me.membership.role,Boolean(me.csrfToken),get.status,post.status];
 },{path,shiftId});
 assert.deepEqual(statuses,['viewer',true,403,403]);
 await noOverflow(viewer);
}

async function exercise(owner,viewer,account,mobile,recipient,inbox,worker,helper,staff){
 const fixture=await schedule(owner,account,mobile);
 const rules=await configure(staff,mobile,fixture);
 await viewerDenied(viewer,mobile,fixture);
 const {personal,shiftId}=fixture;
 const open=()=>send(helper,helper,'Open '+name,personal);
 await helper.bringToFront();
 await listView(helper,fixture,'My volunteer shifts',false);
 const initial=await open();
 assert.deepEqual(initial.preference,{enabled:false,version:0});
 assert.equal(initial.shifts[0].reminderDue,false);
 await enter(shift(helper),'Sign up');
 const refreshing=responseFor(helper,personal,'GET');
 const signup=await send(helper,dialog(helper,'Sign up'),'Confirm signup',personal+'/shifts/'+shiftId+'/signup','POST');
 assert.equal(signup.status,'confirmed');
 const {signupId}=signup;
 await verify(helper,fixture,await read(refreshing),signupId,0,false);
 await listView(helper,fixture,'Back to opportunities',false);
 await verify(helper,fixture,await open(),signupId,0,false);

 await verify(helper,fixture,await preference(helper,fixture,true),signupId,1,true);
 await checkPanel(helper,region(helper,'My shifts'),{alignStart:true});
 await reloadAndReach(helper,'My volunteer shifts');
 await listView(helper,fixture,'My volunteer shifts',true,()=>helper.keyboard.press('Enter'));
 await verify(helper,fixture,await open(),signupId,1,true);
 await verify(helper,fixture,await preference(helper,fixture,false),signupId,2,false);
 await listView(helper,fixture,'Back to opportunities',false);
 await verify(helper,fixture,await open(),signupId,2,false);
 const reading=listResponse(staff,fixture.path+'/reminders');
 await enter(staff,'Refresh reminders');
 const current=await rulesOf(read(reading));
 assert.deepEqual(current,rules);
 return {configured:true,confirmed:true,defaultOff:true,optedIn:true,exactRetry:true,due:true,reloaded:true,
  withdrawn:true,staffDenied:true,viewerDenied:true,keyboard:true,noOverflow:true};
}

export async function runVolunteerReminders(options){
 const journeys=[];
 let schemaVersion;
 for(const viewport of ['desktop','mobile']){
  const result=await runWorkspace(options,exercise,{includeVolunteer:true,includeEvents:true,includeHelper:true,
   includeStaff:true,includeStaffPage:true,viewports:[viewport]});
  assert.equal(result.cleanup,true);
  journeys.push(...result.journeys);
  schemaVersion=result.schemaVersion;
 }
 return {journeys,cleanup:true,schemaVersion};
}
