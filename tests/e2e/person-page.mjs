import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {chromium} from 'playwright-core';
import {createModuleService} from '../../server/production/moduleService.js';
import {createProductionHarness} from './production-harness.mjs';
import {closeCoreAcceptance} from './core-acceptance.mjs';
import {login,openPeople,responseFor,noOverflow} from './core-journey.mjs';

const PAUSED='Membership information is unavailable while the module is paused.';

export async function runPersonPage({root,chrome}){
 let browser,harness,cleanupHarness,stopping=false;const journeys=[];
 const interrupted=async()=>{if(stopping)return;stopping=true;try{await closeCoreAcceptance(browser,cleanupHarness);}catch(error){console.error(`Person page cleanup: ${error.message}`);}process.exit(130);};
 process.once('SIGINT',interrupted);process.once('SIGTERM',interrupted);
 try{
  harness=await createProductionHarness(root,cleanup=>{cleanupHarness=cleanup;},{includeFundraising:true,includeGrants:true,includeMembership:true});
  const modules=createModuleService({tenantPool:harness.tenantPool});
  browser=await chromium.launch({executablePath:chrome,headless:true,args:['--disable-background-networking','--ignore-certificate-errors','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  for(const viewport of [{name:'desktop',width:1440,height:900},{name:'mobile',width:390,height:844}]){
   console.log(`Person page: ${viewport.name}`);
   const mobile=viewport.name==='mobile',account=harness.accounts[viewport.name],tenantId=account.tenantId;
   const version=async code=>(await modules.list(tenantId)).find(item=>item.code===code).version;
   const pause=async code=>modules.suspend({tenantId,code,expectedVersion:await version(code),reason:'Person page pause check',actorIdentityId:account.owner.identityId});
   const resume=async code=>modules.enable({tenantId,code,expectedVersion:await version(code),reason:'Person page resume check',actorIdentityId:account.owner.identityId});
   const errors=[],serverErrors=[];
   const open=async()=>{
    const context=await browser.newContext({viewport:{width:viewport.width,height:viewport.height},isMobile:mobile,hasTouch:mobile,ignoreHTTPSErrors:true,serviceWorkers:'block'});
    context.setDefaultTimeout(15_000);
    context.on('page',page=>{
     page.on('pageerror',error=>errors.push(error.message));
     // Signed out, the session check answers 401 and Chrome logs it; every other console error fails the journey.
     page.on('console',message=>{if(message.type()==='error'&&!(message.location().url.endsWith('/api/auth/me')&&message.text().includes('401')))errors.push(`${message.text()} ${message.location().url}`);});
     page.on('response',response=>{if(response.status()>=500)serverErrors.push(`${response.status()} ${new URL(response.url()).pathname}`);});
    });
    return context;
   };
   const context=await open();
   try{
    const page=await context.newPage();await login(page,harness.origin,account.owner,'owner');await openPeople(page,mobile);
    const name=`Person page ${randomUUID()}`;
    await page.getByRole('button',{name:'Add relationship',exact:true}).click();
    const add=page.getByRole('form',{name:'Add relationship',exact:true});
    await add.getByLabel('Relationship type').selectOption('organization');
    await add.getByLabel('Display name',{exact:true}).fill(name);await add.getByLabel('Legal name',{exact:true}).fill(name);
    const created=responseFor(page,'/api/crm/organizations','POST');
    await add.getByRole('button',{name:'Create relationship',exact:true}).click();
    const {party}=await(await created).json();

    const section=title=>page.locator('.person-section').filter({has:page.getByRole('heading',{level:3,name:title,exact:true})});
    for(const [title,empty] of [['Timeline','No timeline entries recorded.'],['Gifts','No gifts recorded.'],['Pledges','No pledges recorded.'],['Receipts','No receipts recorded.'],['Grants','No grant applications recorded.']])
     await section(title).getByText(empty,{exact:true}).waitFor();
    assert.equal(await page.getByText(PAUSED).count(),0);

    const activity=page.getByRole('form',{name:'Record activity',exact:true});
    for(let number=1;number<=6;number++){
     const saved=responseFor(page,`/api/crm/subjects/${party.partyId}/activities`,'POST');
     await page.locator('[data-action="activity"]').click();
     await activity.getByLabel('What happened?').fill(`Visit ${number}`);await activity.getByRole('button',{name:'Record activity',exact:true}).click();
     assert.equal((await saved).status(),201);
     await section('Timeline').getByRole('listitem').filter({hasText:`Visit ${number}`}).first().waitFor();
     // A second kind of entry in the middle, so rows of one kind are not simply matched by position.
     if(number===3){
      await page.locator('[data-action="note"]').click();
      const note=page.getByRole('form',{name:'Write note',exact:true}),noted=responseFor(page,`/api/crm/subjects/${party.partyId}/notes`,'POST');
      await note.getByLabel('Note title').fill('Follow-up');await note.getByLabel('Note body').fill('Call back.');await note.getByRole('button',{name:'Save note',exact:true}).click();
      assert.equal((await noted).status(),201);
      await section('Timeline').getByRole('listitem').nth(3).waitFor();
     }
    }
    // Without a reload: the list already on screen takes the new rows, newest first, each once.
    const expected=['Visit 6','Visit 5','Visit 4','other','Visit 3'];
    const visits=async()=>(await section('Timeline').getByRole('listitem').allTextContents()).map(text=>text.match(/Visit \d/)?.[0]||'other');
    for(let attempt=0;attempt<50&&JSON.stringify(await visits())!==JSON.stringify(expected);attempt++)await page.waitForTimeout(100);
    assert.deepEqual(await visits(),expected,'timeline order after recording, without a reload');
    await page.reload();
    await section('Timeline').getByRole('listitem').nth(4).waitFor();
    assert.equal(await section('Timeline').getByRole('listitem').count(),5);
    await section('Timeline').getByRole('button',{name:'Show more timeline entries',exact:true}).press('Enter');
    await section('Timeline').getByRole('listitem').nth(5).waitFor();
    await page.waitForFunction(()=>document.activeElement.tagName==='LI');
    await page.locator('.person-sections [role="status"]').filter({hasText:'more timeline entries shown'}).waitFor({state:'attached'});

    await page.getByRole('navigation',{name:'Jump to'}).getByRole('button',{name:'Grants',exact:true}).press('Enter');
    await page.waitForFunction(()=>document.activeElement.id==='person-grants');

    await pause('membership');await pause('fundraising');await page.reload();
    await section('Memberships').getByText(PAUSED,{exact:true}).waitFor();
    await section('Giving').getByText('Giving information is unavailable while the module is paused.',{exact:true}).waitFor();
    assert.equal(await page.locator('.fr-donor-panel').count(),0);
    assert.equal(await page.getByText('No gifts recorded.').count(),0);
    await page.setViewportSize({width:320,height:844});await noOverflow(page);
    await page.setViewportSize({width:viewport.width,height:viewport.height});

    // A read-only user is not told that a membership section exists.
    const viewerContext=await open();
    try{
     const viewer=await viewerContext.newPage();await login(viewer,harness.origin,account.viewer,'viewer');
     const listed=viewer.waitForResponse(response=>new URL(response.url()).pathname===`/api/crm/parties/${party.partyId}/sections`);
     await viewer.goto(`${harness.origin}/?view=people&id=${party.partyId}`);
     const keys=(await(await listed).json()).sections.map(item=>item.key);
     assert.deepEqual(keys.filter(key=>['memberships','service','payments','marketing'].includes(key)),[]);
     await viewer.locator('.person-section').first().waitFor();
     assert.equal(await viewer.getByText(PAUSED).count(),0);
    }finally{await viewerContext.close();}

    await resume('membership');await resume('fundraising');await page.reload();
    await section('Gifts').getByText('No gifts recorded.',{exact:true}).waitFor();
    assert.equal(await page.getByText(PAUSED).count(),0);
    assert.deepEqual(errors,[]);assert.deepEqual(serverErrors,[]);
    journeys.push({viewport:viewport.name});
   }finally{await context.close();}
  }
  return {journeys};
 }finally{await closeCoreAcceptance(browser,cleanupHarness);}
}
