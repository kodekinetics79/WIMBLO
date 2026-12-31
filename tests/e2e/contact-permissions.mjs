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
 // A tall window and a scroll to the top, so the sticky top bar hides no background from axe.
 const size=page.viewportSize();await page.setViewportSize({width:size.width,height:6000});await page.evaluate(()=>scrollTo(0,0));
 const failures=await page.locator(selector).evaluate(async element=>{
  const result=await window.axe.run(element,{runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21aa']}});
  return [...result.violations,...result.incomplete].map(row=>[row.id,row.nodes.map(node=>[node.target,node.failureSummary])]);
 });
 await page.setViewportSize(size);
 assert.deepEqual(failures,[],selector);
}
async function focusLands(page,locator,what){
 for(let attempt=0;attempt<50;attempt++){if(await locator.evaluate(node=>node===document.activeElement))return;await page.waitForTimeout(100);}
 assert.fail('Focus did not move to '+what);
}
const bigEnough=async scope=>{
 for(const control of await scope.locator('button,input,summary').all()){
  const box=await control.boundingBox();assert.ok(box.height>=43.5,`${await control.evaluate(node=>node.outerHTML.slice(0,80))} is ${box.height}px high`);
 }
};

export async function runContactPermissions({root,chrome}){
 let browser,harness,cleanupHarness,stopping=false;const journeys=[];
 const interrupted=async()=>{if(stopping)return;stopping=true;try{await closeCoreAcceptance(browser,cleanupHarness);}catch(error){console.error(`Contact permissions cleanup: ${error.message}`);}process.exit(130);};
 process.once('SIGINT',interrupted);process.once('SIGTERM',interrupted);
 try{
  harness=await createProductionHarness(root,cleanup=>{cleanupHarness=cleanup;},{includeStaff:true});
  browser=await chromium.launch({executablePath:chrome,headless:true,args:['--disable-background-networking','--ignore-certificate-errors','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  for(const viewport of [{name:'desktop',width:1440,height:900},{name:'mobile',width:320,height:700}]){
   console.log(`Contact permissions: ${viewport.name}`);
   const mobile=viewport.name==='mobile',account=harness.accounts[viewport.name];
   const errors=[],serverErrors=[],contexts=[];
   const open=async role=>{
    const context=await browser.newContext({viewport:{width:viewport.width,height:viewport.height},isMobile:mobile,hasTouch:mobile,ignoreHTTPSErrors:true,serviceWorkers:'block'});
    contexts.push(context);context.setDefaultTimeout(15_000);
    context.on('page',page=>{
     page.on('pageerror',error=>errors.push(error.message));
     page.on('console',message=>{if(message.type()==='error'&&!(message.location().url.endsWith('/api/auth/me')&&message.text().includes('401'))&&!message.text().includes('403'))errors.push(`${message.text()} ${message.location().url}`);});
     page.on('response',response=>{if(response.status()>=500)serverErrors.push(`${response.status()} ${new URL(response.url()).pathname}`);});
    });
    const page=await context.newPage();await login(page,harness.origin,account[role],role);return page;
   };
   try{
    const page=await open('owner');await openPeople(page,mobile);
    const last=`Perm${randomUUID().slice(0,8)}`,email=`${randomUUID()}@example.invalid`;
    await page.getByRole('button',{name:'Add relationship',exact:true}).click();
    const add=page.getByRole('form',{name:'Add relationship',exact:true});
    await add.getByLabel('Display name',{exact:true}).fill(`Ana ${last}`);
    await add.getByLabel('First name',{exact:true}).fill('Ana');await add.getByLabel('Last name',{exact:true}).fill(last);
    const created=responseFor(page,'/api/crm/people','POST');
    await add.getByRole('button',{name:'Create relationship',exact:true}).click();
    const {party}=await(await created).json();
    const panel=page.getByRole('region',{name:'Contact permissions',exact:true});
    await panel.getByText('There is no email, phone or address yet.',{exact:true}).waitFor();
    await page.locator('[data-action="contact"]').click();
    const contactForm=page.getByRole('form',{name:'Add contact',exact:true});
    await contactForm.getByLabel('Contact value',{exact:true}).fill(email);await contactForm.getByLabel('Primary contact').check();
    await contactForm.getByRole('button',{name:'Add contact',exact:true}).click();
    await panel.getByText('No answer yet. Do not contact.',{exact:true}).waitFor();

    // Keyboard only: open, cancel, escape, an empty reason, then save.
    const yes=panel.getByRole('button',{name:`They said yes: ${email}`,exact:true});
    const why=panel.getByLabel('How did they tell you?',{exact:true});
    const cancel=panel.getByRole('button',{name:'Cancel',exact:true}),save=panel.getByRole('button',{name:'Save',exact:true});
    await yes.press('Enter');await focusLands(page,why,'the reason');
    await cancel.press('Enter');await focusLands(page,yes,'the opening button');
    await yes.press('Enter');await focusLands(page,why,'the reason');await why.press('Escape');await focusLands(page,yes,'the opening button');
    await yes.press('Enter');await save.press('Enter');await focusLands(page,why,'the invalid reason');
    await accessible(page,'section.contact-permissions');await noOverflow(page);await bigEnough(panel);
    const note=text=>panel.getByRole('status').filter({hasText:text});
    const answer=async(text,done)=>{await why.fill(text);await why.press('Enter');await note(done).waitFor();await focusLands(page,note(done),'the saved message');};
    await answer('Ticked the box at the desk','Recorded that they said yes.');
    await panel.getByText(/^Yes, they agreed on /).waitFor();
    await panel.getByRole('button',{name:'Do not contact at all',exact:true}).press('Enter');
    await answer('Asked us to stop by letter','Recorded: do not contact at all.');
    await panel.getByText(/^Do not contact\. Set by Browser owner on .+: Asked us to stop by letter$/).waitFor();
    await accessible(page,'section.contact-permissions');await noOverflow(page);await bigEnough(panel);

    const staff=await open('staff');
    await staff.goto(`${harness.origin}/?view=people&id=${party.partyId}`);
    const theirs=staff.getByRole('region',{name:'Contact permissions',exact:true});
    await theirs.getByText(/^Do not contact\. Set by /).waitFor();
    assert.equal(await theirs.getByRole('button',{name:/^(Allow contact again|They said yes)/}).count(),0);
    await theirs.getByRole('button',{name:`They said no: ${email}`,exact:true}).press('Enter');
    await theirs.getByLabel('How did they tell you?',{exact:true}).fill('Told us on the phone');
    await theirs.getByRole('button',{name:'Save',exact:true}).press('Enter');
    await theirs.getByRole('status').filter({hasText:'Recorded that they said no.'}).waitFor();

    await page.reload();
    const allow=panel.getByRole('button',{name:'Allow contact again',exact:true});
    await allow.press('Enter');await answer('They wrote to ask us back','Contact is allowed again.');
    await panel.getByText(/^No, they asked us to stop on /).waitFor();
    await panel.getByText('History of answers',{exact:true}).click();
    await accessible(page,'section.contact-permissions');await noOverflow(page);await bigEnough(panel);

    // Once only: the sign-in limit counts every login from this address.
    if(!mobile){
      const viewer=await open('viewer');
      await viewer.goto(`${harness.origin}/?view=people&id=${party.partyId}`);
      const read=viewer.getByRole('region',{name:'Contact permissions',exact:true});
      await read.getByText('You do not have access to contact permissions. Do not contact this person.',{exact:true}).waitFor();
      assert.equal(await read.getByRole('button').count(),0);
    }
    assert.deepEqual(errors,[]);assert.deepEqual(serverErrors,[]);
    journeys.push({viewport:viewport.name,width:viewport.width});
   }finally{for(const context of contexts)await context.close();}
  }
  return {journeys,keyboard:true,axe:true,noOverflow:true};
 }finally{await closeCoreAcceptance(browser,cleanupHarness);}
}
