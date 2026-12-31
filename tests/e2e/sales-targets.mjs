import assert from 'node:assert/strict';
import {totp} from '../../server/mfa.js';
import {openPeople,noOverflow,responseFor} from './core-journey.mjs';
import {button,navigate,checkPanel,createParty,runWorkspace} from './core-workspace-browser.mjs';

const path='/api/crm/sales-targets';
const field=(scope,name)=>scope.getByLabel(name,{exact:true});
async function write(page,url,submit,status=201,method='POST'){
 const pending=responseFor(page,url,method);
 await submit.click();
 const result=await pending;
 assert.equal(result.status(),status,url);
 return result.json();
}

async function createTeam(page,mobile,staff){
 await navigate(page,mobile,'Workspace settings');
 const pane=page.getByRole('region',{name:'Teams & manager access',exact:true});
 const roster=pane.getByRole('form',{name:'Team roster',exact:true});
 await field(roster,'Team name').fill('Renewals');
 await field(roster,'Include Browser staff').check();
 await button(pane,'Review team').press('Enter');
 const {team}=await write(page,'/api/auth/teams',button(pane,'Save team'));
 assert.deepEqual(team.identityIds,[staff]);
 await button(pane,'Edit Renewals').waitFor();
 return team;
}

async function createDeal(page,staff,month){
 const setup=page.getByRole('form',{name:'Set up sales pipeline'});
 await field(setup,'Pipeline name').fill('Renewal pipeline');
 const {pipeline}=await write(page,'/api/crm/pipelines/default',button(setup,'Create pipeline'));
 const input=name=>page.locator('[name="'+name+'"]');
 await input('leadPartySearch').fill('Harbor');
 await page.locator('ul[aria-label="Matching constituents"]').getByRole('button',{name:/Harbor Arts/}).click();
 await input('leadSource').fill('Referral');
 await input('leadAmount').fill('250.00');
 await input('leadCurrency').fill('USD');
 await input('leadStage').selectOption(pipeline.stages[0].stageId);
 await input('leadProbability').fill('40');
 await input('leadCloseDate').fill(month+'-15');
 const {lead}=await write(page,'/api/crm/leads',button(page,'Create lead'));
 const row=page.locator('li[data-lead-id="'+lead.leadId+'"]');
 await button(row,'Assign owner').click();
 await row.getByRole('combobox',{name:'Sales owner',exact:true}).selectOption(staff);
 await write(page,'/api/crm/subjects/'+lead.leadId+'/owner',button(row,'Save owner'),200,'PATCH');
 await row.getByText('Owner: Browser staff',{exact:true}).waitFor();
 await row.locator('[name="opportunityName"]').fill('Harbor renewal');
 const {opportunity}=await write(page,'/api/crm/leads/'+lead.leadId+'/convert',button(row,'Convert lead'));
 assert.equal(opportunity.ownerIdentityId,staff);
 assert.equal(opportunity.probability,40);
 await page.locator('article.opportunity-card').filter({hasText:'Harbor renewal'}).waitFor();
 return {opportunityId:opportunity.opportunityId,won:pipeline.stages.find(stage=>stage.kind==='won')};
}

