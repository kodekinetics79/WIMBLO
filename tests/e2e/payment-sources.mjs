import assert from 'node:assert/strict';
import {noOverflow,openPeople,responseFor} from './core-journey.mjs';
import {button,checkPanel,createParty,navigate,runWorkspace} from './core-workspace-browser.mjs';

const payments='/api/payments',settlements=payments+'/settlements',membership='/api/membership',fundraising='/api/fundraising';
const money={currency:'USD',currencyScale:2,amountMinor:4567};
const region=(page,name)=>page.getByRole('region',{name,exact:true});
const enter=(scope,label)=>button(scope,label).and(scope.locator('button:enabled')).press('Enter');
const show=(scope,text)=>scope.getByText(text,{exact:true}).first().waitFor();
const dialog=(page,name)=>page.getByRole('dialog',{name,exact:true});
async function read(pending,status=200){
 const response=await pending;
 assert.equal(response.status(),status,new URL(response.url()).pathname);
 return response.json();
}
async function fixture(page,path,data){
 const result=await page.evaluate(async({path,data})=>{
  const me=await (await fetch('/api/auth/me')).json();
  if(!me.csrfToken)throw new Error('Missing CSRF token');
  const response=await fetch(path,data?{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':me.csrfToken},
   body:JSON.stringify({requestId:crypto.randomUUID(),...data})}:{});
  return {status:response.status,data:response.ok?await response.json():null};
 },{path,data});
 assert.equal(result.status,200,path);
 return result.data;
}
async function seedGift(page,mobile,person){
 await navigate(page,mobile,'Fundraising');
 const setup=page.getByRole('form',{name:'Fundraising setup'});
 await setup.getByLabel(/Organization currency/).fill('USD');
 const settings=responseFor(page,fundraising+'/settings','PUT');await enter(setup,'Save setup');await read(settings);
 const tab=name=>page.getByRole('tab',{name,exact:true}).click();
 await tab('Designations');await enter(page,'Add designation');
 const form=dialog(page,'Add designation');
 await form.getByLabel(/Designation name/).fill('Arts fund');
 const creating=responseFor(page,fundraising+'/designations','POST');
 await enter(form,'Add designation');await read(creating,201);
 await button(page,'Edit designation Arts fund').waitFor();
 await tab('Gifts');await enter(page,'Record gift');
 const giftForm=page.getByRole('form',{name:'Record gift'});
 await giftForm.getByLabel(/^Donor/).fill(person.displayName);
 await giftForm.getByRole('list',{name:'Matching donors'}).getByRole('button',{name:/Harbor/}).click();
 await giftForm.getByLabel(/Gift date/).fill('2025-03-01');
 await giftForm.getByLabel(/Gift amount/).fill('45.67');
 await giftForm.getByLabel(/Designation 1/).selectOption({label:'Arts fund'});
 await enter(giftForm,'Fill remainder 1');
 const saving=responseFor(page,fundraising+'/gifts','POST');await enter(giftForm,'Record gift');
 const {gift}=await read(saving,201);
 assert.equal(gift.partyId,person.partyId);assert.equal(gift.amountCents,money.amountMinor);
 await enter(page,'Done');
 return gift;
}
async function buildPosting(page,mobile){
 await openPeople(page,mobile);
 const person=await createParty(page,'person','Harbor Mason');
 const gift=await seedGift(page,mobile,person);
 const {planId}=await fixture(page,membership+'/plans',{expectedVersion:0,name:'Arts plan',description:'Local plan',active:true,graceDays:0});
 const {enrollmentId}=await fixture(page,membership+'/enrollments',{planId,planVersion:1,partyId:person.partyId,
  partyVersion:person.version,startsOn:'2025-01-01',endsOn:'2035-12-31',reason:'Local enrollment'});
 const dues=membership+'/enrollments/'+enrollmentId+'/dues';
 await fixture(page,dues+'/1',{action:'assess',expectedTermVersion:1,expectedVersion:0,...money,reason:'Initial assessment'});
 const {intentId}=await fixture(page,payments+'/intents',{partyId:person.partyId,partyVersion:person.version,...money});
 await fixture(page,payments+'/intents/'+intentId+'/simulate',{expectedVersion:1});
 const {settlementId}=await fixture(page,settlements,{currency:'USD',currencyScale:2,grossMinor:4567,netMinor:4500,refundMinor:0,lossMinor:0,feeMinor:67});
 const path=settlements+'/'+settlementId;
 await fixture(page,path+'/match',{expectedVersion:1,intentId,intentVersion:2});
 const {postingId}=await fixture(page,path+'/post',{expectedVersion:2,intentVersion:2});
 return {gift,intentId,enrollmentId,dues,settlementId,postingId,path};
}
async function open(page,ctx,initial){
 const listing=responseFor(page,settlements,'GET');
 await enter(page,'Payouts');await read(listing);
 const checking=responseFor(page,ctx.path+'/source','GET');
 await enter(page,'Open payout');
 assert.deepEqual(await read(checking),initial);
 const panel=region(page,'Compare with your records');
 await panel.getByText(/does not confirm payment/).waitFor();
 await noOverflow(page);return panel;
}
async function choose(page,ctx,kind,id){
 const panel=region(page,'Compare with your records');
 const candidates=responseFor(page,ctx.path+'/candidates','GET');
 await enter(panel,kind==='dues'?'Find dues':'Find gifts');
 const response=await candidates;
 assert.equal(new URL(response.url()).searchParams.get('kind'),kind);
 const result=await read(response);
 assert.equal(result.candidates.length,1);
 const candidate=result.candidates[0];
 assert.deepEqual(candidate,{kind,sourceId:id,sourceVersion:kind==='dues'?1:ctx.gift.version,termVersion:kind==='dues'?1:null,
  label:kind==='dues'?'Membership dues · 2025-01-01 to 2035-12-31':'Gift · 2025-03-01',...money});
 const row=panel.getByRole('listitem').filter({hasText:id});
 await show(row,candidate.label);
 await enter(row,'Review comparison');
 const form=dialog(page,'Review comparison');
 await show(form,id);await show(form,ctx.postingId);
 assert.equal(await form.getByText('USD 45.67',{exact:true}).count(),2);
 return {kind,sourceId:id,termVersion:candidate.termVersion,sourceVersion:candidate.sourceVersion};
}
async function change(page,ctx,reference,expectedVersion,linked,lose=false){
 const path=ctx.path+'/source',form=dialog(page,linked?'Review comparison':'Remove comparison');
 const confirm=linked?'Confirm comparison':'Confirm removal';
 let first;
 if(lose){
  await page.route('**'+path,async route=>{
   if(route.request().method()!=='POST')return route.continue();
   const result=await route.fetch();
   first={status:result.status(),body:route.request().postDataJSON(),receipt:await result.json()};
   await route.abort('failed');
  },{times:1});
  await enter(form,confirm);
  await region(page,'Compare with your records').getByRole('alert').filter({hasText:'Save unconfirmed.'}).waitFor();
  assert.equal(first.status,200);assert.equal(first.receipt.replayed,false);
  assert.ok(await button(page,'Refresh payout').isDisabled());assert.ok(await button(page,'Planned payments').isDisabled());
 }
 const post=responseFor(page,path,'POST'),loading=responseFor(page,path,'GET');
 await enter(lose?region(page,'Compare with your records'):form,lose?'Retry save':confirm);
 const response=await post,body=response.request().postDataJSON(),receipt=await read(response);
 const version=expectedVersion+1;
 assert.deepEqual(body,{requestId:receipt.requestId,expectedVersion,...reference,linked});
 assert.deepEqual(receipt,{requestId:body.requestId,settlementId:ctx.settlementId,version,linked,replayed:lose});
 if(first){assert.deepEqual(first.body,body);assert.deepEqual(receipt,{...first.receipt,replayed:true});}
 const expected={settlementId:ctx.settlementId,eligible:true,version,link:linked?{...reference,version,current:true}:null};
 assert.deepEqual(await read(loading),expected);
 await show(region(page,'Compare with your records'),linked?'Record matches':'No comparison');
 await noOverflow(page);return expected;
}
// The linked gift says so. Money taken back from the capture asks for a gift refund, confirmed by keyboard.
async function giftStatus(page,mobile,ctx){
 const view=async()=>{
  await button(page,/^View gift of/).press('Enter');
  return page.getByRole('article');
 };
 const status=(detail,text)=>detail.getByRole('status').filter({hasText:text});
 await navigate(page,mobile,'Fundraising');
 await page.getByRole('tab',{name:'Gifts',exact:true}).click();
 await status(await view(),'Payment linked').waitFor();
 await noOverflow(page);
 await fixture(page,payments+'/intents/'+ctx.intentId+'/refund',{expectedVersion:2,amountMinor:1000});
 await enter(page,'Back to gifts');
 const detail=await view();
 await status(detail,'Payments holds less than the gift amount: needs review').waitFor();
 await enter(detail,'Confirm gift refund');
 const form=dialog(page,'Confirm gift refund');
 assert.equal(await form.getByLabel(/^How much to refund/).inputValue(),'part');
 assert.equal(await form.getByLabel(/^Amount refunded/).inputValue(),'');
 await checkPanel(page,form);
 await form.getByLabel(/^Reason/).fill('Returned to the donor');
 const day=form.getByLabel(/^Refund date/);await day.fill(await day.getAttribute('max'));
 await form.getByLabel(/^Amount refunded/).fill('10.00');
 const refunding=responseFor(page,fundraising+'/gifts/'+ctx.gift.giftId+'/refund','POST');
 await enter(form,'Refund gift');
 assert.equal((await read(refunding)).gift.amountCents,money.amountMinor-1000);
 await status(detail,'Payment linked').and(page.locator(':focus')).waitFor();
 await noOverflow(page);
}
async function exercise(page,viewer,account,mobile){
 const ctx=await buildPosting(page,mobile);
 const assessment=await fixture(page,ctx.dues+'?page=1');
 const listing=responseFor(page,payments+'/intents','GET');
 await navigate(page,mobile,'Payments');await read(listing);
 await open(page,ctx,{settlementId:ctx.settlementId,version:0,eligible:true,link:null});
 const dues=await choose(page,ctx,'dues',ctx.enrollmentId);
 await checkPanel(page,dialog(page,'Review comparison'));
 const state=await change(page,ctx,dues,0,true);
 assert.deepEqual(await fixture(page,ctx.dues+'?page=1'),assessment);
 const load=responseFor(page,payments+'/intents','GET');await page.reload();await read(load);
 const panel=await open(page,ctx,state);await show(panel,'Record matches');
 await fixture(page,ctx.dues+'/1',{action:'void',expectedTermVersion:1,expectedVersion:1,...money,reason:'Assessment correction'});
 const checking=responseFor(page,ctx.path+'/source','GET');await enter(panel,'Refresh comparison');
 const result=await read(checking);assert.deepEqual(result.link,{...state.link,current:false});await show(panel,'Record changed');
 await enter(panel,'Remove comparison');await show(dialog(page,'Remove comparison'),ctx.enrollmentId);
 await change(page,ctx,dues,1,false,true);
 const giftPath=fundraising+'/gifts/'+ctx.gift.giftId;
 const before=await fixture(page,giftPath);
 const gift=await choose(page,ctx,'gift',ctx.gift.giftId);await change(page,ctx,gift,2,true);
 assert.deepEqual(await fixture(page,giftPath),before);
 assert.deepEqual(await fixture(page,ctx.dues+'?page=1').then(data=>data.totals),[]);
 await checkPanel(page,panel,{alignStart:true});await noOverflow(page);
 await giftStatus(page,mobile,ctx);
 return {giftStatus:true,linked:true,reloaded:true,stale:true,unlinked:true,exactRetry:true,noPayment:true,keyboard:true,noOverflow:true,giftCompared:true};
}
export async function runPaymentSources(options){
 return runWorkspace(options,exercise,{includePayments:true,paymentsTestOnly:true,includeMembership:true,includeFundraising:true});
}
