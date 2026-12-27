import assert from 'node:assert/strict';
import {noOverflow,responseFor} from './core-journey.mjs';
import {button,checkPanel,createParty,navigate,runWorkspace} from './core-workspace-browser.mjs';

const root='/api/service',queues=root+'/queues',cases=root+'/cases';
const subject='Workshop room access',partyName='Riley Morgan';
const dialog=(page,name)=>page.getByRole('dialog',{name,exact:true});
const region=(page,name)=>page.getByRole('region',{name,exact:true});
const enter=(scope,label)=>button(scope,label).and(scope.locator('button:enabled')).press('Enter');
const show=(scope,text)=>scope.getByText(text,{exact:true}).waitFor();
const path=id=>cases+'/'+id;
const commands={
 create:['New case','Create case','open','Initial workshop inquiry'],
 move:['Move case','Confirm move','open','Route to the facilities team'],
 assign:['Assign owner','Confirm assignment','open','Assign to workshop coordinator'],
 wait:['Mark waiting','Confirm waiting','waiting','Awaiting room access confirmation'],
 resume:['Resume case','Confirm resume','open','Room access details received'],
 close:['Close case','Confirm closure','closed','Workshop room access confirmed'],
 reopen:['Reopen case','Confirm reopening','open','A second room requires review']
};

async function read(pending){
 const response=await pending;
 assert.equal(response.status(),200,new URL(response.url()).pathname);
 return response.json();
}

async function openQueues(page){
 const service=region(page,'Service'),tab=button(service,'Queues'),panel=region(page,'Queues');
 // A background load that finishes moves focus to the results, so a key press before then is lost.
 await service.getByText('Loading service records…',{exact:true}).waitFor({state:'hidden'});
 await tab.and(service.locator('button:enabled')).first().press('Enter');
 await Promise.race([
  panel.getByRole('heading',{name:'Queues',exact:true}).waitFor(),
  service.getByRole('alert').waitFor()
 ]);
 const error=service.getByRole('alert');
 if(await error.isVisible())throw new Error('Queues failed to load: '+await error.innerText());
 return panel;
}

async function createQueue(page,name,description){
 const queuesPanel=region(page,'Queues');
 await button(queuesPanel,'New queue').and(queuesPanel.locator('button:enabled')).waitFor();
 await enter(queuesPanel,'New queue');
 const form=dialog(page,'New queue');
 const title=form.getByLabel(/^Queue name/);
 await title.fill(name);
 await title.press('Tab');
 const notes=form.getByLabel(/^Description/);
 await notes.and(page.locator(':focus')).waitFor();
 await notes.fill(description);
 const posting=responseFor(page,queues,'POST'),loading=responseFor(page,queues,'GET');
 await enter(form,'Save queue');
 const response=await posting,result=await read(response);
 const {queueId,requestId}=result;
 assert.deepEqual(response.request().postDataJSON(),{requestId,expectedVersion:0,name,description,active:true,targetHours:null});
 assert.deepEqual(result,{requestId,queueId,version:1,active:true,replayed:false});
 const queue=(await read(loading)).queues.find(item=>item.queueId===queueId);
 assert.deepEqual(queue,{queueId,name,description,active:true,targetHours:null,version:1});
 await form.waitFor({state:'hidden'});
 await show(page,name);
 await noOverflow(page);
 return queue;
}

