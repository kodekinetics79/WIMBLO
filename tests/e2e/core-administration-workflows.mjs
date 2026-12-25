import assert from 'node:assert/strict';
import {noOverflow,responseFor} from './core-journey.mjs';
import {button,navigate,checkPanel,runWorkspace} from './core-workspace-browser.mjs';

async function workspace(page,viewer,account,mobile){
 const path='/api/crm/settings',members='/api/auth/members';
 const form=page.getByRole('form',{name:'Workspace settings',exact:true});
 const field=name=>form.getByLabel(name,{exact:true});
 const access=page.getByRole('region',{name:'Workspace access',exact:true});
 const member=access.getByRole('listitem').filter({hasText:'Browser viewer'});
 const choice=member.getByLabel('Role for Browser viewer',{exact:true});
 await viewer.goto(new URL('/?view=settings',page.url()).href);
 await viewer.getByRole('heading',{name:'Today’s operating brief',exact:true}).waitFor();
 assert.equal(await button(viewer,'Workspace settings').count(),0);
 // Readers can fetch the four display preferences. Only administrators edit them.
 const limited=await viewer.evaluate(async({path,members})=>{
  const me=await (await fetch('/api/auth/me')).json();
  const response=await fetch(path),{settings}=await response.json();
  const put=await fetch(path,{method:'PUT',headers:{'Content-Type':'application/json','X-CSRF-Token':me.csrfToken},
   body:JSON.stringify({expectedVersion:settings.version,brandingName:'Denied',locale:'en-GB',defaultCurrency:'CAD',displayTimezone:'UTC'})});
  return {keys:Object.keys(settings).sort(),read:response.status,write:put.status,members:(await fetch(members)).status};
 },{path,members});
 assert.deepEqual(limited,{keys:['brandingName','defaultCurrency','displayTimezone','locale','organizationType','version','wording'],read:200,write:403,members:403});
 const opened=responseFor(page,path,'GET');
 await navigate(page,mobile,'Workspace settings');
 const response=await opened;assert.equal(response.status(),200);
 const {settings}=await response.json();
 const prefs={brandingName:mobile?'Harbor Mobile':'Harbor Office',locale:'en-GB',displayTimezone:'America/New_York',defaultCurrency:'CAD'};
 const inputs={'Workspace name':'brandingName','Locale':'locale','Default currency':'defaultCurrency','Display time zone':'displayTimezone'};
 await form.waitFor();await member.waitFor();
 await checkPanel(page,form,{alignStart:true});
 await checkPanel(page,access);
 for(const [label,key] of Object.entries(inputs))await field(label).fill(prefs[key]);
 const put=responseFor(page,path,'PUT');
 await button(form,'Save settings').press('Enter');
 const saved=await put;assert.equal(saved.status(),200);
 const updated=(await saved.json()).settings;
 assert.equal(updated.version,settings.version+1);
 for(const [key,value] of Object.entries(prefs))assert.equal(updated[key],value,key);
 await page.getByRole('status').filter({hasText:'Workspace settings saved.'}).waitFor();
 await page.locator('.prod-tenant strong').filter({hasText:prefs.brandingName}).waitFor();
 await page.reload();
 await form.waitFor();
 for(const [label,key] of Object.entries(inputs))assert.equal(await field(label).inputValue(),prefs[key]);
 // Another authorized editor saves while this form is still open.
 const concurrent=await page.evaluate(async({path,prefs,version})=>{
  const me=await (await fetch('/api/auth/me')).json();
  return (await fetch(path,{method:'PUT',headers:{'Content-Type':'application/json','X-CSRF-Token':me.csrfToken},
   body:JSON.stringify({...prefs,expectedVersion:version})})).status;
 },{path,prefs:{...prefs,brandingName:'Harbor Foundation'},version:updated.version});
 assert.equal(concurrent,200);
 await field('Workspace name').fill('Old draft');
 const stale=responseFor(page,path,'PUT');
 await button(form,'Save settings').click();
 assert.equal((await stale).status(),409);
 assert.equal(await field('Workspace name').inputValue(),'Old draft');
 const refreshed=responseFor(page,path,'GET');
 const unexpectedWrites=[];
 const observe=req=>{if(req.method()==='PUT'&&new URL(req.url()).pathname===path)unexpectedWrites.push('PUT');};
 page.on('request',observe);
 await button(page,'Reload saved settings').press('Enter');assert.equal((await refreshed).status(),200);
 await page.locator('.prod-tenant strong').filter({hasText:'Harbor Foundation'}).waitFor();
 assert.equal(await field('Workspace name').inputValue(),'Harbor Foundation');
 await navigate(page,mobile,'Reports & data');
 const display=page.locator('#report-display');
 await display.waitFor();
 page.off('request',observe);
 assert.deepEqual(unexpectedWrites,[],'Reopening the latest settings must not resubmit the old draft');
 for(const token of [prefs.locale,prefs.displayTimezone,prefs.defaultCurrency])assert.ok((await display.innerText()).includes(token));
 await navigate(page,mobile,'Workspace settings');
 await member.waitFor();
 // Change the organization type, rename a term, see it elsewhere without a reload, then reset.
 const type=field('Organization type');
 async function saveWords(){
  const written=responseFor(page,path,'PUT');
  await button(form,'Save settings').click();
  const res=await written;assert.equal(res.status(),200);
  return (await res.json()).settings;
 }
 async function reportsHeading(name){
  await navigate(page,mobile,'Reports & data');
  await page.getByRole('heading',{name,exact:true}).waitFor();
  await noOverflow(page);
  await navigate(page,mobile,'Workspace settings');
  await form.waitFor();
 }
 assert.equal(await type.inputValue(),'charity');
 await type.selectOption('small_business');
 await field('Person (one)').fill('Contact');
 await field('Person (several)').fill('Contacts');
 const worded=await saveWords();
 assert.equal(worded.organizationType,'small_business');
 assert.deepEqual(worded.wording,{person:{singular:'Contact',plural:'Contacts'}});
 await checkPanel(page,form,{alignStart:true});
 await reportsHeading('Preview contacts import');
 assert.equal(await type.inputValue(),'small_business');
 await type.selectOption('charity');
 await button(form,'Use preset words').press('Enter');
 const reset=await saveWords();
 assert.equal(reset.organizationType,'charity');
 assert.deepEqual(reset.wording,{});
 await reportsHeading('Preview people import');
 await member.waitFor();
 assert.equal(await choice.inputValue(),'viewer');
 async function change(action,expected){
  await button(member,action).click();
  await noOverflow(page);
  const patch=responseFor(page,members+'/'+account.viewer.identityId,'PATCH');
  await button(access,'Confirm change').press('Enter');
  const res=await patch;assert.equal(res.status(),200);
  const {member:updatedMember}=await res.json();
  assert.equal(updatedMember.identityId,account.viewer.identityId);
  for(const [key,value] of Object.entries(expected))assert.equal(updatedMember[key],value);
 }
 await choice.selectOption('staff');
 await change('Change role',{role:'staff'});
 assert.equal(await viewer.evaluate(async()=>(await fetch('/api/auth/me')).status),401);
 await change('Suspend access',{status:'suspended'});
 await change('Reactivate access',{status:'active'});
 await choice.selectOption('viewer');
 await change('Change role',{role:'viewer'});
 await page.reload();
 await button(member,'Suspend access').waitFor();
 assert.equal(await choice.inputValue(),'viewer');
 await noOverflow(page);
 return {settingsReload:true,staleRecovery:true,reportPreferences:true,sessionRevoked:true,suspendRestore:true,roleRestored:true,viewerDenied:true,wordingChangedAndReset:true,noOverflow:true,axeChecks:3};
}

export const runCoreAdministration=options=>runWorkspace(options,workspace);
