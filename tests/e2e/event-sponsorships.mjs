import assert from 'node:assert/strict';
import {openPeople,noOverflow,responseFor} from './core-journey.mjs';
import {button,checkDialog,checkPanel,createParty,navigate,runWorkspace} from './core-workspace-browser.mjs';

const events='/api/events',fundraising='/api/fundraising';
const eventName='Local training session',title='Training materials',benefit='Prepare workshop materials';
const committed=200075,received=50025;
const dialog=(page,name)=>page.getByRole('dialog',{name,exact:true});
const sponsors=page=>page.getByRole('region',{name:'Sponsorships',exact:true});
const article=page=>sponsors(page).getByRole('article',{name:title,exact:true});
const enter=(scope,label)=>button(scope,label).press('Enter');

async function read(pending,status=200){
 const response=await pending;
 assert.equal(response.status(),status,new URL(response.url()).pathname);
 return response.json();
}

// The gifts section reads the same sponsorships URL, so a read sent before the save can still be answering.
// Only a read sent after the save's POST shows the saved agreement.
function readAfterSave(page,path){
 let saved=false;
 const later=new WeakSet();
 const note=request=>{if(request.method()==='POST')saved=true;else if(saved)later.add(request);};
 page.on('request',note);
 return page.waitForResponse(response=>later.has(response.request())&&response.request().method()==='GET'&&
  new URL(response.url()).pathname===path).finally(()=>page.off('request',note));
}

async function send(page,scope,label,path,status=200,method='POST'){
 const pending=responseFor(page,path,method);
 await enter(scope,label);
 return read(pending,status);
}

async function createGift(page,mobile,organization){
 await navigate(page,mobile,'Fundraising');
 const setup=page.getByRole('form',{name:'Fundraising setup'});
 await setup.getByLabel(/Organization currency/).fill('USD');
 await send(page,setup,'Save setup',fundraising+'/settings',200,'PUT');
 await page.getByRole('tab',{name:'Designations',exact:true}).press('Enter');
 await enter(page,'Add designation');
 const add=dialog(page,'Add designation');
 await add.getByLabel(/Designation name/).fill('Education fund');
 await send(page,add,'Add designation',fundraising+'/designations',201);
 await button(page,'Edit designation Education fund').waitFor();
 await page.getByRole('tab',{name:'Gifts',exact:true}).press('Enter');
 await enter(page,'Record gift');
 const form=page.getByRole('form',{name:'Record gift',exact:true});
 await form.getByLabel(/^Donor/).fill('Harbor');
 await form.getByRole('list',{name:'Matching donors'}).getByRole('button',{name:/Harbor Arts/}).press('Enter');
 await form.getByLabel(/Gift date/).fill('2025-03-01');
 await form.getByLabel(/Gift amount/).fill('500.25');
 await form.getByLabel(/^Gift type/).selectOption('sponsorship');
 await form.getByLabel('External reference').fill('LOCAL-SPONSOR-19');
 await form.getByLabel(/Designation 1/).selectOption({label:'Education fund'});
 await enter(form,'Fill remainder 1');
 const {gift}=await send(page,form,'Record gift',fundraising+'/gifts',201);
 assert.equal(gift.partyId,organization.partyId);
 assert.equal(gift.giftType,'sponsorship');
 assert.equal(gift.giftKind,'one_time');
 assert.equal(gift.amountCents,received);
 assert.equal(gift.status,'posted');
 await enter(page,'Done');
 const giftPath=fundraising+'/gifts/'+gift.giftId;
 const reading=responseFor(page,giftPath,'GET');
 await page.getByRole('button',{name:/^View gift of/}).press('Enter');
 const original=await read(reading);
 assert.equal(original.gift.giftId,gift.giftId);
 return {gift,original,giftPath};
}

async function createEvent(page,mobile){
 await navigate(page,mobile,'Events');
 await enter(page,'New event');
 const form=dialog(page,'New event');
 await form.getByLabel(/^Event name/).fill(eventName);
 await form.getByLabel(/^Location/).fill('Training room');
 await form.getByLabel(/^Starts \(UTC\)/).fill('2027-05-12T14:30');
 await form.getByLabel(/^Ends \(UTC\)/).fill('2027-05-12T16:00');
 await form.getByLabel(/^Event capacity/).fill('12');
 await form.getByLabel(/^Ticket name 1/).fill('Workshop');
 await form.getByLabel(/^Ticket capacity 1/).fill('12');
 const {eventId}=await send(page,form,'Create event',events,201);
 return events+'/'+eventId;
}

