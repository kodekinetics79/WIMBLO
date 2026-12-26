import assert from 'node:assert/strict';
import {openPeople,noOverflow,responseFor} from './core-journey.mjs';
import {button,checkPanel,createParty,navigate,runWorkspace} from './core-workspace-browser.mjs';

const policy='/api/intelligence/policy',priorities='/api/intelligence/priorities';
const region=(page,name='Intelligence')=>page.getByRole('region',{name,exact:true});
const enter=(scope,label)=>button(scope,label).and(scope.locator('button:enabled')).press('Enter');
const show=(scope,text)=>scope.getByText(text,{exact:true}).waitFor();
async function read(pending,status=200){
 const response=await pending;
 assert.equal(response.status(),status,new URL(response.url()).pathname);
 if(status===200)return response.json();
}
async function fixture(page,path,method,values){
 const result=await page.evaluate(async({path,method,values})=>{
  const me=await (await fetch('/api/auth/me')).json();
  if(!me.csrfToken)throw new Error('Missing CSRF token');
  const body=method==='POST'?{taskId:crypto.randomUUID(),...values}:values;
  const response=await fetch(path,{method,headers:{'Content-Type':'application/json','X-CSRF-Token':me.csrfToken},body:JSON.stringify(body)});
  return {status:response.status,task:response.ok?(await response.json()).task:null};
 },{path,method,values});
 assert.equal(result.status,method==='POST'?201:200,path);
 return result.task;
}
async function change(page,enabled,version){
 const label=enabled?'Turn on priorities':'Turn off priorities';
 const form=page.getByRole('dialog',{name:label,exact:true});
 await enter(page,label);
 await button(form,'Go back').and(page.locator(':focus')).waitFor();
 const confirm=enabled?'Confirm enable':'Confirm disable';
 let first;
 if(enabled){
  await checkPanel(page,form);
  await page.route('**'+policy,async route=>{
   if(route.request().method()!=='POST')return route.continue();
   const response=await route.fetch();
   first={status:response.status(),body:route.request().postDataJSON(),receipt:await response.json()};
   await route.abort('failed');
  },{times:1});
  await enter(form,confirm);await region(page).getByRole('alert').filter({hasText:'Save unconfirmed'}).waitFor();
  assert.equal(first.status,200);assert.equal(first.receipt.replayed,false);
 }
 const action=responseFor(page,policy,'POST'),checking=responseFor(page,policy,'GET');
 const loading=enabled?responseFor(page,priorities,'GET'):null;
 await enter(enabled?page:form,enabled?'Retry save':confirm);
 const response=await action,receipt=await read(response),body=response.request().postDataJSON();
 assert.deepEqual(body,{enabled,expectedVersion:version,requestId:receipt.requestId});
 assert.deepEqual(receipt,{requestId:body.requestId,version:version+1,enabled,replayed:enabled});
 if(enabled){assert.deepEqual(body,first.body);assert.deepEqual(receipt,{...first.receipt,replayed:true});}
 const fresh=await read(checking);
 assert.deepEqual(fresh,{enabled,version:version+1,changedAt:fresh.changedAt,provider:'disabled'});
 assert.ok(Number.isFinite(Date.parse(fresh.changedAt)));
 await show(region(page),enabled?'Priorities on':'Priorities off');
 if(loading)return read(loading);
}

