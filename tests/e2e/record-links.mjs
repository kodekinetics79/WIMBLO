import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {chromium} from 'playwright-core';
import {createProductionHarness} from './production-harness.mjs';
import {closeCoreAcceptance} from './core-acceptance.mjs';
import {login,openPeople,responseFor,noOverflow} from './core-journey.mjs';

const MESSAGE='This record is not available to you, or it no longer exists.';

async function createParty(page,name){
 await page.getByRole('button',{name:'Add relationship',exact:true}).click();
 const form=page.getByRole('form',{name:'Add relationship',exact:true});
 await form.getByLabel('Relationship type').selectOption('organization');
 await form.getByLabel('Display name',{exact:true}).fill(name);await form.getByLabel('Legal name',{exact:true}).fill(name);
 const pending=responseFor(page,'/api/crm/organizations','POST');
 await form.getByRole('button',{name:'Create relationship',exact:true}).click();
 const response=await pending;assert.equal(response.status(),201);
 await opened(page,name);return (await response.json()).party;
}
const opened=(page,name)=>page.locator('main').getByRole('heading',{name,exact:true}).waitFor();
const address=page=>new URL(page.url()).search;
const linkTo=party=>`?view=people&id=${party.partyId}`;

export async function runRecordLinks({root,chrome}){
 let browser,harness,cleanupHarness,stopping=false;const journeys=[];
 const interrupted=async()=>{if(stopping)return;stopping=true;try{await closeCoreAcceptance(browser,cleanupHarness);}catch(error){console.error(`Record links cleanup: ${error.message}`);}process.exit(130);};
 process.once('SIGINT',interrupted);process.once('SIGTERM',interrupted);
 try{
  harness=await createProductionHarness(root,cleanup=>{cleanupHarness=cleanup;});
  browser=await chromium.launch({executablePath:chrome,headless:true,args:['--disable-background-networking','--ignore-certificate-errors','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  let foreign=null;
  for(const viewport of [{name:'desktop',width:1440,height:900},{name:'mobile',width:390,height:844}]){
   console.log(`Record links: ${viewport.name}`);
   const mobile=viewport.name==='mobile',account=harness.accounts[viewport.name];
   const context=await browser.newContext({viewport:{width:viewport.width,height:viewport.height},isMobile:mobile,hasTouch:mobile,ignoreHTTPSErrors:true,serviceWorkers:'block'});
   context.setDefaultTimeout(15_000);
   const errors=[],serverErrors=[];
   context.on('page',page=>{
    page.on('pageerror',error=>errors.push(error.message));
    page.on('response',response=>{if(response.status()>=500)serverErrors.push(`${response.status()} ${new URL(response.url()).pathname}`);});
   });
   try{
    const page=await context.newPage();await login(page,harness.origin,account.owner,'owner');await openPeople(page,mobile);
    const first=await createParty(page,`First ${randomUUID()}`),second=await createParty(page,`Second ${randomUUID()}`);
    assert.equal(address(page),linkTo(second));
    await page.locator('.party-list').getByRole('button').filter({hasText:first.displayName}).click();await opened(page,first.displayName);
    assert.equal(address(page),linkTo(first));
    await page.goBack();await opened(page,second.displayName);assert.equal(address(page),linkTo(second));
    await page.goForward();await opened(page,first.displayName);assert.equal(address(page),linkTo(first));
    await page.reload();await opened(page,first.displayName);assert.equal(address(page),linkTo(first));
    await page.goto(`${harness.origin}/${linkTo(second)}`);await opened(page,second.displayName);
    await page.goto(`${harness.origin}/?view=people&id=not-a-record`);await page.locator('.party-list').waitFor();
    await page.waitForFunction(()=>/^\?view=people&id=[0-9a-f-]{36}$/.test(location.search));

    // Missing, another workspace's and a not-permitted record are one screen.
    const screens=[];
    for(const path of [`?view=people&id=${randomUUID()}`,...(foreign?[linkTo(foreign)]:[]),`?view=service&id=${randomUUID()}`]){
     await page.goto(`${harness.origin}/${path}`);
     await page.getByText(MESSAGE,{exact:true}).waitFor();
     assert.equal(await page.evaluate(()=>document.activeElement.tagName),'H1');
     assert.equal(address(page),path);
     screens.push(await page.locator('#production-main').innerText());
    }
    assert.equal(new Set(screens).size,1,screens.join(' | '));
    await page.setViewportSize({width:320,height:844});await noOverflow(page);
    await page.getByRole('button',{name:'Go to Home',exact:true}).press('Enter');
    await page.getByRole('heading',{name:'Today’s operating brief',exact:true}).waitFor();
    assert.equal(address(page),'');
    assert.deepEqual(errors,[]);assert.deepEqual(serverErrors,[]);
    foreign=first;journeys.push({viewport:viewport.name,screens:screens.length});
   }finally{await context.close();}
  }
  return {journeys};
 }finally{await closeCoreAcceptance(browser,cleanupHarness);}
}
