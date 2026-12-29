import assert from 'node:assert/strict';
import {noOverflow,responseFor} from './core-journey.mjs';
import {button,checkPanel,navigate,runWorkspace} from './core-workspace-browser.mjs';
import {prepare,mutate,banner} from './payment-intents.mjs';
import {adjust} from './payment-adjustments.mjs';

const base='/api/payments/settlements',intents='/api/payments/intents';
const region=(page,name)=>page.getByRole('region',{name,exact:true});
const enter=(scope,label)=>button(scope,label).and(scope.locator('button:enabled')).press('Enter');
const show=(scope,text)=>scope.getByText(text,{exact:true}).first().waitFor();
const dialog=(page,name)=>page.getByRole('dialog',{name,exact:true});
const amounts={currency:'KWD',currencyScale:3,grossMinor:12346,feeMinor:123,refundMinor:2001,lossMinor:0,netMinor:10222};

async function read(pending){
 const response=await pending;
 assert.equal(response.status(),200,new URL(response.url()).pathname);
 return response.json();
}
async function verify(page,detail,expected){
 const {settlement,events,page:number,hasMore}=detail;
 assert.deepEqual(settlement,{...expected,createdAt:settlement.createdAt,updatedAt:settlement.updatedAt});
 assert.ok(Number.isFinite(Date.parse(settlement.createdAt))&&Date.parse(settlement.updatedAt)>=Date.parse(settlement.createdAt));
 assert.equal(number,1);assert.equal(hasMore,false);
 assert.deepEqual(events.map(e=>e.action),['create','match','unmatch','match','post'].slice(0,expected.version).reverse());
 const history=region(page,'Payout history').getByRole('listitem');
 await history.first().getByText('Version '+expected.version,{exact:true}).waitFor();
 assert.equal(await history.count(),expected.version);
 const panel=region(page,'Payout details');
 await show(panel,expected.settlementId);
 const labels={unmatched:'Unmatched',matched:'Matched',posted:'This payout is final'};
 await show(panel,labels[expected.status]);
 for(const [name,value] of [['Gross','12.346'],['Fee','0.123'],['Refunds','2.001'],['Losses','0.000'],['Net','10.222']]){
  const row=panel.locator('dl > div').filter({has:page.getByText(name,{exact:true})});
  await show(row,'KWD '+value);
 }
 if(expected.postingId){
  await show(panel,expected.postingId);
  assert.equal(await panel.getByRole('button',{name:/^(?:Mark payout final|Remove match|Match a payment)$/}).count(),0);
 }
 await banner(page,'test');await noOverflow(page);
 return detail;
}

async function submit(page,form,label,prior,action,fields,status,source=null,interrupt=false,leave=null){
 const previous=prior?.settlement;
 const url=previous?base+'/'+previous.settlementId+'/'+action:base;
 const version=(previous?.version||0)+1;
 let original;
 if(interrupt){
  await checkPanel(page,form);
  await page.route('**'+url,async route=>{
   const response=await route.fetch();
   original={status:response.status(),body:route.request().postDataJSON(),result:await response.json()};
   await route.abort('failed');
  },{times:1});
  await enter(form,label);
  await form.getByRole('alert').filter({hasText:'Save unconfirmed.'}).waitFor();
  assert.equal(original.status,200);assert.equal(original.result.replayed,false);
  await enter(form,'Keep for retry');await form.waitFor({state:'hidden'});
  assert.equal(await button(page,'Planned payments').isDisabled(),true);
  if(leave){
   await navigate(page,leave.mobile,'People & organizations');
   await region(page,'Payments').waitFor({state:'hidden'});
   const authorized=responseFor(page,intents,'GET');
   await navigate(page,leave.mobile,'Payments');
   await read(authorized);await button(page,'Resume save').waitFor();
   assert.equal(await button(page,'New practice payout').count(),0);
  }
  await enter(page,'Resume save');await show(form,'KWD 10.222');
 }
 const response=responseFor(page,url,'POST');
 const opening=page.waitForResponse(res=>res.request().method()==='GET'&&new URL(res.url()).pathname.startsWith(base+'/'));
 await enter(form,interrupt?'Retry save':label);
 const reply=await response,result=await read(reply),body=reply.request().postDataJSON();
 const {settlementId,requestId,postingId}=result;
 assert.match(settlementId,/^[0-9a-f-]{36}$/);
 if(previous)assert.equal(settlementId,previous.settlementId);
 if(status==='posted')assert.match(postingId,/^[0-9a-f-]{36}$/);else assert.equal(postingId,null);
 assert.deepEqual(result,{settlementId,requestId,postingId,version,status,replayed:interrupt});
 assert.deepEqual(body,{requestId,...fields});
 if(interrupt){
  assert.deepEqual(original.body,body);assert.deepEqual(result,{...original.result,replayed:true});
 }
 await form.waitFor({state:'hidden'});
 const expected={...amounts,settlementId,postingId,version,status,intentId:source?.intentId||null,intentVersion:source?.version||null};
 return verify(page,await read(opening),expected);
}

