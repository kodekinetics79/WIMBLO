import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {chromium} from 'playwright-core';
import {createProductionHarness} from './production-harness.mjs';
import {login,openPeople,responseFor} from './core-journey.mjs';
import {runCoreSecurityWorkflows} from './core-security-workflows.mjs';

export async function closeCoreAcceptance(browser,cleanupHarness){
 const failures=[];
 try{await browser?.close();}catch(error){failures.push(error);}
 try{await cleanupHarness?.();}catch(error){failures.push(error);}
 if(failures.length)throw new AggregateError(failures,`Core acceptance cleanup failed: ${failures.map(error=>error.message).join('; ')}`);
}

export async function runCoreAcceptance({root,chrome,securityOnly=false}){
 let browser,harness,cleanupHarness;const journeys=[];
 let stopping=false;
 const interrupted=async()=>{
  if(stopping)return;stopping=true;
  try{await closeCoreAcceptance(browser,cleanupHarness);}catch(error){console.error(`Core acceptance cleanup: ${error.message}`);}
  process.exit(130);
 };
 process.once('SIGINT',interrupted);process.once('SIGTERM',interrupted);
 try{
  harness=await createProductionHarness(root,cleanup=>{cleanupHarness=cleanup;});
  browser=await chromium.launch({executablePath:chrome,headless:true,args:['--disable-background-networking','--ignore-certificate-errors','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  for(const viewport of [{name:'desktop',width:1440,height:900},{name:'mobile',width:390,height:844}]){
   console.log(`Core acceptance: ${viewport.name}`);
   const mobile=viewport.name==='mobile',account=harness.accounts[viewport.name];
   const context=await browser.newContext({viewport:{width:viewport.width,height:viewport.height},isMobile:mobile,hasTouch:mobile,ignoreHTTPSErrors:true,serviceWorkers:'block'});
   context.setDefaultTimeout(15_000);
   const errors=[],remote=[],serverErrors=[];
   const observeContext=observed=>observed.on('page',page=>{page.on('pageerror',error=>errors.push(error.message));page.on('request',request=>{if(new URL(request.url()).origin!==harness.origin)remote.push(request.url());});page.on('response',response=>{if(response.status()>=500)serverErrors.push(`${response.status()} ${new URL(response.url()).pathname}`);});});
   observeContext(context);
   try{
    const page=await context.newPage();await login(page,harness.origin,account.owner,'owner');await openPeople(page,mobile);
    await page.getByRole('heading',{name:'No relationships yet',exact:true}).waitFor();
    await page.getByRole('button',{name:'Add relationship',exact:true}).click();
    const form=page.getByRole('form',{name:'Add relationship',exact:true}),displayName=`Acceptance ${viewport.name} ${randomUUID()}`;
    await form.getByLabel('Display name',{exact:true}).fill(displayName);
    await form.getByLabel('First name',{exact:true}).fill('Acceptance');
    await form.getByLabel('Last name',{exact:true}).fill(displayName);
    const creation=responseFor(page,'/api/crm/people','POST');
    await form.getByRole('button',{name:'Create relationship',exact:true}).click();
    const response=await creation;assert.equal(response.status(),201);
    const {party}=await response.json();await page.getByRole('heading',{name:displayName,exact:true}).waitFor();
    const input={page,harness,account,mobile,party,displayName,observeContext};
    const workflows=securityOnly?null:await (await import('./core-workflows.mjs')).runCoreWorkflows(input);
    const data=securityOnly?null:await (await import('./core-data-workflows.mjs')).runCoreDataWorkflows(input);
    const security=await runCoreSecurityWorkflows(input);
    assert.deepEqual(errors,[]);assert.deepEqual(remote,[]);assert.deepEqual(serverErrors,[]);
    journeys.push({viewport:viewport.name,partyId:party.partyId,workflows,data,security});
   }finally{await context.close();}
  }
  assert.equal(harness.securityEvents.filter(event=>event.status>=500).length,0);
 }finally{try{await closeCoreAcceptance(browser,cleanupHarness);}finally{process.removeListener('SIGINT',interrupted);process.removeListener('SIGTERM',interrupted);}}
 return {mode:'journey',scope:securityOnly?'core-security':'core-expanded-workflows',journeys,cleanup:true,schemaVersion:harness.schemaVersion};
}
