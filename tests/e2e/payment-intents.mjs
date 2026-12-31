import assert from 'node:assert/strict';
import {noOverflow,responseFor} from './core-journey.mjs';
import {button,checkPanel,createParty,navigate,runWorkspace} from './core-workspace-browser.mjs';

const intents='/api/payments/intents';
const region=(page,name)=>page.getByRole('region',{name,exact:true});
const dialog=(page,name)=>page.getByRole('dialog',{name,exact:true});
const enter=(scope,label)=>button(scope,label).and(scope.locator('button:enabled')).press('Enter');
const show=(scope,text)=>scope.getByText(text,{exact:true}).waitFor();
const endpoint=id=>intents+'/'+id;
const kwd={amountMinor:12346,currency:'KWD',currencyScale:3};
const jpy={amountMinor:901,currency:'JPY',currencyScale:0};
const balances={capturedMinor:0,refundedMinor:0,disputedMinor:0,lostMinor:0,availableMinor:0};

async function read(pending){
 const response=await pending;
 assert.equal(response.status(),200,new URL(response.url()).pathname);
 return response.json();
}

async function banner(page,provider){
 const panel=region(page,'Payments');
 await show(panel,'No money collected.');
 await show(panel,provider==='test'?'Practice only':'Not available yet: no payment provider is connected.');
 assert.equal(await panel.getByRole('button',{name:/^(?:pay|charge|collect|capture)\b/i}).count(),0);
 assert.equal(await panel.locator('iframe, input[autocomplete^="cc-"]').count(),0);
 await noOverflow(page);
}

async function details(page,expected){
 const {intent,provider,events}=expected;
 const panel=region(page,'Planned payment details');
 await show(panel,{prepared:'Planned',cancelled:'Cancelled',simulated:'Practice payment recorded'}[intent.status]);
 const amount=intent.currency==='KWD'?'KWD 12.346':'JPY 901';
 await panel.getByText(amount,{exact:true}).first().waitFor();
 await banner(page,provider);
 if(intent.status==='prepared'&&intent.partyVersionCurrent&&provider==='test')await button(panel,'Record practice payment').waitFor();
 else assert.equal(await button(panel,'Record practice payment').count(),0);
 if(intent.status!=='prepared')assert.equal(await button(panel,'Cancel planned payment').count(),0);
 if(events.length){
  const rows=region(page,'Practice history').getByRole('listitem');
  await rows.locator('code').filter({hasText:events[0].eventId}).waitFor();
  assert.equal(await rows.count(),1);
  await show(rows,'Practice payment');
  await show(rows,amount);
 }else assert.equal(await region(page,'Practice history').getByRole('listitem').count(),0);
 await noOverflow(page);
}

async function prepare(page,mobile,provider){
 const simulated=provider==='test';
 const type=simulated?'person':'organization';
 const name=simulated?'Riley Morgan':'Community Garden';
 await navigate(page,mobile,'People & organizations');
 const party=await createParty(page,type,name);
 const listing=responseFor(page,intents,'GET');
 await navigate(page,mobile,'Payments');
 assert.deepEqual(await read(listing),{provider,intents:[],page:1,hasMore:false});
 return prepareContact(page,provider,party);
}

