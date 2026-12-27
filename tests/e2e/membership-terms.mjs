import assert from 'node:assert/strict';
import {noOverflow,responseFor} from './core-journey.mjs';
import {button,checkPanel,createParty,navigate,runWorkspace} from './core-workspace-browser.mjs';

const root='/api/membership',plans=root+'/plans',enrollments=root+'/enrollments';
const planName='Garden supporters',description='Local workshops and garden activities';
const partyName='Riley Morgan';
const region=(page,name)=>page.getByRole('region',{name,exact:true});
const dialog=(page,name)=>page.getByRole('dialog',{name,exact:true});
const enter=(scope,label)=>button(scope,label).press('Enter');
const show=(scope,text)=>scope.getByText(text,{exact:true}).waitFor();
const addDays=(date,days)=>new Date(Date.parse(date+'T00:00:00Z')+days*86400000).toISOString().slice(0,10);
const actions={enroll:'Enrolled',renew:'Renewed',cancel:'Cancelled'};

async function read(pending){
 const response=await pending;
 assert.equal(response.status(),200,new URL(response.url()).pathname);
 return response.json();
}

async function start(page,mobile){
 const loading=responseFor(page,enrollments,'GET');
 await navigate(page,mobile,'Membership');
 const list=await read(loading);
 assert.deepEqual(list.enrollments,[]);
 assert.match(list.asOf,/^\d{4}-\d{2}-\d{2}$/);
 await show(region(page,'Membership'),'Collection is disabled.');
 const browsing=responseFor(page,plans,'GET');
 await enter(page,'Plans');
 return read(browsing);
}

async function plan(page,existing=null){
 const active=!existing;
 const label=active?'New plan':'Retire plan';
 await enter(page,label);
 const form=dialog(page,label);
 if(active){
  const name=form.getByLabel(/^Plan name/);
  await name.fill(planName);
  await name.press('Tab');
  const details=form.getByLabel(/^Description/);
  await details.and(page.locator(':focus')).waitFor();
  await details.fill(description);
  await checkPanel(page,form);
 }
 const posting=responseFor(page,active?plans:plans+'/'+existing.planId,'POST');
 const refresh=responseFor(page,plans,'GET');
 await enter(form,active?'Save plan':'Confirm retirement');
 const response=await posting;
 const body=response.request().postDataJSON(),result=await read(response);
 const planId=existing?.planId??result.planId,version=active?1:2;
 assert.deepEqual(body,{requestId:result.requestId,expectedVersion:version-1,name:planName,description,active,graceDays:0});
 assert.deepEqual(result,{requestId:body.requestId,planId,version,active,replayed:false});
 await form.waitFor({state:'hidden'});
 const saved={planId,version,name:planName,description,active,graceDays:0};
 assert.deepEqual(await read(refresh),{plans:[saved],page:1,hasMore:false});
 await button(page,active?'Retire plan':'Reopen plan').waitFor();
 await noOverflow(page);
 return saved;
}

async function staffBoundary(page,mobile,active){
 assert.deepEqual(await start(page,mobile),{plans:[active],page:1,hasMore:false});
 await show(page,active.name);
 for(const label of ['New plan','Edit plan','Retire plan'])assert.equal(await button(page,label).count(),0);
 const denied=await page.evaluate(async({plans,active})=>{
  const me=await (await fetch('/api/auth/me')).json();
  const headers={'Content-Type':'application/json','X-CSRF-Token':me.csrfToken};
  const body=JSON.stringify({requestId:crypto.randomUUID(),expectedVersion:active.version,
   name:active.name,description:active.description,active:false});
  const response=await fetch(plans+'/'+active.planId,{method:'POST',headers,body});
  return [me.membership.role,Boolean(me.csrfToken),response.status];
 },{plans,active});
 assert.deepEqual(denied,['staff',true,403]);
 const loading=responseFor(page,enrollments,'GET');
 await enter(page,'Enrollments');
 const {enrollments:rows,asOf}=await read(loading);
 assert.deepEqual(rows,[]);
 return asOf;
}

