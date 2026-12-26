import assert from 'node:assert/strict';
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
 // A sign-in older than 15 minutes: the write is refused and the person is told to sign in again, not that access changed.
 await select.selectOption(team.teamId);
 await amount.fill('990.00');
 await harness.ageSignIns(account.owner.identityId);
 const refused=await write(page,path,button(panel,'Save target'),403);
 assert.equal(refused.code,'SIGN_IN_AGAIN');
 const banner=page.locator('p.prod-sign-in-again');
 await banner.waitFor();
 assert.equal(await banner.innerText(),refused.error);
 assert.ok(await banner.isVisible());
 await panel.getByRole('alert').filter({hasText:refused.error}).waitFor();
 await noOverflow(page);
 return {created:true,reloaded:true,revised:true,exactRetry:true,viewerReadOnly:true,staleSignIn:true,noOverflow:true};
}

export function runSalesTargets(options){
 return runWorkspace(options,exercise,{includeSales:true,includeStaff:true});
}
