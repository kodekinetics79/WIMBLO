import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {chromium} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createControlRepository} from '../../server/production/controlRepository.js';
import {hashPassword} from '../../server/production/passwordHash.js';
import {createPasswordResets,derivePasswordResetSecret} from '../../server/production/passwordReset.js';
import {noOverflow} from './core-journey.mjs';
import {createProductionHarness} from './production-harness.mjs';

const axeSource=readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'),'utf8');
const viewports=[{name:'desktop',width:1440,height:900},{name:'mobile',width:320,height:700}];
const button=(scope,name)=>scope.getByRole('button',{name,exact:true});
const field=(scope,name)=>scope.getByLabel(name,{exact:true});
const focused=locator=>locator.evaluate(node=>node===document.activeElement);
const signInHeading={name:'Sign in to Wimblo',exact:true};

async function check(page){
 await page.evaluate(axeSource);
 const failures=await page.locator('main').evaluate(async element=>{
  const result=await window.axe.run(element,{runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21aa']}});
  return [...result.violations,...result.incomplete].map(row=>[row.id,row.nodes.map(node=>[node.target,node.failureSummary])]);
 });
 assert.deepEqual(failures,[]);
 await noOverflow(page);
}

async function journey(harness,browser,viewport,user){
 const replacement='Synthetic-'+randomBytes(18).toString('base64url'),errors=[],leaks=[];
 let token='';
 const open=async()=>{
  const context=await browser.newContext({ignoreHTTPSErrors:true,viewport:{width:viewport.width,height:viewport.height},reducedMotion:'reduce'});
  const page=await context.newPage();page.on('pageerror',error=>errors.push(error.message));
  // The link code may appear in the one request body that completes the reset, and nowhere else.
  page.on('request',request=>{if(token&&(request.url()+JSON.stringify(request.headers())).includes(token))leaks.push(request.url().split('#')[0]);});
  return page;
 };
 const signIn=async(page,password)=>{
  await harness.rewindAuthenticator(user.identityId);
  await page.goto(harness.origin);
  await field(page,'Email address').fill(user.email);
  await field(page,'Password').fill(password);
  await button(page,'Enter workspace').press('Enter');
  await field(page,'Authenticator or recovery code').fill(totp(user.secret));
  await button(page,'Verify and continue').press('Enter');
  await page.getByRole('heading',{name:'Today’s operating brief',exact:true}).waitFor();
 };
 const me=page=>page.evaluate(async()=>(await fetch('/api/auth/me')).status);

 await harness.restartWeb();
 const signedIn=await open(),page=await open();
 await signIn(signedIn,user.password);

 await page.goto(harness.origin);
 const help=page.locator('.auth-forgot summary');
 await help.focus();await page.keyboard.press('Enter');
 await page.getByText('Wimblo does not send reset emails.',{exact:false}).waitFor();
 assert.equal(await page.locator('.auth-forgot input').count(),0,'No email is asked for');
 await check(page);

 // The operator's side: the server function behind scripts/reset-password.mjs, with the harness control role.
 const operator=createPasswordResets({repository:createControlRepository({pool:harness.controlPool}),secret:derivePasswordResetSecret(harness.sessionSecret),linkOrigin:harness.origin,passwordHash:hashPassword});
 const {link}=await operator.issue({email:user.email,actor:{identityId:null,label:'browser journey'}});
 token=link.slice(link.indexOf('#reset=')+7);

 const arrived=await open();
 await arrived.goto(link);
 const title=arrived.getByRole('heading',{name:'Choose a new password',exact:true});
 await title.waitFor();
 assert.equal(arrived.url(),harness.origin+'/?view=reset-password');
 assert.ok(await focused(title));
 assert.ok(!(await arrived.content()).includes(token));
 await check(arrived);

 const password=field(arrived,'New password'),confirm=field(arrived,'Confirm new password');
 await password.focus();await arrived.keyboard.type('too short');await arrived.keyboard.press('Enter');
 const alert=arrived.getByRole('alert');
 await alert.waitFor();
 assert.ok(await focused(alert),'Error takes focus');
 assert.equal(await password.getAttribute('aria-invalid'),'true');
 await check(arrived);
 await password.fill(replacement);await confirm.fill(replacement);
 await confirm.press('Enter');
 const status=arrived.getByRole('status').filter({hasText:'Password changed.'});
 await status.waitFor();
 assert.ok(await focused(status));
 await check(arrived);
 assert.equal(await me(signedIn),401,'The session that was open is ended');
 assert.equal(await me(arrived),401,'Completing signs nobody in');
 await button(arrived,'Continue to sign in').press('Enter');
 await arrived.getByRole('heading',signInHeading).waitFor();
 assert.equal(arrived.url(),harness.origin+'/');

 // The same link again gets the one refusal.
 await harness.restartWeb();
 const reused=await open();
 await reused.goto(link);
 await field(reused,'New password').fill(replacement+'-2');await field(reused,'Confirm new password').fill(replacement+'-2');
 await button(reused,'Set new password').press('Enter');
 await reused.getByRole('alert').getByText('This reset link cannot be used.',{exact:false}).waitFor();
 await check(reused);

 await signIn(arrived,replacement);
 assert.deepEqual(leaks,[]);
 assert.deepEqual(errors,[]);
 for(const item of [signedIn,page,arrived,reused])await item.context().close();
}

export async function runPasswordReset({root,chrome}){
 let browser,cleanup;
 try{
  const harness=await createProductionHarness(root,fn=>{cleanup=fn;});
  browser=await chromium.launch({executablePath:chrome,headless:true});
  for(const viewport of viewports)await journey(harness,browser,viewport,harness.accounts[viewport.name].viewer);
  return {viewports:viewports.map(item=>item.width),reset:true,sessionsEnded:true,secondFactor:true,reuseRefused:true,keyboard:true,axe:true};
 }finally{await browser?.close();await cleanup?.();}
}