async function prepare(page,mobile){
 await navigate(page,mobile,'People & organizations');
 const person=await createParty(page,'person',partyName);
 const listing=responseFor(page,cases,'GET');
 await navigate(page,mobile,'Service');
 assert.deepEqual(await read(listing),{cases:[],page:1,hasMore:false});
 const queuesPanel=await openQueues(page);
 const intake=await createQueue(page,'Workshop help','Initial workshop questions');
 const destination=await createQueue(page,'Facilities','Room access requests');
 const loading=responseFor(page,cases,'GET');
 await enter(region(page,'Service'),'Cases');
 await button(region(page,'Service'),'Cases').and(page.locator('[aria-pressed="true"]')).waitFor();
 assert.deepEqual((await read(loading)).cases,[]);
 const service=region(page,'Service');
 const newCase=button(service,'New case');
 await newCase.waitFor({state:'visible'});
 await newCase.click();
 const form=dialog(page,'New case');
 await form.waitFor();
 const title=form.getByLabel(/^Subject/);
 await title.waitFor();
 await title.fill(subject);
 const picker=form.getByRole('combobox',{name:/^Queue/});
 await picker.locator('option[value="'+intake.queueId+'"]').waitFor({state:'attached'});
 await title.press('Tab');
 await picker.and(page.locator(':focus')).waitFor();
 await picker.selectOption(intake.queueId);
 const search=form.getByRole('searchbox',{name:/^Find a contact/});
 await search.fill(partyName);
 const member=form.getByRole('button',{name:new RegExp(person.partyId)}).filter({hasText:partyName});
 await member.waitFor();
 await search.press('Tab');
 await member.and(page.locator(':focus')).waitFor();
 await page.keyboard.press('Enter');
 await form.getByLabel(/^Reason/).fill(commands.create[3]);
 await checkPanel(page,form);
 return {person,intake,destination};
}

async function verify(page,pending,expected){
 const data=await read(pending);
 assert.deepEqual(data,expected);
 const panel=region(page,'Case details');
 const status=expected.case.status;
 await panel.getByText(status[0].toUpperCase()+status.slice(1),{exact:true}).first().waitFor();
 if(expected.case.ownerIdentityId)await panel.locator('code').filter({hasText:expected.case.ownerIdentityId}).first().waitFor();
 const rows=region(page,'Case history').getByRole('listitem');
 await rows.nth(expected.events.length-1).waitFor();
 assert.equal(await rows.count(),expected.events.length);
 for(const [i,event] of expected.events.entries())await show(rows.nth(i),event.reason);
 await noOverflow(page);
 return data;
}

async function save(page,action,fixture,actor,prior=null){
 const [label,submit,status,reason]=commands[action];
 const {intake,destination,person,staffId}=fixture;
 const form=dialog(page,label);
 const queue=action==='create'?intake:destination;
 const {queueId,name:queueName,version:queueVersion}=queue;
 const ownerIdentityId=action==='assign'?staffId:prior?.case.ownerIdentityId??null;
 const expectedVersion=prior?.case.version??0,version=expectedVersion+1;
 const endpoint=prior?path(prior.case.caseId)+'/'+action:cases;
 const fields=prior?{expectedVersion,reason}:{partyId:person.partyId,partyVersion:person.version,queueId,queueVersion,subject,reason};
 if(prior){
  await enter(page,label);
  if(action==='move'){
   await form.getByRole('combobox',{name:/^Destination queue/}).selectOption(queueId);
   Object.assign(fields,{queueId,queueVersion});
  }
  if(action==='assign'){
   await form.getByRole('combobox',{name:/^Owner/}).selectOption(staffId);
   fields.ownerIdentityId=staffId;
  }
  await form.getByLabel(/^Reason/).fill(reason);
 }
 let first;
 if(action==='assign'){
  // The local assignment commits, but its reply does not reach the browser.
  await page.route('**'+endpoint,async route=>{
   const response=await route.fetch();
   first={status:response.status(),body:route.request().postDataJSON(),result:await response.json()};
   await route.abort('failed');
  },{times:1});
  await enter(form,submit);
  await form.getByRole('alert').filter({hasText:'Save unconfirmed.'}).waitFor();
  assert.equal(first.status,200);
  assert.equal(first.result.replayed,false);
  await enter(form,'Keep for retry');
  await form.waitFor({state:'hidden'});
  await enter(page,'Resume save');
 }
 const posting=responseFor(page,endpoint,'POST');
 await enter(form,first?'Retry save':submit);
 const response=await posting,result=await read(response);
 const {requestId}=result,caseId=prior?.case.caseId??result.caseId;
 const loading=responseFor(page,path(caseId),'GET');
 const body=response.request().postDataJSON();
 assert.deepEqual(body,{requestId,...fields});
 assert.deepEqual(result,{requestId,caseId,version,action,replayed:Boolean(first)});
 if(first){
  assert.deepEqual(first.body,body);
  assert.deepEqual(result,{...first.result,replayed:true});
 }
 await form.waitFor({state:'hidden'});
 const detail=await loading;
 assert.equal(new URL(detail.url()).pathname,path(caseId));
 const {updatedAt}=(await read(detail)).case;
 assert.ok(Number.isFinite(Date.parse(updatedAt)));
 const common={version,status,queueId,queueName,queueVersion,ownerIdentityId,dueAt:null,escalated:false};
 const record={...common,caseId,updatedAt,overdue:false,queueActive:true,ownerActive:Boolean(ownerIdentityId),
  partyId:person.partyId,partyName,partyActive:true,subject};
 const event={...common,action,reason,actorIdentityId:actor,at:updatedAt};
 return verify(page,detail,{case:record,events:[event,...(prior?.events||[])],page:1,hasMore:false});
}

