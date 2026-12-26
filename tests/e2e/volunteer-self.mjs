import assert from 'node:assert/strict';
import {noOverflow,responseFor} from './core-journey.mjs';
import {button,checkPanel,createParty,navigate,runWorkspace} from './core-workspace-browser.mjs';
import {fullDetail,pageGet} from './volunteer-reads.mjs';

const root='/api/volunteer/opportunities',self='/api/volunteer-self/opportunities';
const name='Garden workshop',location='Main entrance',shiftName='Welcome desk';
const description='Staff setup instructions for the desk';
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

async function schedule(page,mobile){
 await navigate(page,mobile,'People & organizations');
 const person=await createParty(page,'person','Riley Morgan');
 const other=await createParty(page,'person','Avery Brooks');
 await navigate(page,mobile,'Volunteer');
 await enter(page,'New opportunity');
 const form=dialog(page,'New opportunity');
 await form.getByLabel(/^Opportunity name/).fill(name);
 await form.getByLabel(/^Location/).fill(location);
 await form.getByLabel(/^Description/).fill(description);
 const {opportunityId}=await send(page,form,'Create opportunity',root,'POST',201);
 const path=root+'/'+opportunityId;
 await enter(page,'Add shift');
 const add=dialog(page,'Add shift');
 const day=String(new Date().getUTCFullYear()+1)+'-04-14';
 const startsAt=day+'T14:00',endsAt=day+'T15:30';
 await add.getByLabel(/^Shift name/).fill(shiftName);
 await add.getByLabel(/^Starts \(UTC\)/).fill(startsAt);
 await add.getByLabel(/^Ends \(UTC\)/).fill(endsAt);
 await add.getByLabel(/^Capacity/).fill('1');
 const {shiftId}=await send(page,add,'Save shift',path+'/shifts','POST',201);
 await shift(page).waitFor();
 return {person,other,path,opportunityId,shiftId,startsAt,endsAt,access:path+'/access',personal:self+'/'+opportunityId};
}

async function choose(page,form,person){
 const search=form.getByRole('searchbox',{name:/^Find a person/});
 await search.fill(person.displayName.split(' ')[0]);
 const match=form.getByRole('button',{name:new RegExp(person.displayName)}).filter({hasText:person.partyId});
 await match.waitFor();
 await search.press('Tab');
 await match.and(page.locator(':focus')).waitFor();
 await page.keyboard.press('Enter');
}

async function access(owner,fixture,identityId,assigned){
 const {access,person,opportunityId}=fixture;
 const panel=region(owner,'Volunteer access');
 const member=panel.getByRole('listitem').filter({hasText:identityId});
 const label=assigned?'Grant access':'Revoke access';
 await enter(member,label);
 const form=dialog(owner,label);
 if(assigned)await choose(owner,form,person);
 const reason=assigned?'Approved for this workshop':'Volunteer ended their assignment';
 await form.getByLabel(/^Reason/).fill(reason);
 if(assigned)await checkPanel(owner,form);
 const pending=responseFor(owner,access,'POST');
 const refresh=responseFor(owner,access,'GET');
 await enter(form,assigned?'Confirm grant':'Confirm revocation');
 const response=await pending;
 const result=await read(response);
 assert.deepEqual(response.request().postDataJSON(),{identityId,assigned,reason,partyId:person.partyId,expectedVersion:assigned?0:1,requestId:result.requestId});
 assert.deepEqual(result,{requestId:result.requestId,identityId,opportunityId,assigned,version:assigned?1:2,replayed:false});
 const {helpers}=await read(refresh);
 assert.equal(helpers.length,1);
 assert.equal(helpers[0].assigned,assigned);
 assert.equal(helpers[0].version,result.version);
 if(assigned)assert.equal(helpers[0].partyId,person.partyId);
 await button(member,assigned?'Revoke access':'Grant access').waitFor();
 await noOverflow(owner);
 return result.version;
}

async function denyViewer(viewer,mobile,fixture){
 await navigate(viewer,mobile,'Volunteer Read-only');
 await enter(viewer,'Open '+name);
 await shift(viewer).waitFor();
 assert.equal(await button(viewer,'Manage volunteer access').count(),0);
 const statuses=await viewer.evaluate(async({self,access,personal,shiftId})=>{
  const me=await (await fetch('/api/auth/me')).json();
  const headers={'Content-Type':'application/json','X-CSRF-Token':me.csrfToken};
  const post=await fetch(personal+'/shifts/'+shiftId+'/signup',{method:'POST',headers,
   body:JSON.stringify({requestId:crypto.randomUUID(),assignmentVersion:1})});
  return [me.membership.role,Boolean(me.csrfToken),(await fetch(access)).status,(await fetch(self)).status,post.status];
 },{self,access:fixture.access,personal:fixture.personal,shiftId:fixture.shiftId});
 assert.deepEqual(statuses,['viewer',true,403,403,403]);
 await noOverflow(viewer);
}

