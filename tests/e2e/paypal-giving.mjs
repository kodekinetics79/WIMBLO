// PayPal giving in a real browser, with a stand-in for PayPal: an administrator connects the keys, a supporter gives on
// the public page and comes back, and PayPal's event puts the gift in the queue. Desktop and phone width.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {chromium} from 'playwright-core';
import {createFakePayPal,event,signed} from '../fakePayPal.js';
import {createProductionHarness} from './production-harness.mjs';
import {closeCoreAcceptance} from './core-acceptance.mjs';
import {login,noOverflow} from './core-journey.mjs';

const axeSource=readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'),'utf8');
async function checked(page,panel){
 // Run as a function: the public page's policy forbids injected script elements.
 const size=page.viewportSize();await page.setViewportSize({width:size.width,height:6000});await page.evaluate(()=>scrollTo(0,0));
 await page.evaluate(axeSource);
 const failures=await panel.evaluate(async element=>{
  const result=await window.axe.run(element,{runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21aa']}});
  return result.violations.map(row=>[row.id,row.nodes.map(node=>[node.target,node.failureSummary])]);
 });
 await page.setViewportSize(size);
 assert.deepEqual(failures,[]);await noOverflow(page);
}
const clientId='client-id-of-the-charity-0001',secret='secret-of-the-charity-0001';

export async function runPayPalGiving({root,chrome}){
 let browser,harness,cleanupHarness;const journeys=[];
 const fake=createFakePayPal({apps:{[clientId]:secret,'client-id-of-the-other-charity-0002':secret}});
 try{
  harness=await createProductionHarness(root,cleanup=>{cleanupHarness=cleanup;},{includeFundraising:true,includePayments:true,paypalFetch:fake.fetch});
  browser=await chromium.launch({executablePath:chrome,headless:true,args:['--disable-background-networking','--ignore-certificate-errors','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  for(const viewport of [{name:'desktop',width:1440,height:900},{name:'mobile',width:320,height:700}]){
   console.log(`PayPal giving: ${viewport.name}`);
   const mobile=viewport.name==='mobile',account=harness.accounts[viewport.name],errors=[],contexts=[];
   const open=async()=>{
    const context=await browser.newContext({viewport:{width:viewport.width,height:viewport.height},isMobile:mobile,hasTouch:mobile,ignoreHTTPSErrors:true,serviceWorkers:'block'});
    contexts.push(context);context.setDefaultTimeout(20_000);
    context.on('page',page=>{
     page.on('pageerror',error=>errors.push(error.message));
     page.on('response',response=>{if(response.status()>=500)errors.push(`${response.status()} ${response.url()}`);});
    });
    return context;
   };
   try{
    const staff=await (await open()).newPage();await login(staff,harness.origin,account.owner,'owner');
    await staff.evaluate(async()=>{
     const {csrfToken}=await (await fetch('/api/auth/me')).json();
     const response=await fetch('/api/fundraising/settings',{method:'PUT',headers:{'Content-Type':'application/json','X-CSRF-Token':csrfToken,'Idempotency-Key':crypto.randomUUID()},
      body:JSON.stringify({baseCurrency:'USD',fiscalYearStartMonth:1,acknowledgementTaskEnabled:false,expectedVersion:0})});
     if(!response.ok)throw new Error(String(response.status)+await response.text());
    });
    await staff.goto(`${harness.origin}/?view=payments`);
    const panel=staff.getByRole('region',{name:'Online giving',exact:true});
    await panel.getByRole('button',{name:'Connect PayPal',exact:true}).click();
    const dialog=staff.getByRole('dialog',{name:'PayPal keys'});
    // Each workspace brings its own app.
    await dialog.getByLabel(/^Client ID/).fill(mobile?'client-id-of-the-other-charity-0002':clientId);
    await dialog.getByLabel(/^Secret/).fill('wrong-secret-0000');
    await dialog.getByRole('button',{name:'Save keys',exact:true}).click();
    await dialog.getByRole('alert').filter({hasText:'PayPal did not accept'}).waitFor();
    await dialog.getByLabel(/^Secret/).fill(secret);
    await checked(staff,dialog);
    await dialog.getByRole('button',{name:'Save keys',exact:true}).click();
    await panel.getByText(/PayPal is connected with the app/).waitFor();
    await panel.getByRole('button',{name:'New giving page',exact:true}).click();
    const editor=staff.getByRole('dialog');
    const slug=`paypal-appeal-${viewport.name}`;
    await editor.getByLabel(/^Page title|^Title/).fill('Winter appeal');
    await editor.getByLabel(/address/i).fill(slug);
    await editor.getByRole('button',{name:/^(Save|Create)/}).click();
    await panel.getByText('Winter appeal').first().waitFor();
    await checked(staff,panel);

    const donor=await open(),page=await donor.newPage();
    // PayPal's approval page: the supporter approves and is sent back.
    await donor.route('https://www.sandbox.paypal.com/**',async route=>{
     const id=new URL(route.request().url()).searchParams.get('token');
     fake.approve(id);
     await route.fulfill({status:200,contentType:'text/html',body:`<!doctype html><a href="${harness.origin}/give/${slug}/paypal/return?token=${id}">Pay now</a>`});
    });
    await page.goto(`${harness.origin}/give/${slug}`);
    await page.getByLabel(/^Amount/).fill('25');
    await page.getByLabel('Your name',{exact:true}).fill('Sam Lee');
    await page.getByLabel('Your email address',{exact:true}).fill('sam@example.test');
    await checked(page,page.locator('main'));
    await page.getByRole('button',{name:'Continue to payment',exact:true}).click();
    await page.getByRole('link',{name:'Pay now'}).click();
    await page.waitForURL(url=>url.searchParams.has('done'));
    await checked(page,page.locator('main'));
    const made=[...fake.captures.values()].at(-1);assert.ok(made,'the money was taken on return');
    const app=fake.webhooks.at(-1);
    const sent=await donor.request.post(app.url,{headers:{...signed(),'content-type':'application/json'},data:event(`WH-${viewport.name}`,'PAYMENT.CAPTURE.COMPLETED',made)});
    assert.equal(sent.status(),200,await sent.text());
    await panel.getByRole('button',{name:'Refresh donations',exact:true}).click();
    await panel.getByText('Sam Lee').first().waitFor();
    await checked(staff,panel);
    if(process.env.PAYPAL_SHOTS){await panel.screenshot({path:`${process.env.PAYPAL_SHOTS}/paypal-settings-${viewport.name}.png`});await page.screenshot({path:`${process.env.PAYPAL_SHOTS}/paypal-thanks-${viewport.name}.png`});}
    await panel.getByRole('button',{name:'Disconnect PayPal',exact:true}).click();
    const leaving=staff.getByRole('dialog',{name:'Disconnect PayPal?'});
    await checked(staff,leaving);
    await leaving.getByRole('button',{name:'Disconnect',exact:true}).click();
    await panel.getByText('PayPal is disconnected.').waitFor();
    await panel.getByText(/Enter your PayPal keys again/).waitFor();
    await checked(staff,panel);
    assert.deepEqual(errors,[]);journeys.push({viewport:viewport.name,width:viewport.width});
   }finally{for(const context of contexts)await context.close();}
  }
  return {journeys,axe:true,noOverflow:true};
 }finally{await closeCoreAcceptance(browser,cleanupHarness);}
}
if(import.meta.url===`file://${process.argv[1]}`)
 console.log(JSON.stringify(await runPayPalGiving({root:process.cwd(),chrome:process.env.CHROME_PATH})));
