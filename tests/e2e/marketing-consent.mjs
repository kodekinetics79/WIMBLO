import assert from 'node:assert/strict';
import {noOverflow,responseFor} from './core-journey.mjs';
import {button,checkPanel,createParty,navigate,runWorkspace} from './core-workspace-browser.mjs';

const contacts='/api/marketing/contacts';
const email='garden+review@example.test',otherEmail='garden-office@example.test';
const region=(page,name)=>page.getByRole('region',{name,exact:true});
const permission=page=>region(page,'Email permission');
const rows=page=>page.getByRole('list',{name:'Email contacts',exact:true}).getByRole('listitem');
const enter=(scope,label)=>button(scope,label).press('Enter');
const actions={
 grant:['Record consent','Confirm consent'],
 suppress:['Suppress email','Confirm suppression'],
 release:['Release suppression','Confirm release'],
 withdraw:['Withdraw consent','Confirm withdrawal']
};

async function read(pending,status=200){
 const response=await pending;
 assert.equal(response.status(),status,new URL(response.url()).pathname);
 return response.json();
}

async function createContacts(page,mobile){
 await navigate(page,mobile,'People & organizations');
 const party=await createParty(page,'person','Riley Morgan');
 const form=page.getByRole('form',{name:'Add contact',exact:true});
 async function save(value,primary){
  await page.locator('[data-action="contact"]').click();
  await form.getByLabel('Contact value',{exact:true}).fill(value);
  await form.getByLabel('Primary contact',{exact:true}).setChecked(primary);
  const pending=responseFor(page,'/api/crm/parties/'+party.partyId+'/contacts','POST');
  await enter(form,'Add contact');
  const {contact}=await read(pending,201);
  assert.equal(contact.type,'email');
  assert.equal(contact.isPrimary,primary);
  await page.getByRole('list',{name:'Saved contacts'}).getByText(value,{exact:true}).waitFor();
  return contact;
 }
 const main=await save(email,true),secondary=await save(otherEmail,false);
 return {party,main,secondary,path:contacts+'/'+main.contactId};
}

async function review(page,fixture,open){
 const pending=responseFor(page,contacts,'GET');
 await open();
 const all=await read(pending);
 assert.equal(all.contacts.length,2);
 const other=all.contacts.find(item=>item.contactId===fixture.secondary.contactId);
 assert.equal(other.primary,false);
 assert.equal(other.consent,'unknown');
 assert.equal(other.eligible,false);
 assert.equal(other.version,0);
 await region(page,'Marketing').getByText('Manage email permissions and plan audiences and messages.',{exact:true}).waitFor();
 await rows(page).filter({hasText:otherEmail}).getByText('Secondary',{exact:true}).waitFor();
 const search=page.getByRole('searchbox',{name:'Find a contact'});
 await search.fill('GARDEN+REVIEW');
 const filter=responseFor(page,contacts,'GET');
 await search.press('Enter');
 const result=await read(filter);
 assert.equal(result.page,1);
 assert.equal(result.hasMore,false);
 assert.equal(result.contacts.length,1);
 const [selected]=result.contacts;
 assert.equal(selected.contactId,fixture.main.contactId);
 assert.equal(selected.email,email);
 assert.equal(selected.partyId,fixture.party.partyId);
 assert.equal(selected.primary,true);
 assert.equal(selected.active,true);
 const row=rows(page).filter({hasText:email}).filter({hasText:selected.contactId});
 await row.getByText('Primary',{exact:true}).waitFor();
 await rows(page).filter({hasText:otherEmail}).waitFor({state:'detached'});
 await search.press('Tab');
 await button(page,'Search').and(page.locator(':focus')).waitFor();
 await page.keyboard.press('Tab');
 await button(row,'Review permission').and(page.locator(':focus')).waitFor();
 const reading=responseFor(page,fixture.path,'GET');
 await page.keyboard.press('Enter');
 const detail=await read(reading);
 assert.deepEqual(detail.contact,selected);
 await permission(page).waitFor();
 await noOverflow(page);
 return detail;
}

