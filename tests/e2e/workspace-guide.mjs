import assert from 'node:assert/strict';
import {runWorkspace,navigate,checkPanel,createParty,button} from './core-workspace-browser.mjs';

async function withSlowDirectory(page,act){
 const pattern='**/api/crm/parties?limit=100&offset=0';
 let release,started;
 const hold=new Promise(resolve=>{release=resolve;});
 const waiting=new Promise(resolve=>{started=resolve;});
 await page.route(pattern,async route=>{
  const response=await route.fetch();
  assert.equal(response.status(),200);
  started();
  await hold;
  await route.fulfill({response});
 },{times:1});
 try{
  await page.reload();
  await page.locator('.brief-panels').waitFor();
  await waiting;
  await act();
 }finally{release();}
}

async function checkLateDirectory(page,mobile){
 await createParty(page,'organization','A local organization');
 await navigate(page,mobile,'Operating brief');
 await withSlowDirectory(page,async()=>{
  const search=page.getByPlaceholder('Search people and organizations');
  await search.fill('Riley');
  await page.locator('.prod-search-results button').filter({hasText:'Riley Morgan'}).press('Enter');
  await page.getByRole('heading',{name:'People & organizations',exact:true}).waitFor();
 });
 await page.locator('.party-list').waitFor();
 assert.equal(await page.locator('.party-list button.active strong').textContent(),'Riley Morgan');
 await navigate(page,mobile,'Operating brief');
 await withSlowDirectory(page,async()=>{
  await button(page.locator('.operating-brief'),'Add relationship').press('Enter');
  const form=page.getByRole('form',{name:'Add relationship'});
  await form.getByLabel('Relationship type').selectOption('organization');
  await form.getByLabel('Display name',{exact:true}).fill('Zeta local');
  await form.getByLabel('Legal name',{exact:true}).fill('Zeta local');
  await button(form,'Create relationship').press('Enter');
  await form.waitFor({state:'hidden'});
 });
 await page.locator('.party-list').waitFor();
 assert.equal(await page.locator('.party-list button.active strong').textContent(),'Zeta local');
 await page.getByRole('heading',{name:'Zeta local',exact:true}).waitFor();
}

async function waitForOpenRail(page){
 await page.waitForFunction(()=>{
  const drawer=document.querySelector('.prod-rail.is-open');
  if(!drawer||drawer.inert)return false;
  const bounds=drawer.getBoundingClientRect();
  return Math.abs(bounds.left)<0.5&&bounds.width>0&&bounds.right<=innerWidth+0.5&&
   drawer.getAnimations().every(animation=>animation.playState!=='running');
 });
}

async function checkManagementNavigation(page,mobile,options){
 if(mobile){
  await button(page,'Menu, open navigation').press('Enter');
  await waitForOpenRail(page);
  await options.captureNavigation?.(page,'mobile-drawer');
 }
 const rail=page.locator('.prod-rail nav');
 const settings=button(rail.getByRole('group',{name:'Management',exact:true}),'Workspace settings');
 await rail.evaluate(node=>{node.scrollTop=0;});
 await settings.scrollIntoViewIfNeeded();
 assert.ok(await rail.evaluate(node=>node.scrollTop>0),'Owner can scroll down to Management');
 assert.ok(await settings.evaluate(node=>{
  const bounds=node.getBoundingClientRect(),scrollport=node.closest('nav').getBoundingClientRect();
  return bounds.top>=Math.max(scrollport.top,0)-0.5&&bounds.bottom<=Math.min(scrollport.bottom,innerHeight)+0.5&&bounds.left>=0&&bounds.right<=innerWidth+0.5;
 }),'Workspace settings is visible in the rail scrollport');
 await options.captureNavigation?.(page,mobile?'mobile-management':'desktop-management');
 await settings.click();
 await page.getByRole('heading',{name:'Workspace settings',exact:true}).waitFor();
 if(mobile){
  await button(page,'Menu, open navigation').press('Enter');
  await waitForOpenRail(page);
 }
 assert.equal(await settings.getAttribute('aria-current'),'page');
 const home=button(rail.getByRole('group',{name:'Workspace',exact:true}),'Operating brief');
 await home.scrollIntoViewIfNeeded();
 await home.press('Enter');
 await page.locator('.operating-brief').waitFor();
}

// Every panel loads on its own, so wait for all of them and fail on any that could not load.
async function settled(page){
 await page.locator('.brief-panels').waitFor();
 await page.waitForFunction(()=>!document.querySelector('.brief-panels [role="status"]'));
 assert.equal(await page.locator('.brief-panels [role="alert"]').count(),0,'No brief panel may fail to load');
}

async function checkLateResponse(page,mobile){
 const pattern='**/api/service/overview';
 let release;
 const hold=new Promise(resolve=>{release=resolve;});
 await page.route(pattern,async route=>{await hold;await route.continue();},{times:1});
 const brief=page.locator('.operating-brief');
 await navigate(page,mobile,'Payments');
 await navigate(page,mobile,'Operating brief');
 const first=button(brief,'Add your first person or organization');
 await first.focus();
 assert.equal(await button(brief,'Create a service queue').count(),0);
 release();
 await button(brief,'Create a service queue').waitFor();
 await settled(page);
 assert.ok(await first.evaluate(el=>el===document.activeElement),'A late panel response must not move keyboard focus');
}

