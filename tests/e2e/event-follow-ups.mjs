import assert from 'node:assert/strict';
import {openPeople,noOverflow,responseFor} from './core-journey.mjs';
import {button,checkPanel,createParty,navigate,runWorkspace} from './core-workspace-browser.mjs';

const events='/api/events';
const eventName='Local training session',title='Review training feedback',dueAt='2027-05-14T17:20:00.000Z';
const region=(page,name)=>page.getByRole('region',{name,exact:true});
const dialog=(page,name)=>page.getByRole('dialog',{name,exact:true});
const followUps=page=>region(page,'Attendee follow-ups');
const enter=(scope,label)=>button(scope,label).press('Enter');

async function json(pending,status=200){
 const response=await pending;
 assert.equal(response.status(),status,new URL(response.url()).pathname);
 return response.json();
}

async function submit(page,modal,label,path,status){
 const pending=responseFor(page,path,'POST');
 await enter(modal,label);
 const result=await json(pending,status);
 await modal.waitFor({state:'hidden'});
 return result;
}

async function attend(page,mobile){
 await openPeople(page,mobile);
 const person=await createParty(page,'person','Riley Morgan');
 await navigate(page,mobile,'Events');
 await enter(page,'New event');
 const form=dialog(page,'New event');
 await form.getByLabel(/^Event name/).fill(eventName);
 await form.getByLabel(/^Location/).fill('Training room');
 await form.getByLabel(/^Starts \(UTC\)/).fill('2027-05-12T14:30');
 await form.getByLabel(/^Ends \(UTC\)/).fill('2027-05-12T16:00');
 await form.getByLabel(/^Event capacity/).fill('1');
 await form.getByLabel(/^Ticket name 1/).fill('Workshop');
 await form.getByLabel(/^Ticket capacity 1/).fill('1');
 const {eventId}=await submit(page,form,'Create event',events,201);
 const path=events+'/'+eventId;
 await enter(page,'Register attendee');
 const register=dialog(page,'Register attendee');
 await register.getByRole('searchbox',{name:/Find a person/}).fill('Riley');
 await register.getByRole('button',{name:/Riley Morgan/}).filter({hasText:person.partyId}).press('Enter');
 const {registrationId}=await submit(page,register,'Register',path+'/registrations',201);
 const attendee=region(page,'Attendees').getByRole('listitem').filter({hasText:registrationId});
 await attendee.filter({hasText:'Confirmed'}).waitFor();
 assert.equal(await button(page,'Create follow-up').count(),0);
 const target=path+'/registrations/'+registrationId;
 await enter(attendee,'Check in');
 await submit(page,dialog(page,'Check in'),'Confirm check-in',target+'/check-in',200);
 await attendee.filter({hasText:'Checked in'}).waitFor();
 await enter(page,'Close event');
 const refresh=responseFor(page,path,'GET');
 await submit(page,dialog(page,'Close event'),'Confirm closure',path+'/close',200);
 const detail=await json(refresh);
 assert.equal(detail.event.status,'closed');
 const [registration]=detail.registrations;
 assert.equal(registration.registrationId,registrationId);
 assert.equal(registration.status,'checked_in');
 await page.getByText('Registration and check-in have ended.',{exact:true}).waitFor();
 return {person,path,eventId,registrationId,target:target+'/follow-up',expectedVersion:registration.version};
}

async function saved(page,pending,record,status){
 const {followUps:items}=await json(pending);
 assert.equal(items.length,1);
 const [item]=items;
 assert.deepEqual({...item,dueAt:new Date(item.dueAt).toISOString()},{...record,title,status,dueAt});
 const row=followUps(page).getByRole('listitem').filter({hasText:record.registrationId}).filter({hasText:title});
 await row.getByText(status==='completed'?'Completed':'Open',{exact:true}).waitFor();
 assert.ok((await row.innerText()).includes(record.taskId));
 assert.equal(new Date(await row.locator('time').getAttribute('datetime')).toISOString(),dueAt);
 assert.equal(await button(row,'Create follow-up').count(),0);
 await noOverflow(page);
}