async function state(page,detail,consent,suppressed,eligible){
 const {contact,events}=detail;
 assert.equal(contact.consent,consent);
 assert.equal(contact.suppressed,suppressed);
 assert.equal(contact.eligible,eligible);
 assert.equal(contact.version,events.length);
 for(const label of [consent[0].toUpperCase()+consent.slice(1),suppressed?'Suppressed':'Not suppressed',
   eligible?'Eligible for planning':'Not eligible for planning']){
  await permission(page).getByText(label,{exact:true}).waitFor();
 }
 assert.equal(await region(page,'Marketing').getByRole('button',{name:/^send\b/i}).count(),0);
 await noOverflow(page);
}

async function decide(page,fixture,previous,action,reason){
 const [label,confirm]=actions[action];
 await enter(permission(page),label);
 const form=page.getByRole('dialog',{name:label,exact:true});
 const field=form.getByLabel(/^Reason/);
 await field.and(page.locator(':focus')).waitFor();
 await field.fill(reason);
 const endpoint=fixture.path+'/decisions';
 const loseReply=action==='suppress';
 let first;
 if(loseReply){
  await checkPanel(page,form);
  // The service records suppression. Only delivery of its reply is interrupted.
  await page.route('**'+endpoint,async route=>{
   const response=await route.fetch();
   first={body:route.request().postDataJSON(),status:response.status(),result:await response.json()};
   await route.abort('failed');
  },{times:1});
  await enter(form,confirm);
  await form.getByRole('alert').filter({hasText:'Save unconfirmed.'}).waitFor();
  assert.equal(first.status,200);
  assert.equal(first.result.replayed,false);
 }
 const pending=responseFor(page,endpoint,'POST'),refresh=responseFor(page,fixture.path,'GET');
 await enter(form,loseReply?'Retry save':confirm);
 const response=await pending;
 const command=response.request().postDataJSON(),result=await read(response);
 const {contactId,version,contactVersion,partyVersion}=previous.contact;
 assert.deepEqual(command,{requestId:result.requestId,expectedVersion:version,contactVersion,partyVersion,action,reason});
 assert.deepEqual(result,{requestId:command.requestId,contactId,version:version+1,action,replayed:loseReply});
 if(loseReply){
  assert.deepEqual(command,first.body);
  assert.deepEqual(result,{...first.result,replayed:true});
 }
 await form.waitFor({state:'hidden'});
 const detail=await read(refresh);
 assert.equal(detail.contact.contactId,contactId);
 assert.equal(detail.contact.version,version+1);
 const [latest,...prior]=detail.events;
 assert.equal(latest.version,version+1);
 assert.equal(latest.action,action);
 assert.equal(latest.reason,reason);
 assert.deepEqual(prior,previous.events);
 await region(page,'Decision history').getByText(reason,{exact:true}).waitFor();
 return detail;
}

async function deniedGrant(page,path,contact,role,status){
 const result=await page.evaluate(async({path,contact})=>{
  const me=await (await fetch('/api/auth/me')).json();
  const headers={'Content-Type':'application/json','X-CSRF-Token':me.csrfToken};
  const body={requestId:crypto.randomUUID(),expectedVersion:contact.version,contactVersion:contact.contactVersion,
   partyVersion:contact.partyVersion,action:'grant',reason:'Local permission boundary check'};
  const result=await fetch(path+'/decisions',{method:'POST',headers,body:JSON.stringify(body)});
  return [me.membership.role,Boolean(me.csrfToken),result.status];
 },{path,contact});
 assert.deepEqual(result,[role,true,status]);
}

