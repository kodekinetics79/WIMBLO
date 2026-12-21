import assert from 'node:assert/strict';
import {noOverflow,responseFor} from './core-journey.mjs';
import {button,checkPanel,navigate,runWorkspace} from './core-workspace-browser.mjs';
import {prepare,save,verify} from './service-cases.mjs';

const title='Check the resource calendar',dueAt='2028-03-14T16:25:00.000Z';
const region=(page,name)=>page.getByRole('region',{name,exact:true});
const followUp=page=>region(page,'Core follow-up');
const enter=(scope,label)=>button(scope,label).and(scope.locator('button:enabled')).press('Enter');
const path=id=>'/api/service/cases/'+id;
const taskPath=id=>'/api/crm/tasks/'+id;

async function read(pending){
 const response=await pending;
 assert.equal(response.status(),200,new URL(response.url()).pathname);
 return response.json();
}

async function open(page,detail){
 const url=path(detail.case.caseId);
 const loading=responseFor(page,url,'GET'),link=responseFor(page,url+'/task','GET');
 await enter(page,'Open case');
 await verify(page,loading,detail);
 return read(link);
}

async function linked(page,data,record){
 assert.deepEqual(data,{caseId:record.caseId,task:record.task});
 const panel=followUp(page);
 await panel.getByText(record.task.status==='completed'?'Completed':'Open',{exact:true}).waitFor();
 await panel.getByText(title,{exact:true}).waitFor();
 for(const id of [record.task.taskId,record.task.ownerIdentityId])await panel.locator('code').filter({hasText:id}).waitFor();
 await panel.locator('time[datetime="'+dueAt+'"]').waitFor();
 assert.equal(await button(panel,'Create follow-up').count(),0);
 await noOverflow(page);
}

async function create(staff,account,detail){
 const {caseId,version}=detail.case;
 const endpoint=path(caseId)+'/task';
 const ownerIdentityId=account.owner.identityId;
 await enter(followUp(staff),'Create follow-up');
 const form=staff.getByRole('dialog',{name:'Create follow-up',exact:true});
 await form.getByText(/Core viewers/).first().waitFor();
 const name=form.getByLabel(/^Task title/),due=form.getByLabel(/^Due \(UTC\)/);
 const assignee=form.getByRole('combobox',{name:/^Assign to/});
 assert.equal(await name.inputValue(),'');
 assert.equal(await due.inputValue(),'');
 await assignee.locator('option[value="'+ownerIdentityId+'"]').waitFor({state:'attached'});
 assert.equal(await assignee.inputValue(),'');
 assert.equal(await assignee.locator('option[value="'+account.viewer.identityId+'"]').count(),0);
 await name.fill(title);
 await name.press('Tab');
 await assignee.and(staff.locator(':focus')).waitFor();
 await assignee.selectOption(ownerIdentityId);
 await due.fill(dueAt.slice(0,16));
 await checkPanel(staff,form);

 // Drop the reply after the real server commits the linked task and receipt.
 let first;
 await staff.route('**'+endpoint,async route=>{
  const response=await route.fetch();
  first={body:route.request().postDataJSON(),status:response.status(),result:await response.json()};
  await route.abort('failed');
 },{times:1});
 await enter(form,'Confirm creation');
 await form.getByRole('alert').filter({hasText:'Save unconfirmed.'}).waitFor();
 assert.equal(first.status,200);
 const {requestId,taskId}=first.result;
 assert.deepEqual(first.body,{requestId,expectedVersion:version,title,ownerIdentityId,dueAt});
 assert.deepEqual(first.result,{requestId,caseId,taskId,version,replayed:false});
 await enter(form,'Keep for retry');
 await form.waitFor({state:'hidden'});
 await enter(staff,'Resume save');
 const posting=responseFor(staff,endpoint,'POST'),refresh=responseFor(staff,endpoint,'GET');
 await enter(form,'Retry save');
 const response=await posting;
 assert.deepEqual(response.request().postDataJSON(),first.body);
 assert.deepEqual(await read(response),{...first.result,replayed:true});
 await form.waitFor({state:'hidden'});
 const record={caseId,task:{taskId,title,ownerIdentityId,dueAt,status:'open'}};
 await linked(staff,await read(refresh),record);
 return {record,body:first.body};
}

