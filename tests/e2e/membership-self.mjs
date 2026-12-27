import assert from 'node:assert/strict';
import {noOverflow,responseFor} from './core-journey.mjs';
import {button,checkPanel,createParty,navigate,runWorkspace} from './core-workspace-browser.mjs';

const root='/api/membership',staffList=root+'/enrollments',self='/api/member-self/enrollments';
const planName='Workshop supporters',privateReason='Internal approval record 451';
const region=(page,name)=>page.getByRole('region',{name,exact:true});
const dialog=(page,name)=>page.getByRole('dialog',{name,exact:true});
const enter=(scope,label)=>button(scope,label).and(scope.locator('button:enabled')).press('Enter');
const show=(scope,text)=>scope.getByText(text,{exact:true}).waitFor();
const addDays=(date,days)=>new Date(Date.parse(date+'T00:00:00Z')+days*86400000).toISOString().slice(0,10);

async function read(pending){
 const response=await pending;
 assert.equal(response.status(),200,new URL(response.url()).pathname);
 return response.json();
}

async function post(page,path,body,status=200){
 const response=await page.evaluate(async({path,body})=>{
  const me=await (await fetch('/api/auth/me')).json();
  if(!me.csrfToken)throw new Error('Missing CSRF token');
  const headers={'Content-Type':'application/json','X-CSRF-Token':me.csrfToken};
  const result=await fetch(path,{method:'POST',headers,body:JSON.stringify({requestId:crypto.randomUUID(),...body})});
  return {status:result.status,data:result.ok?await result.json():null};
 },{path,body});
 assert.equal(response.status,status,path);
 return response.data;
}

async function prepare(owner,mobile){
 await navigate(owner,mobile,'People & organizations');
 const person=await createParty(owner,'person','Riley Morgan');
 const other=await createParty(owner,'person','Avery Brooks');
 const {planId}=await post(owner,root+'/plans',{expectedVersion:0,name:planName,description:'Private plan notes',active:true,graceDays:0});
 const {asOf}=await owner.evaluate(async path=>(await fetch(path+'?page=1')).json(),staffList);
 const startsOn=asOf,endsOn=addDays(asOf,10);
 const enroll=party=>post(owner,staffList,{planId,planVersion:1,partyId:party.partyId,partyVersion:party.version,
  startsOn,endsOn,reason:privateReason});
 const {enrollmentId}=await enroll(person);
 const unrelated=await enroll(other);
 const path=staffList+'/'+enrollmentId;
 const loading=responseFor(owner,staffList,'GET');
 await navigate(owner,mobile,'Membership');
 const list=await read(loading);
 assert.equal(list.enrollments.length,2);
 const row=owner.getByRole('list',{name:'Enrollments'}).getByRole('listitem').filter({hasText:person.displayName});
 const opening=responseFor(owner,path,'GET');
 await enter(row,'Open enrollment');
 const {enrollment}=await read(opening);
 assert.equal(enrollment.enrollmentId,enrollmentId);
 assert.equal(enrollment.renewalRequested,false);
 assert.equal(enrollment.access,true);
 return {path,access:path+'/access',request:self+'/'+enrollmentId+'/renewal-request',enrollmentId,startsOn,endsOn,
  person,other,unrelated:unrelated.enrollmentId};
}

async function assign(owner,fixture,identityId,assigned){
 const {path,access,enrollmentId}=fixture;
 const expectedTermVersion=assigned?1:2;
 if(!assigned){
  const checking=responseFor(owner,path,'GET'),loading=responseFor(owner,access,'GET');
  await enter(owner,'Refresh enrollment');
  assert.equal((await read(checking)).enrollment.version,expectedTermVersion);
  assert.equal((await read(loading)).helpers.find(item=>item.identityId===identityId).assigned,true);
 }
 const panel=region(owner,'Member access');
 const helper=panel.getByRole('listitem').filter({hasText:identityId});
 const label=assigned?'Grant access':'Revoke access';
 await enter(helper,label);
 const form=dialog(owner,label);
 const reason=assigned?'Verified local member identity':'Member requested access removal';
 await form.getByLabel(/^Reason/).fill(reason);
 if(assigned)await checkPanel(owner,form);
 const posting=responseFor(owner,access,'POST'),loading=responseFor(owner,access,'GET');
 await enter(form,assigned?'Confirm grant':'Confirm revocation');
 const response=await posting,result=await read(response);
 const {requestId}=result;
 assert.deepEqual(response.request().postDataJSON(),{requestId,identityId,assigned,expectedTermVersion,expectedVersion:assigned?0:1,reason});
 assert.deepEqual(result,{requestId,enrollmentId,identityId,assigned,version:assigned?1:2,replayed:false});
 const {helpers}=await read(loading);
 assert.deepEqual(helpers.find(item=>item.identityId===identityId),{identityId,displayName:'Browser helper',version:result.version,assigned});
 await button(helper,assigned?'Revoke access':'Grant access').waitFor();
 await noOverflow(owner);
}