async function staffReview(staff,mobile,moved,queue){
 const pending=responseFor(staff,cases,'GET');
 await navigate(staff,mobile,'Service');
 assert.deepEqual((await read(pending)).cases,[moved.case]);
 await enter(region(staff,'Service'),'Queues');
 await show(staff,queue.name);
 for(const label of ['New queue','Edit queue','Retire queue'])assert.equal(await button(staff,label).count(),0);
 const status=await staff.evaluate(async({queues,queue})=>{
  const me=await (await fetch('/api/auth/me')).json();
  const headers={'Content-Type':'application/json','X-CSRF-Token':me.csrfToken};
  const body=JSON.stringify({name:queue.name,description:queue.description,expectedVersion:1,active:false,requestId:crypto.randomUUID()});
  const response=await fetch(queues+'/'+queue.queueId,{method:'POST',headers,body});
  return [me.membership.role,Boolean(me.csrfToken),response.status];
 },{queues,queue});
 assert.deepEqual(status,['staff',true,403]);
 await enter(region(staff,'Service'),'Cases');
 const loading=responseFor(staff,path(moved.case.caseId),'GET');
 await enter(staff,'Open case');
 await verify(staff,loading,moved);
 await enter(staff,'Mark waiting');
 await dialog(staff,'Mark waiting').getByLabel(/^Reason/).fill('Outdated review before assignment');
}

async function conflict(staff,assigned){
 const endpoint=path(assigned.case.caseId);
 const posting=responseFor(staff,endpoint+'/wait','POST');
 const form=dialog(staff,'Mark waiting');
 await enter(form,'Confirm waiting');
 const response=await posting;
 assert.equal(response.request().postDataJSON().expectedVersion,assigned.case.version-1);
 assert.equal(response.status(),409);
 await form.waitFor({state:'hidden'});
 await staff.getByRole('alert').filter({hasText:'Case or queue changed.'}).waitFor();
 const loading=responseFor(staff,endpoint,'GET');
 await enter(staff,'Reload');
 await verify(staff,loading,assigned);
}

