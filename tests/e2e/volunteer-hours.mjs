import assert from 'node:assert/strict';
import {noOverflow,responseFor} from './core-journey.mjs';
import {button,checkPanel,createParty,navigate,runWorkspace} from './core-workspace-browser.mjs';
import {fullDetail,listResponse,pageGet} from './volunteer-reads.mjs';

const root='/api/volunteer/opportunities',name='Garden service day',volunteer='Riley Morgan';
const reason='Please exclude the fifteen minute break';
const dialog=(page,name)=>page.getByRole('dialog',{name,exact:true});
const hours=page=>page.getByRole('region',{name:'Service hours',exact:true});
const record=page=>hours(page).getByRole('article',{name:volunteer,exact:true});
const enter=(scope,label)=>button(scope,label).press('Enter');
const fullOf=(page,path)=>fullDetail(pageGet(page),path);
// One page holds every record here, so its totals are exact.
async function records(pending){
 const {items,nextCursor,...totals}=await read(pending);
 assert.equal(nextCursor,null);
 return {...totals,records:items.map(item=>item.record).filter(Boolean)};
}

async function read(pending,status=200){
 const response=await pending;
 assert.equal(response.status(),status,new URL(response.url()).pathname);
 return response.json();
}

async function post(page,form,label,path,status=201){
 const pending=responseFor(page,path,'POST');
 await enter(form,label);
 const result=await read(pending,status);
 await form.waitFor({state:'hidden'});
 return result;
}

async function schedule(page,mobile){
 await navigate(page,mobile,'People & organizations');
 const person=await createParty(page,'person',volunteer);
 await navigate(page,mobile,'Volunteer');
 await enter(page,'New opportunity');
 const form=dialog(page,'New opportunity');
 await form.getByLabel(/^Opportunity name/).fill(name);
 await form.getByLabel(/^Location/).fill('Garden entrance');
 await form.getByLabel(/^Description/).fill('Welcome volunteers and organize materials.');
 const {opportunityId}=await post(page,form,'Create opportunity',root);
 const path=root+'/'+opportunityId;
 await enter(page,'Add shift');
 const shift=dialog(page,'Add shift');
 await shift.getByLabel(/^Shift name/).fill('Welcome desk');
 await shift.getByLabel(/^Starts \(UTC\)/).fill('2025-04-14T14:00');
 await shift.getByLabel(/^Ends \(UTC\)/).fill('2025-04-14T16:00');
 await shift.getByLabel(/^Capacity/).fill('1');
 const {shiftId}=await post(page,shift,'Save shift',path+'/shifts');
 await enter(page,'Sign up volunteer');
 const signup=dialog(page,'Sign up volunteer');
 const search=signup.getByRole('searchbox',{name:/^Find a person/});
 await search.fill('Riley');
 const match=signup.getByRole('button',{name:/Riley Morgan/}).filter({hasText:person.partyId});
 await match.waitFor();
 await search.press('Tab');
 await match.and(page.locator(':focus')).waitFor();
 await page.keyboard.press('Enter');
 const {signupId,status}=await post(page,signup,'Confirm signup',path+'/shifts/'+shiftId+'/signups');
 assert.equal(status,'confirmed');
 await enter(page,'Close opportunity');
 const loading=responseFor(page,path,'GET');
 await post(page,dialog(page,'Close opportunity'),'Confirm closure',path+'/close',200);
 await read(loading);
 const detail=await fullOf(page,path);
 assert.equal(detail.opportunity.status,'closed');
 assert.equal(detail.signups[0].signupId,signupId);
 assert.equal(detail.signups[0].partyId,person.partyId);
 await record(page).getByText('Not recorded',{exact:true}).waitFor();
 const base=path+'/hours';
 return {path,base,shiftId,signupId,signupVersion:detail.signups[0].version,target:base+'/'+signupId};
}

async function totals(page,data,approved,pending){
 assert.equal(data.approvedMinutes,approved);
 assert.equal(data.pendingMinutes,pending);
 for(const [label,value] of [['Approved time',approved],['Pending time',pending]]){
  const fact=hours(page).locator('dl > div').filter({has:page.getByText(label,{exact:true})});
  await fact.getByText(Math.floor(value/60)+' hr '+value%60+' min',{exact:true}).waitFor();
 }
 await noOverflow(page);
}