async function assign(page,account,fixture){
 const {person,registrationId,eventId,path,target,expectedVersion}=fixture;
 const ownerIdentityId=account.owner.identityId;
 const row=followUps(page).getByRole('listitem').filter({hasText:person.displayName}).filter({hasText:registrationId});
 await enter(row,'Create follow-up');
 const form=dialog(page,'Create follow-up');
 await form.getByLabel(/^Task title/).fill(title);
 await page.keyboard.press('Tab');
 const owner=form.getByRole('combobox',{name:/^Assign to/});
 await owner.and(page.locator(':focus')).waitFor();
 await owner.selectOption(ownerIdentityId);
 assert.equal(await owner.locator('option').filter({hasText:'Browser viewer'}).count(),0);
 await form.getByLabel(/^Due \(UTC\)/).fill(dueAt.slice(0,16));
 await checkPanel(page,form);

 // Drop only the acknowledgement after the real service has processed the task.
 let first;
 await page.route('**'+target,async route=>{
  const response=await route.fetch();
  first={body:route.request().postDataJSON(),status:response.status(),result:await response.json()};
  await route.abort('failed');
 },{times:1});
 await enter(form,'Create task');
 await form.getByRole('alert').filter({hasText:'Save unconfirmed.'}).waitFor();
 assert.equal(first.status,200);
 assert.equal(first.result.replayed,false);
 assert.equal(first.body.expectedVersion,expectedVersion);
 assert.equal(first.body.title,title);
 assert.equal(first.body.ownerIdentityId,ownerIdentityId);
 assert.equal(new Date(first.body.dueAt).toISOString(),dueAt);
 assert.equal(first.result.eventId,eventId);
 assert.equal(first.result.registrationId,registrationId);
 assert.equal(first.result.requestId,first.body.requestId);
 const reading=responseFor(page,path+'/follow-ups','GET');
 const posting=responseFor(page,target,'POST');
 await enter(form,'Retry save');
 const response=await posting;
 assert.deepEqual(response.request().postDataJSON(),first.body);
 assert.deepEqual(await json(response),{...first.result,replayed:true});
 await form.waitFor({state:'hidden'});
 const record={registrationId,ownerIdentityId,taskId:first.result.taskId};
 await saved(page,reading,record,'open');
 return {record,body:first.body};
}

async function completeInCore(page,mobile,person,record){
 await openPeople(page,mobile);
 await page.locator('.party-list').getByRole('button').filter({hasText:person.displayName}).press('Enter');
 await page.getByRole('heading',{name:person.displayName,exact:true}).waitFor();
 const selector=page.getByRole('combobox',{name:'Saved task',exact:true});
 const taskPath='/api/crm/tasks/'+record.taskId;
 const reading=responseFor(page,taskPath,'GET');
 await selector.selectOption(record.taskId);
 const {task}=await json(reading);
 assert.equal(await selector.locator('option').filter({hasText:title}).count(),1);
 assert.equal(task.requiresWriterOwner,true);
 assert.equal(task.subjectId,person.partyId);
 assert.equal(task.title,title);
 assert.equal(task.ownerIdentityId,record.ownerIdentityId);
 assert.equal(task.status,'open');
 assert.equal(task.reminderAt,null);
 assert.equal(new Date(task.dueAt).toISOString(),dueAt);
 const editor=page.getByRole('form',{name:'Edit task details',exact:true});
 assert.equal(await editor.getByLabel('Task title',{exact:true}).inputValue(),title);
 assert.equal(await editor.getByRole('combobox',{name:'Task owner',exact:true}).inputValue(),record.ownerIdentityId);
 await editor.getByRole('combobox',{name:'Task status',exact:true}).selectOption('completed');
 const saving=responseFor(page,taskPath,'PATCH');
 await enter(editor,'Save task details');
 const {task:completed}=await json(saving);
 assert.equal(completed.requiresWriterOwner,true);
 assert.equal(completed.taskId,record.taskId);
 assert.equal(completed.status,'completed');
 await region(page,'Task details editor').getByRole('status').filter({hasText:'Task saved.'}).waitFor();
 await noOverflow(page);
}

async function verifyViewer(viewer,mobile,{path,target,registrationId},body){
 await navigate(viewer,mobile,'Events Read-only');
 const reading=responseFor(viewer,path,'GET');
 await enter(viewer,'Open '+eventName);
 const event=await json(reading);
 assert.ok(!JSON.stringify(event).includes(title));
 const attendee=region(viewer,'Attendees').getByRole('listitem').filter({hasText:registrationId});
 await attendee.getByText('Checked in',{exact:true}).waitFor();
 assert.equal(await followUps(viewer).count(),0);
 assert.equal(await button(viewer,'Create follow-up').count(),0);
 const denied=await viewer.evaluate(async({path,target,body})=>{
  const me=await (await fetch('/api/auth/me')).json();
  const headers={'Content-Type':'application/json','X-CSRF-Token':me.csrfToken};
  const list=await fetch(path+'/follow-ups');
  const create=await fetch(target,{method:'POST',headers,body:JSON.stringify({...body,requestId:crypto.randomUUID()})});
  return [me.membership.role,Boolean(me.csrfToken),list.status,create.status];
 },{path,target,body});
 assert.deepEqual(denied,['viewer',true,403,403]);
 await noOverflow(viewer);
}

async function exercise(page,viewer,account,mobile){
 const fixture=await attend(page,mobile);
 const {record,body}=await assign(page,account,fixture);
 await completeInCore(page,mobile,fixture.person,record);
 await navigate(page,mobile,'Events');
 await button(page,'Open '+eventName).waitFor();
 await page.reload();
 const reading=responseFor(page,fixture.path+'/follow-ups','GET');
 await enter(page,'Open '+eventName);
 await saved(page,reading,record,'completed');
 await checkPanel(page,followUps(page),{alignStart:true});
 await verifyViewer(viewer,mobile,fixture,body);
 return {checkedIn:true,closed:true,assigned:true,exactRetry:true,coreTask:true,completed:true,reloaded:true,viewerDenied:true,keyboard:true,noOverflow:true};
}

export function runEventFollowUps(options){
 return runWorkspace(options,exercise,{includeEvents:true});
}
