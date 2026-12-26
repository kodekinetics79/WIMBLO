import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {chromium} from 'playwright-core';
import {createProductionHarness} from './production-harness.mjs';
import {closeCoreAcceptance} from './core-acceptance.mjs';
import {login,openPeople,responseFor,noOverflow} from './core-journey.mjs';

const axeSource=readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'),'utf8');
const WHY='Confirmed with the person on the phone';

async function accessible(page,selector){
 await page.evaluate(axeSource);
 // A tall window and a scroll to the top, so the sticky top bar hides no background from axe.
 const size=page.viewportSize();await page.setViewportSize({width:size.width,height:6000});await page.evaluate(()=>scrollTo(0,0));
 const failures=await page.locator(selector).evaluate(async element=>{
  const result=await window.axe.run(element,{runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21aa']}});
  return [...result.violations,...result.incomplete].map(row=>[row.id,row.nodes.map(node=>[node.target,node.failureSummary])]);
 });
 await page.setViewportSize(size);
 assert.deepEqual(failures,[],selector);
}
const focused=locator=>locator.evaluate(node=>node===document.activeElement);
async function focusLands(page,locator,what){
 for(let attempt=0;attempt<50;attempt++){if(await focused(locator))return;await page.waitForTimeout(100);}
 assert.fail('Focus did not move to '+what);
}
const bigEnough=async scope=>{
 for(const control of await scope.locator('button,input:not([type=checkbox]),textarea').all()){
  const box=await control.boundingBox();assert.ok(box.height>=43.5,`${await control.evaluate(node=>node.outerHTML.slice(0,80))} is ${box.height}px high`);
 }
};

export async function runEditDetails({root,chrome}){
 let browser,harness,cleanupHarness,stopping=false;const journeys=[];
 const interrupted=async()=>{if(stopping)return;stopping=true;try{await closeCoreAcceptance(browser,cleanupHarness);}catch(error){console.error(`Edit details cleanup: ${error.message}`);}process.exit(130);};
 process.once('SIGINT',interrupted);process.once('SIGTERM',interrupted);
 try{
  harness=await createProductionHarness(root,cleanup=>{cleanupHarness=cleanup;},{includeStaff:true});
  browser=await chromium.launch({executablePath:chrome,headless:true,args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  for(const viewport of [{name:'desktop',width:1440,height:900},{name:'mobile',width:320,height:700}]){
   console.log(`Edit details: ${viewport.name}`);
   const mobile=viewport.name==='mobile',account=harness.accounts[viewport.name];
   const errors=[],serverErrors=[];
   const open=async()=>{
    const context=await browser.newContext({viewport:{width:viewport.width,height:viewport.height},isMobile:mobile,hasTouch:mobile,ignoreHTTPSErrors:true,serviceWorkers:'block'});
    context.setDefaultTimeout(15_000);
    context.on('page',page=>{
     page.on('pageerror',error=>errors.push(error.message));
     page.on('console',message=>{if(message.type()==='error'&&!(message.location().url.endsWith('/api/auth/me')&&message.text().includes('401'))&&!message.text().includes('409'))errors.push(`${message.text()} ${message.location().url}`);});
     page.on('response',response=>{if(response.status()>=500)serverErrors.push(`${response.status()} ${new URL(response.url()).pathname}`);});
    });
    return context;
   };
   const context=await open();
   try{
    const page=await context.newPage();await login(page,harness.origin,account.staff,'staff');await openPeople(page,mobile);
    const last=`Edit${randomUUID().slice(0,8)}`,name=`Ada ${last}`,email=`${randomUUID()}@example.invalid`,other=`${randomUUID()}@example.invalid`;
    await page.getByRole('button',{name:'Add relationship',exact:true}).click();
    const add=page.getByRole('form',{name:'Add relationship',exact:true});
    await add.getByLabel('Display name',{exact:true}).fill(name);
    await add.getByLabel('First name',{exact:true}).fill('Ada');await add.getByLabel('Last name',{exact:true}).fill(last);
    const created=responseFor(page,'/api/crm/people','POST');
    await add.getByRole('button',{name:'Create relationship',exact:true}).click();
    const {party}=await(await created).json();
    const contactForm=page.getByRole('form',{name:'Add contact',exact:true});
    await contactForm.getByLabel('Contact value',{exact:true}).fill(email);
    const contacts=page.getByRole('list',{name:'Saved contacts',exact:true});
    await contactForm.getByRole('button',{name:'Add contact',exact:true}).click();
    await contacts.getByText(email,{exact:true}).waitFor();

    // Keyboard only from here: open, cancel, nothing changed, save.
    const section=page.getByRole('region',{name:'Saved details',exact:true});
    const opener=section.getByRole('button',{name:'Edit details',exact:true});
    const form=page.getByRole('form',{name:'Edit details',exact:true});
    const first=form.getByLabel('First name',{exact:true});
    await opener.press('Enter');await focusLands(page,first,'the first field');
    await form.getByRole('button',{name:'Cancel',exact:true}).press('Enter');await focusLands(page,opener,'the opening button');
    await opener.press('Enter');await form.getByRole('button',{name:'Save changes',exact:true}).press('Enter');
    await form.getByRole('alert').getByText('Nothing changed.',{exact:true}).waitFor();
    await focusLands(page,form.getByRole('alert'),'the message');
    await first.fill(' ');await form.getByRole('button',{name:'Save changes',exact:true}).press('Enter');
    await focusLands(page,first,'the first invalid field');
    await accessible(page,'section.relationship-details');await page.screenshot({path:`/private/tmp/claude-501/edit-details-${viewport.name}.png`});await noOverflow(page);await bigEnough(form);
    await first.fill('Adah');await form.getByLabel('Why are you changing this?',{exact:true}).fill(WHY);
    assert.equal(await form.getByRole('checkbox',{name:/Also change the name shown in lists/}).isChecked(),true);
    const saved=responseFor(page,`/api/crm/parties/${party.partyId}/details`,'PATCH');
    await form.getByRole('button',{name:'Save changes',exact:true}).press('Enter');
    assert.equal((await saved).status(),200);
    const done=section.getByRole('status').filter({hasText:'Changes saved.'});
    await done.waitFor();await focusLands(page,done,'the saved message');
    await page.getByRole('heading',{level:2,name:`Adah ${last}`,exact:true}).waitFor();

    // Contacts: every action is named with the value it changes.
    const correct=contacts.getByRole('button',{name:`Correct ${email}`,exact:true});
    await correct.press('Enter');
    const change=page.getByRole('form',{name:`Correct this contact ${email}`,exact:true});
    const value=change.getByLabel('New value',{exact:true});
    await focusLands(page,value,'the new value field');
    await change.getByRole('button',{name:'Cancel',exact:true}).press('Enter');await focusLands(page,correct,'the Correct button');
    await correct.press('Enter');await value.fill(other);await change.getByLabel('Why are you changing this?',{exact:true}).fill(WHY);
    await accessible(page,'ul[aria-label="Saved contacts"]');await noOverflow(page);await bigEnough(change);
    await change.getByRole('button',{name:'Save changes',exact:true}).press('Enter');
    await contacts.getByText(other,{exact:true}).waitFor();
    for(const [action,title,after] of [['Retire','Retire this contact','Use again'],['Use again','Use this contact again','Retire']]){
     await contacts.getByRole('button',{name:`${action} ${other}`,exact:true}).press('Enter');
     const step=page.getByRole('form',{name:`${title} ${other}`,exact:true});
     await step.getByLabel('Why are you changing this?',{exact:true}).fill(WHY);
     await step.getByRole('button',{name:'Save changes',exact:true}).press('Enter');
     await contacts.getByRole('button',{name:`${after} ${other}`,exact:true}).waitFor();
    }
    await bigEnough(contacts);await noOverflow(page);
    await page.reload();
    await contacts.getByText(other,{exact:true}).waitFor();
    await page.getByRole('heading',{level:2,name:`Adah ${last}`,exact:true}).waitFor();

    const viewerContext=await open();
    try{
     const viewer=await viewerContext.newPage();await login(viewer,harness.origin,account.viewer,'viewer');
     await viewer.goto(`${harness.origin}/?view=people&id=${party.partyId}`);
     await viewer.getByRole('list',{name:'Saved contacts',exact:true}).getByText(other,{exact:true}).waitFor();
     assert.equal(await viewer.getByRole('button',{name:/^(Edit details|Correct |Retire |Use again |Make main )/}).count(),0);
    }finally{await viewerContext.close();}
    assert.deepEqual(errors,[]);assert.deepEqual(serverErrors,[]);
    journeys.push({viewport:viewport.name,width:viewport.width});
   }finally{await context.close();}
  }
  return {journeys,keyboard:true,axe:true,noOverflow:true,viewerReadOnly:true};
 }finally{await closeCoreAcceptance(browser,cleanupHarness);}
}
