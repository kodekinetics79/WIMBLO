import assert from 'node:assert/strict';
import {noOverflow,openPeople,responseFor} from './core-journey.mjs';
import {button,checkPanel,createParty,navigate,runWorkspace} from './core-workspace-browser.mjs';

const events='/api/events',assignedEvents='/api/event-checkin/events';
const name='Volunteer orientation';
const region=(page,label)=>page.getByRole('region',{name:label,exact:true});
const dialog=(page,label)=>page.getByRole('dialog',{name:label,exact:true});
const enter=(scope,label)=>button(scope,label).press('Enter');

async function json(pending,status=200){
 const response=await pending;
 assert.equal(response.status(),status,new URL(response.url()).pathname);
 return response.json();
}

async function get(page,path,scope,label){
 const pending=responseFor(page,path,'GET');
 await enter(scope,label);
 return json(pending);
}

async function createSession(owner,mobile){
 await openPeople(owner,mobile);
 const person=await createParty(owner,'person','Avery Brooks');
 const waiting=await createParty(owner,'person','Riley Morgan');
 await navigate(owner,mobile,'Events');
 await enter(owner,'New event');
 const form=dialog(owner,'New event');
 await form.getByLabel(/^Event name/).fill(name);
 await form.getByLabel(/^Location/).fill('Training room');
 await form.getByLabel(/^Starts \(UTC\)/).fill('2027-05-12T14:30');
 await form.getByLabel(/^Ends \(UTC\)/).fill('2027-05-12T16:00');
 await form.getByLabel(/^Event capacity/).fill('1');
 await form.getByLabel(/^Ticket name 1/).fill('Volunteer');
 await form.getByLabel(/^Ticket capacity 1/).fill('1');
 const creating=responseFor(owner,events,'POST');
 await enter(form,'Create event');
 const {eventId}=await json(creating,201);
 const path=events+'/'+eventId;
 async function register(party,status){
  await enter(owner,'Register attendee');
  const registration=dialog(owner,'Register attendee');
  const search=registration.getByRole('searchbox',{name:/^Find a person/});
  await search.fill(party.displayName.split(' ')[0]);
  await registration.getByRole('button',{name:new RegExp(party.displayName)}).filter({hasText:party.partyId}).press('Enter');
  const registering=responseFor(owner,path+'/registrations','POST');
  await enter(registration,'Register');
  const result=await json(registering,201);
  await region(owner,'Attendees').getByRole('listitem').filter({hasText:party.displayName}).filter({hasText:status}).waitFor();
  return result.registrationId;
 }
 const registrationId=await register(person,'Confirmed');
 await register(waiting,'Waitlisted');
 return {person,waiting,eventId,path,registrationId};
}

async function access(owner,member,path,identityId,assigned){
 const action=assigned?'Assign helper':'Revoke access';
 await enter(member,action);
 const form=dialog(owner,action);
 const reason=assigned?'Cover the welcome desk':'End of desk shift';
 await form.getByLabel(/^Reason/).fill(reason);
 const posting=responseFor(owner,path,'POST');
 await enter(form,assigned?'Confirm assignment':'Confirm revocation');
 const response=await posting;
 const command=response.request().postDataJSON();
 assert.deepEqual(command,{requestId:command.requestId,identityId,expectedVersion:assigned?0:1,assigned,reason});
 const result=await json(response);
 assert.deepEqual(result,{requestId:command.requestId,identityId,assigned,version:assigned?1:2,replayed:false});
 await form.waitFor({state:'hidden'});
 await button(member,assigned?'Revoke access':'Assign helper').waitFor();
 await noOverflow(owner);
 return result.version;
}

async function checkIn(helper,rosterPath,registrationId,assignmentVersion,version){
 const target=rosterPath+'/registrations/'+registrationId+'/check-in';
 const roster=region(helper,'Check-in roster');
 const row=roster.getByRole('listitem').filter({hasText:registrationId});
 const modal=dialog(helper,'Check in');
 await enter(row,'Check in');
 let committed;
 // Deliver the actual request once and lose only its acknowledgement.
 await helper.route('**'+target,async route=>{
  const response=await route.fetch();
  committed={body:route.request().postDataJSON(),status:response.status(),result:await response.json()};
  await route.abort('failed');
 },{times:1});
 await enter(modal,'Confirm check-in');
 await modal.getByRole('alert').waitFor();
 assert.equal(committed.status,200);
 assert.equal(committed.result.replayed,false);
 assert.equal(committed.result.alreadyCheckedIn,false);
 assert.equal(committed.body.expectedVersion,version);
 assert.equal(committed.body.assignmentVersion,assignmentVersion);
 const pending=responseFor(helper,target,'POST');
 await enter(modal,'Retry save');
 const response=await pending;
 assert.deepEqual(response.request().postDataJSON(),committed.body);
 assert.deepEqual(await json(response),{...committed.result,replayed:true});
 await row.filter({hasText:'Checked in'}).waitFor();
 await enter(row,'Check in again');
 const duplicate=responseFor(helper,target,'POST');
 await enter(modal,'Confirm check-in');
 const repeat=await duplicate;
 assert.notEqual(repeat.request().postDataJSON().requestId,committed.body.requestId);
 const again=await json(repeat);
 assert.equal(again.alreadyCheckedIn,true);
 assert.equal(again.replayed,false);
 await helper.getByRole('status').filter({hasText:'Already checked in.'}).waitFor();
 await noOverflow(helper);
 return {target,body:committed.body};
}