async function exercise(page,viewer,account,mobile,recipient,inbox,cycle,helper,staffPage,harness){
 const staff=account.staff.identityId;
 await openPeople(page,mobile);
 await createParty(page,'organization','Harbor Arts');
 const team=await createTeam(page,mobile,staff);
 await navigate(page,mobile,'Sales');
 const panel=page.getByRole('region',{name:'Team targets',exact:true});
 const select=panel.getByRole('combobox',{name:'Team',exact:true}),amount=field(panel,'Target amount');
 const report=panel.locator('[data-target-team="'+team.teamId+'"]');
 async function open(){
  const pending=responseFor(page,path,'GET');
  await button(page,'Team targets').press('Enter');
  const response=await pending;
  assert.equal(response.status(),200);
  const result=await response.json();
  assert.equal(result.currency,'USD');
  assert.equal(result.teams[0].teamId,team.teamId);
  assert.equal(result.teams[0].memberCount,1);
  return result;
 }
 async function values(expected){
  for(const [key,value] of Object.entries(expected)){
   const total=report.locator('[data-target-total="'+key+'"]');
   await total.waitFor();
   assert.equal((await total.innerText()).replace(/[,\s]/g,''),'USD'+value,key);
  }
 }
 const {month,targets}=await open();
 assert.deepEqual(targets,[]);
 await panel.locator('select[name="targetTeam"],[role="alert"]').first().waitFor();
 assert.equal(await panel.getByRole('alert').count(),0,await panel.innerText());
 await select.selectOption(team.teamId);
 await amount.fill('1200.00');
 // Lose the response after commit and require a matching request and receipt on retry.
 let original;
 await page.route('**'+path,async route=>{
  const result=await route.fetch();
  original={status:result.status(),body:await result.json(),request:route.request().postDataJSON()};
  await route.abort('failed');
 },{times:1});
 await button(panel,'Save target').click();
 const retry=button(panel,'Retry save');
 await retry.waitFor();
 assert.equal(original.status,201);
 assert.equal(original.request.expectedVersion,0);
 assert.equal(original.request.targetCents,120000);
 assert.equal(original.request.teamId,team.teamId);
 assert.equal(original.request.month,month);
 const replay=page.waitForRequest(req=>new URL(req.url()).pathname===path&&req.method()==='POST');
 const receipt=await write(page,path,retry,200);
 assert.deepEqual((await replay).postDataJSON(),original.request);
 assert.deepEqual(receipt,original.body);
 assert.equal(receipt.version,1);
 await values({target:'1200.00',won:'0.00',remaining:'1200.00'});
 const {opportunityId,won}=await createDeal(page,staff,month);
 await page.reload();
 const saved=await open();
 assert.equal(saved.targets.length,1);
 assert.equal(saved.targets[0].version,1);
 await values({target:'1200.00',open:'250.00',weighted:'100.00',won:'0.00',remaining:'1200.00'});
 await checkPanel(page,panel,{alignStart:true});
 await select.selectOption(team.teamId);
 await amount.fill('987.65');
 const revision=await write(page,path,button(panel,'Save target'));
 assert.equal(revision.version,2);
 assert.equal(revision.targetCents,98765);
 await report.locator('[data-target-total="target"]').filter({hasText:'987.65'}).waitFor();
 const card=p=>p.locator('article.opportunity-card').filter({hasText:'Harbor renewal'});
 await card(page).getByRole('combobox',{name:'Stage',exact:true}).selectOption(won.stageId);
 const moved=await write(page,'/api/crm/opportunities/'+opportunityId+'/stage',button(card(page),'Move opportunity'),200);
 assert.equal(moved.opportunity.status,'won');
 await page.reload();
 const latest=await open();
 assert.equal(latest.targets[0].version,2);
 await values({target:'987.65',open:'0.00',weighted:'0.00',won:'250.00',remaining:'737.65'});
 await noOverflow(page);
 await navigate(viewer,mobile,'Sales Read-only');
 await card(viewer).waitFor();
 assert.equal(await button(viewer,'Team targets').count(),0);
 assert.equal(await button(viewer,'Save target').count(),0);
 await noOverflow(viewer);
 // A sign-in older than 15 minutes: the save waits while the person confirms it in place, and nothing typed is lost.
 const dialog=page.getByRole('dialog',{name:'Confirm it’s you',exact:true});
 const banner=page.locator('.prod-sign-in-again');
 async function confirm(){
  await field(dialog,'Password').fill(account.owner.password);
  await button(dialog,'Continue').click();
  await harness.rewindAuthenticator(account.owner.identityId);
  await field(dialog,'Authenticator or recovery code').fill(totp(account.owner.secret,Date.now()));
  await button(dialog,'Confirm').click();
  await dialog.waitFor({state:'detached'});
  await banner.waitFor({state:'detached'});
 }
 async function staleSave(value){
  await select.selectOption(team.teamId);
  await amount.fill(value);
  await harness.ageSignIns(account.owner.identityId);
  const refused=await write(page,path,button(panel,'Save target'),403);
  assert.equal(refused.code,'SIGN_IN_AGAIN');
  await dialog.waitFor();
  return refused;
 }
 // Each confirmation is another sign-in from the one test address, and two widths of them pass the ten in five
 // minutes allowed. A fresh server starts a fresh count, as waiting out the window would.
 await harness.restartWeb();
 const refused=await staleSave('990.00');
 assert.equal(await field(dialog,'Email address').inputValue(),account.owner.email);
 assert.equal(await field(dialog,'Email address').getAttribute('readonly'),'');
 await noOverflow(page);
 // Cancel: the save is not sent, the form keeps what was typed and says why, and the banner stays.
 await button(dialog,'Cancel').click();
 await dialog.waitFor({state:'detached'});
 await panel.getByRole('alert').filter({hasText:refused.error}).waitFor();
 assert.equal(await amount.inputValue(),'990.00');
 assert.ok((await banner.innerText()).includes(refused.error));
 assert.match(await banner.innerText(),/What you typed stays on this page\./);
 await noOverflow(page);
 // Confirm from the banner, then save: it is recorded once.
 await button(banner,'Confirm it’s you').click();
 await confirm();
 assert.equal(await amount.inputValue(),'990.00');
 assert.equal((await write(page,path,button(panel,'Save target'))).version,3);
 // Confirming while a save is waiting sends it again by itself.
 await staleSave('991.00');
 const resent=responseFor(page,path,'POST');
 await confirm();
 const saved991=await resent;
 assert.equal(saved991.status(),201);
 assert.equal((await saved991.json()).version,4);
 await report.locator('[data-target-total="target"]').filter({hasText:'991.00'}).waitFor();
 // A refusal whose own message does not say it, as on a screen with no message of its own: the banner announces.
 await navigate(page,mobile,'Home');
 await page.route('**/api/crm/parties?*',route=>route.fulfill({status:403,contentType:'application/json',body:JSON.stringify({...refused,error:'Search refused.'})}),{times:1});
 await page.getByRole('textbox',{name:'Search people and organizations'}).or(page.getByLabel('Search people and organizations',{exact:true})).first().fill('Harbor');
 await banner.getByRole('alert').filter({hasText:refused.error}).waitFor();
 await checkPanel(page,banner);
 await page.getByLabel('Search people and organizations',{exact:true}).fill('');
 // The home page has only a handful of controls, so coverage under the stuck banner is checked on a long screen.
 await navigate(page,mobile,'Sales');
 await page.locator('.pipeline-cards button').first().waitFor();
 const widths=mobile?[375,320]:[1440];
 for(const width of widths){
  if(mobile)await page.setViewportSize({width,height:844});
  await banner.waitFor();
  await noOverflow(page);
  await assertNotCovered(page,banner);
  if(mobile){
   // The keyboard walk above can stop on the skip link, which drops over the menu button while it has focus.
   await page.evaluate(()=>{document.activeElement.blur();window.scrollTo({top:0,behavior:'instant'});});
   await button(page,'Menu, open navigation').click();
   const drawer=page.getByRole('complementary',{name:'Workspace navigation'});
   await assertTopmost(button(drawer,'Done'),'Done at '+width);
   await assertTopmost(button(drawer,'Sign out'),'Sign out at '+width);
   await button(drawer,'Done').click();
   await drawer.waitFor({state:'hidden'}).catch(()=>{});
  }else await assertTopmost(button(page,'Sign out'),'Sign out at '+width);
 }
 if(mobile)await button(page,'Menu, open navigation').click();
 await assertTopmost(button(page,'Sign out'),'Sign out');
 await button(page,'Sign out').click();
 await page.locator('input[type="password"]').waitFor();
 assert.equal(await banner.count(),0);
 return {created:true,reloaded:true,revised:true,exactRetry:true,viewerReadOnly:true,staleSignIn:true,noOverflow:true};
}

