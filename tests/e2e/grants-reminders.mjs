import assert from 'node:assert/strict';
import {noOverflow,openPeople,responseFor} from './core-journey.mjs';
import {button,checkPanel,createParty,navigate,runWorkspace} from './core-workspace-browser.mjs';

const grantName='Library renewal',milestoneName='Prepare report';
const dialog=(page,name)=>page.getByRole('dialog',{name,exact:true});

async function read(pending,expected){
 const response=await pending;
 assert.equal(response.status(),expected);
 return response.json();
}

async function createGrant(page,mobile){
 await openPeople(page,mobile);
 const funder=await createParty(page,'organization','Oak Library');
 await navigate(page,mobile,'Grants');
 await button(page,'New grant').click();
 const form=dialog(page,'New grant');
 await form.getByRole('searchbox',{name:/Funder/}).fill('Oak');
 await form.getByRole('list',{name:'Matching organizations'}).getByRole('button',{name:/Oak Library/}).click();
 await form.getByLabel(/^Grant name/).fill(grantName);
 await form.getByLabel(/^Currency/).fill('USD');
 await form.getByLabel(/^Requested amount/).fill('5000.00');
 await form.getByLabel(/^Application deadline/).fill('2030-06-30');
 const saved=responseFor(page,'/api/grants','POST');
 await button(form,'Create grant').click();
 const {grant}=await read(saved,201);
 assert.equal(grant.funderPartyId,funder.partyId);
 assert.equal(grant.name,grantName);
 await page.getByRole('heading',{name:grantName,exact:true}).waitFor();
 return {grant,funder};
}

async function createMilestone(page,grant,ownerIdentityId){
 // Tomorrow's deadline with two days' notice places the reminder inside the
 // delivery window immediately. It does not require changing the worker clock.
 const dueDate=new Date(Date.now()+86400000).toISOString().slice(0,10);
 await button(page,'Add milestone').click();
 const form=dialog(page,'Add milestone');
 await form.getByLabel(/^Name/).fill(milestoneName);
 await form.getByLabel(/^Kind/).selectOption('report');
 await form.getByLabel(/^Due date/).fill(dueDate);
 await form.getByLabel(/^Owner/).selectOption(ownerIdentityId);
 await form.getByLabel(/^Remind the owner/).fill('2');
 await checkPanel(page,form);
 const path='/api/grants/'+grant.grantId;
 const submitted=responseFor(page,path+'/milestones','POST'),refreshed=responseFor(page,path,'GET');
 await button(form,'Add milestone').click();
 const {milestone}=await read(submitted,201);
 assert.ok(milestone.milestoneId);
 assert.equal(milestone.grantId,grant.grantId);
 assert.equal(milestone.kind,'report');
 assert.equal(milestone.status,'open');
 assert.equal(milestone.name,milestoneName);
 assert.equal(milestone.ownerIdentityId,ownerIdentityId);
 assert.equal(milestone.reminderDaysBefore,2);
 assert.equal(milestone.dueDate,dueDate);
 const {milestones}=await read(refreshed,200);
 assert.equal(milestones.length,1);
 assert.equal(milestones[0].milestoneId,milestone.milestoneId);
 assert.equal(milestones[0].reminderDaysBefore,2);
 const row=page.getByRole('row').filter({has:page.getByRole('rowheader',{name:milestoneName,exact:true})});
 await row.getByRole('cell',{name:'Browser staff',exact:true}).waitFor();
 await row.getByRole('cell',{name:dueDate,exact:true}).waitFor();
 await noOverflow(page);
 return milestone;
}

async function verifyTask(page,funder,milestone){
 await page.getByRole('heading',{name:'People & organizations',exact:true}).waitFor();
 await page.locator('.party-list').getByRole('button').filter({hasText:funder.displayName}).click();
 await page.getByRole('heading',{name:funder.displayName,exact:true}).waitFor();
 const picker=page.getByRole('combobox',{name:'Saved task',exact:true});
 const title='Grant milestone due '+milestone.dueDate+': '+milestoneName+' ('+grantName+')';
 await picker.waitFor();
 const choices=await picker.evaluate(select=>Array.from(select.options).filter(option=>option.value).map(option=>({id:option.value,label:option.textContent})));
 assert.equal(choices.length,1,'The new funder must have exactly one reminder task');
 assert.equal(choices[0].label,title+' · open');
 const taskId=choices[0].id;
 const pending=responseFor(page,'/api/crm/tasks/'+taskId,'GET');
 await picker.selectOption(taskId);
 const {task}=await read(pending,200);
 assert.equal(task.taskId,taskId);
 assert.equal(task.subjectId,funder.partyId);
 assert.equal(task.ownerIdentityId,milestone.ownerIdentityId);
 assert.equal(task.status,'open');
 assert.equal(task.title,title);
 assert.equal(task.version,1);
 // The milestone is a calendar date. The worker must not invent an instant
 // that shifts it to a different date for a user in another time zone.
 assert.equal(task.dueAt,null);
 assert.equal(task.reminderAt,null);
 const editor=page.getByRole('region',{name:'Task details editor',exact:true});
 await editor.getByText('Saved version 1.',{exact:false}).waitFor();
 assert.equal(await editor.getByLabel('Task title',{exact:true}).inputValue(),title);
 assert.equal(await editor.getByRole('combobox',{name:'Task owner',exact:true}).inputValue(),milestone.ownerIdentityId);
 assert.equal(await editor.getByRole('combobox',{name:'Task status',exact:true}).inputValue(),'open');
 await noOverflow(page);
 return taskId;
}

async function exercise(page,viewer,account,mobile,recipient,inbox,processReminder){
 const {grant,funder}=await createGrant(page,mobile);
 // The owner creates the grant. Assign to someone else so a fallback to the
 // creator cannot pass the ownership check.
 assert.notEqual(account.staff.identityId,account.owner.identityId);
 const milestone=await createMilestone(page,grant,account.staff.identityId);
 assert.equal(await processReminder(),1);
 await openPeople(page,mobile);
 const taskId=await verifyTask(page,funder,milestone);
 assert.equal(await processReminder(),0);
 await page.reload();
 assert.equal(await verifyTask(page,funder,milestone),taskId);
 return {grantCreated:true,milestoneCreated:true,reminderProcessed:true,correctOwner:true,correctFunder:true,reloaded:true,noDuplicate:true,noOverflow:true};
}

export async function runGrantsReminders({root,chrome}){
 return runWorkspace({root,chrome},exercise,{includeGrants:true,includeStaff:true,grantWorker:true});
}