async function totals(page,pending,receivedCents,version){
 const data=await read(pending);
 assert.equal(data.currency,'USD');
 assert.equal(data.sponsorships.length,1);
 const [item]=data.sponsorships;
 assert.equal(item.version,version);
 assert.equal(item.title,title);
 assert.equal(item.amountCents,committed);
 assert.equal(item.receivedCents,receivedCents);
 assert.equal(item.reservedCents,0);
 assert.equal(item.balanceCents,committed-receivedCents);
 const facts=article(page).locator('dl > div');
 for(const [label,cents] of [['Commitment',committed],['Received',receivedCents],['Future',0],['Balance',committed-receivedCents]]){
  const fact=facts.filter({has:page.getByText(label,{exact:true})});
  await fact.getByText('USD '+(cents/100).toFixed(2),{exact:true}).waitFor();
 }
 await noOverflow(page);
 return item;
}

async function createAgreement(page,base,organization){
 await enter(sponsors(page),'New sponsorship');
 const form=dialog(page,'New sponsorship');
 const search=form.getByRole('searchbox',{name:/Find an organization/});
 await search.fill('Harbor');
 const match=form.getByRole('button',{name:/Harbor Arts/}).filter({hasText:organization.partyId});
 await match.waitFor();
 await search.press('Tab');
 await match.and(page.locator(':focus')).waitFor();
 await page.keyboard.press('Enter');
 await form.getByLabel(/^Agreement title/).fill(title);
 await form.getByLabel(/^Commitment \(USD\)/).fill('2000.75');
 await form.getByLabel(/^Benefit 1/).fill(benefit);
 await checkPanel(page,form);
 const refresh=readAfterSave(page,base);
 const result=await send(page,form,'Create sponsorship',base);
 const agreement=await totals(page,refresh,0,1);
 assert.equal(agreement.sponsorshipId,result.sponsorshipId);
 assert.equal(agreement.partyId,organization.partyId);
 assert.equal(agreement.displayName,organization.displayName);
 assert.deepEqual(agreement.benefits,[{name:benefit,completed:false}]);
 assert.deepEqual(agreement.links,[]);
 return agreement;
}

async function link(page,base,path,gift){
 const eligible=responseFor(page,path+'/eligible-gifts','GET');
 await enter(article(page),'Link gift');
 const {gifts,nextOffset}=await read(eligible);
 assert.deepEqual(gifts,[{giftId:gift.giftId,giftDate:gift.giftDate,amountCents:received,version:gift.version}]);
 assert.equal(nextOffset,null);
 const form=dialog(page,'Link gift');
 const choice=form.getByRole('radio',{name:new RegExp(gift.giftId)});
 await choice.press('Space');
 assert.equal(await choice.isChecked(),true);
 await checkDialog(page,form);
 const endpoint=path+'/links';
 let first;
 // Commit the real link and interrupt just the reply to the first request.
 await page.route('**'+endpoint,async route=>{
  const response=await route.fetch();
  first={status:response.status(),body:route.request().postDataJSON(),result:await response.json()};
  await route.abort('failed');
 },{times:1});
 await enter(form,'Confirm link');
 await form.getByRole('alert').filter({hasText:'Save unconfirmed.'}).waitFor();
 assert.equal(first.status,200);
 assert.equal(first.result.replayed,false);
 assert.deepEqual(first.body,{requestId:first.result.requestId,expectedVersion:2,giftId:gift.giftId,giftVersion:gift.version});
 const refresh=readAfterSave(page,base);
 const retry=responseFor(page,endpoint,'POST');
 await enter(form,'Retry save');
 const response=await retry;
 assert.deepEqual(response.request().postDataJSON(),first.body);
 assert.deepEqual(await read(response),{...first.result,replayed:true});
 const linked=await totals(page,refresh,received,3);
 assert.deepEqual(linked.links,[{giftId:gift.giftId,giftVersion:gift.version,amountCents:received,giftDate:gift.giftDate,status:'posted',linked:true}]);
 return first.body;
}

