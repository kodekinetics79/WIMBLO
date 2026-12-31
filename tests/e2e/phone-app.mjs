import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {createProductionHarness} from './production-harness.mjs';
import {login} from './core-journey.mjs';
import {loadDemoData} from '../../scripts/demo-data.mjs';

// What a phone cannot do with a mouse's patience: side scrolling, small targets, and fields iOS zooms into.
const measure=()=>{
 const width=innerWidth,seen=el=>{const box=el.getBoundingClientRect();return box.width>1&&box.height>1&&el.checkVisibility({visibilityProperty:true})&&!el.closest('[inert],[aria-hidden="true"],.sr-only');};
 const name=el=>`${el.tagName.toLowerCase()}.${String(el.className)} "${(el.textContent||el.name||'').trim().slice(0,30)}" ${Math.round(el.getBoundingClientRect().width)}x${Math.round(el.getBoundingClientRect().height)}`;
 const sideways=[...document.querySelectorAll('#production-main *,dialog[open] *')].filter(el=>seen(el)&&el.scrollWidth>el.clientWidth+2&&['auto','scroll'].includes(getComputedStyle(el).overflowX)&&el.tagName!=='INPUT').map(name);
 const small=[...document.querySelectorAll('button,a[href],input:not([type=hidden]),select,textarea,summary')].filter(el=>{
  if(!seen(el)||el.tagName==='A'&&getComputedStyle(el).display==='inline')return false;
  const box=(el.matches('[type=checkbox],[type=radio]')&&(el.closest('label')||el.labels?.[0])||el).getBoundingClientRect();
  return box.height<43.5||box.width<43.5;
 }).map(name);
 const zooms=[...document.querySelectorAll('input:not([type=checkbox],[type=radio],[type=hidden],[type=file]),select,textarea')].filter(el=>seen(el)&&parseFloat(getComputedStyle(el).fontSize)<16).map(name);
 return {page:Math.max(0,document.documentElement.scrollWidth-width),sideways,small,zooms};
};

