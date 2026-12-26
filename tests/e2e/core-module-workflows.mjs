import assert from 'node:assert/strict';
import {noOverflow,responseFor} from './core-journey.mjs';
import {button,checkPanel,navigate,runWorkspace} from './core-workspace-browser.mjs';

const focused=locator=>locator.and(locator.page().locator(':focus')).waitFor();

// A new workspace has Core only. Its owner turns Events on, uses it and pauses it, by keyboard and without reloading.
async function journey(owner,viewer,account,mobile){
 await owner.evaluate(()=>{window.__sameDocument=true;});
 const modules=owner.getByRole('region',{name:'Modules',exact:true});
 const card=name=>modules.getByRole('listitem').filter({has:owner.getByRole('heading',{name,exact:true})});
 const form=name=>modules.getByRole('form',{name,exact:true});
 assert.equal(await owner.locator('nav button',{hasText:'Events'}).count(),0);

 await navigate(owner,mobile,'Workspace settings');
 await card('Events').getByText('Off',{exact:true}).waitFor();
 await card('Payments').getByText('For testing only: no money moves.',{exact:true}).waitFor();
 await card('Marketing').getByText('For testing only: no email is sent.',{exact:true}).waitFor();
 // With Core alone it can be paused, and is never offered for retirement.
 await button(modules,'Pause CRM Core').waitFor();
 assert.equal(await button(modules,'Retire CRM Core').count(),0);
 // Audit card by card: a list taller than the screen always has rows under the sticky bar.
 for(const name of ['CRM Core','Events','Payments'])await checkPanel(owner,card(name),{alignStart:true});

 await button(modules,'Turn on Events').press('Enter');
 const reason=modules.getByLabel('Reason for this change',{exact:true});
 await focused(reason);
 await reason.press('Enter');
 await modules.getByRole('alert').getByText('Enter a reason between 3 and 500 characters.').waitFor();
 await focused(modules.getByRole('alert'));
 await reason.fill('Run our community events');
 const enabling=responseFor(owner,'/api/modules/events/enable','POST');
 await reason.press('Enter');
 assert.equal((await enabling).status(),200);
 await focused(modules.getByRole('status').filter({hasText:'Events is on.'}));
 await card('Events').getByText('On',{exact:true}).waitFor();
 assert.equal(await button(modules,'Pause CRM Core').count(),0,'Events now relies on Core');
 await noOverflow(owner);

 await navigate(owner,mobile,'Events');
 await button(owner,'New event').press('Enter');
 const create=owner.getByRole('dialog',{name:'New event',exact:true});
 await create.getByLabel(/^Event name/).fill('Neighbourhood supper');
 await create.getByLabel(/^Location/).fill('Local community room');
 await create.getByLabel(/^Starts \(UTC\)/).fill('2027-05-12T14:30');
 await create.getByLabel(/^Ends \(UTC\)/).fill('2027-05-12T16:00');
 await create.getByLabel(/^Event capacity/).fill('20');
 await create.getByLabel(/^Ticket name 1/).fill('Supper seat');
 await create.getByLabel(/^Ticket capacity 1/).fill('20');
 const creating=responseFor(owner,'/api/events','POST');
 await button(create,'Create event').press('Enter');
 assert.equal((await creating).status(),201);
 await create.waitFor({state:'hidden'});
 await owner.getByRole('region',{name:'Event details',exact:true}).getByRole('heading',{name:'Neighbourhood supper',exact:true}).waitFor();

 await navigate(owner,mobile,'Workspace settings');
 const pause=button(modules,'Pause Events');
 await pause.press('Enter');
 await form('Pause Events').getByText(/cannot add or change them until you resume it/).waitFor();
 await button(form('Pause Events'),'Cancel').press('Enter');
 await focused(pause);
 await pause.press('Enter');
 await reason.fill('Off season');
 await reason.press('Tab');
 const confirm=button(modules,'Pause module');
 await focused(confirm);
 await checkPanel(owner,card('Events'),{alignStart:true});
 await focused(confirm);
 const pausing=responseFor(owner,'/api/modules/events/suspend','POST');
 await confirm.press('Enter');
 assert.equal((await pausing).status(),200);
 await focused(modules.getByRole('status').filter({hasText:'Events is paused.'}));
 await card('Events').getByText('Paused',{exact:true}).waitFor();
 await noOverflow(owner);

 await navigate(owner,mobile,'Events Read-only');
 await button(owner,'Open Neighbourhood supper').waitFor();
 assert.equal(await button(owner,'New event').count(),0);
 assert.equal(await owner.evaluate(()=>window.__sameDocument),true,'no reload was needed');

 assert.equal(await viewer.locator('nav button',{hasText:'Workspace settings'}).count(),0);
 const refused=await viewer.evaluate(async()=>{
  const me=await (await fetch('/api/auth/me')).json();
  return (await fetch('/api/modules/events/enable',{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':me.csrfToken},body:JSON.stringify({version:2,reason:'Viewer attempt'})})).status;
 });
 assert.equal(refused,403);
 return {enabled:true,eventCreated:true,paused:true,viewerRefused:true,keyboard:true,width:mobile?320:1440};
}

export const runCoreModules=options=>runWorkspace(options,journey);