async function prepareContact(page,provider,party){
 const name=party.displayName;
 const simulated=provider==='test';
 const money=simulated?kwd:jpy;
 await banner(page,provider);
 await enter(page,'New planned payment');
 const form=dialog(page,'New planned payment');
 const search=form.getByRole('searchbox',{name:/^Find a contact/});
 await search.fill(name);
 const match=form.getByRole('button',{name:new RegExp(party.partyId)}).filter({hasText:name});
 await match.waitFor();
 await search.press('Tab');
 await match.and(page.locator(':focus')).waitFor();
 await page.keyboard.press('Enter');
 const currency=form.getByRole('combobox',{name:/^Currency/});
 await currency.selectOption(money.currency);
 await currency.press('Tab');
 const amount=form.getByLabel(/^Amount/);
 await amount.and(page.locator(':focus')).waitFor();
 await amount.fill(simulated?'12.346':'901');
 await checkPanel(page,form);
 await enter(form,'Review planned payment');
 await button(form,'Confirm planned payment').waitFor();
 const review=await form.innerText();
 assert.ok(review.includes(name));
 assert.ok(review.includes(simulated?'KWD 12.346':'JPY 901'));
 const posting=responseFor(page,intents,'POST');
 const opening=page.waitForResponse(response=>response.request().method()==='GET'&&new URL(response.url()).pathname.startsWith(intents+'/'));
 await enter(form,'Confirm planned payment');
 const response=await posting,result=await read(response);
 const {requestId,intentId}=result;
 assert.deepEqual(response.request().postDataJSON(),{requestId,partyId:party.partyId,partyVersion:party.version,...money});
 assert.deepEqual(result,{requestId,intentId,version:1,status:'prepared',replayed:false});
 await form.waitFor({state:'hidden'});
 const detail=await opening,data=await read(detail);
 assert.equal(new URL(detail.url()).pathname,endpoint(intentId));
 const {createdAt,updatedAt}=data.intent;
 assert.ok(Number.isFinite(Date.parse(createdAt)));
 assert.equal(createdAt,updatedAt);
 assert.deepEqual(data,{settlement:null,provider,intent:{intentId,partyId:party.partyId,partyName:name,partyActive:true,partyVersionCurrent:true,version:1,
  ...money,status:'prepared',createdAt,updatedAt},events:[],balances,page:1,hasMore:false});
 await details(page,data);
 return data;
}

async function mutate(page,initial,simulate=initial.provider==='test'){
 const {intent,provider}=initial;
 const {intentId}=intent;
 const label=simulate?'Record practice payment':'Cancel planned payment';
 const path=endpoint(intentId),url=path+(simulate?'/simulate':'/cancel');
 await enter(region(page,'Planned payment details'),label);
 const form=dialog(page,label);
 let first;
 if(simulate){
  // Only the explicitly injected local test adapter runs. Lose the first
  // reply after commit and require the original request to be replayed.
  await page.route('**'+url,async route=>{
   const response=await route.fetch();
   first={body:route.request().postDataJSON(),status:response.status(),result:await response.json()};
   await route.abort('failed');
  },{times:1});
  await enter(form,'Confirm practice payment');
  await form.getByRole('alert').filter({hasText:'Save unconfirmed.'}).waitFor();
  assert.equal(first.status,200);
  assert.equal(first.result.replayed,false);
  await enter(form,'Keep for retry');
  await form.waitFor({state:'hidden'});
  await enter(page,'Resume save');
 }
 const posting=responseFor(page,url,'POST'),opening=responseFor(page,path,'GET');
 await enter(form,simulate?'Retry save':'Confirm cancellation');
 const response=await posting,result=await read(response);
 const body=response.request().postDataJSON();
 const status=simulate?'simulated':'cancelled';
 assert.deepEqual(body,{requestId:result.requestId,expectedVersion:1});
 assert.deepEqual(result,{requestId:body.requestId,intentId,version:2,status,replayed:simulate});
 if(simulate){
  assert.deepEqual(body,first.body);
  assert.deepEqual(result,{...first.result,replayed:true});
 }
 await form.waitFor({state:'hidden'});
 const data=await read(opening);
 const {updatedAt}=data.intent;
 assert.ok(Date.parse(updatedAt)>=Date.parse(intent.createdAt));
 const events=[];
 if(simulate){
  const {eventId,at}=data.events[0];
  assert.match(eventId,/^[0-9a-f-]{36}$/);
  assert.ok(Number.isFinite(Date.parse(at)));
  events.push({eventId,type:'capture',...kwd,at});
 }
 const expected=simulate?{...balances,capturedMinor:intent.amountMinor,availableMinor:intent.amountMinor}:balances;
 assert.deepEqual(data,{settlement:null,provider,intent:{...intent,version:2,status,updatedAt},events,balances:expected,page:1,hasMore:false});
 await details(page,data);
 return data;
}