async function load(page,fixture,reopen=false){
 const pending=listResponse(page,fixture.base);
 if(reopen)await enter(page,'Open '+name);
 else await enter(hours(page),'Refresh hours');
 return records(pending);
}

async function change(page,fixture,form,action,label,expectedVersion,status,loseReply=false){
 const {base,target,shiftId,signupId,signupVersion}=fixture;
 const endpoint=target+'/'+action;
 let first;
 if(loseReply){
  // Let the approval commit before interrupting its HTTP reply.
  await page.route('**'+endpoint,async route=>{
   const response=await route.fetch();
   first={status:response.status(),body:route.request().postDataJSON(),result:await response.json()};
   await route.abort('failed');
  },{times:1});
  await enter(form,label);
  await form.getByRole('alert').filter({hasText:'Save unconfirmed.'}).waitFor();
  assert.equal(first.status,200);
  assert.equal(first.result.replayed,false);
  await enter(form,'Keep for retry');
  await form.waitFor({state:'hidden'});
  const resume=button(hours(page),'Resume save');
  await resume.waitFor();
  for(const control of ['Refresh opportunity','Back to opportunities','Refresh hours']){
   await button(page,control).and(page.locator(':disabled')).waitFor();
  }
  assert.equal(await button(page,'Cancel signup').count(),0);
  await noOverflow(page);
  await resume.press('Enter');
  await form.getByText(signupId,{exact:true}).waitFor();
  await button(form,'Retry save').waitFor();
  assert.equal(await button(form,label).count(),0);
 }
 const pending=responseFor(page,endpoint,'POST'),refresh=listResponse(page,base);
 await enter(form,loseReply?'Retry save':label);
 const response=await pending;
 const body=response.request().postDataJSON();
 assert.equal(body.signupVersion,signupVersion);
 assert.equal(body.shiftId,shiftId);
 assert.equal(body.expectedVersion,expectedVersion);
 const result=await read(response);
 assert.deepEqual(result,{requestId:body.requestId,signupId,version:expectedVersion+1,status,replayed:loseReply});
 if(loseReply){
  assert.deepEqual(body,first.body);
  assert.deepEqual(result,{...first.result,replayed:true});
 }
 const data=await records(refresh);
 assert.equal(data.records.length,1);
 const [saved]=data.records;
 assert.equal(saved.status,status);
 assert.equal(saved.version,result.version);
 assert.equal(saved.signupId,signupId);
 assert.equal(saved.shiftId,shiftId);
 await form.waitFor({state:'hidden'});
 await record(page).getByText(status[0].toUpperCase()+status.slice(1),{exact:true}).first().waitFor();
 return data;
}

async function submit(staff,fixture,corrected){
 const label=corrected?'Resubmit hours':'Record hours';
 await enter(record(staff),label);
 const form=dialog(staff,label);
 const start='2025-04-14T14:05',end=corrected?'2025-04-14T15:20':'2025-04-14T15:35';
 await form.getByLabel(/^Actual start \(UTC\)/).fill(start);
 await form.getByLabel(/^Actual end \(UTC\)/).fill(end);
 if(!corrected)await checkPanel(staff,form);
 const data=await change(staff,fixture,form,'submit','Submit hours',corrected?2:0,'pending');
 const [saved]=data.records;
 assert.equal(new Date(saved.startsAt).toISOString(),start+':00.000Z');
 assert.equal(new Date(saved.endsAt).toISOString(),end+':00.000Z');
 assert.equal(saved.minutes,corrected?75:90);
 await totals(staff,data,0,saved.minutes);
 assert.equal(await button(record(staff),'Approve hours').count(),0);
 return data;
}