async function summary(page,fixture,data,version,requested,requestVersion){
 const {enrollmentId,startsOn,endsOn,person,other,unrelated}=fixture;
 assert.match(data.asOf,/^\d{4}-\d{2}-\d{2}$/);
 assert.deepEqual(data,{asOf:data.asOf,enrollments:[{enrollmentId,assignmentVersion:1,version,planName,startsOn,endsOn,graceDays:0,
  renewable:true,requested,requestVersion}]});
 const row=page.getByRole('listitem').filter({hasText:planName});
 await button(row,requested?'Withdraw request':'Request renewal').waitFor();
 const text=await row.innerText();
 for(const value of [startsOn,endsOn,enrollmentId])assert.ok(text.includes(value));
 for(const value of [privateReason,person.partyId,other.partyId,other.displayName,unrelated,'Private plan notes'])assert.ok(!text.includes(value));
 if(requested)await show(row,'Renewal requested');
 else assert.equal(await row.getByText('Renewal requested',{exact:true}).count(),0);
 await noOverflow(page);
 return row;
}

async function refresh(page,fixture,version){
 await page.bringToFront();
 const loading=responseFor(page,self,'GET');
 await enter(page,'Refresh memberships');
 return summary(page,fixture,await read(loading),version,false,0);
}

async function change(page,row,fixture,expectedTermVersion,requested,loseReply=false){
 const {request,enrollmentId}=fixture;
 const label=requested?'Request renewal':'Withdraw request';
 const submit=requested?'Confirm request':'Confirm withdrawal';
 await enter(row,label);
 const form=dialog(page,label);
 const expectedRequestVersion=requested?0:1;
 let first;
 if(loseReply){
  await checkPanel(page,form);
  // Persist the real request, dropping just the reply to the member.
  await page.route('**'+request,async route=>{
   const response=await route.fetch();
   first={status:response.status(),body:route.request().postDataJSON(),result:await response.json()};
   await route.abort('failed');
  },{times:1});
  await enter(form,submit);
  await form.getByRole('alert').filter({hasText:'Save unconfirmed.'}).waitFor();
  assert.equal(first.status,200);
  assert.equal(first.result.replayed,false);
 }
 const posting=responseFor(page,request,'POST'),loading=responseFor(page,self,'GET');
 await enter(form,loseReply?'Retry save':submit);
 const response=await posting,result=await read(response);
 const body=response.request().postDataJSON();
 const {requestId}=result;
 assert.deepEqual(body,{requestId,assignmentVersion:1,expectedTermVersion,expectedRequestVersion,requested});
 assert.deepEqual(result,{requestId,enrollmentId,requested,requestVersion:expectedRequestVersion+1,replayed:loseReply});
 if(first){
  assert.deepEqual(body,first.body);
  assert.deepEqual(result,{...first.result,replayed:true});
 }
 await form.waitFor({state:'hidden'});
 const updated=await summary(page,fixture,await read(loading),expectedTermVersion,requested,result.requestVersion);
 return {row:updated,body};
}

async function pending(staff,fixture,requested,version){
 const data=await staff.evaluate(async path=>(await fetch(path+'/renewal-request')).json(),fixture.path);
 assert.deepEqual(data,{requested,version});
}