export async function runPhoneApp({root,chrome}){
 let cleanup,browser;const proof={journeys:[]};
 try{
  const harness=await createProductionHarness(root,fn=>{cleanup=fn;},{includeSales:true,includeFundraising:true,includeGrants:true,includeEvents:true});
  browser=await chromium.launch({executablePath:chrome,headless:true,args:['--ignore-certificate-errors','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  const open=async(width,serviceWorkers)=>{
   const context=await browser.newContext({viewport:{width,height:800},isMobile:true,hasTouch:true,ignoreHTTPSErrors:true,serviceWorkers});
   context.setDefaultTimeout(15_000);
   return {context,page:await context.newPage()};
  };
  for(const [width,account] of [[320,harness.accounts.mobile],[390,harness.accounts.desktop]]){
   const {context,page}=await open(width,'block');
   const row={width};
   await login(page,harness.origin,account.owner,'owner');
   const api=async(path,body,{method=body===undefined?'GET':'POST',headers={}}={})=>{
    const result=await page.evaluate(async([path,body,method,headers])=>{const me=await(await fetch('/api/auth/me')).json();const response=await fetch(path,{method,headers:{...(body===null?{}:{'Content-Type':'application/json'}),'X-CSRF-Token':me.csrfToken,...headers},body:body===null?undefined:JSON.stringify(body)});return {status:response.status,data:await response.json().catch(()=>({}))};},[path,body??null,method,headers]);
    assert.ok(result.status<300,`${method} ${path} ${result.status} ${result.data.error}`);return result.data;
   };
   await api('/api/fundraising/settings',{baseCurrency:'USD',fiscalYearStartMonth:7,acknowledgementTaskEnabled:true,expectedVersion:0},{method:'PUT'});
   let seed=7;await loadDemoData({api,random:()=>(seed=seed*16807%2147483647)/2147483647});

   const cdp=await context.newCDPSession(page);
   assert.deepEqual((await cdp.send('Page.getAppManifest')).errors,[]);
   // A test context is private browsing, which is the only reason left that Chrome may give.
   assert.deepEqual((await cdp.send('Page.getInstallabilityErrors')).installabilityErrors.map(item=>item.errorId).filter(id=>id!=='in-incognito'),[]);
   row.installable=true;

   await page.reload();
   const hint=page.getByRole('complementary',{name:'Add Wimblo to your home screen'});
   // Chrome offers the install prompt only outside private browsing, so iPhone wording is not expected here either.
   await page.getByRole('heading',{name:/^Welcome/}).waitFor();
   await page.evaluate(()=>dispatchEvent(Object.assign(new Event('beforeinstallprompt'),{prompt:async()=>{}})));
   await hint.getByRole('button',{name:'Not now'}).click();
   await page.reload();await page.getByRole('heading',{name:/^Welcome/}).waitFor();
   await page.evaluate(()=>dispatchEvent(Object.assign(new Event('beforeinstallprompt'),{prompt:async()=>{}})));
   assert.equal(await hint.count(),0);row.hintDismissed=true;

   const problems={};
   const check=async label=>{
    await page.waitForLoadState('networkidle');await page.waitForTimeout(250);
    const found=await page.evaluate(measure);
    if(found.page||found.sideways.length||found.small.length||found.zooms.length)problems[label]=found;
   };
   const visit=async view=>{await page.goto(`${harness.origin}/?view=${view}`);await page.locator('#production-main').waitFor();};
   for(const view of ['home','people','directory','events','grants','work','fundraising']){await visit(view);await check(view);}
   for(const tab of ['Gifts','Retention','Campaigns','Pledges','Settings']){
    await page.locator('.fr-tabs').getByRole('tab',{name:tab,exact:true}).click();await check(`fundraising ${tab}`);
   }
   await page.locator('.fr-tabs').getByRole('tab',{name:'Overview',exact:true}).click();
   await page.locator('table[data-cards] td[data-label]').first().waitFor();row.tablesAsCards=true;
   await page.locator('.fr-tabs').getByRole('tab',{name:'Gifts',exact:true}).click();
   await page.getByRole('button',{name:/^Record (a )?gift$/}).click();await check('record a gift');
   await visit('grants');await page.getByRole('tab',{name:'Calendar'}).click();await check('grant calendar');
   await visit('people');
   await page.locator('.party-list button').first().click();await page.locator('.relationship-workspace').waitFor();await check('person record');
   assert.deepEqual(problems,{},`layout at ${width}`);row.layout=true;

   await page.route(`${harness.origin}/`,route=>route.fulfill({contentType:'text/html',body:'<script type="module" src="/assets/index-newer.js"></script>'}));
   await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
   await page.getByText('Wimblo has been updated.').waitFor();row.updateNotice=true;
   await context.close();
   proof.journeys.push(row);
  }
  // Offline: only the three public files are ever kept, before and after signing out.
  const {context,page}=await open(390,'allow');
  const account=harness.accounts.desktop.owner;
  await harness.rewindAuthenticator(account.identityId);
  await login(page,harness.origin,account,'owner');
  await page.evaluate(()=>navigator.serviceWorker.ready.then(()=>{}));
  await page.reload();await page.getByRole('heading',{name:/^Welcome/}).waitFor();
  const kept=()=>page.evaluate(async()=>{const urls=[];for(const name of await caches.keys())urls.push(...(await(await caches.open(name)).keys()).map(request=>new URL(request.url).pathname));return urls.sort();});
  const publicFiles=['/icons/icon-192.png','/offline.css','/offline.html'];
  assert.deepEqual(await kept(),publicFiles);
  await page.getByRole('button',{name:'Menu, open navigation'}).click();
  await page.getByRole('button',{name:'Sign out',exact:true}).click();
  await page.getByRole('heading',{name:'Sign in to Wimblo'}).waitFor();
  assert.deepEqual(await kept(),publicFiles);proof.nothingPersonalKept=true;
  await context.setOffline(true);
  await page.reload();
  await page.getByRole('heading',{name:'You’re offline'}).waitFor();proof.offlinePage=true;
  await context.close();
 }finally{await browser?.close();await cleanup?.();}
 proof.cleanup=true;
 return proof;
}
