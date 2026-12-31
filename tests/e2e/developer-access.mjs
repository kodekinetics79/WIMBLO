// An owner sets up other software in Workspace settings: a key that really reads through the API, a webhook,
// its delivery log, and turning both off. Desktop and a 320px phone, with accessibility checks.
import assert from 'node:assert/strict';
import {request} from 'playwright-core';
import {noOverflow,responseFor} from './core-journey.mjs';
import {button,navigate,checkPanel,runWorkspace} from './core-workspace-browser.mjs';

async function exercise(owner,viewer,_account,mobile){
 const origin=new URL(owner.url()).origin;
 const pane=owner.getByRole('region',{name:'Connect other software',exact:true});
 const post=url=>responseFor(owner,url,'POST');
 async function copied(label){
  const field=pane.getByLabel(label,{exact:true});
  await field.waitFor();
  const value=await field.inputValue();
  assert.ok(value.length>32&&!owner.url().includes(value));
  assert.ok(!await owner.evaluate(secret=>[localStorage,sessionStorage].some(store=>
   Object.keys(store).some(key=>store.getItem(key).includes(secret))),value));
  await noOverflow(owner);
  // The screen moves focus to the heading once saving ends; pressing before that loses the key press.
  await owner.waitForFunction(()=>document.activeElement?.tagName==='H3');
  await button(pane,'I have saved it').press('Enter');
  await field.waitFor({state:'detached'});
  return value;
 }
 assert.equal(await viewer.evaluate(async()=>(await fetch('/api/crm/api-keys')).status),403);
 await navigate(owner,mobile,'Workspace settings');
 await pane.getByText('No keys yet.',{exact:true}).waitFor();

 await pane.getByText('Make a new key',{exact:true}).press('Enter');
 await pane.getByLabel('What is it for?',{exact:true}).fill('Website sign-ups');
 await button(pane,'Make key').press('Enter');
 await pane.getByRole('alert').getByText('Choose what this key may see or change.').waitFor();
 await pane.getByRole('combobox',{name:'People',exact:true}).selectOption('read');
 await checkPanel(owner,pane,{alignStart:true});
 const made=post('/api/crm/api-keys');
 await button(pane,'Make key').press('Enter');
 assert.equal((await made).status(),201);
 const key=await copied('API key');

 const client=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true});
 const read=()=>client.get('/api/v1/people',{maxRedirects:0,headers:{Authorization:'Bearer '+key}});
 try{
  const answer=await read();
  assert.equal(answer.status(),200);
  assert.deepEqual(await answer.json(),{data:[],nextCursor:null});

  await pane.getByText('Add a webhook',{exact:true}).press('Enter');
  await pane.getByLabel('Web address (must start with https://)',{exact:true}).fill('https://hooks.example.org/wimblo');
  await pane.getByRole('checkbox',{name:'A person is added',exact:true}).check();
  const added=post('/api/crm/webhooks');
  await button(pane,'Add webhook').press('Enter');
  assert.equal((await added).status(),201);
  await copied('Signing secret');

  const hooks=pane.getByRole('list',{name:'Webhooks',exact:true});
  await button(hooks,'Send test').press('Enter');
  await pane.getByText('Test message queued.',{exact:false}).waitFor();
  await button(hooks,'Delivery log').press('Enter');
  await pane.getByRole('list',{name:'Delivery log'}).getByText('Waiting',{exact:true}).waitFor();
  await button(hooks,'Edit').press('Enter');
  await checkPanel(owner,pane,{alignStart:true});
  await button(hooks,'Turn off').press('Enter');
  await pane.getByText('Webhook turned off.',{exact:true}).waitFor();
  await button(hooks,'Remove').press('Enter');
  await button(pane,'Confirm').press('Enter');
  await pane.getByText('No webhooks yet.',{exact:true}).waitFor();

  await button(pane,'Refresh developer access').press('Enter');
  // The notice appears once the list has been read again and the buttons work again.
  await pane.getByText('Up to date.',{exact:true}).waitFor();
  await pane.getByText('Last 30 days: 1 request, 0 refused',{exact:true}).waitFor();
  await button(pane,'Turn off key').press('Enter');
  await button(pane,'Confirm').press('Enter');
  await pane.getByText('Key turned off.',{exact:true}).waitFor();
  assert.equal((await read()).status(),401);
  await checkPanel(owner,pane,{alignStart:true});
  return {key:true,webhook:true,deliveryLog:true,revocation:true,viewerDenied:true,noOverflow:true};
 }finally{await client.dispose();}
}
export function runDeveloperAccess(options){
 return runWorkspace(options,exercise);
}