async function viewerChecks(viewer,mobile,fixture){
 await navigate(viewer,mobile,'Volunteer Read-only');
 const reading=responseFor(viewer,fixture.path,'GET');
 await enter(viewer,'Open '+name);
 await read(reading);
 const detail=await fullOf(viewer,fixture.path);
 assert.equal(detail.opportunity.status,'closed');
 assert.ok(!JSON.stringify(detail).includes(reason));
 await viewer.getByRole('heading',{name,exact:true}).waitFor();
 assert.equal(await hours(viewer).count(),0);
 const denied=await viewer.evaluate(async({base,target,shiftId,signupVersion})=>{
  const me=await (await fetch('/api/auth/me')).json();
  const headers={'Content-Type':'application/json','X-CSRF-Token':me.csrfToken};
  const body={requestId:crypto.randomUUID(),shiftId,signupVersion,expectedVersion:3};
  const list=await fetch(base);
  const approve=await fetch(target+'/approve',{method:'POST',headers,body:JSON.stringify(body)});
  return [me.membership.role,Boolean(me.csrfToken),list.status,approve.status];
 },fixture);
 assert.deepEqual(denied,['viewer',true,403,403]);
 await noOverflow(viewer);
}

async function reverseAndCancel(owner,fixture,approved,reviewer){
 const {path,signupId,shiftId,signupVersion}=fixture;
 const endpoint=path+'/shifts/'+shiftId+'/signups/'+signupId+'/cancel';
 const cancellationReason='Assignment recorded against the wrong volunteer';
 const signup=owner.getByRole('list',{name:'Shift signups',exact:true}).getByRole('listitem').filter({hasText:signupId});
 await enter(owner.getByRole('article',{name:'Welcome desk',exact:true}),'Show signups');
 await signup.getByText('Cancellation is blocked while service hours are pending or approved.',{exact:true}).waitFor();
 assert.equal(await button(signup,'Cancel signup').count(),0);
 const blocked=await owner.evaluate(async({endpoint,signupVersion,reason})=>{
  const me=await (await fetch('/api/auth/me')).json();
  const headers={'Content-Type':'application/json','X-CSRF-Token':me.csrfToken};
  const body={requestId:crypto.randomUUID(),expectedVersion:signupVersion,reason};
  return (await fetch(endpoint,{method:'POST',headers,body:JSON.stringify(body)})).status;
 },{endpoint,signupVersion,reason:cancellationReason});
 assert.equal(blocked,409);

 await enter(record(owner),'Reverse approval');
 const reversal=dialog(owner,'Reverse approval');
 const reversalReason='The sign-in sheet belongs to another volunteer';
 await reversal.getByLabel(/^Reason/).fill(reversalReason);
 const reversed=await change(owner,fixture,reversal,'reverse','Confirm reversal',4,'reversed');
 await totals(owner,reversed,0,0);
 const [item]=reversed.records;
 assert.deepEqual(item.history.slice(0,-1),approved.records[0].history);
 const latest=item.history.at(-1);
 assert.equal(latest.action,'reversed');
 assert.equal(latest.version,5);
 assert.equal(latest.actorIdentityId,reviewer);
 assert.equal(latest.reason,reversalReason);
 assert.equal(latest.minutes,75);

 await enter(signup,'Cancel signup');
 const form=dialog(owner,'Cancel signup');
 await form.getByLabel(/^Reason/).fill(cancellationReason);
 const refresh=responseFor(owner,path,'GET');
 const cancellation=await post(owner,form,'Confirm cancellation',endpoint,200);
 assert.equal(cancellation.signupId,signupId);
 assert.equal(cancellation.promotedSignupId,null);
 await read(refresh);
 const detail=await fullOf(owner,path);
 assert.equal(detail.opportunity.confirmedCount,0);
 assert.equal(detail.signups[0].status,'cancelled');
 await signup.getByText('Cancelled',{exact:true}).waitFor();
 await owner.reload();
 const final=await load(owner,fixture,true);
 assert.deepEqual(final,reversed);
 await totals(owner,final,0,0);
 await enter(owner.getByRole('article',{name:'Welcome desk',exact:true}),'Show signups');
 await signup.getByText('Cancelled',{exact:true}).waitFor();
 await record(owner).getByText('Reversed',{exact:true}).first().waitFor();
 await record(owner).getByText('Signup cancelled. Previous service records remain available.',{exact:true}).waitFor();
 assert.equal(await button(record(owner),'Resubmit hours').count(),0);
 await record(owner).getByText('Service history',{exact:true}).press('Enter');
 await record(owner).locator('details[open]').filter({hasText:reason}).filter({hasText:reversalReason}).waitFor();
 await noOverflow(owner);
 return final;
}