async function access(page,intentId,role,expected){
 const results=await page.evaluate(async({intents,path})=>{
  const me=await (await fetch('/api/auth/me')).json();
  const headers={'Content-Type':'application/json','X-CSRF-Token':me.csrfToken};
  const body=JSON.stringify({requestId:crypto.randomUUID(),expectedVersion:1});
  const list=await fetch(intents+'?q=&page=1'),detail=await fetch(path+'?page=1');
  const simulation=await fetch(path+'/simulate',{method:'POST',headers,body});
  return [me.membership.role,Boolean(me.csrfToken),list.status,detail.status,simulation.status];
 },{intents,path:endpoint(intentId)});
 assert.deepEqual(results,[role,true,...expected]);
}

async function denied(page,mobile,role,intentId){
 if(mobile)await enter(page,'Menu, open navigation');
 const nav=page.getByRole('navigation',{name:'Workspace sections'});
 await button(nav,'People & organizations').waitFor();
 assert.equal(await nav.getByRole('button',{name:/^Payments/}).count(),0);
 await access(page,intentId,role,[403,403,403]);
 await noOverflow(page);
}

async function persisted(page,expected){
 const {intent,provider}=expected;
 const loading=responseFor(page,intents,'GET');
 await page.reload();
 const expectedList={provider,intents:[intent],page:1,hasMore:false};
 assert.deepEqual(await read(loading),expectedList);
 const search=page.getByRole('searchbox',{name:'Contact name'});
 const query=intent.partyName.split(' ')[0];
 await search.fill(query);
 const searching=responseFor(page,intents,'GET');
 await enter(page,'Search');
 const response=await searching;
 assert.equal(new URL(response.url()).searchParams.get('q'),query);
 assert.deepEqual(await read(response),expectedList);
 const row=page.getByRole('list',{name:'Planned payments'}).getByRole('listitem').filter({hasText:intent.partyName});
 const opening=responseFor(page,endpoint(intent.intentId),'GET');
 await enter(row,'Open planned payment');
 assert.deepEqual(await read(opening),expected);
 await details(page,expected);
}

async function disabled(page,viewer,account,mobile){
 await navigate(page,mobile,'People & organizations');
 const party=await createParty(page,'organization','Community Garden');
 const listing=responseFor(page,intents,'GET');
 await navigate(page,mobile,'Payments');
 assert.deepEqual(await read(listing),{provider:'disabled',intents:[],page:1,hasMore:false});
 await banner(page,'disabled');
 const panel=region(page,'Payments');
 assert.equal(await button(panel,'New planned payment').count(),0);
 for(const label of ['Planned payments','Payouts'])assert.equal(await button(panel,label).count(),0);
 const attempt=await page.evaluate(async({path,body})=>{
  const me=await (await fetch('/api/auth/me')).json();
  const headers={'Content-Type':'application/json','X-CSRF-Token':me.csrfToken};
  const response=await fetch(path,{method:'POST',headers,body:JSON.stringify({requestId:crypto.randomUUID(),...body})});
  return [response.status,(await response.json()).error];
 },{path:intents,body:{partyId:party.partyId,partyVersion:party.version,...jpy}});
 assert.equal(attempt[0],409);
 assert.match(JSON.stringify(attempt[1]),/Not available yet: no payment provider is connected\./);
 return {disabled:true,refused:true};
}


