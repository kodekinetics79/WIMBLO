import assert from 'node:assert/strict';
import {openPeople,noOverflow,responseFor} from './core-journey.mjs';
import {button,navigate,checkPanel,createParty,runWorkspace} from './core-workspace-browser.mjs';

const root='/api/fundraising';
const tab=(page,name)=>page.getByRole('tab',{name,exact:true});
async function send(page,path,trigger,status=200,method='GET'){
 const pending=responseFor(page,path,method);
 await trigger.click();
 const response=await pending;
 assert.equal(response.status(),status,path);
 return response.json();
}
async function choose(scope,label,search,name){
 await scope.getByLabel(label).fill(search);
 await scope.getByRole('list',{name:'Matching donors'}).getByRole('button',{name}).click();
}

async function exercise(page,viewer,account,mobile){
 await openPeople(page,mobile);
 const donor=await createParty(page,'organization','Harbor Arts');
 const recipient=await createParty(page,'person','Riley Morgan');
 await navigate(page,mobile,'Fundraising');
 const setup=page.getByRole('form',{name:'Fundraising setup'});
 await setup.getByLabel(/Organization currency/).fill('USD');
 await send(page,root+'/settings',button(setup,'Save setup'),200,'PUT');
 await tab(page,'Designations').click();
 await button(page,'Add designation').click();
 const dialog=page.getByRole('dialog',{name:'Add designation'});
 await dialog.getByLabel(/Designation name/).fill('Education fund');
 const {designation}=await send(page,root+'/designations',button(dialog,'Add designation'),201,'POST');
 await button(page,'Edit designation Education fund').waitFor();

 await tab(page,'Gifts').click();
 await button(page,'Record gift').click();
 const form=page.getByRole('form',{name:'Record gift'});
 await choose(form,/^Donor/,'Harbor',/Harbor Arts/);
 await form.getByLabel(/Gift date/).fill('2025-03-01');
 await form.getByLabel(/Gift amount/).fill('45.67');
 await form.getByLabel('External reference').fill('REG-072');
 await form.getByLabel(/Designation 1/).selectOption({label:'Education fund'});
 await button(form,'Fill remainder 1').click();
 const {gift}=await send(page,root+'/gifts',button(form,'Record gift'),201,'POST');
 assert.equal(gift.partyId,donor.partyId);
 assert.equal(gift.amountCents,4567);
 assert.equal(gift.status,'posted');
 assert.deepEqual(gift.allocations,[{designationId:designation.designationId,amountCents:4567,currency:'USD'}]);
 await button(page,'Done').click();

 const giftPath=root+'/gifts/'+gift.giftId;
 const association=giftPath+'/recognition',lookup=root+'/recognition';
 const open=p=>send(p,giftPath,p.getByRole('button',{name:/^View gift of/}));
 const original=await open(page);
 const manage=button(page,'Manage recognition');
 const initial=await send(page,association,manage);
 assert.equal(initial.revision,0);
 assert.deepEqual(initial.entries,[]);
 const panel=page.getByRole('region',{name:'Gift recognition',exact:true});
 const kind=mobile?'in_memory':'soft_credit';
 async function chooseRecipient(scope,label){
  await scope.getByLabel(label).fill('Riley');
  const match=scope.getByRole('list',{name:'Matching donors'}).getByRole('button',{name:/Riley Morgan/})
   .filter({hasText:recipient.partyId});
  assert.ok((await match.innerText()).includes(recipient.partyId));
  await match.click();
  await scope.locator('.fr-donor-chosen').filter({hasText:recipient.partyId}).waitFor();
 }
 await chooseRecipient(panel,/Recognize a person or organization/);
 await panel.getByLabel(/Recognition type/).selectOption(kind);
 await checkPanel(page,panel,{alignStart:true});

 // Lose only the response. Retry must recognize the first grant, never post a second one.
 let first;
 await page.route('**'+association,async route=>{
  const response=await route.fetch();
  first={status:response.status(),command:route.request().postDataJSON(),body:await response.json()};
  await route.abort('failed');
 },{times:1});
 await button(panel,'Add recognition').click();
 const retry=button(panel,'Retry recognition');
 await retry.waitFor();
 assert.equal(first.status,201);
 assert.equal(first.command.expectedGiftVersion,gift.version);
 assert.equal(first.command.expectedRevision,0);
 assert.equal(first.command.partyId,recipient.partyId);
 assert.equal(first.command.kind,kind);
 assert.equal(first.command.action,'grant');
 const request=page.waitForRequest(req=>req.method()==='POST'&&new URL(req.url()).pathname===association);
 const replay=await send(page,association,retry,200,'POST');
 assert.deepEqual((await request).postDataJSON(),first.command);
 assert.deepEqual(replay,{...first.body,replayed:true});
 assert.equal(replay.revision,1);
 const active=panel.getByRole('listitem').filter({hasText:'Riley Morgan'});
 await active.filter({hasText:'Active'}).waitFor();
 assert.equal(await active.count(),1);

 const search=page.getByRole('tabpanel',{name:'Recognition',exact:true});
 const directoryRow=search.getByRole('listitem').filter({hasText:'REG-072'}).filter({hasText:recipient.partyId}).filter({hasText:gift.giftId});
 async function find(status){
  await tab(page,'Recognition').click();
  await chooseRecipient(search,/Find recognition for/);
  const result=await send(page,lookup,button(search,'Show recognition'));
  assert.equal(result.partyId,recipient.partyId);
  assert.equal(result.hasMore,false);
  assert.equal(result.entries.length,1);
  const [entry]=result.entries;
  assert.equal(entry.giftId,gift.giftId);
  assert.equal(entry.recognitionId,replay.recognitionId);
  assert.equal(entry.kind,kind);
  assert.equal(entry.status,status);
  assert.equal(entry.externalRef,'REG-072');
  await directoryRow.filter({hasText:status==='active'?'Active':'Withdrawn'}).waitFor();
  await noOverflow(page);
  return entry;
 }
 const activeEntry=await find('active');

 // Follow the directory link and return without using the mouse or forcing focus on either destination.
 const openGift=button(directoryRow,'Open gift');
 const focused=page.locator(':focus');
 await button(search,'Show recognition').press('Tab');
 await openGift.and(focused).waitFor();
 const detail=responseFor(page,giftPath,'GET');
 await page.keyboard.press('Enter');
 const linkedGift=await detail;
 assert.equal(linkedGift.status(),200);
 assert.deepEqual((await linkedGift.json()).gift,original.gift);
 await page.getByRole('article',{name:/^Gift of /}).getByText('REG-072',{exact:true}).waitFor();
 await button(page,'Back to recognition').and(focused).waitFor();
 await noOverflow(page);
 const refresh=responseFor(page,lookup,'GET');
 await page.keyboard.press('Enter');
 const restored=await refresh;
 assert.equal(restored.status(),200);
 assert.deepEqual((await restored.json()).entries,[activeEntry]);
 await openGift.and(focused).waitFor();
 await noOverflow(page);

 await page.reload();
 await tab(page,'Gifts').click();
 const granted=await open(page);
 assert.deepEqual(granted.gift,original.gift);
 assert.deepEqual(granted.receipts,[]);
 assert.deepEqual(granted.adjustments,[]);
 const saved=await send(page,association,manage);
 assert.equal(saved.entries.length,1);
 assert.equal(saved.entries[0].recognitionId,replay.recognitionId);
 await button(active,'Withdraw').click();
 const reason='Duplicate internal attribution';
 await panel.getByLabel(/Withdrawal reason/).fill(reason);
 const withdrawn=await send(page,association,button(panel,'Confirm withdrawal'),201,'POST');
 assert.equal(withdrawn.recognitionId,replay.recognitionId);
 assert.equal(withdrawn.revision,2);
 await active.filter({hasText:'Withdrawn'}).waitFor();
 assert.equal((await find('withdrawn')).reason,reason);

 await navigate(viewer,mobile,'Fundraising Read-only');
 await tab(viewer,'Gifts').click();
 const after=await open(viewer);
 assert.deepEqual(after.gift,original.gift);
 assert.deepEqual(after.receipts,[]);
 assert.deepEqual(after.adjustments,[]);
 assert.ok(!after.events.some(e=>e.action.startsWith('gift.recognition_')));
 for(const token of [recipient.partyId,replay.recognitionId,reason])assert.ok(!JSON.stringify(after).includes(token));
 await viewer.getByRole('heading',{name:/^Gift of /}).waitFor();
 assert.equal(await tab(viewer,'Recognition').count(),0);
 assert.equal(await button(viewer,'Manage recognition').count(),0);
 const denied=await viewer.evaluate(async({association,query,command})=>{
  const me=await (await fetch('/api/auth/me')).json();
  const headers={'Content-Type':'application/json','X-CSRF-Token':me.csrfToken};
  return [me.membership.role,Boolean(me.csrfToken),(await fetch(association)).status,(await fetch(query)).status,
   (await fetch(association,{method:'POST',headers,body:JSON.stringify(command)})).status];
 },{association,query:lookup+'?partyId='+recipient.partyId,command:first.command});
 assert.deepEqual(denied,['viewer',true,403,403,403]);
 await noOverflow(viewer);
 return {kind,grant:true,exactRetry:true,lookup:true,matchedRecipient:true,keyboardGiftReturn:true,withdrawn:true,financiallyUnchanged:true,viewerDenied:true,noOverflow:true};
}

export function runFundraisingRecognition(options){
 return runWorkspace(options,exercise,{includeFundraising:true});
}
