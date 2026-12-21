import assert from 'node:assert/strict';
import {openPeople,noOverflow,responseFor} from './core-journey.mjs';
import {button,navigate,checkPanel,createParty,runWorkspace} from './core-workspace-browser.mjs';

async function exercise(page,viewer,account,mobile){
 const field=name=>page.locator('[name="'+name+'"]');
 const selector=p=>p.getByRole('combobox',{name:'Sales pipeline',exact:true});
 const heading=(p,name)=>p.getByRole('heading',{name,exact:true}).waitFor();
 const card=(p,name)=>p.locator('article.opportunity-card').filter({hasText:name});
 const leadRow=id=>page.locator('li[data-lead-id="'+id+'"]');
 const gross=p=>p.locator('[data-forecast-currency="USD"] [data-forecast-total="gross"]');
 async function write(path,trigger,method='POST'){
  const pending=responseFor(page,'/api/crm/'+path,method);
  await trigger.click();
  const res=await pending;
  assert.equal(res.status(),method==='POST'?201:200,path);
  return res.json();
 }
 async function setup(name,initial){
  if(!initial)await button(page,'Add pipeline').click();
  const form=page.getByRole('form',{name:initial?'Set up sales pipeline':'Add sales pipeline'});
  await form.getByLabel('Pipeline name',{exact:true}).fill(name);
  await checkPanel(page,form,{alignStart:true});
  const {pipeline}=await write(initial?'pipelines/default':'pipelines',button(form,'Create pipeline'));
  assert.equal(pipeline.isDefault,initial);
  await heading(page,name);
  return pipeline;
 }
 async function select(p,board){
  await selector(p).selectOption(board.pipelineId);
  await heading(p,board.name);
  assert.equal(await selector(p).inputValue(),board.pipelineId);
 }
 async function createLead(board,amount,deal){
  await field('leadPartySearch').fill('Cedar');
  await page.locator('ul[aria-label="Matching constituents"]').getByRole('button',{name:/Cedar Arts/}).click();
  await field('leadSource').fill('Referral');
  await field('leadAmount').fill(amount);
  await field('leadCurrency').fill('USD');
  await field('leadStage').selectOption(board.stages[0].stageId);
  await field('leadCloseDate').fill('2027-07-01');
  const {lead}=await write('leads',button(page,'Create lead'));
  assert.equal(lead.pipelineId,board.pipelineId);
  const row=leadRow(lead.leadId);
  await row.waitFor();
  if(!deal)return lead;
  await row.locator('[name="opportunityName"]').fill(deal);
  const {opportunity}=await write('leads/'+lead.leadId+'/convert',button(row,'Convert lead'));
  assert.equal(opportunity.pipelineId,board.pipelineId);
  await card(page,deal).waitFor();
  await row.waitFor({state:'detached'});
  return opportunity;
 }
 async function verify(p,deal,amount){
  await card(p,deal).waitFor();
  assert.equal(await p.locator('article.opportunity-card').count(),1);
  assert.equal((await gross(p).innerText()).replace(/\s/g,''),'USD'+amount);
  await noOverflow(p);
 }
 await openPeople(page,mobile);
 await createParty(page,'organization','Cedar Arts');
 await navigate(page,mobile,'Sales');
 const first=await setup('New accounts',true);
 await createLead(first,'180.00','First order');
 const pending=await createLead(first,'300.00');
 await verify(page,'First order','180.00');
 const next=await setup('Renewals',false);
 assert.notEqual(first.pipelineId,next.pipelineId);
 assert.equal(await gross(page).count(),0);
 assert.equal(await leadRow(pending.leadId).count(),0);
 const renewal=await createLead(next,'275.25','Annual renewal');
 await verify(page,'Annual renewal','275.25');
 await field('leadSource').fill('In progress');
 await button(page,'Discard lead draft').waitFor();
 assert.ok(await selector(page).isDisabled());
 assert.ok(await button(page,'Edit pipeline').isDisabled());
 await button(page,'Discard lead draft').click();
 await button(page,'Edit pipeline').click();
 const edit=page.getByRole('form',{name:'Edit sales pipeline'});
 await button(edit,'Move stage 2 up').click();
 assert.equal(await edit.getByLabel('Stage 1 name',{exact:true}).inputValue(),'Proposal');
 const {pipeline}=await write('pipelines/'+next.pipelineId,button(edit,'Save pipeline'),'PATCH');
 assert.equal(pipeline.stages[1].stageId,renewal.stageId);
 await edit.waitFor({state:'detached'});
 await verify(page,'Annual renewal','275.25');
 await select(page,first);
 await leadRow(pending.leadId).waitFor();
 const current=leadRow(pending.leadId);
 const statusPath='leads/'+pending.leadId+'/status';
 async function changeStatus(status,version,interrupt=false){
  await current.locator('[name="nextLeadStatus"]').selectOption(status);
  const apply=button(current,'Apply status');
  let saved,original;
  if(interrupt){
   await page.route('**/api/crm/'+statusPath,async route=>{
    original=route.request().postDataJSON();
    const response=await route.fetch();
    assert.equal(response.status(),200);
    saved=await response.json();
    await route.abort('failed');
   },{times:1});
   await apply.click();
   await button(page,'Retry status change').waitFor();
   assert.ok(await selector(page).isDisabled());
  }
  const receipt=responseFor(page,'/api/crm/'+statusPath,'POST');
  await (interrupt?button(page,'Retry status change'):apply).click();
  const res=await receipt;
  assert.equal(res.status(),200);
  const body=await res.json();
  if(interrupt){
   assert.deepEqual(res.request().postDataJSON(),original);
   assert.deepEqual(body,saved);
  }
  assert.equal(body.lead.status,status);
  assert.equal(body.lead.version,version);
  await current.waitFor({state:'detached'});
  await field('leadStatus').selectOption(status);
  await current.waitFor();
  await noOverflow(page);
 }
 await changeStatus('working',2,true);
 await changeStatus('disqualified',3);
 assert.equal(await button(current,'Convert lead').count(),0);
 await changeStatus('working',4);
 await changeStatus('qualified',5);
 assert.equal(await button(current,'Convert lead').count(),1);
 await verify(page,'First order','180.00');
 await page.reload();
 await heading(page,first.name);
 await field('leadStatus').selectOption('qualified');
 await current.waitFor();
 await select(page,next);
 await field('leadStatus').selectOption('qualified');
 await verify(page,'Annual renewal','275.25');
 assert.equal(await leadRow(pending.leadId).count(),0);
 assert.deepEqual(await page.locator('.pipeline-stage h2').allTextContents(),['Proposal','Discovery','Won','Lost']);
 assert.equal(await card(page,'Annual renewal').getByRole('combobox').inputValue(),renewal.stageId);
 await field('forecastMonth').selectOption('2027-07');
 const detail=page.locator('details').filter({has:page.locator('summary').filter({hasText:'Forecast by stage'})});
 await detail.locator('summary').press('Enter');
 const stage=detail.locator('[data-forecast-stage="'+renewal.stageId+'"]');
 await stage.waitFor();
 assert.equal(await detail.locator('[data-forecast-stage]').count(),1);
 const values=(await stage.innerText()).replace(/\s/g,'');
 assert.match(values,/Discovery/);
 assert.match(values,/USD275\.25/);
 assert.match(values,/USD55\.05/);
 await noOverflow(page);
 await navigate(viewer,mobile,'Sales Read-only');
 await heading(viewer,first.name);
 await verify(viewer,'First order','180.00');
 await select(viewer,next);
 await verify(viewer,'Annual renewal','275.25');
 assert.ok(await card(viewer,'Annual renewal').getByRole('combobox').isDisabled());
 for(const name of ['Add pipeline','Edit pipeline','Create lead','Move opportunity'])assert.equal(await button(viewer,name).count(),0);
 return {qualification:true,stageForecast:true,scopedLeads:true,scopedDeals:true,forecast:true,draftProtected:true,reordered:true,viewerReadOnly:true,noOverflow:true};
}

export function runMultiplePipelines(options){
 return runWorkspace(options,exercise,{includeSales:true});
}