async function exercise(owner,viewer,account,mobile,recipient,inbox,worker,helper){
 const {person,waiting,eventId,path,registrationId}=await createSession(owner,mobile);
 const helperId=account.helper.identityId;
 const rosterPath=assignedEvents+'/'+eventId;
 const ownerPath=path+'/helpers';
 await helper.getByRole('heading',{name:'Event check-in',exact:true}).waitFor();
 const refresh=()=>get(helper,assignedEvents,helper,'Refresh events');
 assert.deepEqual(await refresh(),{events:[]});
 await helper.getByText('No assigned events',{exact:true}).waitFor();
 assert.equal(await button(helper,'People & organizations').count(),0);
 const denied=await helper.evaluate(async paths=>Promise.all(paths.map(async url=>(await fetch(url)).status)),
  ['/api/crm/parties','/api/modules','/api/events',ownerPath,rosterPath+'?assignmentVersion=1']);
 assert.deepEqual(denied,[403,403,403,403,404]);

 const {helpers}=await get(owner,ownerPath,owner,'Manage helpers');
 assert.deepEqual(helpers,[{identityId:helperId,displayName:'Browser helper',assigned:false,version:0}]);
 const panel=region(owner,'Check-in helpers');
 const member=panel.getByRole('listitem').filter({hasText:helperId});
 await member.filter({hasText:'Not assigned'}).waitFor();
 const assignmentVersion=await access(owner,member,ownerPath,helperId,true);
 await checkPanel(owner,panel,{alignStart:true});
 const list=await refresh();
 assert.equal(list.events.length,1);
 const [event]=list.events;
 assert.deepEqual(Object.keys(event).sort(),['assignmentVersion','endsAt','eventId','location','name','startsAt']);
 assert.equal(event.eventId,eventId);
 assert.equal(event.name,name);
 assert.equal(event.assignmentVersion,assignmentVersion);
 const data=await get(helper,rosterPath,helper,'Open '+name);
 assert.deepEqual(data,{event,attendees:[{registrationId,displayName:person.displayName,ticketName:'Volunteer',status:'confirmed',version:1}]});
 const roster=region(helper,'Check-in roster');
 const row=roster.getByRole('listitem').filter({hasText:registrationId});
 await row.filter({hasText:person.displayName}).filter({hasText:'Confirmed'}).waitFor();
 for(const token of [waiting.displayName,waiting.partyId,person.partyId])assert.ok(!(await roster.innerText()).includes(token));
 const search=roster.getByRole('searchbox',{name:/Find attendee/});
 await search.fill(waiting.displayName);
 await row.waitFor({state:'hidden'});
 await search.fill(registrationId);
 await row.waitFor();
 await search.fill(person.displayName);
 await row.waitFor();
 await search.fill('');
 await checkPanel(helper,roster,{alignStart:true});
 const replay=await checkIn(helper,rosterPath,registrationId,assignmentVersion,data.attendees[0].version);

 // Leave the roster open on desktop and a named check-in dialog open on mobile.
 // The helper takes no action between revocation and the automatic reauthorization.
 await row.filter({hasText:person.displayName}).waitFor();
 if(mobile){
  await enter(row,'Check in again');
  await dialog(helper,'Check in').filter({hasText:person.displayName}).waitFor();
 }
 assert.equal(await helper.evaluate(()=>document.visibilityState),'visible');
 const rejected=helper.waitForResponse(response=>response.status()===404&&response.request().method()==='GET'
  &&new URL(response.url()).pathname===rosterPath,{timeout:45000});
 await access(owner,member,ownerPath,helperId,false);
 const deniedRoster=await rejected;
 assert.equal(new URL(deniedRoster.url()).searchParams.get('assignmentVersion'),String(assignmentVersion));
 await helper.getByRole('alert').filter({hasText:'Access to this event ended.'}).waitFor();
 await roster.waitFor({state:'detached'});
 await dialog(helper,'Check in').waitFor({state:'detached'});
 const body=await helper.locator('body').textContent();
 for(const token of [registrationId,person.displayName])assert.ok(!body.includes(token));
 const replayStatus=await helper.evaluate(async({target,body})=>{
  const me=await (await fetch('/api/auth/me')).json();
  const headers={'Content-Type':'application/json','X-CSRF-Token':me.csrfToken};
  return (await fetch(target,{method:'POST',headers,body:JSON.stringify(body)})).status;
 },replay);
 assert.equal(replayStatus,404);
 assert.deepEqual(await refresh(),{events:[]});
 await helper.getByText('No assigned events',{exact:true}).waitFor();
 const detail=await get(owner,path,owner,'Refresh event');
 assert.equal(detail.event.checkedInCount,1);
 assert.equal(detail.event.waitlistedCount,1);
 const scans=detail.history.filter(activity=>activity.action==='checked_in');
 assert.equal(scans.length,1);
 assert.equal(scans[0].actorIdentityId,helperId);
 assert.equal(scans[0].registrationId,registrationId);
 await noOverflow(owner);
 await noOverflow(helper);
 const logout=responseFor(helper,'/api/auth/logout','POST');
 await enter(helper,'Sign out');
 assert.equal((await logout).status(),200);
 await helper.getByRole('heading',{name:'Sign in to Wimblo',exact:true}).waitFor();
 return {eventCreated:true,unassigned:true,assigned:true,rosterScoped:true,checkedIn:true,exactRetry:true,duplicateScan:true,
  revoked:true,automaticRevocation:true,replayDenied:true,crmDenied:true,signedOut:true,keyboard:true,noOverflow:true};
}

export async function runEventHelpers(options){
 const journeys=[];
 let schemaVersion;
 // Three authenticated roles per viewport need independent local sign-in budgets.
 for(const viewport of ['desktop','mobile']){
  const result=await runWorkspace(options,exercise,{includeEvents:true,includeHelper:true,viewports:[viewport]});
  assert.equal(result.cleanup,true);
  journeys.push(...result.journeys);
  schemaVersion=result.schemaVersion;
 }
 return {journeys,cleanup:true,schemaVersion};
}