export async function runWorkspaceGuide(options){
 return runWorkspace(options,async(page,viewer,account,mobile)=>{
  const brief=page.locator('.operating-brief');
  const setup=brief.getByRole('region',{name:'Getting started'});
  // An empty workspace is told what to do first.
  await settled(page);
  await button(setup,'Add your first person or organization').waitFor();
  await button(setup,'Import records from CSV').waitFor();
  // Grouping changes presentation only: owner labels remain readable and viewer grants remain bounded.
  if(mobile)await button(page,'Menu, open navigation').press('Enter');
  const rail=page.locator('.prod-rail nav');
  assert.deepEqual(await rail.getByRole('group').evaluateAll(nodes=>nodes.map(node=>node.getAttribute('aria-label'))),['Workspace','Giving & growth','Community','Operations','Management']);
  assert.equal(await button(rail.getByRole('group',{name:'Workspace',exact:true}),'Operating brief').getAttribute('aria-current'),'page');
  assert.equal(await rail.evaluate(node=>node.scrollWidth<=node.clientWidth),true,'Navigation groups must not widen the scrolling rail');
  assert.equal(await viewer.locator('.prod-nav-group[aria-label="Operations"]').count(),0);
  if(mobile){
   await page.keyboard.press('Escape');
   await button(page,'Menu, open navigation').waitFor();
  }
  await checkManagementNavigation(page,mobile,options);
  // Found by its description, because a closed drawer's hidden help text would otherwise count as part of the name.
  const payments=target=>target.locator('.prod-rail nav button[aria-describedby="nav-hint-payments"]');
  assert.equal(await payments(page).count(),1);
  assert.equal(await payments(viewer).count(),0);
  await settled(viewer);
  await viewer.locator('.operating-brief').getByText('Read-only access').waitFor();
  assert.equal(await viewer.getByRole('region',{name:'Getting started'}).count(),0,'A viewer is not offered setup');
  assert.equal(await viewer.locator('.brief-actions button').count(),0);
  await navigate(page,mobile,'Payments');
  await page.getByRole('heading',{name:'Payments',exact:true}).waitFor();
  await navigate(page,mobile,'Operating brief');
  await settled(page);
  await checkPanel(page,brief,{alignStart:true});
  const minTarget=mobile?44:24;
  for(const control of await brief.locator('button:visible').all()){
   const bounds=await control.boundingBox();
   assert.ok(bounds.width>=minTarget&&bounds.height>=minTarget,'Brief controls need a usable target: '+await control.textContent());
  }
  assert.equal(await page.locator('.prod-wordmark img').evaluate(el=>el.naturalWidth>0),true);
  await checkLateResponse(page,mobile);
  await button(setup,'Add your first person or organization').press('Enter');
  await page.getByRole('form',{name:'Add relationship',exact:true}).waitFor();
  await navigate(page,mobile,'Operating brief');
  await button(brief,'Add relationship').press('Enter');
  await page.getByRole('form',{name:'Add relationship',exact:true}).waitFor();
  await navigate(page,mobile,'People & organizations');
  await createParty(page,'person','Riley Morgan');
  await navigate(page,mobile,'Operating brief');
  await settled(page);
  assert.equal(await button(brief,'Add your first person or organization').count(),0);
  assert.equal(await button(brief,'Import records from CSV').count(),0);
  const search=page.getByPlaceholder('Search people and organizations');
  const matches=page.locator('.prod-search-results');
  for(const key of ['Escape','Tab']){
   await search.fill('Riley');
   await matches.getByText('Riley Morgan',{exact:true}).waitFor();
   await page.keyboard.press('Tab');
   assert.ok(await matches.evaluate(el=>el.contains(document.activeElement)));
   await page.keyboard.press(key);
   await matches.waitFor({state:'hidden',timeout:2000});
   assert.ok(await search.evaluate(el=>!el.value));
   assert.equal(await search.evaluate(el=>el===document.activeElement),key==='Escape');
  }
  await page.emulateMedia({reducedMotion:'reduce'});
  await navigate(page,mobile,'People & organizations');
  await navigate(page,mobile,'Operating brief');
  await settled(page);
  assert.deepEqual(await page.locator('.prod-route').evaluate(el=>[getComputedStyle(el).animationName,el.getAnimations({subtree:true}).length]),['none',0]);
  await button(brief,'Open service').press('Enter');
  await page.getByRole('heading',{name:'Service',exact:true}).waitFor();
  await navigate(page,mobile,'People & organizations');
  await checkLateDirectory(page,mobile);
  await navigate(page,mobile,'Operating brief');
  await settled(page);
  await checkPanel(page,brief,{alignStart:true});
  await options.captureDashboard?.(page,mobile?'mobile':'desktop');
  await button(brief,'Import CSV').press('Enter');
  await page.getByRole('heading',{name:/Import|CSV/i}).first().waitFor();
  return {managementNavigation:true,selectionRetained:true,roleBound:true,gettingStarted:true,lateResponse:true,create:true,importEntry:true,reducedMotion:true,keyboard:true};
 },{includeIntelligence:true,includeSales:true,includePayments:true,includeService:true,includeMembership:true,
    includeVolunteer:true,includeMarketing:true,includeEvents:true,includeFundraising:true,includeGrants:true});
}
