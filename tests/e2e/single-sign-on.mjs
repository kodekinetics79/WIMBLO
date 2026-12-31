// Single sign-on in a real browser against a local mock provider: owner setup, test, require, sign in, first-time two-step.
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {chromium} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createControlRepository} from '../../server/production/controlRepository.js';
import {hashPassword} from '../../server/production/passwordHash.js';
import {createMockIdp} from '../sso-mock-idp.js';
import {createProductionHarness,localDatabaseUrl} from './production-harness.mjs';
import {closeCoreAcceptance} from './core-acceptance.mjs';
import {login,noOverflow} from './core-journey.mjs';

const axeSource=readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'),'utf8');
async function checked(page,panel){
 await page.evaluate(axeSource);
 // A tall window and a scroll to the top, so the sticky top bar hides no background from axe.
 const size=page.viewportSize();await page.setViewportSize({width:size.width,height:6000});await page.evaluate(()=>scrollTo(0,0));
 const failures=await panel.evaluate(async element=>{
  const result=await window.axe.run(element,{runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21aa']}});
  return [...result.violations,...result.incomplete].map(row=>[row.id,row.nodes.map(node=>[node.target,node.failureSummary])]);
 });
 await page.setViewportSize(size);
 assert.deepEqual(failures,[]);await noOverflow(page);
 for(const control of await panel.locator('button,input,select').all())assert.ok((await control.boundingBox()).height>=43.5,await control.evaluate(node=>node.outerHTML.slice(0,90)));
}

export async function runSingleSignOn({root,chrome}){
 let browser,harness,cleanupHarness,stopping=false;const journeys=[];
 const idp=createMockIdp(),records=new Map();
 // Each browser context is a different person at a different address, so the per-address sign-in limit is not shared.
 let address=0;
 const interrupted=async()=>{if(stopping)return;stopping=true;try{await closeCoreAcceptance(browser,cleanupHarness);}catch(error){console.error(`Single sign-on cleanup: ${error.message}`);}process.exit(130);};
 process.once('SIGINT',interrupted);process.once('SIGTERM',interrupted);
 try{
  harness=await createProductionHarness(root,cleanup=>{cleanupHarness=cleanup;},{includeStaff:true,ssoNetwork:{fetch:idp.fetch,resolveTxt:async name=>records.get(name)??[]}});
  browser=await chromium.launch({executablePath:chrome,headless:true,args:['--disable-background-networking','--ignore-certificate-errors','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  const url=localDatabaseUrl();url.pathname='/'+harness.database;
  for(const viewport of [{name:'desktop',width:1440,height:900},{name:'mobile',width:320,height:700}]){
   console.log(`Single sign-on: ${viewport.name}`);
   const mobile=viewport.name==='mobile',accounts=harness.accounts[viewport.name],errors=[],contexts=[];
   // Who is signed in at the provider when the browser arrives there.
   let person=accounts.owner;
   const open=async()=>{
    const context=await browser.newContext({viewport:{width:viewport.width,height:viewport.height},isMobile:mobile,hasTouch:mobile,ignoreHTTPSErrors:true,serviceWorkers:'block',extraHTTPHeaders:{'x-forwarded-for':`198.51.100.${++address}`}});
    contexts.push(context);context.setDefaultTimeout(20_000);
    await context.route(idp.issuer+'/**',route=>{
     const back=idp.authorize(route.request().url(),{sub:'sub-'+person.identityId,email:person.email,email_verified:true});
     return route.fulfill({contentType:'text/html',body:`<!doctype html><title>Test provider</title><a href="${back.replaceAll('&','&amp;')}">Continue as test user</a>`});
    });
    context.on('page',page=>{
     page.on('pageerror',error=>errors.push(error.message));
     page.on('response',response=>{if(response.status()>=500)errors.push(`${response.status()} ${new URL(response.url()).pathname}`);});
     page.on('dialog',dialog=>dialog.accept());
    });
    return context.newPage();
   };
   const atProvider=page=>page.getByRole('link',{name:'Continue as test user',exact:true}).press('Enter');
   const signInWithSso=async(page,account)=>{
    person=account;
    await page.goto(harness.origin);
    await page.getByLabel('Email address',{exact:true}).fill(account.email);
    await page.getByRole('button',{name:'Sign in with single sign-on',exact:true}).press('Enter');
    await atProvider(page);
   };
   try{
    const owner=await open();await login(owner,harness.origin,accounts.owner,'owner');
    await owner.goto(`${harness.origin}/?view=settings`);
    const panel=owner.getByRole('region',{name:'Single sign-on',exact:true});
    const press=name=>panel.getByRole('button',{name,exact:true}).press('Enter');
    const said=text=>panel.getByRole('status').filter({hasText:text}).waitFor();
    await press('Set up single sign-on');
    assert.equal(await panel.getByLabel('Redirect address',{exact:true}).inputValue(),`${harness.origin}/api/auth/sso/callback/${accounts.tenantId}`);
    await panel.getByLabel('Provider').selectOption('other');
    await panel.getByLabel('Issuer address',{exact:true}).fill(idp.issuer);
    await panel.getByLabel('Client ID',{exact:true}).fill(idp.clientId);
    await panel.getByLabel('Client secret',{exact:true}).fill(idp.clientSecret);
    await press('Save provider details');await said('Saved.');
    const domain=accounts.owner.email.split('@')[1];
    await panel.getByLabel('Email domain',{exact:true}).fill(domain);await press('Add domain');await said('Domain added.');
    const [name,value]=await panel.locator('dd').allTextContents();
    await press(`Verify ${domain}`);await panel.getByRole('alert').filter({hasText:'TXT record was not found'}).waitFor();
    records.set(name,[[value]]);
    await press(`Verify ${domain}`);await said(`${domain} is verified.`);
    await checked(owner,panel);
    await press('Test sign-in');await atProvider(owner);
    await said('The test sign-in worked.');
    await press('Turn single sign-on on');await said('Single sign-on is on.');
    await press('Require single sign-on');await said('now required');
    await checked(owner,panel);
    if(process.env.SSO_SHOTS)await panel.screenshot({path:`${process.env.SSO_SHOTS}/sso-settings-${viewport.name}.png`});

    const staff=await open();
    await staff.goto(harness.origin);
    await staff.getByLabel('Email address',{exact:true}).fill(accounts.staff.email);
    await staff.getByLabel('Password',{exact:true}).fill(accounts.staff.password);
    await staff.getByRole('button',{name:'Sign in',exact:true}).click();
    await staff.getByRole('alert').filter({hasText:'requires single sign-on'}).waitFor();
    await noOverflow(staff);
    if(process.env.SSO_SHOTS)await staff.screenshot({path:`${process.env.SSO_SHOTS}/sso-sign-in-${viewport.name}.png`});
    await signInWithSso(staff,accounts.staff);
    await staff.getByLabel('Authenticator or recovery code',{exact:true}).fill(totp(accounts.staff.secret,Date.now()));
    await staff.getByRole('button',{name:'Verify and continue',exact:true}).press('Enter');
    await staff.getByRole('heading',{name:/^Welcome/}).waitFor();
    assert.ok(!staff.url().includes('#'),'the challenge leaves the address bar');

    // Fifteen minutes on, a save asks for the sign-in again. The staff member also belongs to a workspace that takes a
    // password, but that password must not be asked for here: it would open the other workspace, not this one.
    {
     const db=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1});
     try{await createControlRepository({pool:db}).createMembership({membershipId:randomUUID(),tenantId:harness.accounts[mobile?'desktop':'mobile'].tenantId,identityId:accounts.staff.identityId,role:'staff'});}
     finally{await db.end();}
     await staff.goto(`${harness.origin}/?view=security`);
     const field=staff.getByLabel('Display name',{exact:true});
     await field.fill('Name typed before confirming');
     await harness.ageSignIns(accounts.staff.identityId);
     await staff.getByRole('button',{name:'Save name',exact:true}).press('Enter');
     const dialog=staff.getByRole('dialog',{name:'Confirm it’s you',exact:true});
     const provider=dialog.getByRole('link',{name:'Confirm with single sign-on (opens a new tab)',exact:true});
     await provider.waitFor();
     assert.equal(await dialog.getByLabel('Password',{exact:true}).count(),0);
     assert.ok(await provider.evaluate(node=>node===document.activeElement),'the way forward has the focus');
     assert.ok((await provider.boundingBox()).height>=43.5);
     await checked(staff,dialog);
     if(process.env.SSO_SHOTS)await staff.screenshot({path:`${process.env.SSO_SHOTS}/sso-confirm-${viewport.name}.png`});
     const [tab]=await Promise.all([staff.context().waitForEvent('page'),provider.press('Enter')]);
     await dialog.getByRole('status').filter({hasText:'in the new tab'}).waitFor();
     await atProvider(tab);
     await tab.getByRole('status').filter({hasText:'enter your authenticator code'}).waitFor();
     await checked(tab,tab.locator('main'));
     await tab.close();
     await harness.rewindAuthenticator(accounts.staff.identityId);
     await dialog.getByLabel('Authenticator or recovery code',{exact:true}).fill(totp(accounts.staff.secret,Date.now()));
     const saved=staff.waitForResponse(response=>new URL(response.url()).pathname==='/api/auth/account/profile'&&response.status()===200);
     await dialog.getByRole('button',{name:'Confirm',exact:true}).press('Enter');
     await saved;
     await dialog.waitFor({state:'detached'});
     await staff.locator('.prod-sign-in-again').waitFor({state:'detached'});
     assert.equal(await field.inputValue(),'Name typed before confirming');
    }

    // A member who has not set up two-step verification is led to do so after the provider.
    const email=`new-${randomUUID().slice(0,8)}@${domain}`,identityId=randomUUID();
    const db=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1});
    try{
     const repository=createControlRepository({pool:db});
     await repository.createIdentity({identityId,email,displayName:'New member',passwordHash:await hashPassword(randomBytes(24).toString('base64url'))});
     await repository.createMembership({membershipId:randomUUID(),tenantId:accounts.tenantId,identityId,role:'viewer'});
    }finally{await db.end();}
    const fresh=await open();await signInWithSso(fresh,{identityId,email});
    await fresh.getByRole('button',{name:'Begin secure setup',exact:true}).press('Enter');
    await fresh.getByLabel('Manual setup key',{exact:true}).waitFor();

    const stranger=await open();await signInWithSso(stranger,{identityId:randomUUID(),email:`nobody@${domain}`});
    await stranger.getByRole('alert').filter({hasText:'no active Wimblo account'}).waitFor();

    // Leave the domain free for the other workspace.
    await press(`Remove ${domain}`);await said(`${domain} removed.`);
    await press('Remove provider details');await said('Provider details removed.');
    assert.deepEqual(errors,[]);journeys.push({viewport:viewport.name,width:viewport.width});
   }finally{for(const context of contexts)await context.close();}
  }
  return {journeys,keyboard:true,axe:true,noOverflow:true};
 }finally{await closeCoreAcceptance(browser,cleanupHarness);}
}