async function inspect(page,list,task){
 assert.equal(list.policyVersion,1);assert.equal(list.page,1);assert.equal(list.hasMore,false);
 assert.equal(list.items.length,1);
 const [entry]=list.items;
 assert.equal(entry.taskId,task.taskId);assert.equal(entry.taskVersion,task.version);
 assert.equal(entry.title,task.title);assert.equal(entry.priority,'overdue');assert.equal(entry.basis,'past_due');
 const panel=region(page,'My priorities'),row=panel.getByRole('listitem');
 await show(row,task.title);
 await row.locator('.intel-date time[datetime="'+entry.dueAt+'"]').waitFor();
 await show(row,'Overdue');
 const details=row.getByText('Source details',{exact:true});
 assert.equal(await row.getByText(task.taskId,{exact:true}).isVisible(),false);
 await details.press('Enter');
 await show(row,task.taskId);
 await show(row,entry.dueAt.slice(0,-1).replace('T',' ')+' UTC');
 await noOverflow(page);
 await details.press('Enter');
 assert.equal(await row.getByText(task.taskId,{exact:true}).isVisible(),false);
 assert.ok(!(await panel.innerText()).includes(entry.proof));
 await noOverflow(page);return row;
}
async function exercise(owner,viewer,account,mobile,recipient,inbox,worker,helper,staff){
 await openPeople(owner,mobile);
 const party=await createParty(owner,'person','Workshop coordinator');
 const base='/api/crm/subjects/'+party.partyId+'/tasks';
 const create=(ownerIdentityId,title,dueAt)=>fixture(owner,base,'POST',{title,details:'Internal workshop planning',dueAt,reminderAt:null,ownerIdentityId});
 const mine=await create(account.owner.identityId,'Prepare workshop schedule','2025-02-02T12:34:56.789Z');
 const theirs=await create(account.staff.identityId,'Check equipment list','2025-02-01T20:00:03.456Z');
 await create(account.owner.identityId,'Undated work',null);
 if(mobile)await button(viewer,'Menu, open navigation').click();
 assert.equal(await viewer.getByRole('navigation',{name:'Workspace sections'}).getByRole('button',{name:/^Intelligence/}).count(),0);
 assert.equal(await viewer.evaluate(async path=>(await fetch(path)).status,policy),403);
 const before=responseFor(owner,policy,'GET');
 await navigate(owner,mobile,'Intelligence');
 assert.deepEqual(await read(before),{version:0,enabled:false,changedAt:null,provider:'disabled'});
 await show(region(owner),'No external AI provider is enabled.');
 await enter(owner,'Turn on priorities');
 const form=owner.getByRole('dialog',{name:'Turn on priorities'});
 await enter(form,'Go back');await show(region(owner),'Priorities off');
 const initial=await change(owner,true,0);
 const row=await inspect(owner,initial,mine);
 assert.ok(!(await region(owner).innerText()).includes(theirs.title));
 const endpoint=priorities+'/'+mine.taskId;
 const checking=responseFor(owner,endpoint,'GET');
 await enter(row,'Verify source');
 const verified=await read(checking);
 assert.equal(verified.item.taskId,mine.taskId);assert.equal(verified.policyVersion,1);
 await show(row,'Source verified');await row.locator('time[datetime="'+verified.verifiedAt+'"]').waitFor();
 assert.equal(await row.locator('[role="status"]').evaluate(node=>
  node.getAnimations().every(animation=>animation.effect.getKeyframes().every(frame=>Number(frame.opacity??1)===1))
 ),true,'Source feedback must retain full text contrast throughout the animation');
 await checkPanel(owner,region(owner,'My priorities'),{alignStart:true});

 await staff.emulateMedia({reducedMotion:'reduce'});
 const staffLoad=responseFor(staff,priorities,'GET');await navigate(staff,mobile,'Intelligence Read-only');
 const staffRow=await inspect(staff,await read(staffLoad),theirs);
 assert.equal(await button(staff,'Turn off priorities').count(),0);
 assert.ok(!(await region(staff).innerText()).includes(mine.title));
 await enter(staffRow,'Verify source');await show(staffRow,'Source verified');
 assert.equal(await staffRow.locator('[role="status"]').evaluate(node=>node.getAnimations({subtree:true}).length),0);
 await navigate(owner,mobile,'People & organizations');
 await region(owner).waitFor({state:'hidden'});
 const returning=responseFor(owner,priorities,'GET');
 await navigate(owner,mobile,'Intelligence');
 const current=await inspect(owner,await read(returning),mine);
 // Edit the original Core task only after the check leaves the page.
 await owner.route('**'+endpoint+'?*',async route=>{
  await fixture(owner,'/api/crm/tasks/'+mine.taskId,'PATCH',{expectedVersion:mine.version,title:'Revised workshop schedule'});
  await route.continue();
 },{times:1});
 const stale=responseFor(owner,endpoint,'GET');
 await enter(current,'Verify source');await read(stale,409);
 await region(owner).getByRole('alert').filter({hasText:'changed'}).waitFor();
 assert.equal(await region(owner).getByText(mine.title,{exact:true}).count(),0);
 const refreshed=responseFor(owner,priorities,'GET');
 await enter(owner,'Refresh priorities');await inspect(owner,await read(refreshed),{...mine,title:'Revised workshop schedule',version:mine.version+1});
 await change(owner,false,1);
 await staff.getByText('Priorities off',{exact:true}).waitFor({timeout:32000});
 for(const page of [owner,staff]){
  assert.equal(await region(page,'My priorities').count(),0);
  assert.equal(await region(page).getByRole('listitem').count(),0);
  await noOverflow(page);
 }
 return {optIn:true,exactRetry:true,ownTasks:true,sourceVerified:true,staleDenied:true,optOut:true,staffCleared:true,
  viewerDenied:true,providerDisabled:true,reducedMotion:true,keyboard:true,noOverflow:true,coreReturn:true};
}
export async function runIntelligencePriorities(options){
 // Three sign-ins per viewport. Isolate the fixtures so each app keeps
 // the normal production limits for password and MFA requests.
 const journeys=[];
 for(const viewport of ['desktop','mobile']){
  const result=await runWorkspace(options,exercise,{includeIntelligence:true,includeStaff:true,includeStaffPage:true,viewports:[viewport]});
  assert.equal(result.cleanup,true);
  journeys.push(...result.journeys);
 }
 return {cleanup:true,journeys};
}