// The element a pointer would hit at this control's centre is the control itself.
async function assertTopmost(locator,label){
 await locator.scrollIntoViewIfNeeded();
 await locator.evaluate(async()=>{await Promise.all(document.getAnimations().map(animation=>animation.finished.catch(()=>{})));});
 const hit=await locator.evaluate(node=>{
  const box=node.getBoundingClientRect(),top=document.elementFromPoint(box.x+box.width/2,box.y+box.height/2);
  return node.contains(top)?'':String(top?.outerHTML).slice(0,200);
 });
 assert.equal(hit,'',label+' is covered');
}
// With the banner stuck to the top: the last button on the page, controls reached by Shift+Tab, and a control
// scrolled to the top edge all stay clear of it.
async function assertNotCovered(page,banner){
 const controls=page.locator('#production-main button:visible:enabled');
 const last=controls.last();
 await page.evaluate(()=>window.scrollTo({top:document.documentElement.scrollHeight,behavior:'instant'}));
 await assertTopmost(last,'last button');
 await last.focus();
 let checked=0;
 for(let step=0;step<25;step++){
  await page.keyboard.press('Shift+Tab');
  const found=await page.evaluate(()=>{
   const node=document.activeElement,head=document.querySelector('.prod-sign-in-again');
   if(!node?.closest('#production-main'))return null;
   const box=node.getBoundingClientRect(),top=document.elementFromPoint(box.x+Math.min(box.width/2,20),box.y+Math.min(box.height/2,10));
   return {covered:head.contains(top),name:node.outerHTML.slice(0,120)};
  });
  if(found){checked++;assert.equal(found.covered,false,'focused control under the banner: '+found.name);}
 }
 assert.ok(checked>5,'focus checked '+checked+' controls');
 for(const index of [0,Math.floor(await controls.count()/2)]){
  const control=controls.nth(index);
  await control.evaluate(node=>node.scrollIntoView({block:'start',behavior:'instant'}));
  const gap=await control.evaluate(node=>node.getBoundingClientRect().top-document.querySelector('.prod-sign-in-again').getBoundingClientRect().bottom);
  assert.ok(gap>=0,'scroll padding leaves control '+index+' under the banner by '+-gap);
 }
 assert.ok(await banner.isVisible());
}

export function runSalesTargets(options){
 return runWorkspace(options,exercise,{includeSales:true,includeStaff:true});
}
