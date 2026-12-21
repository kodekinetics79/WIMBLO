import assert from 'node:assert/strict';
import {openPeople,noOverflow,responseFor} from './core-journey.mjs';
import {button,navigate,checkPanel,createParty,runWorkspace} from './core-workspace-browser.mjs';

async function exercise(page,viewer,account,mobile){
 const field=name=>page.locator('[name="'+name+'"]');
 const card=(p,currency)=>p.locator('article.opportunity-card').filter({hasText:currency+' renewal'});
 async function post(path,submit,scale){
  const pending=responseFor(page,'/api/crm/'+path,'POST');
  await submit.click();
  const result=await pending;
  assert.equal(result.status(),201,path);
  if(scale!==undefined)assert.equal(result.request().postDataJSON().currencyScale,scale,path);
  return result.json();
 }
 await openPeople(page,mobile);
 const party=await createParty(page,'organization','Juniper Arts');
 await navigate(page,mobile,'Sales');
 const setup=page.getByRole('form',{name:'Set up sales pipeline'});
 await setup.getByLabel('Pipeline name',{exact:true}).fill('Regional accounts');
 const {pipeline}=await post('pipelines/default',button(setup,'Create pipeline'));
 let leadWrites=0;
 page.on('request',req=>{if(req.method()==='POST'&&new URL(req.url()).pathname==='/api/crm/leads')leadWrites++;});
 async function convert(currency,scale,amount,minor){
  await field('leadPartySearch').fill('Juniper');
  await page.locator('ul[aria-label="Matching constituents"]').getByRole('button',{name:/Juniper Arts/}).click();
  await field('leadSource').fill('Referral');
  await field('leadCurrency').fill(currency);
  await field('leadStage').selectOption(pipeline.stages[0].stageId);
  await field('leadProbability').fill('50');
  await field('leadCloseDate').fill('2027-04-12');
  if(currency==='JPY'){
   await field('leadAmount').fill('1201.5');
   await button(page,'Create lead').click();
   await page.getByRole('alert').filter({hasText:/whole amount for JPY/i}).waitFor();
   assert.equal(leadWrites,0);
  }
  await field('leadAmount').fill(amount);
  const {lead}=await post('leads',button(page,'Create lead'),scale);
  assert.equal(lead.partyId,party.partyId);
  assert.equal(lead.currency,currency);
  assert.equal(lead.currencyScale,scale);
  assert.equal(lead.expectedValueCents,minor);
  const row=page.locator('li[data-lead-id="'+lead.leadId+'"]');
  await row.waitFor();
  assert.ok((await row.innerText()).replace(/,/g,'').includes(currency+' '+amount));
  await row.locator('[name="opportunityName"]').fill(currency+' renewal');
  const {opportunity}=await post('leads/'+lead.leadId+'/convert',button(row,'Convert lead'),scale);
  assert.equal(opportunity.currency,currency);
  assert.equal(opportunity.currencyScale,scale);
  assert.equal(opportunity.amountCents,minor);
  assert.equal(opportunity.probability,50);
  await card(page,currency).waitFor();
  return opportunity.opportunityId;
 }
 // Half of each odd minor-unit amount rounds up at that currency's precision.
 await convert('JPY',0,'1201',1201);
 const id=await convert('KWD',3,'1200.123',1200123);
 assert.equal(leadWrites,2);
 const forecast=page.locator('section[aria-label="Open opportunity forecast"]');
 async function totals(){
  for(const [currency,gross,weighted] of [['JPY','1201','601'],['KWD','1200.123','600.062']]){
   const row=forecast.locator('[data-forecast-currency="'+currency+'"]');
   for(const [key,value] of [['gross',gross],['weighted',weighted]]){
    const total=await row.locator('[data-forecast-total="'+key+'"]').innerText();
    assert.equal(total.replace(/[,\s]/g,''),currency+value);
   }
  }
 }
 await totals();
 await checkPanel(page,forecast,{alignStart:true});
 await button(page,'Products and services').click();
 await button(page,'Add product or service').click();
 await field('productSku').fill('PRINT-3');
 await field('productName').fill('Art print');
 await field('productKind').selectOption('product');
 await field('productCurrency').fill('KWD');
 await field('productPrice').fill('4.321');
 const {product}=await post('products',button(page,'Create item'),3);
 assert.equal(product.currency,'KWD');
 assert.equal(product.currencyScale,3);
 assert.equal(product.unitPriceCents,4321);
 await page.locator('li[data-product-id="'+product.productId+'"]').getByText('KWD 4.321',{exact:true}).waitFor();
 const dialog=page.locator('dialog[open]');
 await button(card(page,'KWD'),'Quote drafts').click();
 await button(dialog,'Create draft').click();
 await dialog.locator('[name="quoteProductSearch"]').fill('PRINT-3');
 await button(dialog,'Search catalog').click();
 await button(dialog.locator('li[data-quote-product-id="'+product.productId+'"]'),'Add item').click();
 await dialog.locator('[name="quoteQuantity"]').fill('3');
 await dialog.getByText('Draft total · KWD 12.963',{exact:true}).waitFor();
 await checkPanel(page,dialog);
 const path='opportunities/'+id+'/quote-drafts';
 const {draft}=await post(path,button(dialog,'Save draft'),3);
 assert.equal(draft.currency,'KWD');
 assert.equal(draft.currencyScale,3);
 assert.equal(draft.totalCents,12963);
 assert.equal(draft.lines[0].unitPriceCents,4321);
 assert.equal(draft.lines[0].lineTotalCents,12963);
 await button(dialog,'Close drafts').click();
 await page.reload();
 await totals();
 await noOverflow(page);
 await navigate(viewer,mobile,'Sales Read-only');
 const read=responseFor(viewer,'/api/crm/'+path,'GET');
 await button(card(viewer,'KWD'),'Quote drafts').click();
 const response=await read;
 assert.equal(response.status(),200);
 assert.deepEqual((await response.json()).drafts,[draft]);
 const reader=viewer.locator('dialog[open]');
 await reader.locator('summary').filter({hasText:'Draft 1 · KWD 12.963'}).waitFor();
 assert.equal(await button(reader,'Revise latest draft').count(),0);
 await button(reader,'Close drafts').click();
 await noOverflow(viewer);
 return {rejectedFraction:true,yen:true,dinar:true,weighted:true,catalog:true,quote:true,reloaded:true,noOverflow:true};
}

export function runSalesScales(options){
 return runWorkspace(options,exercise,{includeSales:true});
}
