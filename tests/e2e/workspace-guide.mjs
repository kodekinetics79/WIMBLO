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
  await page.locator('.brief-guide').waitFor();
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

export async function runWorkspaceGuide(options){
 return runWorkspace(options,async(page,viewer,account,mobile)=>{
  const brief=page.locator('.operating-brief');
  const guide=page.getByRole('region',{name:'Quick guide'});
  const chooser=guide.getByLabel('Choose a task');
  const preview=page.getByRole('region',{name:'Directory preview'});
  await preview.getByText('No relationships yet',{exact:true}).waitFor();
  assert.equal(await preview.locator('#directory-preview-all-count').textContent(),'0');
  assert.equal(await preview.locator('.brief-mix-bar').count(),0);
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
  const launchpad=page.getByRole('region',{name:'Workspaces',exact:true});
  await launchpad.waitFor();
  const paymentLauncher=button(launchpad,'Open Payments workspace');
  await paymentLauncher.waitFor();
  assert.equal(await viewer.getByRole('region',{name:'Workspaces',exact:true}).getByRole('button',{name:'Open Payments workspace',exact:true}).count(),0);
  await paymentLauncher.press('Enter');
  await page.getByRole('heading',{name:'Payments',exact:true}).waitFor();
  assert.equal(await page.getByRole('region',{name:'Task guide',exact:true}).count(),0,'Direct launcher must not force a walkthrough');
  await navigate(page,mobile,'Operating brief');
  await checkPanel(page,brief,{alignStart:true});
  const minTarget=mobile?44:24;
  for(const filter of await preview.locator('button[aria-pressed]').all()){
   const bounds=await filter.boundingBox();
   assert.ok(bounds.width>=minTarget&&bounds.height>=minTarget,'Preview filters need a usable target');
  }
  assert.equal(await viewer.locator('.brief-guide option[value="payments"]').count(),0);
  assert.equal(await viewer.locator('.brief-actions button').count(),0);
  assert.equal(await page.locator('.prod-wordmark img').evaluate(el=>el.naturalWidth>0),true);
  const policy='**/api/intelligence/policy';
  let unblock;
  const hold=new Promise(resolve=>{unblock=resolve;});
  await page.route(policy,async route=>{await hold;await route.continue();},{times:1});
  await chooser.selectOption('intelligence');
  await button(guide,'Open Intelligence').press('Enter');
  const guided=page.getByRole('region',{name:'Task guide'});
  await guided.waitFor();
  await page.waitForFunction(()=>document.activeElement.id==='production-main');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  const nextTip=button(guided,'Next tip');
  assert.ok(await nextTip.evaluate(el=>el===document.activeElement));
  unblock();
  await page.getByText('Priorities off',{exact:true}).waitFor();
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
  assert.ok(await nextTip.evaluate(el=>el===document.activeElement),'A late response must not interrupt keyboard guidance');
  await page.keyboard.press('Enter');
  await guided.getByText('Review tasks due today or overdue',{exact:true}).waitFor();
  await navigate(page,mobile,'Operating brief');
  await chooser.selectOption('payments');
  await guide.getByText('Check the amount and currency',{exact:true}).waitFor();
  await button(guide,'Open Payments').press('Enter');
  await page.getByRole('heading',{name:'Payments',exact:true}).waitFor();
  const helper=page.getByRole('region',{name:'Task guide'});
  await helper.getByText('Search by contact name',{exact:true}).waitFor({timeout:4000});
  await checkPanel(page,helper,{alignStart:true});
  await button(helper,'Next tip').press('Enter');
  await helper.getByText('Check the amount and currency',{exact:true}).waitFor();
  await button(helper,'Previous tip').press('Enter');
  await helper.getByText('Search by contact name',{exact:true}).waitFor();
  await button(helper,'Next tip').press('Enter');
  await button(helper,'Next tip').press('Enter');
  await helper.getByText('Review test events. No funds move.',{exact:true}).waitFor();
  await button(helper,'Close guide').press('Enter');
  assert.equal(await helper.count(),0);
  assert.ok(await page.locator('#production-main').evaluate(el=>el===document.activeElement));
  await navigate(page,mobile,'Operating brief');
  await chooser.selectOption('people');
  await button(guide,'Open people & organizations').press('Enter');
  await helper.getByText('Search by name',{exact:true}).waitFor();
  await navigate(page,mobile,'Operating brief');
  await navigate(page,mobile,'People & organizations');
  assert.equal(await helper.count(),0);
  await navigate(page,mobile,'Operating brief');
  await button(brief,'Add relationship').press('Enter');
  await page.getByRole('form',{name:'Add relationship',exact:true}).waitFor();
  await navigate(page,mobile,'People & organizations');
  await createParty(page,'person','Riley Morgan');
  await navigate(page,mobile,'Operating brief');
  await preview.getByText('Riley Morgan',{exact:true}).waitFor();
  for(const [key,count] of Object.entries({all:'1',person:'1',organization:'0'}))assert.equal(await preview.locator('#directory-preview-'+key+'-count').textContent(),count);
  assert.equal(await preview.locator('.brief-mix-bar').count(),1);
  assert.match(await preview.locator('#directory-preview-scope').textContent(),/Counts reflect loaded records, not directory totals/);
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
  await button(preview,'Organizations').press('Enter');
  await preview.getByText('No matches in this preview',{exact:true}).waitFor();
  await button(preview,'People').press('Enter');
  assert.equal(await button(preview,'People').getAttribute('aria-pressed'),'true');
  assert.equal(await preview.locator('#directory-preview-person-count').textContent(),'1');
  await preview.getByText('Riley Morgan',{exact:true}).waitFor();
  await chooser.selectOption('reports');
  assert.equal(await guide.locator('li').first().evaluate(el=>getComputedStyle(el).animationName),'none');
  await checkPanel(page,brief,{alignStart:true});
  await button(guide,'Open reports').press('Enter');
  await button(helper,'Next tip').press('Enter');
  assert.equal(await helper.locator('strong').evaluate(el=>getComputedStyle(el).animationName),'none');
  await button(helper,'Dismiss guide').press('Enter');
  assert.equal(await helper.count(),0);
  await navigate(page,mobile,'Operating brief');
  await preview.getByRole('button',{name:/Riley Morgan/}).press('Enter');
  await page.locator('.party-list button.active').filter({hasText:'Riley Morgan'}).waitFor();
  await checkLateDirectory(page,mobile);
  await navigate(page,mobile,'Operating brief');
  await page.waitForFunction(()=>document.querySelector('#directory-preview-all-count')?.textContent==='3');
  assert.equal(await preview.locator('#directory-preview-person-count').textContent(),'1');
  assert.equal(await preview.locator('#directory-preview-organization-count').textContent(),'2');
  await checkPanel(page,brief,{alignStart:true});
  await options.captureDashboard?.(page,mobile?'mobile':'desktop');
  await button(brief,'Import CSV').press('Enter');
  await page.getByRole('heading',{name:/Import|CSV/i}).first().waitFor();
  return {launchpadNavigation:true,guidedNavigation:true,managementNavigation:true,selectionRetained:true,roleBound:true,guide:true,filters:true,create:true,importEntry:true,reducedMotion:true,keyboard:true};
 },{includeIntelligence:true,includeSales:true,includePayments:true,includeService:true,includeMembership:true,
    includeVolunteer:true,includeMarketing:true,includeEvents:true,includeFundraising:true,includeGrants:true});
}