function scoped(data,fixture,signup,available){
 const {opportunityId,shiftId,startsAt,endsAt}=fixture;
 assert.deepEqual(data.opportunity,{opportunityId,name,location,assignmentVersion:1});
 assert.equal(data.shifts.length,1);
 const [entry]=data.shifts;
 assert.deepEqual({...entry,startsAt:new Date(entry.startsAt).toISOString(),endsAt:new Date(entry.endsAt).toISOString()},
  {shiftId,name:shiftName,startsAt:startsAt+':00.000Z',endsAt:endsAt+':00.000Z',capacity:1,available,signup,reminderDue:false,leadMinutes:null});
 assert.deepEqual(data.preference,{enabled:false,version:0});
 assert.deepEqual(Object.keys(data).sort(),['opportunity','preference','shifts']);
}

async function signUp(helper,fixture,assignmentVersion){
 await helper.bringToFront();
 const list=await send(helper,helper,'Refresh opportunities',self);
 assert.deepEqual(list,{opportunities:[{opportunityId:fixture.opportunityId,name,location,assignmentVersion,reminderCount:0,nextReminderAt:null}]});
 const {personal,shiftId,opportunityId}=fixture;
 scoped(await send(helper,helper,'Open '+name,personal),fixture,null,1);
 await enter(shift(helper),'Sign up');
 const path=personal+'/shifts/'+shiftId+'/signup';
 const pending=responseFor(helper,path,'POST');
 const refresh=responseFor(helper,personal,'GET');
 await enter(dialog(helper,'Sign up'),'Confirm signup');
 const response=await pending;
 const result=await read(response);
 assert.deepEqual(response.request().postDataJSON(),{requestId:result.requestId,assignmentVersion});
 const {signupId}=result;
 assert.deepEqual(result,{requestId:result.requestId,opportunityId,shiftId,signupId,status:'confirmed',replayed:false});
 scoped(await read(refresh),fixture,{signupId,status:'confirmed',version:1},0);
 await shift(helper).getByText('Confirmed',{exact:true}).waitFor();
 await checkPanel(helper,region(helper,'My shifts'),{alignStart:true});
 return signupId;
}

async function queue(staff,mobile,fixture,signupId){
 const {path,other,person,shiftId}=fixture;
 await navigate(staff,mobile,'Volunteer');
 await send(staff,staff,'Open '+name,path);
 const detail=await fullDetail(pageGet(staff),path);
 assert.equal(detail.signups.length,1);
 assert.equal(detail.signups[0].signupId,signupId);
 assert.equal(detail.signups[0].partyId,person.partyId);
 assert.equal(await button(staff,'Manage volunteer access').count(),0);
 await enter(shift(staff),'Sign up volunteer');
 const form=dialog(staff,'Sign up volunteer');
 await choose(staff,form,other);
 const waiting=await send(staff,form,'Confirm signup',path+'/shifts/'+shiftId+'/signups','POST',201);
 assert.equal(waiting.status,'waitlisted');
 await shift(staff).getByRole('listitem').filter({hasText:other.displayName}).filter({hasText:'Waitlisted'}).waitFor();
 await noOverflow(staff);
 return waiting.signupId;
}

async function cancel(helper,fixture,signupId,waitingId,assignmentVersion){
 await helper.bringToFront();
 const {personal,opportunityId,shiftId,other}=fixture;
 const current=await send(helper,helper,'Refresh shifts',personal);
 scoped(current,fixture,{signupId,status:'confirmed',version:1},0);
 const content=await region(helper,'My shifts').innerText();
 for(const token of [waitingId,other.displayName,other.partyId,description])assert.ok(!content.includes(token));
 await enter(shift(helper),'Cancel signup');
 const form=dialog(helper,'Cancel signup');
 const reason='No longer available for this shift';
 await form.getByLabel(/^Reason/).fill(reason);
 const endpoint=personal+'/shifts/'+shiftId+'/signups/'+signupId+'/cancel';
 let first;
 // Interrupt only the reply from the actual cancellation transaction.
 await helper.route('**'+endpoint,async route=>{
  const response=await route.fetch();
  first={status:response.status(),body:route.request().postDataJSON(),result:await response.json()};
  await route.abort('failed');
 },{times:1});
 await enter(form,'Confirm cancellation');
 await form.getByRole('alert').filter({hasText:'Save unconfirmed.'}).waitFor();
 assert.equal(first.status,200);
 const {requestId}=first.result;
 assert.deepEqual(first.body,{requestId,reason,assignmentVersion,expectedVersion:1});
 assert.deepEqual(first.result,{requestId,opportunityId,shiftId,signupId,status:'cancelled',replayed:false});
 const pending=responseFor(helper,endpoint,'POST'),refresh=responseFor(helper,personal,'GET');
 await enter(form,'Retry save');
 const response=await pending;
 assert.deepEqual(response.request().postDataJSON(),first.body);
 assert.deepEqual(await read(response),{...first.result,replayed:true});
 scoped(await read(refresh),fixture,null,0);
 await button(shift(helper),'Join waitlist').waitFor();
 await noOverflow(helper);
 return {endpoint,body:first.body};
}