async function verifyViewer(viewer,mobile,event,base,path,body){
 await navigate(viewer,mobile,'Events Read-only');
 const detail=await send(viewer,viewer,'Open '+eventName,event,200,'GET');
 assert.ok(!JSON.stringify(detail).includes(title));
 await viewer.getByRole('heading',{name:eventName,exact:true}).waitFor();
 assert.equal(await sponsors(viewer).count(),0);
 assert.equal(await button(viewer,'New sponsorship').count(),0);
 const denied=await viewer.evaluate(async({base,path,body})=>{
  const me=await (await fetch('/api/auth/me')).json();
  const headers={'Content-Type':'application/json','X-CSRF-Token':me.csrfToken};
  const list=await fetch(base);
  const eligible=await fetch(path+'/eligible-gifts?offset=0');
  const unlink=await fetch(path+'/unlink',{method:'POST',headers,
   body:JSON.stringify({...body,requestId:crypto.randomUUID(),expectedVersion:3,reason:'Local viewer denial test'})});
  return [me.membership.role,Boolean(me.csrfToken),list.status,eligible.status,unlink.status];
 },{base,path,body});
 assert.deepEqual(denied,['viewer',true,403,403,403]);
 await noOverflow(viewer);
}

async function exercise(page,viewer,account,mobile){
 await openPeople(page,mobile);
 const organization=await createParty(page,'organization','Harbor Arts');
 const {gift,original,giftPath}=await createGift(page,mobile,organization);
 const event=await createEvent(page,mobile);
 const base=event+'/sponsorships';
 const agreement=await createAgreement(page,base,organization);
 const path=base+'/'+agreement.sponsorshipId;

 // After closure the existing agreement can still be fulfilled and reconciled.
 await enter(page,'Close event');
 await send(page,dialog(page,'Close event'),'Confirm closure',event+'/close');
 await page.getByText('Registration and check-in have ended.',{exact:true}).waitFor();
 await button(article(page),'Mark complete').waitFor();
 assert.equal(await button(sponsors(page),'New sponsorship').count(),0);
 await enter(article(page),'Mark complete');
 const refresh=readAfterSave(page,base);
 await send(page,dialog(page,'Complete benefit'),'Confirm completion',path+'/benefits');
 const completed=await totals(page,refresh,0,2);
 assert.deepEqual(completed.benefits,[{name:benefit,completed:true}]);
 await article(page).getByText('Completed',{exact:true}).waitFor();
 const command=await link(page,base,path,gift);

 await page.reload();
 const reloading=responseFor(page,base,'GET');
 await enter(page,'Open '+eventName);
 const loaded=await totals(page,reloading,received,3);
 assert.deepEqual(loaded.benefits,completed.benefits);
 assert.equal(loaded.links.length,1);
 assert.equal(loaded.links[0].linked,true);
 const row=article(page).getByRole('listitem').filter({hasText:gift.giftId});
 await row.filter({hasText:'Posted'}).waitFor();
 await checkPanel(page,article(page),{alignStart:true});
 await verifyViewer(viewer,mobile,event,base,path,command);

 await enter(row,'Unlink gift');
 const form=dialog(page,'Unlink gift');
 await form.getByLabel(/^Reason/).fill('Correcting an internal match');
 const finalRead=readAfterSave(page,base);
 await send(page,form,'Confirm unlink',path+'/unlink');
 const final=await totals(page,finalRead,0,4);
 assert.deepEqual(final.links,[{...loaded.links[0],linked:false}]);
 await row.filter({hasText:'Unlinked'}).waitFor();
 assert.equal(await button(row,'Unlink gift').count(),0);
 const after=await page.evaluate(async path=>{
  const response=await fetch(path);
  return {status:response.status,body:await response.json()};
 },giftPath);
 assert.equal(after.status,200);
 assert.deepEqual(after.body,original);
 return {organization:true,giftCreated:true,eventCreated:true,agreement:true,benefit:true,zeroReceived:true,linked:true,exactRetry:true,
  reloaded:true,unlinked:true,giftUnchanged:true,viewerDenied:true,keyboard:true,noOverflow:true,
  commitmentCents:loaded.amountCents,receivedCents:loaded.receivedCents,balanceCents:loaded.balanceCents,finalBalanceCents:final.balanceCents};
}

export function runEventSponsorships(options){
 return runWorkspace(options,exercise,{includeEvents:true,includeFundraising:true});
}
