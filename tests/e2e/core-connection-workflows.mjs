import assert from 'node:assert/strict';
import {request} from 'playwright-core';
import {openPeople,noOverflow,responseFor} from './core-journey.mjs';
import {button,navigate,checkPanel,createParty,runWorkspace} from './core-workspace-browser.mjs';

const path='/api/crm/connection';
async function exercise(owner,viewer,account,mobile,_recipient,inbox){
 const origin=new URL(owner.url()).origin;
 const pane=owner.getByRole('region',{name:'Workspace connection',exact:true});
 const credential=pane.getByLabel('Connection credential',{exact:true});
 async function change(action,url=path){
  await button(pane,action).click();
  const pending=responseFor(owner,url,'POST');
  await button(pane,'Confirm change').press('Enter');
  const res=await pending;
  assert.equal(res.status(),200,action);
  return res.json();
 }
 async function issue(action){
  const {credential:issued}=await change(action);
  assert.ok(typeof issued==='string'&&issued.length>32);
  await credential.waitFor();
  assert.ok(await credential.inputValue()===issued);
  assert.ok(!owner.url().includes(issued));
  assert.ok(!await owner.evaluate(secret=>[localStorage,sessionStorage].some(store=>
   Object.keys(store).some(key=>key.includes(secret)||store.getItem(key).includes(secret))),issued));
  await noOverflow(owner);
  await button(pane,'Dismiss credential').click();
  await credential.waitFor({state:'detached'});
  return issued;
 }
 const client=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true});
 const query=token=>client.get('/api/v1/relationships',{maxRedirects:0,headers:{Authorization:'Bearer '+token}});
 try{
  assert.equal(await viewer.evaluate(async url=>(await fetch(url)).status,path),403);
  await navigate(owner,mobile,'Workspace settings');
  const initial=await issue('Issue credential');
  const before=inbox.size();
  const {connection}=await change('Enable notices');
  assert.equal(connection.noticesEnabled,true);
  await openPeople(owner,mobile);
  const person=await createParty(owner,'person','Avery Brooks');
  assert.equal(inbox.size(),before);
  const read=await query(initial);
  assert.equal(read.status(),200);
  const {relationships}=await read.json();
  assert.equal(relationships.length,1);
  assert.deepEqual(relationships[0],{partyId:person.partyId,partyType:'person',displayName:person.displayName,status:'active'});
  await navigate(owner,mobile,'Workspace settings');
  await pane.getByRole('list',{name:'Recent notices'}).getByRole('listitem').first().waitFor();
  const sent=await change('Dispatch notices',path+'/notices/dispatch');
  assert.equal(sent.processed,1);
  assert.equal(inbox.size(),before+1);
  assert.equal(inbox.has(account.tenantId,person.partyId),true);
  const next=await issue('Rotate credential');
  assert.ok(next!==initial);
  assert.equal((await query(initial)).status(),401);
  assert.equal((await query(next)).status(),200);
  await button(pane,'Enable notices').waitFor();
  await checkPanel(owner,pane,{alignStart:true});
  const revoked=await change('Revoke credential');
  assert.equal(revoked.connection.enabled,false);
  assert.equal((await query(next)).status(),401);
  await button(pane,'Issue credential').waitFor();
  await noOverflow(owner);
  return {events:inbox.size()-before,signed:true,scopedRead:true,rotation:true,revocation:true,noOverflow:true};
 }finally{await client.dispose();}
}
export function runCoreConnection(options){
 return runWorkspace(options,exercise,{localInbox:true});
}
