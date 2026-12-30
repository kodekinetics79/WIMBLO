import assert from 'node:assert/strict';
import {join} from 'node:path';
import {openPeople,noOverflow,responseFor} from './core-journey.mjs';
import {button,navigate,checkPanel,createParty,runWorkspace} from './core-workspace-browser.mjs';

const fundraising='/api/fundraising';
const dialog=(page,name)=>page.getByRole('dialog',{name,exact:true});
const enter=(scope,label)=>button(scope,label).press('Enter');

// Asked against given: record a gift for the donor, link it on the opportunity, then unlink it.
async function exercise(page,viewer,account,mobile){
 const shots=process.env.WIMBLO_E2E_SCREENSHOTS;
 const capture=async(subject,name)=>{if(shots)await subject.screenshot({path:join(shots,(mobile?'mobile':'desktop')+'-'+name+'.png'),animations:'disabled'});};
 async function send(path,trigger,status=200,method='POST'){
  const pending=responseFor(page,path,method);
  await trigger.press('Enter');
  const res=await pending;
  assert.equal(res.status(),status,path);
  return res.json();
 }
 await openPeople(page,mobile);
 const donor=await createParty(page,'organization','Harbor Arts');

 await navigate(page,mobile,'Sales');
 const setup=page.getByRole('form',{name:'Set up sales pipeline'});
 await setup.getByLabel('Pipeline name',{exact:true}).fill('Major gifts');
 await send('/api/crm/pipelines/default',button(setup,'Create pipeline'),201);
 await page.locator('[name="leadPartySearch"]').fill('Harbor');
 await page.locator('ul[aria-label="Matching constituents"]').getByRole('button',{name:/Harbor Arts/}).click();
 await page.locator('[name="leadSource"]').fill('Board member');
 await page.locator('[name="leadAmount"]').fill('1000');
 await page.locator('[name="leadCurrency"]').fill('USD');
 await page.locator('[name="leadProbability"]').fill('40');
 await page.locator('[name="leadCloseDate"]').fill('2027-04-12');
 const {lead}=await send('/api/crm/leads',button(page,'Create lead'),201);
 const row=page.locator('li[data-lead-id="'+lead.leadId+'"]');
 await row.locator('[name="opportunityName"]').fill('Lead gift for the arts wing');
 const {opportunity}=await send('/api/crm/leads/'+lead.leadId+'/convert',button(row,'Convert lead'),201);

 await navigate(page,mobile,'Fundraising');
 const settings=page.getByRole('form',{name:'Fundraising setup'});
 await settings.getByLabel(/Organization currency/).fill('USD');
 await send(fundraising+'/settings',button(settings,'Save setup'),200,'PUT');
 await page.getByRole('tab',{name:'Designations',exact:true}).press('Enter');
 await enter(page,'Add designation');
 const add=dialog(page,'Add designation');
 await add.getByLabel(/Designation name/).fill('Arts wing');
 await send(fundraising+'/designations',button(add,'Add designation'),201);
 await button(page,'Edit designation Arts wing').waitFor();
 await page.getByRole('tab',{name:'Gifts',exact:true}).press('Enter');
 await enter(page,'Record gift');
 const form=page.getByRole('form',{name:'Record gift',exact:true});
 await form.getByLabel(/^Donor/).fill('Harbor');
 await form.getByRole('list',{name:'Matching donors'}).getByRole('button',{name:/Harbor Arts/}).press('Enter');
 await form.getByLabel(/Gift date/).fill('2025-03-01');
 await form.getByLabel(/Gift amount/).fill('250.50');
 await form.getByLabel(/Designation 1/).selectOption({label:'Arts wing'});
 await enter(form,'Fill remainder 1');
 const {gift}=await send(fundraising+'/gifts',button(form,'Record gift'),201);
 assert.equal(gift.partyId,donor.partyId);
 await enter(page,'Done');

 const card=p=>p.locator('article.opportunity-card').filter({hasText:'Lead gift for the arts wing'});
 const api='/api/crm/opportunities/'+opportunity.opportunityId+'/gifts';
 await navigate(page,mobile,'Sales');
 const section=card(page).locator('details.opportunity-gifts');
 const read=responseFor(page,api,'GET');
 await section.locator('summary').press('Enter');
 assert.equal((await read).status(),200);
 const totals=text=>section.getByText(text,{exact:true}).waitFor();
 await totals('Asked $1,000.00 · Received $0.00 · Pledged $0.00');
 const check=async name=>{await checkPanel(page,section,{alignStart:true});await capture(page,name);};
 await check('1-nothing-linked');
 await enter(section,'Link a gift or pledge');
 const choice=section.getByRole('radio');
 await choice.waitFor();
 assert.equal(await choice.count(),1);
 await choice.press('Space');
 await check('2-choose');
 await send(api,button(section,'Confirm link'));
 await totals('Asked $1,000.00 · Received $250.50 · Pledged $0.00');
 await section.getByText('Linked.',{exact:true}).waitFor();
 await check('3-linked');
 await enter(section,'Unlink');
 await section.getByLabel('Reason',{exact:true}).fill('Linked to the wrong ask');
 await check('4-unlink');
 await send(api+'/'+gift.giftId+'/unlink',button(section,'Confirm unlink'));
 await totals('Asked $1,000.00 · Received $0.00 · Pledged $0.00');
 await section.getByText('Unlinked.',{exact:true}).waitFor();
 await check('5-unlinked');

 await navigate(viewer,mobile,'Sales Read-only');
 await card(viewer).waitFor();
 assert.equal(await viewer.locator('details.opportunity-gifts').count(),0);
 await noOverflow(viewer);
 return {recorded:true,linked:true,unlinked:true,viewerHidden:true,noOverflow:true};
}

export function runOpportunityGifts(options){
 return runWorkspace(options,exercise,{includeSales:true,includeFundraising:true,failOnConsoleError:true});
}