async function inspectHistory(page,detail,actorIdentityId){
 const entries=region(page,'Decision history').getByRole('listitem');
 assert.deepEqual(detail.events.map(item=>item.action),['withdraw','grant','release','suppress','grant']);
 await entries.nth(4).waitFor();
 assert.equal(await entries.count(),5);
 for(const [index,item] of detail.events.entries()){
  assert.equal(item.actorIdentityId,actorIdentityId);
  const row=entries.nth(index);
  await row.getByText(item.reason,{exact:true}).waitFor();
  assert.ok((await row.innerText()).includes(actorIdentityId));
 }
}

async function exercise(page,viewer,account,mobile,recipient,inbox,worker,helper,staff){
 const fixture=await createContacts(page,mobile);
 const mutations=[];
 page.on('request',request=>{
  const path=new URL(request.url()).pathname;
  if(path.startsWith('/api/marketing/')&&request.method()!=='GET')mutations.push([request.method(),path]);
 });
 const initial=await review(page,fixture,()=>navigate(page,mobile,'Marketing'));
 assert.deepEqual(initial.events,[]);
 await state(page,initial,'unknown',false,false);
 const granted=await decide(page,fixture,initial,'grant','Local form reference A1');
 await state(page,granted,'granted',false,true);
 const suppressed=await decide(page,fixture,granted,'suppress','Internal exclusion reference B2');
 await state(page,suppressed,'withdrawn',true,false);
 await deniedGrant(page,fixture.path,suppressed.contact,'owner',409);
 const released=await decide(page,fixture,suppressed,'release','Exclusion review reference C3');
 await state(page,released,'withdrawn',false,false);
 const fresh=await decide(page,fixture,released,'grant','New local form reference D4');
 await state(page,fresh,'granted',false,true);
 const withdrawn=await decide(page,fixture,fresh,'withdraw','Permission withdrawal reference E5');
 await state(page,withdrawn,'withdrawn',false,false);
 const persisted=await review(page,fixture,()=>page.reload());
 assert.deepEqual(persisted,withdrawn);
 await state(page,persisted,'withdrawn',false,false);
 await inspectHistory(page,persisted,account.owner.identityId);
 await checkPanel(page,permission(page),{alignStart:true});
 // Every Marketing write from the owner browser was a decision for this single address.
 assert.ok(mutations.length>=6);
 for(const request of mutations)assert.deepEqual(request,['POST',fixture.path+'/decisions']);

 const visible=await review(staff,fixture,()=>navigate(staff,mobile,'Marketing Read-only'));
 assert.deepEqual(visible,persisted);
 await state(staff,visible,'withdrawn',false,false);
 await inspectHistory(staff,visible,account.owner.identityId);
 for(const [label] of Object.values(actions))assert.equal(await button(staff,label).count(),0);
 await deniedGrant(staff,fixture.path,persisted.contact,'staff',403);

 if(mobile)await enter(viewer,'Menu, open navigation');
 const nav=viewer.getByRole('navigation',{name:'Workspace sections'});
 await button(nav,'People & organizations').waitFor();
 assert.equal(await nav.getByRole('button',{name:/^Marketing/}).count(),0);
 const denied=await viewer.evaluate(async paths=>Promise.all(paths.map(async path=>(await fetch(path)).status)),[contacts,fixture.path]);
 assert.deepEqual(denied,[403,403]);
 await deniedGrant(viewer,fixture.path,persisted.contact,'viewer',403);
 await noOverflow(viewer);
 return {searched:true,defaultUnknown:true,granted:true,suppressed:true,exactRetry:true,released:true,freshGrant:true,
  withdrawn:true,reloaded:true,history:true,staffReadOnly:true,viewerDenied:true,noSending:true,keyboard:true,noOverflow:true};
}

export async function runMarketingConsent(options){
 const journeys=[];
 let schemaVersion;
 for(const viewport of ['desktop','mobile']){
  const result=await runWorkspace(options,exercise,{includeMarketing:true,includeStaff:true,includeStaffPage:true,viewports:[viewport]});
  assert.equal(result.cleanup,true);
  journeys.push(...result.journeys);
  schemaVersion=result.schemaVersion;
 }
 return {journeys,cleanup:true,schemaVersion};
}