async function exercise(owner,viewer,account,mobile,recipient,inbox,worker,helper,staff){
 const fixture=await schedule(owner,mobile);
 const submitter=account.staff.identityId,reviewer=account.owner.identityId;
 assert.notEqual(submitter,reviewer);
 await navigate(staff,mobile,'Volunteer');
 const initial=await load(staff,fixture,true);
 assert.deepEqual(initial.records,[]);
 await totals(staff,initial,0,0);
 const original=await submit(staff,fixture,false);
 assert.equal(original.records[0].submittedByIdentityId,submitter);
 assert.deepEqual(await load(owner,fixture),original);
 await totals(owner,original,0,90);

 await enter(record(owner),'Reject hours');
 const rejection=dialog(owner,'Reject hours');
 await rejection.getByLabel(/^Reason/).fill(reason);
 const rejected=await change(owner,fixture,rejection,'reject','Confirm rejection',1,'rejected');
 assert.equal(rejected.records[0].history[1].reason,reason);
 await totals(owner,rejected,0,0);
 assert.deepEqual(await load(staff,fixture),rejected);
 await record(staff).getByText(reason,{exact:true}).first().waitFor();
 const corrected=await submit(staff,fixture,true);
 assert.equal(corrected.records[0].submittedByIdentityId,submitter);
 await viewerChecks(viewer,mobile,fixture);
 assert.deepEqual(await load(owner,fixture),corrected);
 await totals(owner,corrected,0,75);

 await enter(record(owner),'Approve hours');
 const approved=await change(owner,fixture,dialog(owner,'Approve hours'),'approve','Confirm approval',3,'approved',true);
 await totals(owner,approved,75,0);
 for(const control of ['Refresh opportunity','Back to opportunities','Refresh hours']){
  await button(owner,control).and(owner.locator(':enabled')).waitFor();
 }
 assert.equal(await button(hours(owner),'Resume save').count(),0);
 const [saved]=approved.records;
 assert.equal(saved.submittedByIdentityId,submitter);
 assert.deepEqual(saved.history.map(item=>[item.version,item.action,item.actorIdentityId,item.minutes]),[
  [1,'submitted',submitter,90],[2,'rejected',reviewer,90],[3,'submitted',submitter,75],[4,'approved',reviewer,75]
 ]);
 await owner.reload();
 const persisted=await load(owner,fixture,true);
 assert.deepEqual(persisted,approved);
 await totals(owner,persisted,75,0);
 await record(owner).getByText('Approved',{exact:true}).first().waitFor();
 await record(owner).getByText('Service history',{exact:true}).press('Enter');
 await record(owner).locator('details[open]').filter({hasText:reason}).waitFor();
 await checkPanel(owner,hours(owner),{alignStart:true});
 assert.deepEqual(await load(staff,fixture),persisted);
 await totals(staff,persisted,75,0);
 assert.equal(await button(record(staff),'Reverse approval').count(),0);
 const final=await reverseAndCancel(owner,fixture,persisted,reviewer);
 return {historicalShift:true,closed:true,submitted:true,rejected:true,resubmitted:true,approved:true,exactRetry:true,
  retryGuarded:true,resumed:true,independentReview:true,reloaded:true,viewerDenied:true,keyboard:true,noOverflow:true,
  cancellationBlocked:true,reversed:true,cancellationReleased:true,historyRetained:true,
  finalApprovedMinutes:final.approvedMinutes,finalPendingMinutes:final.pendingMinutes,
  approvedMinutes:persisted.approvedMinutes,pendingMinutes:persisted.pendingMinutes};
}

export async function runVolunteerHours(options){
 const journeys=[];
 let schemaVersion;
 // Use an isolated local sign-in budget for the three roles at each viewport.
 for(const viewport of ['desktop','mobile']){
  const result=await runWorkspace(options,exercise,{includeVolunteer:true,includeStaff:true,includeStaffPage:true,viewports:[viewport]});
  assert.equal(result.cleanup,true);
  journeys.push(...result.journeys);
  schemaVersion=result.schemaVersion;
 }
 return {journeys,cleanup:true,schemaVersion};
}
