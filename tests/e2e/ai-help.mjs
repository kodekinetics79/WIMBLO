import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {chromium} from 'playwright-core';
import {createProductionHarness} from './production-harness.mjs';
import {closeCoreAcceptance} from './core-acceptance.mjs';
import {login,openPeople,responseFor,noOverflow} from './core-journey.mjs';

const axeSource=readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'),'utf8');

async function accessible(page,selector){
 await page.evaluate(axeSource);
 const size=page.viewportSize();await page.setViewportSize({width:size.width,height:6000});await page.evaluate(()=>scrollTo(0,0));
 const failures=await page.locator(selector).evaluate(async element=>{
  const result=await window.axe.run(element,{runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21aa']}});
  return [...result.violations,...result.incomplete].map(row=>[row.id,row.nodes.map(node=>[node.target,node.failureSummary])]);
 });
 await page.setViewportSize(size);
 assert.deepEqual(failures,[],selector);
}

// A stand-in for the model: no network call is made by this journey.
function fakeModel(sent){
 const units={inputTokens:100,outputTokens:40};
 return {generate:async({input,schema})=>{
  sent.push(input);
  if(schema)return {status:'ok',data:{understood:true,type:'person',search:input.split(' ').pop(),tag:null,list:null,note:'People whose name matches.'},...units};
  return {status:'ok',text:'A draft from the stand-in model.',...units};
 }};
}

export async function runAiHelp({root,chrome}){
 let browser,harness,cleanupHarness,stopping=false;const journeys=[],sent=[];
 const interrupted=async()=>{if(stopping)return;stopping=true;try{await closeCoreAcceptance(browser,cleanupHarness);}catch(error){console.error(`AI help cleanup: ${error.message}`);}process.exit(130);};
 process.once('SIGINT',interrupted);process.once('SIGTERM',interrupted);
 try{
  harness=await createProductionHarness(root,cleanup=>{cleanupHarness=cleanup;},{aiModel:fakeModel(sent)});
  browser=await chromium.launch({executablePath:chrome,headless:true,args:['--disable-background-networking','--ignore-certificate-errors','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  for(const viewport of [{name:'desktop',width:1440,height:900},{name:'mobile',width:320,height:700}]){
   console.log(`AI help: ${viewport.name}`);
   const mobile=viewport.name==='mobile',account=harness.accounts[viewport.name];
   const context=await browser.newContext({viewport:{width:viewport.width,height:viewport.height},isMobile:mobile,hasTouch:mobile,ignoreHTTPSErrors:true,serviceWorkers:'block'});
   try{
    context.setDefaultTimeout(15_000);
    const errors=[],serverErrors=[];
    context.on('page',page=>{
     page.on('pageerror',error=>errors.push(error.message));
     page.on('console',message=>{if(message.type()==='error'&&!(message.location().url.endsWith('/api/auth/me')&&message.text().includes('401'))&&!message.text().includes('403'))errors.push(`${message.text()} ${message.location().url}`);});
     page.on('response',response=>{if(response.status()>=500)serverErrors.push(`${response.status()} ${new URL(response.url()).pathname}`);});
    });
    const page=await context.newPage();await login(page,harness.origin,account.owner,'owner');await openPeople(page,mobile);
    const last=`Ai${randomUUID().slice(0,8)}`;
    await page.getByRole('button',{name:'Add relationship',exact:true}).click();
    const add=page.getByRole('form',{name:'Add relationship',exact:true});
    await add.getByLabel('Display name',{exact:true}).fill(`Ana ${last}`);
    await add.getByLabel('First name',{exact:true}).fill('Ana');await add.getByLabel('Last name',{exact:true}).fill(last);
    const created=responseFor(page,'/api/crm/people','POST');
    await add.getByRole('button',{name:'Create relationship',exact:true}).click();
    const {party}=await(await created).json();
    // Off by default: the record and the list offer nothing.
    await page.getByRole('region',{name:'Contact permissions',exact:true}).waitFor();
    assert.equal(await page.getByRole('heading',{name:/^AI help with /}).count(),0);

    await page.goto(`${harness.origin}/?view=ai-help`);
    await page.getByText('AI help is off. You can turn it on below.',{exact:true}).waitFor();
    const settings=page.getByRole('form',{name:'AI help settings',exact:true});
    const on=settings.getByRole('button',{name:'Turn AI help on',exact:true});
    assert.equal(await on.isDisabled(),true);
    await settings.getByRole('checkbox').check();await on.press('Enter');
    await page.getByText(/^AI help is on\. 0 of /).waitFor();
    await page.getByLabel('Your question',{exact:true}).fill('How do I add a person?');
    await page.getByRole('button',{name:'Ask',exact:true}).press('Enter');
    await page.getByText('A draft from the stand-in model.',{exact:true}).waitFor();
    await page.reload();await page.getByRole('cell').first().waitFor();
    await accessible(page,'section.ai-workspace');await noOverflow(page);

    await page.goto(`${harness.origin}/?view=people&id=${party.partyId}`);
    const assist=page.getByRole('region',{name:`AI help with Ana ${last}`,exact:true});
    assert.equal(await assist.getByRole('button',{name:'Draft an email',exact:true}).isDisabled(),true);
    await assist.getByRole('button',{name:'Summarise history',exact:true}).press('Enter');
    const draft=assist.getByRole('textbox',{name:/check it before you use it/});
    await draft.waitFor();assert.equal(await draft.inputValue(),'A draft from the stand-in model.');
    await draft.fill('Changed by a person');assert.equal(await draft.inputValue(),'Changed by a person');
    // A draft goes through the real contact-permission read, and the panel says where typed text goes.
    await assist.getByText(/What you type here is sent to Anthropic/).waitFor();
    await assist.getByRole('button',{name:'Draft a thank-you',exact:true}).press('Enter');
    await assist.getByRole('textbox',{name:/^Thank-you note/}).waitFor();
    await accessible(page,'section.ai-person');await noOverflow(page);

    await page.goto(`${harness.origin}/?view=directory`);
    const find=page.getByRole('region',{name:'Ask in plain words',exact:true});
    await find.getByLabel('Who are you looking for?',{exact:true}).fill(`people named ${last}`);
    await find.getByRole('button',{name:'Suggest filters',exact:true}).press('Enter');
    await find.getByRole('list',{name:'Suggested filters'}).getByText(last,{exact:true}).waitFor();
    const listed=page.waitForResponse(response=>response.url().includes(last)&&response.request().method()==='GET');
    await find.getByRole('button',{name:'Use these filters',exact:true}).press('Enter');
    assert.equal((await listed).status(),200);
    await accessible(page,'section.ai-help');await noOverflow(page);
    assert.deepEqual(errors,[]);assert.deepEqual(serverErrors,[]);
    journeys.push({viewport:viewport.name,width:viewport.width});
   }finally{await context.close();}
  }
  return {journeys,offByDefault:true,reviewBeforeUse:true,filtersShownFirst:true,axe:true,noOverflow:true};
 }finally{await closeCoreAcceptance(browser,cleanupHarness);}
}
