import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {chromium} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createProductionHarness} from './production-harness.mjs';
import {responseFor,noOverflow,logout} from './core-journey.mjs';
import {closeCoreAcceptance} from './core-acceptance.mjs';

export async function enrollAndRecover(page,harness,{email,password,identityId,tenantId,role},mobile,{fromInvitation=false}={}){
 const click=name=>page.getByRole('button',{name,exact:true}).click();
 const fill=(name,value)=>page.getByLabel(name,{exact:true}).fill(value);
 async function post(path,button,status=200){
  const pending=responseFor(page,'/api/auth/'+path,'POST');
  await click(button);
  const response=await pending;
  assert.equal(response.status(),status,path);
  return response;
 }
 async function signIn(){
  await fill('Email address',email);await fill('Password',password);
  return (await post('login','Enter workspace')).json();
 }
 if(!fromInvitation){
  await page.goto(harness.origin);
  assert.equal((await signIn()).mfaEnrollmentRequired,true);
 }
 await post('mfa/enroll','Begin secure setup');
 const seed=await page.getByLabel('Manual setup key',{exact:true}).inputValue();
 assert.ok(seed.length>0);
 await noOverflow(page);
 await fill('Six-digit authenticator code',totp(seed,Date.now()));
 await post('mfa/confirm','Confirm authenticator');
 await page.getByRole('heading',{name:'Save these recovery codes'}).waitFor();
 const codes=await page.locator('.recovery-codes code').allTextContents();
 assert.equal(codes.length,8);assert.equal(new Set(codes).size,8);
 assert.ok(codes.every(code=>/^[A-F0-9]{8}-[A-F0-9]{8}$/.test(code)));
 await noOverflow(page);
 await post('mfa/recovery/ack','I saved the codes · sign in again');
 await page.getByRole('heading',{name:'Sign in to Wimblo'}).waitFor();
 assert.equal(await page.locator('.recovery-codes').count(),0);
 const sessionStatus=()=>page.evaluate(async()=>(await fetch('/api/auth/me')).status);
 assert.equal(await sessionStatus(),401);
 async function recover(status){
  assert.equal((await signIn()).mfaRequired,true);
  await fill('Authenticator or recovery code',codes[0]);
  return (await post('mfa/verify','Verify and continue',status)).status();
 }
 await recover(200);
 await page.getByRole('heading',{name:'Today’s operating brief'}).waitFor();
 const current=await page.evaluate(async()=>(await fetch('/api/auth/me')).json());
 if(fromInvitation){
  assert.equal(current.identity.normalizedEmail,email);assert.equal(current.membership.tenantId,tenantId);
  assert.equal(current.membership.role,role);
 }else assert.equal(current.identity.identityId,identityId);
 assert.ok(current.mfaVerifiedAt);
 await logout(page,mobile);
 const replay=await recover(401);
 await page.getByRole('alert').first().waitFor();
 assert.equal(await sessionStatus(),401);
 assert.equal(await page.getByRole('heading',{name:'Today’s operating brief'}).count(),0);
 await noOverflow(page);
 return {enrolled:true,acknowledged:true,codes:codes.length,recoveryLogin:true,logout:true,replay,noOverflow:true};
}

async function acceptOwner(page,harness,account,mobile){
 const email='owner-'+randomUUID()+'@example.test';
 const password='Local!2'+randomUUID();
 const {tenantId,ownerInvitation}=await harness.provisionOwner({email,actorIdentityId:account.owner.identityId});
 assert.ok(tenantId!==account.tenantId&&ownerInvitation?.token);
 await page.goto(harness.origin);
 await page.getByRole('button',{name:'Set up first owner',exact:true}).click();
 const form=page.getByRole('form',{name:'Set up first owner',exact:true});
 for(const [name,value] of [['Owner email',email],['Full name','Anita Silva'],['New password',password],['Owner setup code',ownerInvitation.token]]){
  await form.getByLabel(name,{exact:true}).fill(value);
 }
 await noOverflow(page);
 const submitting=responseFor(page,'/api/auth/first-owner/accept','POST');
 await form.getByRole('button',{name:'Create owner account',exact:true}).press('Enter');
 const response=await submitting;
 assert.equal(response.status(),200);
 assert.equal((await response.json()).mfaEnrollmentRequired,true);
 assert.ok(!page.url().includes(ownerInvitation.token));
 assert.ok(!(await response.text()).includes(ownerInvitation.token));
 await page.getByRole('button',{name:'Begin secure setup',exact:true}).waitFor();
 assert.equal(await page.evaluate(async()=>(await fetch('/api/crm/parties')).status),401);
 const enrolled=await enrollAndRecover(page,harness,{tenantId,email,password,role:'owner'},mobile,{fromInvitation:true});
 return {...enrolled,owner:true};
}

export async function runCoreAccess({root,chrome,firstOwner=false}){
 let browser,cleanup;
 const journeys=[];
 try{
  const harness=await createProductionHarness(root,fn=>{cleanup=fn;},{enrollOwnersInBrowser:!firstOwner});
  browser=await chromium.launch({executablePath:chrome,headless:true,args:['--disable-background-networking','--ignore-certificate-errors','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  for(const viewport of ['desktop','mobile']){
   const mobile=viewport==='mobile',errors=[];
   const context=await browser.newContext({viewport:mobile?{width:320,height:844}:{width:1440,height:900},ignoreHTTPSErrors:true,isMobile:mobile,hasTouch:mobile,serviceWorkers:'block'});
   context.setDefaultTimeout(12000);
   try{
    const page=await context.newPage();
    page.on('pageerror',()=>errors.push('page error'));
    page.on('request',request=>{if(new URL(request.url()).origin!==harness.origin)errors.push('nonlocal request');});
    page.on('response',response=>{if(response.status()>=500)errors.push('server error');});
    const account=harness.accounts[viewport];
    const result=firstOwner?await acceptOwner(page,harness,account,mobile):await enrollAndRecover(page,harness,account.owner,mobile);
    journeys.push({viewport,...result});
    assert.deepEqual(errors,[]);
   }finally{await context.close();}
  }
 }finally{await closeCoreAcceptance(browser,cleanup);}
 return {journeys,cleanup:true};
}