async function exercise(owner,viewer,account,mobile,recipient,inbox,worker,helper,staff){
 const fixture=await schedule(owner,mobile);
 const {personal,path,access:accessPath}=fixture;
 await denyViewer(viewer,mobile,fixture);
 await helper.bringToFront();
 await helper.getByRole('heading',{name:'Event check-in',exact:true}).waitFor();
 assert.deepEqual(await send(helper,helper,'My volunteer shifts',self),{opportunities:[]});
 await helper.getByText('No assigned opportunities',{exact:true}).waitFor();
 const denied=await helper.evaluate(async paths=>Promise.all(paths.map(async url=>(await fetch(url)).status)),
  ['/api/crm/parties',root,accessPath,personal+'?assignmentVersion=1']);
 assert.deepEqual(denied,[403,403,403,404]);
 const identityId=account.helper.identityId;
 const accessList=await send(owner,owner,'Manage volunteer access',accessPath);
 assert.deepEqual(accessList.helpers,[{identityId,displayName:'Browser helper',version:0,assigned:false,partyId:null,partyName:null}]);
 const assignmentVersion=await access(owner,fixture,identityId,true);
 const signupId=await signUp(helper,fixture,assignmentVersion);
 const waitingId=await queue(staff,mobile,fixture,signupId);
 const retry=await cancel(helper,fixture,signupId,waitingId,assignmentVersion);

 // Only the staff schedule identifies the promoted volunteer.
 await send(staff,staff,'Refresh opportunity',path);
 const refreshed=await fullDetail(pageGet(staff),path);
 assert.equal(refreshed.signups.length,2);
 const current=id=>refreshed.signups.find(row=>row.signupId===id);
 assert.equal(current(signupId).status,'cancelled');
 assert.equal(current(waitingId).status,'confirmed');
 assert.equal(current(waitingId).partyId,fixture.other.partyId);
 const promotions=refreshed.history.filter(row=>row.action==='promoted');
 assert.equal(promotions.length,1);
 assert.equal(promotions[0].actorIdentityId,identityId);
 assert.equal(promotions[0].signupId,waitingId);
 await enter(shift(staff),'Show signups');
 await shift(staff).getByRole('listitem').filter({hasText:waitingId}).filter({hasText:'Confirmed'}).waitFor();

 // An idle open personal schedule must also lose its data when the grant is revoked.
 const rejected=helper.waitForResponse(response=>new URL(response.url()).pathname===personal&&response.status()===404,{timeout:45000});
 await access(owner,fixture,identityId,false);
 await helper.bringToFront();
 await rejected;
 await helper.getByRole('alert').filter({hasText:'Access to this opportunity ended.'}).waitFor();
 await region(helper,'My shifts').waitFor({state:'detached'});
 const replay=await helper.evaluate(async({endpoint,body})=>{
  const me=await (await fetch('/api/auth/me')).json();
  const headers={'Content-Type':'application/json','X-CSRF-Token':me.csrfToken};
  return (await fetch(endpoint,{method:'POST',headers,body:JSON.stringify(body)})).status;
 },retry);
 assert.equal(replay,404);
 assert.deepEqual(await send(helper,helper,'Refresh opportunities',self),{opportunities:[]});
 const desk=await send(helper,helper,'Check-in desk','/api/event-checkin/events');
 assert.deepEqual(desk.events,[]);
 await helper.getByRole('heading',{name:'Event check-in',exact:true}).waitFor();
 await noOverflow(helper);
 return {deskSwitch:true,unassigned:true,granted:true,scoped:true,signedUp:true,waitlisted:true,cancelled:true,exactRetry:true,
  promoted:true,revoked:true,replayDenied:true,viewerDenied:true,keyboard:true,noOverflow:true};
}

export async function runVolunteerSelf(options){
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