async function detail(page,pending){
 const data=await read(pending);
 const {enrollment,events,asOf}=data;
 assert.equal(data.page,1);
 assert.equal(data.hasMore,false);
 const cancelled=enrollment.cancelledOn!==null;
 assert.equal(enrollment.status,cancelled?'cancelled':'active');
 assert.equal(enrollment.access,!cancelled);
 assert.equal(enrollment.partyActive,true);
 if(cancelled)assert.equal(enrollment.cancelledOn,asOf);
 assert.equal(events.length,enrollment.version);
 const panel=region(page,'Enrollment details');
 await show(panel,cancelled?'Access blocked':'Access granted');
 const items=region(page,'Term history').getByRole('listitem');
 await items.nth(events.length-1).waitFor();
 assert.equal(await items.count(),events.length);
 for(const [i,event] of events.entries()){
  assert.equal(event.version,enrollment.version-i);
  assert.equal(event.planName,planName);
  assert.equal(event.planVersion,1);
  const text=await items.nth(i).innerText();
  assert.ok(text.includes(actions[event.action]));
  assert.ok(text.includes(event.reason));
 }
 await noOverflow(page);
 return data;
}

async function mutate(page,action,form,fields,previous=null){
 const id=previous?.enrollment.enrollmentId;
 const path=id?enrollments+'/'+id+'/'+action:enrollments;
 let first;
 if(action==='renew'){
  // Let the server persist renewal and interrupt only its first response.
  await page.route('**'+path,async route=>{
   const response=await route.fetch();
   first={status:response.status(),body:route.request().postDataJSON(),result:await response.json()};
   await route.abort('failed');
  },{times:1});
  // Keyboard activation does not wait for the native disabled state to clear.
  const confirm=button(form,'Confirm renewal').and(form.locator('button:enabled'));
  await confirm.press('Enter');
  await form.getByRole('alert').waitFor();
  assert.match(await form.getByRole('alert').innerText(),/Save unconfirmed\./);
  assert.equal(first.status,200);
  assert.equal(first.result.replayed,false);
  await enter(form,'Keep for retry');
  await form.waitFor({state:'hidden'});
  await enter(page,'Resume save');
  await button(form,'Retry save').waitFor();
 }
 const posting=responseFor(page,path,'POST');
 const loading=page.waitForResponse(response=>response.request().method()==='GET'&&new URL(response.url()).pathname.startsWith(enrollments+'/'));
 await enter(form,{enroll:'Confirm enrollment',renew:'Retry save',cancel:'Confirm cancellation'}[action]);
 const response=await posting;
 const body=response.request().postDataJSON(),result=await read(response);
 const enrollmentId=id??result.enrollmentId,version=(previous?.enrollment.version??0)+1;
 assert.deepEqual(body,{requestId:result.requestId,...fields});
 assert.deepEqual(result,{requestId:body.requestId,enrollmentId,version,action,replayed:Boolean(first)});
 if(first){
  assert.deepEqual(body,first.body);
  assert.deepEqual(result,{...first.result,replayed:true});
 }
 await form.waitFor({state:'hidden'});
 const data=await detail(page,loading);
 assert.equal(data.enrollment.enrollmentId,enrollmentId);
 assert.equal(data.enrollment.version,version);
 const [event,...prior]=data.events;
 assert.equal(event.action,action);
 assert.equal(event.reason,fields.reason);
 assert.deepEqual(prior,previous?.events??[]);
 return data;
}

async function enroll(page,selected,person,today){
 const loading=responseFor(page,plans,'GET');
 await enter(page,'Enroll member');
 assert.deepEqual((await read(loading)).plans,[selected]);
 const form=dialog(page,'Enroll member');
 await form.getByRole('combobox',{name:/^Plan/}).selectOption(selected.planId);
 const search=form.getByRole('searchbox',{name:'Find a member'});
 await search.fill(partyName);
 const member=form.getByRole('button',{name:new RegExp(person.partyId)}).filter({hasText:partyName});
 await member.waitFor();
 await search.press('Tab');
 await member.and(page.locator(':focus')).waitFor();
 await page.keyboard.press('Enter');
 const fields={planId:selected.planId,planVersion:selected.version,partyId:person.partyId,partyVersion:person.version,
  startsOn:today,endsOn:addDays(today,8),reason:'Local enrollment form 710'};
 await form.getByLabel(/^Start date/).fill(fields.startsOn);
 await form.getByLabel(/^End date/).fill(fields.endsOn);
 await form.getByLabel(/^Reason/).fill(fields.reason);
 const data=await mutate(page,'enroll',form,fields);
 const {enrollment,events:[first]}=data;
 assert.deepEqual(enrollment,{enrollmentId:enrollment.enrollmentId,planId:selected.planId,planName,planVersion:1,
  partyId:person.partyId,partyName,partyVersion:person.version,partyActive:true,version:1,
  startsOn:today,endsOn:fields.endsOn,cancelledOn:null,status:'active',access:true,renewalRequested:false,graceDays:0,dueOn:null});
 assert.equal(first.startsOn,today);
 assert.equal(first.endsOn,fields.endsOn);
 return data;
}

