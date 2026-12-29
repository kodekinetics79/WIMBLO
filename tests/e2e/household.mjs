// The household card in a real browser: keyboard, focus, contrast and size checks, at desktop and phone width.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {chromium} from 'playwright-core';
import {createProductionHarness} from './production-harness.mjs';
import {closeCoreAcceptance} from './core-acceptance.mjs';
import {login,noOverflow} from './core-journey.mjs';

const axeSource=readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'),'utf8');
async function checked(page,panel){
 await page.evaluate(axeSource);
 // A tall window and a scroll to the top, so the sticky top bar hides no background from axe.
 const size=page.viewportSize();await page.setViewportSize({width:size.width,height:6000});await page.evaluate(()=>scrollTo(0,0));
 const failures=await panel.evaluate(async element=>{
  const result=await window.axe.run(element,{runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21aa']}});
  return [...result.violations,...result.incomplete].map(row=>[row.id,row.nodes.map(node=>[node.target,node.failureSummary])]);
 });
 await page.setViewportSize(size);
 assert.deepEqual(failures,[]);await noOverflow(page);
 for(const control of await panel.locator('button,input').all())assert.ok((await control.boundingBox()).height>=43.5,await control.evaluate(node=>node.outerHTML.slice(0,90)));
}
async function focusLands(page,locator,what){
 for(let attempt=0;attempt<50;attempt++){if(await locator.evaluate(node=>node===document.activeElement))return;await page.waitForTimeout(100);}
 assert.fail('Focus did not move to '+what);
}
// People and gifts through the real routes; the card is what this journey is about.
const seed=(page,last)=>page.evaluate(async last=>{
 const {csrfToken}=await (await fetch('/api/auth/me')).json();
 const send=async(url,method,body)=>{
  const response=await fetch(url,{method,headers:{'Content-Type':'application/json','X-CSRF-Token':csrfToken,'Idempotency-Key':crypto.randomUUID()},body:JSON.stringify(body)});
  if(!response.ok)throw new Error(url+' '+response.status+' '+await response.text());
  return response.json();
 };
 const person=async first=>(await send('/api/crm/people','POST',{displayName:first+' '+last,firstName:first,lastName:last})).party.partyId;
 const ana=await person('Ana'),omar=await person('Omar');
 await send('/api/fundraising/settings','PUT',{baseCurrency:'USD',fiscalYearStartMonth:1,acknowledgementTaskEnabled:false,expectedVersion:0});
 const {designation:{designationId}}=await send('/api/fundraising/designations','POST',{name:'General'});
 for(const [partyId,amountCents] of [[ana,10000],[omar,2500]])
  await send('/api/fundraising/gifts','POST',{partyId,giftDate:'2025-03-01',amountCents,currency:'USD',giftType:'cash',paymentMethod:'check',allocations:[{designationId,amountCents}]});
 return {ana,omar};
},last);

export async function runHousehold({root,chrome}){
 let browser,harness,cleanupHarness,stopping=false;const journeys=[];
 const interrupted=async()=>{if(stopping)return;stopping=true;try{await closeCoreAcceptance(browser,cleanupHarness);}catch(error){console.error(`Household cleanup: ${error.message}`);}process.exit(130);};
 process.once('SIGINT',interrupted);process.once('SIGTERM',interrupted);
 try{
  harness=await createProductionHarness(root,cleanup=>{cleanupHarness=cleanup;},{includeFundraising:true});
  browser=await chromium.launch({executablePath:chrome,headless:true,args:['--disable-background-networking','--ignore-certificate-errors','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  for(const viewport of [{name:'desktop',width:1440,height:900},{name:'mobile',width:320,height:700}]){
   console.log(`Household: ${viewport.name}`);
   const mobile=viewport.name==='mobile',account=harness.accounts[viewport.name],errors=[],contexts=[];
   const open=async role=>{
    const context=await browser.newContext({viewport:{width:viewport.width,height:viewport.height},isMobile:mobile,hasTouch:mobile,ignoreHTTPSErrors:true,serviceWorkers:'block'});
    contexts.push(context);context.setDefaultTimeout(20_000);
    context.on('page',page=>{
     page.on('pageerror',error=>errors.push(error.message));
     page.on('response',response=>{const {pathname}=new URL(response.url());if(response.status()>=500||response.status()>=400&&/household/.test(pathname))errors.push(`${response.status()} ${pathname}`);});
    });
    const page=await context.newPage();await login(page,harness.origin,account[role],role);return page;
   };
   try{
    const page=await open('owner'),last=`Home${randomUUID().slice(0,8)}`,{ana,omar}=await seed(page,last);
    await page.goto(`${harness.origin}/?view=people&id=${ana}`);
    const panel=page.getByRole('region',{name:'Household',exact:true});
    const press=name=>panel.getByRole('button',{name,exact:true}).press('Enter');
    const said=async text=>{const note=panel.getByRole('status').filter({hasText:text});await note.waitFor();await focusLands(page,note,text);};
    await panel.getByText('This person is not in a household.',{exact:true}).waitFor();
    await press('Create a household');
    const name=panel.getByLabel('Household name',{exact:true});
    await focusLands(page,name,'the name');await press('Cancel');
    await focusLands(page,panel.getByRole('button',{name:'Create a household',exact:true}),'the opening button');
    await press('Create a household');await press('Save');await focusLands(page,name,'the invalid name');
    await checked(page,panel);
    await name.fill(`The ${last} family`);await panel.getByRole('textbox',{name:/^Joint greeting/}).fill('Dear Ana and Omar');await press('Save');
    await said('Household created.');
    await press('Add a person');await panel.getByLabel('Find a person by name',{exact:true}).fill(last);await press('Search');
    await said('1 person found');await checked(page,panel);
    await press(`Add Omar ${last}`);await said(`Omar ${last} was added to the household.`);
    await panel.getByText('Household giving: $125.00, 2 gifts',{exact:true}).waitFor();
    await checked(page,panel);
    if(process.env.HOUSEHOLD_SHOTS)await panel.screenshot({path:`${process.env.HOUSEHOLD_SHOTS}/household-${viewport.name}.png`});
    await press(`Open Omar ${last}`);
    await page.waitForURL(url=>url.searchParams.get('id')===omar);
    await panel.getByRole('button',{name:`Open Ana ${last}`,exact:true}).waitFor();
    await press(`Remove Ana ${last} from the household`);
    await focusLands(page,panel.getByRole('button',{name:`Yes, remove Ana ${last}`,exact:true}),'the confirmation');
    await checked(page,panel);await press(`Yes, remove Ana ${last}`);await said(`Ana ${last} was removed from the household.`);
    await panel.getByText('Household giving: $25.00, 1 gift',{exact:true}).waitFor();
    if(!mobile){
     const viewer=await open('viewer');await viewer.goto(`${harness.origin}/?view=people&id=${omar}`);
     const read=viewer.getByRole('region',{name:'Household',exact:true});
     await read.getByText('Dear Ana and Omar',{exact:true}).waitFor();
     assert.equal(await read.getByRole('button').count(),0);
    }
    assert.deepEqual(errors,[]);journeys.push({viewport:viewport.name,width:viewport.width});
   }finally{for(const context of contexts)await context.close();}
  }
  return {journeys,keyboard:true,axe:true,noOverflow:true};
 }finally{await closeCoreAcceptance(browser,cleanupHarness);}
}