async function persisted(staff,latest){
 // The case list may arrive before queue choices. Editing a filter during
 // that interval used to cancel the outstanding queue request permanently.
 const workspace=region(staff,'Service');
 const hold=Promise.withResolvers();
 await staff.route(url=>url.pathname===queues,async route=>{
  await hold.promise;
  await route.continue();
 },{times:1});
 const waiting=staff.waitForRequest(req=>new URL(req.url()).pathname===queues);
 const loading=responseFor(staff,cases,'GET');
 try{
  await staff.reload();
  await waiting;
  assert.deepEqual((await read(loading)).cases,[latest.case]);
  for(const name of ['Owner','Queue']){
   const control=workspace.getByRole('combobox',{name,exact:true});
   await control.waitFor();
   assert.equal(await control.isDisabled(),true,name+' must wait for queue choices');
  }
 }finally{hold.resolve();}
 await workspace.getByRole('combobox',{name:/^Owner/}).selectOption('mine');
 await workspace.getByRole('combobox',{name:/^Status/}).selectOption('open');
 await workspace.getByRole('combobox',{name:/^Queue/}).selectOption(latest.case.queueId);
 const searching=responseFor(staff,cases,'GET');
 await enter(workspace,'Search');
 const response=await searching;
 const params=new URL(response.url()).searchParams;
 assert.equal(params.get('owner'),'mine');
 assert.equal(params.get('status'),'open');
 assert.equal(params.get('queueId'),latest.case.queueId);
 assert.deepEqual((await read(response)).cases,[latest.case]);
 const opening=responseFor(staff,path(latest.case.caseId),'GET');
 await enter(workspace,'Open case');
 await verify(staff,opening,latest);
}

async function denied(viewer,mobile,latest){
 if(mobile)await enter(viewer,'Menu, open navigation');
 const nav=viewer.getByRole('navigation',{name:'Workspace sections'});
 await button(nav,'People & organizations').waitFor();
 assert.equal(await nav.getByRole('button',{name:/^Service/}).count(),0);
 const result=await viewer.evaluate(async({queues,cases,endpoint,version})=>{
  const me=await (await fetch('/api/auth/me')).json();
  const headers={'Content-Type':'application/json','X-CSRF-Token':me.csrfToken};
  const body=JSON.stringify({requestId:crypto.randomUUID(),expectedVersion:version,reason:'Local role boundary check'});
  const reads=await Promise.all([queues,cases,endpoint].map(async item=>(await fetch(item)).status));
  const post=await fetch(endpoint+'/close',{method:'POST',headers,body});
  return [me.membership.role,Boolean(me.csrfToken),...reads,post.status];
 },{queues,cases,endpoint:path(latest.case.caseId),version:latest.case.version});
 assert.deepEqual(result,['viewer',true,403,403,403,403]);
 await noOverflow(viewer);
}

async function exercise(page,viewer,account,mobile,recipient,inbox,worker,helper,staff){
 const ownerId=account.owner.identityId,staffId=account.staff.identityId;
 const fixture={...await prepare(page,mobile),staffId};
 const initial=await save(page,'create',fixture,ownerId);
 const moved=await save(page,'move',fixture,ownerId,initial);
 await staffReview(staff,mobile,moved,fixture.destination);
 const assigned=await save(page,'assign',fixture,ownerId,moved);
 await conflict(staff,assigned);
 const waiting=await save(staff,'wait',fixture,staffId,assigned);
 const resumed=await save(staff,'resume',fixture,staffId,waiting);
 const closed=await save(staff,'close',fixture,staffId,resumed);
 for(const label of ['Move case','Assign owner','Mark waiting','Close case'])assert.equal(await button(staff,label).count(),0);
 const reopened=await save(staff,'reopen',fixture,staffId,closed);
 assert.deepEqual(reopened.events.map(event=>event.action),['reopen','close','resume','wait','assign','move','create']);
 await denied(viewer,mobile,reopened);
 await persisted(staff,reopened);
 return {queues:true,intake:true,moved:true,assigned:true,exactRetry:true,staleDenied:true,recovered:true,
  waiting:true,resumed:true,closed:true,reopened:true,reloaded:true,delayedQueues:true,history:true,staffBoundary:true,
  viewerDenied:true,keyboard:true,noOverflow:true};
}

export async function runServiceCases(options){
 const journeys=[];
 let schemaVersion;
 for(const viewport of ['desktop','mobile']){
  const result=await runWorkspace(options,exercise,{includeService:true,includeStaff:true,includeStaffPage:true,viewports:[viewport]});
  assert.equal(result.cleanup,true);
  journeys.push(...result.journeys);
  schemaVersion=result.schemaVersion;
 }
 return {journeys,cleanup:true,schemaVersion};
}

export {prepare,save,verify};