async function renew(page,initial){
 const {enrollment}=initial;
 const fields={expectedVersion:1,partyVersion:enrollment.partyVersion,planVersion:1,
  endsOn:addDays(enrollment.endsOn,12),reason:'Member requested extension 711'};
 const checking=responseFor(page,plans,'GET');
 await enter(page,'Renew membership');
 const form=dialog(page,'Renew membership');
 const {plans:current}=await read(checking);
 assert.equal(current[0].planId,enrollment.planId);
 assert.equal(current[0].active,true);
 await show(form,planName+' · Current plan version '+fields.planVersion);
 await form.getByLabel(/^New end date/).fill(fields.endsOn);
 await form.getByLabel(/^Reason/).fill(fields.reason);
 const data=await mutate(page,'renew',form,fields,initial);
 assert.deepEqual(data.enrollment,{...enrollment,version:2,endsOn:fields.endsOn});
 assert.equal(data.events[0].startsOn,addDays(enrollment.endsOn,1));
 assert.equal(data.events[0].endsOn,fields.endsOn);
 return data;
}

async function cancel(page,renewed){
 const fields={expectedVersion:2,reason:'Cancellation requested for local record 712'};
 await enter(page,'Cancel membership');
 const form=dialog(page,'Cancel membership');
 await form.getByLabel(/^Reason/).fill(fields.reason);
 const data=await mutate(page,'cancel',form,fields,renewed);
 assert.deepEqual(data.enrollment,{...renewed.enrollment,version:3,status:'cancelled',access:false,cancelledOn:data.asOf});
 assert.equal(data.events[0].startsOn,renewed.events[0].startsOn);
 assert.equal(data.events[0].endsOn,renewed.events[0].endsOn);
 return data;
}

async function reload(page,prior){
 const loading=responseFor(page,enrollments,'GET');
 await page.reload();
 const list=await read(loading);
 assert.deepEqual(list.enrollments,[prior.enrollment]);
 const pending=responseFor(page,enrollments+'/'+prior.enrollment.enrollmentId,'GET');
 await enter(page,'Open enrollment');
 const data=await detail(page,pending);
 assert.deepEqual(data.enrollment,prior.enrollment);
 assert.deepEqual(data.events,prior.events);
 return data;
}

async function denied(viewer,mobile,enrollmentId){
 if(mobile)await enter(viewer,'Menu, open navigation');
 const nav=viewer.getByRole('navigation',{name:'Workspace sections'});
 await button(nav,'People & organizations').waitFor();
 assert.equal(await nav.getByRole('button',{name:/^Membership/}).count(),0);
 const statuses=await viewer.evaluate(paths=>Promise.all(paths.map(async path=>(await fetch(path)).status)),
  [plans,enrollments,enrollments+'/'+enrollmentId]);
 assert.deepEqual(statuses,[403,403,403]);
 await noOverflow(viewer);
}

async function exercise(page,viewer,account,mobile,recipient,inbox,worker,helper,staff){
 await navigate(page,mobile,'People & organizations');
 const person=await createParty(page,'person',partyName);
 assert.deepEqual((await start(page,mobile)).plans,[]);
 const active=await plan(page);
 const today=await staffBoundary(staff,mobile,active);
 const initial=await enroll(staff,active,person,today);
 const renewed=await renew(staff,initial);
 await plan(page,active);
 // Retiring a plan closes it to renewals but preserves current coverage.
 const persisted=await reload(staff,renewed);
 assert.equal(persisted.enrollment.access,true);
 await button(staff,'Cancel membership').waitFor();
 assert.equal(await button(staff,'Renew membership').count(),0);
 const cancelled=await cancel(staff,persisted);
 await reload(staff,cancelled);
 for(const label of ['Renew membership','Cancel membership'])assert.equal(await button(staff,label).count(),0);
 await denied(viewer,mobile,cancelled.enrollment.enrollmentId);
 return {planCreated:true,enrolled:true,accessGranted:true,renewed:true,exactRetry:true,history:true,
  reloaded:true,retired:true,cancelled:true,accessBlocked:true,staffBoundary:true,viewerDenied:true,keyboard:true,noOverflow:true};
}

export async function runMembershipTerms(options){
 const journeys=[];
 let schemaVersion;
 for(const viewport of ['desktop','mobile']){
  const result=await runWorkspace(options,exercise,{includeMembership:true,includeStaff:true,includeStaffPage:true,viewports:[viewport]});
  assert.equal(result.cleanup,true);
  journeys.push(...result.journeys);
  schemaVersion=result.schemaVersion;
 }
 return {journeys,cleanup:true,schemaVersion};
}