async function renew(staff,mobile,fixture){
 const {path,person,enrollmentId,endsOn}=fixture;
 const loading=responseFor(staff,staffList,'GET');
 await navigate(staff,mobile,'Membership');
 const {enrollments}=await read(loading);
 assert.deepEqual(enrollments.filter(item=>item.renewalRequested).map(item=>item.enrollmentId),[enrollmentId]);
 const rows=staff.getByRole('list',{name:'Enrollments'}).getByRole('listitem');
 const row=rows.filter({hasText:person.displayName});
 await show(row,'Renewal requested');
 assert.equal(await rows.filter({hasText:'Renewal requested'}).count(),1);
 const opening=responseFor(staff,path,'GET');
 await enter(row,'Open enrollment');
 const {enrollment}=await read(opening);
 assert.equal(enrollment.renewalRequested,true);
 assert.equal(enrollment.version,1);
 assert.equal(enrollment.endsOn,endsOn);
 await pending(staff,fixture,true,1);
 const panel=region(staff,'Enrollment details');
 await show(panel,'Renewal requested');
 assert.equal(await region(staff,'Member access').count(),0);
 await enter(panel,'Renew membership');
 const form=dialog(staff,'Renew membership');
 await show(form,planName+' · Current plan version 1');
 const extended=addDays(endsOn,14);
 await form.getByLabel(/^New end date/).fill(extended);
 await form.getByLabel(/^Reason/).fill('Reviewed member request 452');
 const posting=responseFor(staff,path+'/renew','POST'),refresh=responseFor(staff,path,'GET');
 await enter(form,'Confirm renewal');
 assert.equal((await read(posting)).version,2);
 const data=await read(refresh);
 assert.deepEqual(data.enrollment,{...enrollment,version:2,endsOn:extended,renewalRequested:false});
 await show(region(staff,'Term history'),'Reviewed member request 452');
 assert.equal(await panel.getByText('Renewal requested',{exact:true}).count(),0);
 await pending(staff,fixture,false,2);
 await noOverflow(staff);
 return {...fixture,endsOn:extended};
}

async function exercise(owner,viewer,account,mobile,recipient,inbox,worker,helper,staff){
 const fixture=await prepare(owner,mobile);
 const identityId=account.helper.identityId;
 await helper.bringToFront();
 await helper.getByRole('heading',{name:'Event check-in',exact:true}).waitFor();
 const entering=responseFor(helper,self,'GET');
 await enter(helper,'My memberships');
 assert.deepEqual((await read(entering)).enrollments,[]);
 await show(helper,'No active memberships');
 const denied=await helper.evaluate(paths=>Promise.all(paths.map(async path=>(await fetch(path)).status)),
  [staffList,fixture.path,fixture.access,fixture.path+'/renewal-request','/api/crm/parties']);
 assert.deepEqual(denied,[403,403,403,403,403]);

 await assign(owner,fixture,identityId,true);
 const initial=await refresh(helper,fixture,1);
 await change(helper,initial,fixture,1,true,true);
 const renewed=await renew(staff,mobile,fixture);
 const current=await refresh(helper,renewed,2);
 const again=await change(helper,current,renewed,2,true);
 await pending(staff,fixture,true,2);
 const withdrawn=await change(helper,again.row,renewed,2,false);
 await pending(staff,fixture,false,2);

 // Without a manual refresh, the visible page must discard a revoked grant.
 await assign(owner,renewed,identityId,false);
 await helper.bringToFront();
 await helper.getByText('No active memberships',{exact:true}).waitFor({timeout:45000});
 assert.equal(await helper.getByText(planName,{exact:false}).count(),0);
 await post(helper,fixture.request,withdrawn.body,404);
 const list=responseFor(helper,self,'GET');
 await enter(helper,'Refresh memberships');
 assert.deepEqual((await read(list)).enrollments,[]);
 await noOverflow(helper);
 return {granted:true,scoped:true,requested:true,exactRetry:true,staffTag:true,renewed:true,
  requestCleared:true,withdrawn:true,revoked:true,replayDenied:true,keyboard:true,noOverflow:true};
}

export async function runMembershipSelf(options){
 const journeys=[];
 let schemaVersion;
 for(const viewport of ['desktop','mobile']){
  const result=await runWorkspace(options,exercise,{includeMembership:true,includeEvents:true,includeHelper:true,
   includeStaff:true,includeStaffPage:true,viewports:[viewport]});
  assert.equal(result.cleanup,true);
  journeys.push(...result.journeys);
  schemaVersion=result.schemaVersion;
 }
 return {journeys,cleanup:true,schemaVersion};
}