function privacy(task,detail,record){
 const serialized=JSON.stringify(task);
 for(const item of [detail.case.caseId,detail.case.subject,detail.case.queueId,...detail.events.map(event=>event.reason)]){
  assert.ok(!serialized.includes(item),'Core task must omit private Service information');
 }
 assert.equal(task.taskId,record.task.taskId);
 assert.equal(task.subjectId,detail.case.partyId);
 assert.equal(task.ownerIdentityId,record.task.ownerIdentityId);
 assert.equal(task.title,title);
 assert.equal(task.status,record.task.status);
 assert.equal(task.details,null);
 assert.equal(task.reminderAt,null);
 assert.equal(task.requiresWriterOwner,true);
 assert.equal(new Date(task.dueAt).toISOString(),dueAt);
}

async function complete(owner,mobile,detail,record){
 await navigate(owner,mobile,'People & organizations');
 await owner.locator('.party-list').getByRole('button').filter({hasText:detail.case.partyName}).press('Enter');
 await owner.getByRole('heading',{name:detail.case.partyName,exact:true}).waitFor();
 const selector=owner.getByRole('combobox',{name:'Saved task',exact:true});
 const url=taskPath(record.task.taskId);
 const opening=responseFor(owner,url,'GET');
 await selector.selectOption(record.task.taskId);
 const {task}=await read(opening);
 privacy(task,detail,record);
 assert.equal(await selector.locator('option').filter({hasText:title}).count(),1);
 const editor=owner.getByRole('form',{name:'Edit task details',exact:true});
 assert.equal(await editor.getByLabel('Task title',{exact:true}).inputValue(),title);
 assert.equal(await editor.getByRole('combobox',{name:'Task owner',exact:true}).inputValue(),record.task.ownerIdentityId);
 await editor.getByRole('combobox',{name:'Task status',exact:true}).selectOption('completed');
 const saving=responseFor(owner,url,'PATCH');
 await enter(editor,'Save task details');
 const updated={...record,task:{...record.task,status:'completed'}};
 privacy((await read(saving)).task,detail,updated);
 await region(owner,'Task details editor').getByRole('status').filter({hasText:'Task saved.'}).waitFor();
 await noOverflow(owner);
 return updated;
}

async function permissions(page,body,detail,role){
 const result=await page.evaluate(async({endpoint,body})=>{
  const me=await (await fetch('/api/auth/me')).json();
  const headers={'Content-Type':'application/json','X-CSRF-Token':me.csrfToken};
  const read=await fetch(endpoint);
  const write=await fetch(endpoint,{method:'POST',headers,body:JSON.stringify({...body,requestId:crypto.randomUUID()})});
  return [me.membership.role,Boolean(me.csrfToken),read.status,write.status];
 },{endpoint:path(detail.case.caseId)+'/task',body});
 assert.deepEqual(result,role==='staff'?['staff',true,200,409]:['viewer',true,403,403]);
}

async function exercise(page,viewer,account,mobile,recipient,inbox,worker,helper,staff){
 const fixture=await prepare(page,mobile);
 const ownerId=account.owner.identityId;
 const intake=await save(page,'create',fixture,ownerId);
 const detail=await save(page,'move',fixture,ownerId,intake);
 await navigate(staff,mobile,'Service');
 assert.deepEqual(await open(staff,detail),{caseId:detail.case.caseId,task:null});
 const {record,body}=await create(staff,account,detail);
 await permissions(staff,body,detail,'staff');
 await permissions(viewer,body,detail,'viewer');
 const completed=await complete(page,mobile,detail,record);
 // The Core viewer sees the explicitly entered task only. The Service
 // linkage, subject and private case history stay behind Service access.
 const visible=await viewer.evaluate(async url=>{
  const response=await fetch(url);
  return {status:response.status,data:await response.json()};
 },taskPath(record.task.taskId));
 assert.equal(visible.status,200);
 privacy(visible.data.task,detail,completed);
 const endpoint=path(record.caseId)+'/task';
 const checking=responseFor(staff,endpoint,'GET');
 await enter(followUp(staff),'Refresh follow-up');
 await linked(staff,await read(checking),completed);
 // The original case version is still current after both Core mutations.
 const closed=await save(staff,'close',fixture,account.staff.identityId,detail);
 await staff.reload();
 await linked(staff,await open(staff,closed),completed);
 return {linked:true,exactRetry:true,noDuplicate:true,coreTask:true,completed:true,refreshed:true,
  closed:true,retained:true,staffCreated:true,viewerDenied:true,privacy:true,keyboard:true,noOverflow:true};
}

export async function runServiceTasks(options){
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