async function staleContact(page,staff,mobile,previous){
 const {intent}=previous;
 const crm='/api/crm/parties/'+intent.partyId;
 const {party}=await page.evaluate(async path=>(await fetch(path)).json(),crm);
 await enter(page,'Back to planned payments');
 const next=await prepareContact(page,'test',party);
 assert.notEqual(next.intent.intentId,intent.intentId);

 // A separate Core writer changes the active contact while the payment
 // owner still has the prepared intent open.
 await staff.reload();
 await navigate(staff,mobile,'People & organizations');
 await staff.locator('.party-list').getByRole('button').filter({hasText:party.displayName}).press('Enter');
 await staff.locator('[data-action="edit"]').click();
 const editor=staff.getByRole('form',{name:'Edit relationship',exact:true});
 const revisedName='Riley Morgan revised';
 await editor.getByLabel('Display name',{exact:true}).fill(revisedName);
 const editing=responseFor(staff,crm,'PATCH');
 await enter(editor,'Save relationship');
 const {party:revised}=await read(editing);
 assert.equal(revised.version,party.version+1);
 assert.equal(revised.status,'active');

 const refreshing=responseFor(page,endpoint(next.intent.intentId),'GET');
 await enter(page,'Refresh planned payment');
 const stale=await read(refreshing);
 assert.deepEqual(stale,{...next,intent:{...next.intent,partyName:revisedName,partyVersionCurrent:false}});
 const panel=region(page,'Planned payment details');
 await panel.getByText(/cancel.+create a new one/i).waitFor();
 await details(page,stale);
 await access(page,stale.intent.intentId,'owner',[200,200,409]);
 const cancelled=await mutate(page,stale,false);
 assert.equal(cancelled.intent.status,'cancelled');
 await enter(page,'Back to planned payments');
 const replacement=await prepareContact(page,'test',revised);
 assert.notEqual(replacement.intent.intentId,stale.intent.intentId);
 return replacement;
}

// The provider is removed after an intent was prepared: it can still be read and cancelled, never simulated.
async function cancelWithoutProvider(page,prepared,restartWeb){
 await restartWeb({disablePayments:true});
 const {intentId}=prepared.intent;
 const refreshing=responseFor(page,endpoint(intentId),'GET');
 await enter(page,'Refresh planned payment');
 const orphan=await read(refreshing);
 assert.deepEqual(orphan,{...prepared,provider:'disabled'});
 await details(page,orphan);
 await access(page,intentId,'owner',[200,200,409]);
 const cancelled=await mutate(page,orphan,false);
 assert.equal(cancelled.intent.status,'cancelled');
}

async function testOnly(page,viewer,account,mobile,recipient,inbox,worker,helper,staff,{restartWeb}){
 const initial=await prepare(page,mobile,'test');
 const {intentId}=initial.intent;
 await denied(viewer,mobile,'viewer',intentId);
 await denied(staff,mobile,'staff',intentId);
 const captured=await mutate(page,initial);
 await persisted(page,captured);
 const prepared=await staleContact(page,staff,mobile,captured);
 await cancelWithoutProvider(page,prepared,restartWeb);
 return {cancelled:true,staleParty:true,prepared:true,reviewed:true,simulated:true,exactRetry:true,singleEvent:true,reloaded:true,
  noCharge:true,staffDenied:true,viewerDenied:true,keyboard:true,noOverflow:true};
}

export async function runPaymentIntents(options){
 const journeys=[];
 let schemaVersion;
 for(const viewport of ['desktop','mobile']){
  // A fresh default harness must remain disabled independently of test injection.
  const config={includePayments:true,includeStaff:true,includeStaffPage:true,viewports:[viewport]};
  const off=await runWorkspace(options,disabled,config);
  assert.equal(off.cleanup,true);
  const local=await runWorkspace(options,testOnly,{...config,paymentsTestOnly:true});
  assert.equal(local.cleanup,true);
  assert.equal(off.schemaVersion,local.schemaVersion);
  assert.equal(off.journeys[0].viewport,viewport);
  assert.equal(local.journeys[0].viewport,viewport);
  journeys.push({...off.journeys[0],...local.journeys[0]});
  schemaVersion=local.schemaVersion;
 }
 return {journeys,cleanup:true,schemaVersion};
}

export {prepare,mutate,banner};