async function match(page,prior,source){
 await enter(page,'Match a payment');
 const form=dialog(page,'Match a payment');
 const list=responseFor(page,intents,'GET');
 await form.getByRole('searchbox',{name:'Contact name'}).fill(source.partyName);
 await enter(form,'Find practice payments');
 const reply=await list;
 assert.equal(new URL(reply.url()).searchParams.get('q'),source.partyName);
 assert.deepEqual((await read(reply)).intents,[source]);
 await enter(form.getByRole('listitem').filter({hasText:source.intentId}),'Review payment');
 await show(form,source.partyName);await show(form,source.intentId);
 return submit(page,form,'Confirm match',prior,'match',{expectedVersion:prior.settlement.version,
  intentId:source.intentId,intentVersion:source.version},'matched',source);
}
async function inspectLock(page,detail,source){
 const {settlementId,status,version}=detail.settlement;
 const loading=responseFor(page,intents+'/'+source.intentId,'GET');
 await enter(page,'Review planned payment');
 assert.deepEqual((await read(loading)).settlement,{settlementId,status,version});
 const panel=region(page,'Planned payment details');
 await show(panel,settlementId);
 // A matched capture cannot change; once posted it can still be refunded or disputed.
 assert.equal(await panel.getByRole('button',{name:/^Record practice/}).count(),status==='posted'?2:0);
 const checking=responseFor(page,base+'/'+settlementId,'GET');
 await enter(panel,'Review payout');
 assert.deepEqual(await read(checking),detail);
 await verify(page,detail,detail.settlement);
}

async function exercise(page,viewer,account,mobile){
 const captured=await mutate(page,await prepare(page,mobile,'test'));
 const {intent}=await adjust(page,captured,'refund',2001,
  {...captured.balances,refundedMinor:2001,availableMinor:10345});
 const first=responseFor(page,base,'GET');
 await enter(page,'Payouts');
 assert.deepEqual(await read(first),{settlements:[],page:1,hasMore:false});
 await enter(page,'New practice payout');
 const form=dialog(page,'New practice payout');
 await form.getByLabel(/^Currency/).selectOption('KWD');
 for(const [name,value] of [['Gross','12.346'],['Fee','0.123'],['Refunds','2.001'],['Losses','0'],['Net','10.223']]){
  await form.getByLabel(name,{exact:true}).fill(value);
 }
 await enter(form,'Review payout');
 await form.getByRole('alert').filter({hasText:'Net must equal gross'}).waitFor();
 assert.equal(await button(form,'Confirm payout').count(),0);
 const net=form.getByLabel('Net',{exact:true});await net.fill('10.222');await net.press('Tab');
 await button(form,'Review payout').and(page.locator(':focus')).waitFor();await page.keyboard.press('Enter');
 await show(form,'KWD 10.222');
 const intake=await submit(page,form,'Confirm payout',null,'create',amounts,'unmatched',null,true,{mobile});
 const linked=await match(page,intake,intent);
 await inspectLock(page,linked,intent);
 await enter(page,'Remove match');
 const free=await submit(page,dialog(page,'Remove match'),'Confirm removal',linked,'unmatch',{expectedVersion:2},'unmatched');
 const linkedAgain=await match(page,free,intent);
 await enter(page,'Mark payout final');
 const posted=await submit(page,dialog(page,'Mark payout final'),'Confirm as final',linkedAgain,'post',
  {expectedVersion:4,intentVersion:intent.version},'posted',intent,true);
 const listing=responseFor(page,intents,'GET');await page.reload();await read(listing);
 const settlements=responseFor(page,base,'GET');await enter(page,'Payouts');
 assert.deepEqual(await read(settlements),{settlements:[posted.settlement],page:1,hasMore:false});
 const opening=responseFor(page,base+'/'+posted.settlement.settlementId,'GET');
 await enter(page,'Open payout');assert.deepEqual(await read(opening),posted);
 await verify(page,posted,posted.settlement);await inspectLock(page,posted,intent);
 return {unmatched:true,netVerified:true,matched:true,unmatchedAgain:true,rematched:true,posted:true,
  exactRetry:true,postingIdRetained:true,adjustmentsLocked:true,reloaded:true,noCharge:true,keyboard:true,noOverflow:true};
}
export async function runPaymentSettlements(options){
 return runWorkspace(options,exercise,{includePayments:true,paymentsTestOnly:true});
}
