import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {chromium} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {noOverflow,responseFor} from './core-journey.mjs';
import {createProductionHarness,localDatabaseUrl} from './production-harness.mjs';
import {createPostgresPool} from '../../server/persistence/index.js';

const axeSource=readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'),'utf8');
const viewports=[{name:'desktop',width:1440,height:900},{name:'mobile',width:320,height:700}];
const button=(scope,name)=>scope.getByRole('button',{name,exact:true});
const field=(scope,name)=>scope.getByLabel(name,{exact:true});
const focused=locator=>locator.evaluate(node=>node===document.activeElement);

async function check(page,selector){
 await page.evaluate(axeSource);
 const failures=await page.locator(selector).evaluate(async element=>{
  const result=await window.axe.run(element,{runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21aa']}});
  return [...result.violations,...result.incomplete].map(row=>[row.id,row.nodes.map(node=>[node.target,node.failureSummary])]);
 });
 assert.deepEqual(failures,[]);
 await noOverflow(page);
}
async function signIn(harness,page,user,password,heading='Today’s operating brief'){
 await harness.rewindAuthenticator(user.identityId);
 await page.goto(harness.origin);
 await field(page,'Email address').fill(user.email);
 await field(page,'Password').fill(password);
 await button(page,'Enter workspace').press('Enter');
 await field(page,'Authenticator or recovery code').fill(totp(user.secret));
 await button(page,'Verify and continue').press('Enter');
 await page.getByRole('heading',{name:heading,exact:true}).waitFor();
}
const me=page=>page.evaluate(async()=>(await fetch('/api/auth/me')).status);
async function openSecurity(page,mobile){
 if(mobile)await button(page,'Menu, open navigation').press('Enter');
 await button(page.getByRole('navigation',{name:'Workspace sections'}),'Account security').press('Enter');
 await page.getByRole('heading',{name:'Account security',exact:true}).waitFor();
}
// Type with the keyboard only and submit with Enter from the last field.
async function fillAndSubmit(harness,user,page,form,values){
 await harness.rewindAuthenticator(user.identityId);
 for(const [label,value] of values){await field(form,label).focus();await page.keyboard.press('ControlOrMeta+A');await page.keyboard.type(value);}
 await page.keyboard.press('Enter');
}

const leaveTitle='Leave without saving your codes?';
const guardsUnload=page=>page.evaluate(()=>{const event=new Event('beforeunload',{cancelable:true});window.dispatchEvent(event);return event.defaultPrevented;});
// Refuses one request in the browser, to reach the screen text for a refusal the server would be slow to produce.
async function refuseOnce(page,path,status){
 await page.route('**'+path,route=>route.fulfill({status,contentType:'application/json',body:'{"error":"Request was refused.","code":"REQUEST_REFUSED"}'}),{times:1});
}

async function journey(harness,browser,viewport,account){
 const mobile=viewport.name==='mobile',user=account.viewer,replacement='Synthetic-'+randomBytes(18).toString('base64url');
 const errors=[];
 const open=async()=>{
  const context=await browser.newContext({ignoreHTTPSErrors:true,viewport:{width:viewport.width,height:viewport.height},reducedMotion:'reduce'});
  const page=await context.newPage();page.on('pageerror',error=>errors.push(error.message));
  return page;
 };
 await harness.restartWeb();
 const page=await open(),other=await open();
 await signIn(harness,page,user,user.password);
 await signIn(harness,other,user,user.password);
 await openSecurity(page,mobile);

 const passwordForm=page.getByRole('form',{name:'Change password',exact:true});
 for(const [label,complete] of [['Current password','current-password'],['New password','new-password'],['Confirm new password','new-password'],['Authenticator code','one-time-code']])
  assert.equal(await field(passwordForm,label).getAttribute('autocomplete'),complete,label);
 await check(page,'#production-main');

 await button(passwordForm,'Change password').press('Enter');
 const summary=passwordForm.getByRole('alert');
 await summary.waitFor();
 assert.ok(await focused(summary),'Error summary takes focus');
 assert.equal(await field(passwordForm,'Current password').getAttribute('aria-invalid'),'true');
 await summary.getByRole('link').first().press('Enter');
 assert.ok(await focused(field(passwordForm,'Current password')),'Summary links move to the field');
 // Moving to the field scrolls the headings above it under the stuck top bar, where axe cannot measure them.
 await page.evaluate(()=>window.scrollTo({top:0,behavior:'instant'}));
 await check(page,'#production-main');

 await fillAndSubmit(harness,user,page,passwordForm,[['Current password','not-the-current-password'],['New password',replacement],['Confirm new password',replacement],['Authenticator code',totp(user.secret)]]);
 await passwordForm.getByRole('alert').getByText('Check your current password and authenticator code.',{exact:true}).waitFor();
 assert.ok(await focused(passwordForm.getByRole('alert')));
 assert.equal(await me(other),200);

 await refuseOnce(page,'/api/auth/account/password',429);
 await fillAndSubmit(harness,user,page,passwordForm,[['Current password',user.password],['New password',replacement],['Confirm new password',replacement],['Authenticator code',totp(user.secret)]]);
 await passwordForm.getByRole('alert').getByText('Too many attempts. Wait up to 15 minutes before trying again.',{exact:true}).waitFor();

 await fillAndSubmit(harness,user,page,passwordForm,[['Current password',user.password],['New password',replacement],['Confirm new password',replacement],['Authenticator code',totp(user.secret)]]);
 const result=page.getByRole('status').filter({hasText:'Password changed. Other sessions were signed out.'});
 await result.waitFor();
 assert.ok(await focused(result));
 assert.equal(await field(passwordForm,'Current password').inputValue(),'');
 assert.equal(await me(page),200);
 assert.equal(await me(other),401,'The other session is refused');

 await harness.restartWeb();
 await signIn(harness,other,user,replacement);
 const trigger=button(page,'Sign out other sessions');
 await trigger.press('Enter');
 const dialog=page.getByRole('dialog',{name:'Sign out other sessions',exact:true});
 await dialog.waitFor();
 await check(page,'dialog');
 await page.keyboard.press('Escape');
 await dialog.waitFor({state:'hidden'});
 assert.ok(await focused(trigger),'Focus returns to the control that opened the dialog');
 assert.equal(await me(other),200);
 await trigger.press('Enter');
 await button(dialog,'Sign out other sessions').press('Enter');
 await dialog.waitFor({state:'hidden'});
 await page.getByRole('status').filter({hasText:'Other sessions signed out: 1.'}).waitFor();
 assert.equal(await me(page),200);
 assert.equal(await me(other),401);

 await harness.restartWeb();
 const recoveryForm=page.getByRole('form',{name:'Replace recovery codes',exact:true});
 assert.equal(await field(recoveryForm,'Current password').getAttribute('autocomplete'),'current-password');
 assert.equal(await field(recoveryForm,'Authenticator code').getAttribute('autocomplete'),'one-time-code');
 await fillAndSubmit(harness,user,page,recoveryForm,[['Current password',replacement],['Authenticator code',totp(user.secret)]]);
 const heading=page.getByRole('heading',{name:'Save these recovery codes',exact:true});
 await heading.waitFor();
 assert.ok(await focused(heading));
 assert.equal(await page.locator('.recovery-codes code').count(),8);
 await check(page,'#production-main');

 assert.ok(await guardsUnload(page),'Reload or close is warned about');
 const leaving=page.getByRole('dialog',{name:leaveTitle,exact:true});
 await page.goBack();
 await leaving.waitFor();
 await check(page,'dialog');
 assert.ok(await focused(button(leaving,'Stay on this page')));
 await page.keyboard.press('Enter');
 await leaving.waitFor({state:'hidden'});
 assert.equal(await page.locator('.recovery-codes code').count(),8,'Staying keeps the codes');
 assert.match(page.url(),/view=security/);
 if(mobile)await button(page,'Menu, open navigation').press('Enter');
 const signOut=button(page.getByRole('complementary',{name:'Workspace navigation',exact:true}),'Sign out');
 await signOut.press('Enter');
 await leaving.waitFor();
 await page.keyboard.press('Escape');
 await leaving.waitFor({state:'hidden'});
 assert.ok(await focused(mobile?button(page,'Menu, open navigation'):signOut),'Focus returns to the control that led away');
 assert.equal(await me(page),200);

 await refuseOnce(page,'/api/auth/mfa/recovery/ack',409);
 await button(page,'I saved the codes · sign in again').press('Enter');
 const unconfirmed=page.getByRole('alert').getByText('Your new codes already work, but saving them could not be confirmed. Keep them, then sign out and sign in again.',{exact:true});
 await unconfirmed.waitFor();
 assert.equal(await page.locator('.recovery-codes code').count(),8);
 const ack=responseFor(page,'/api/auth/mfa/recovery/ack','POST');
 await button(page,'I saved the codes · sign in again').press('Enter');
 assert.equal((await ack).status(),200);
 await page.getByRole('heading',{name:'Sign in to Wimblo',exact:true}).waitFor();
 await page.getByText('Recovery codes saved. Sign in again to continue.',{exact:true}).waitFor();
 assert.equal(await me(page),401);
 assert.equal(await guardsUnload(page),false,'No warning once the codes are saved');
 await page.reload();
 assert.equal(await page.locator('.recovery-codes').count(),0,'Codes are shown once');
 assert.deepEqual(errors,[]);
 await page.context().close();await other.context().close();
 return replacement;
}

async function helperReachesSecurity(harness,browser,user,password){
 const leave=page=>page.getByRole('dialog',{name:leaveTitle,exact:true});
 const url=localDatabaseUrl();url.pathname='/'+harness.database;
 const db=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1});
 try{await db.withAdminSession(session=>session.query("UPDATE wimblo_platform.memberships SET role='helper' WHERE identity_id=$1",[user.identityId]));}
 finally{await db.end();}
 await harness.restartWeb();
 const context=await browser.newContext({ignoreHTTPSErrors:true,viewport:{width:320,height:700}}),page=await context.newPage();
 await signIn(harness,page,user,password,'Event check-in');
 await button(page,'Account security').press('Enter');
 await page.getByRole('heading',{name:'Account security',exact:true}).waitFor();
 await check(page,'main');
 await button(page,'Back to check-in').press('Enter');
 await page.getByRole('heading',{name:'Event check-in',exact:true}).waitFor();
 await button(page,'Account security').press('Enter');
 await harness.restartWeb();
 await fillAndSubmit(harness,user,page,page.getByRole('form',{name:'Replace recovery codes',exact:true}),[['Current password',password],['Authenticator code',totp(user.secret)]]);
 await page.getByRole('heading',{name:'Save these recovery codes',exact:true}).waitFor();
 await button(page,'Back to check-in').press('Enter');
 await leave(page).waitFor();
 await button(leave(page),'Leave without saving').press('Enter');
 await page.getByRole('heading',{name:'Event check-in',exact:true}).waitFor();
 assert.equal(await guardsUnload(page),false);
 await context.close();
}

export async function runAccountSecurity({root,chrome}){
 let browser,cleanup;
 try{
  const harness=await createProductionHarness(root,fn=>{cleanup=fn;});
  browser=await chromium.launch({executablePath:chrome,headless:true,args:['--ignore-certificate-errors']});
  const passwords={};
  for(const viewport of viewports)passwords[viewport.name]=await journey(harness,browser,viewport,harness.accounts[viewport.name]);
  await helperReachesSecurity(harness,browser,harness.accounts.mobile.viewer,passwords.mobile);
  return {viewports:viewports.map(item=>item.width),passwordChange:true,otherSessions:true,recoveryCodes:true,helper:true,keyboard:true,axe:true};
 }finally{await browser?.close();await cleanup?.();}
}
