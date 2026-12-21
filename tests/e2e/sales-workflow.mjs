import assert from 'node:assert/strict';
import {openPeople,noOverflow,responseFor} from './core-journey.mjs';
import {button,navigate,checkPanel,createParty,runWorkspace} from './core-workspace-browser.mjs';

async function exercise(page,viewer,account,mobile){
 const sales=p=>navigate(p,mobile,'Sales');
 const field=name=>page.locator('[name="'+name+'"]');
 async function write(path,trigger,expected){
  const pending=responseFor(page,'/api/crm/'+path,'POST');
  await trigger.click();
  const res=await pending;
  assert.ok(expected.includes(res.status()),path+' returned '+res.status());
  return res.json();
 }
 async function reloadSales(){
  await page.reload();
  await page.getByRole('heading',{name:'New business',exact:true}).waitFor();
  assert.equal(new URL(page.url()).searchParams.get('view'),'sales');
 }
 await openPeople(page,mobile);
 const party=await createParty(page,'organization','Harbor Arts');
 await sales(page);
 const setup=page.getByRole('form',{name:'Set up sales pipeline'});
 await setup.getByLabel('Pipeline name',{exact:true}).fill('New business');
 await setup.getByLabel('Stage 1 name',{exact:true}).fill('Discovery call');
 await setup.getByLabel('Stage 2 probability',{exact:true}).fill('55');
 await checkPanel(page,setup,{alignStart:true});
 const {pipeline}=await write('pipelines/default',button(setup,'Create pipeline'),[201]);
 assert.equal(pipeline.name,'New business');
 const first=pipeline.stages.find(stage=>stage.name==='Discovery call');
 const proposal=pipeline.stages.find(stage=>stage.name==='Proposal');
 const won=pipeline.stages.find(stage=>stage.kind==='won');
 assert.ok(first&&won);
 assert.equal(proposal.probability,55);
 await button(page,'Edit pipeline').click();
 const edit=page.getByRole('form',{name:'Edit sales pipeline'});
 await edit.getByLabel('Stage 2 probability',{exact:true}).fill('70');
 await checkPanel(page,edit,{alignStart:true});
 const updating=responseFor(page,'/api/crm/pipelines/default','PATCH');
 await button(edit,'Save pipeline').click();
 const responseEdit=await updating;
 assert.equal(responseEdit.status(),200);
 const updated=(await responseEdit.json()).pipeline;
 assert.equal(updated.version,pipeline.version+1);
 assert.equal(updated.stages.find(s=>s.stageId===proposal.stageId).probability,70);
 proposal.probability=70;
 await edit.waitFor({state:'detached'});
 await reloadSales();
 await field('leadPartySearch').fill('Harbor');
 await page.locator('ul[aria-label="Matching constituents"]').getByRole('button',{name:/Harbor Arts/}).click();
 await field('leadSource').fill('Referral');
 await field('leadAmount').fill('1240.25');
 await field('leadCurrency').fill('USD');
 await field('leadStage').selectOption(first.stageId);
 await field('leadProbability').fill('40');
 await field('leadCloseDate').fill('2027-04-12');
 await noOverflow(page);

 // Exercise real writes whose responses never reach the browser. Verify exact replays.
 async function interrupted(path,submit,retryLabel,reopen=null){
  let recorded;
  await page.route('**/api/crm/'+path,async route=>{
   const response=await route.fetch();
   recorded={status:response.status(),body:await response.json(),request:route.request().postDataJSON()};
   await route.abort('failed');
  },{times:1});
  await submit.click();
  const retry=button(page,retryLabel);
  await retry.waitFor();
  assert.equal(recorded.status,201);
  if(reopen)await reopen();
  const repeated=page.waitForRequest(req=>new URL(req.url()).pathname==='/api/crm/'+path&&req.method()==='POST');
  const result=await write(path,retry,[200]);
  assert.deepEqual((await repeated).postDataJSON(),recorded.request);
  assert.deepEqual(result,recorded.body);
  return result;
 }
 const {lead}=await interrupted('leads',button(page,'Create lead'),'Retry create lead');
 assert.equal(lead.partyId,party.partyId);
 assert.equal(lead.expectedValueCents,124025);
 const row=page.locator('li[data-lead-id="'+lead.leadId+'"]');
 await row.waitFor();
 await reloadSales();
 await row.waitFor();
 assert.equal(await page.locator('li[data-lead-id]').count(),1);
 await row.locator('[name="opportunityName"]').fill('Arts partnership');
 const converted=await interrupted('leads/'+lead.leadId+'/convert',button(row,'Convert lead'),'Retry conversion');
 const opportunity=converted.opportunity;
 assert.equal(opportunity.leadId,lead.leadId);
 assert.equal(opportunity.amountCents,124025);
 assert.equal(opportunity.probability,40);
 const card=p=>p.locator('article.opportunity-card').filter({hasText:'Arts partnership'});
 await card(page).waitFor();
 await row.waitFor({state:'detached'});
 const forecast=page.locator('section[aria-label="Open opportunity forecast"]');
 const usd=forecast.locator('[data-forecast-currency="USD"]');
 await usd.waitFor();
 const total=async key=>(await usd.locator('[data-forecast-total="'+key+'"]').innerText()).replace(/\s/g,'');
 assert.equal(await total('gross'),'USD1,240.25');
 assert.equal(await total('weighted'),'USD496.10');
 await field('forecastMonth').selectOption('2027-04');
 await checkPanel(page,forecast,{alignStart:true});
 async function move(stage,version){
  await card(page).getByRole('combobox',{name:'Stage',exact:true}).selectOption(stage.stageId);
  const result=await write('opportunities/'+opportunity.opportunityId+'/stage',button(card(page),'Move opportunity'),[200]);
  assert.equal(result.opportunity.version,version);
  assert.equal(result.opportunity.probability,stage.probability);
  await page.locator('.pipeline-stage').filter({has:page.getByRole('heading',{name:stage.name,exact:true})}).getByText('Arts partnership',{exact:true}).waitFor();
  await noOverflow(page);
 }
 // Draft revisions snapshot catalog prices. They never change the underlying deal amount.
 await button(page,'Products and services').click();
 await button(page,'Add product or service').click();
 await field('productSku').fill('ART-03');
 await field('productName').fill('Workshop kit');
 await field('productKind').selectOption('product');
 await field('productPrice').fill('4.35');
 await field('productCurrency').fill('USD');
 const {product}=await write('products',button(page,'Create item'),[201]);
 await page.locator('li[data-product-id="'+product.productId+'"]').waitFor();
 const dialog=page.locator('dialog[open]');
 await button(card(page),'Quote drafts').click();
 await button(dialog,'Create draft').click();
 await dialog.locator('[name="quoteProductSearch"]').fill('ART-03');
 await button(dialog,'Search catalog').click();
 await button(dialog.locator('li[data-quote-product-id="'+product.productId+'"]'),'Add item').click();
 const qty=dialog.locator('[name="quoteQuantity"]');
 await qty.fill('3');
 await checkPanel(page,dialog);
 const drafts='opportunities/'+opportunity.opportunityId+'/quote-drafts';
 const firstDraft=await interrupted(drafts,button(dialog,'Save draft'),'Retry save',async()=>{
  await dialog.press('Escape');
  await dialog.waitFor({state:'detached'});
  await card(page).getByText(/retry before switching pipelines/).waitFor();
  assert.equal(await button(card(page),'Assign owner').isDisabled(),true,'Protect the pending quote from owner changes');
  await button(card(page),'Quote drafts').click();
  await button(dialog,'Retry save').waitFor();
  assert.equal(await dialog.locator('button:enabled').filter({hasText:'Save draft'}).count(),0);
 });
 assert.equal(firstDraft.draft.version,1);
 assert.equal(firstDraft.draft.totalCents,1305);
 await button(dialog,'Revise latest draft').click();
 await qty.fill('5');
 const revision=await write(drafts,button(dialog,'Save draft'),[201]);
 assert.equal(revision.draft.version,2);
 assert.equal(revision.draft.totalCents,2175);
 await button(dialog,'Close drafts').click();
 assert.equal(await button(card(page),'Assign owner').isEnabled(),true,'Allow reassignment after the quote is confirmed');
 assert.equal(await total('gross'),'USD1,240.25');
 await move(proposal,2);
 assert.equal(await total('weighted'),'USD868.18');
 await move(won,3);
 await usd.waitFor({state:'detached'});
 await reloadSales();
 await card(page).waitFor();
 assert.equal(await card(page).getByRole('combobox').inputValue(),won.stageId);
 assert.equal(await card(page).count(),1);
 assert.equal(await usd.count(),0);
 await navigate(viewer,mobile,'Sales Read-only');
 await card(viewer).waitFor();
 assert.ok(await card(viewer).getByRole('combobox').isDisabled());
 for(const name of ['Create pipeline','Edit pipeline','Create lead','Move opportunity','Convert lead'])assert.equal(await button(viewer,name).count(),0);
 const history=card(viewer).locator('details.stage-history');
 const read=responseFor(viewer,'/api/crm/opportunities/'+opportunity.opportunityId+'/history','GET');
 await history.locator('summary').press('Enter');
 const response=await read;
 assert.equal(response.status(),200);
 const {events,hasMore}=await response.json();
 assert.equal(hasMore,false);
 assert.equal(events.length,3);
 assert.deepEqual(Object.keys(events[0]).sort(),['at','eventId','fromStageId','toStageId']);
 await history.getByText('Proposal → Won',{exact:false}).waitFor();
 assert.equal(await history.locator('li').count(),3);
 await checkPanel(viewer,history,{alignStart:true});
 const past=responseFor(viewer,'/api/crm/'+drafts,'GET');
 await button(card(viewer),'Quote drafts').click();
 const versions=(await (await past).json()).drafts;
 assert.deepEqual(versions,[revision.draft,firstDraft.draft]);
 const reader=viewer.locator('dialog[open]');
 await reader.locator('summary').filter({hasText:'Draft 2 · USD 21.75'}).waitFor();
 assert.equal(await button(reader,'Revise latest draft').count(),0);
 assert.equal(await button(reader,'Save draft').count(),0);
 await button(reader,'Close drafts').click();
 await noOverflow(viewer);
 return {setup:true,edited:true,recoveredCreate:true,recoveredConversion:true,converted:true,weighted:true,wonAfterReload:true,viewerReadOnly:true,stageHistory:true,draftHistory:true,noOverflow:true};
}

export function runSalesWorkflow(options){
 return runWorkspace(options,exercise,{includeSales:true});
}
