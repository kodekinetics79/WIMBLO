import assert from 'node:assert/strict';
import {noOverflow,responseFor} from './core-journey.mjs';
import {button,checkPanel,runWorkspace} from './core-workspace-browser.mjs';
import {prepare,mutate,banner} from './payment-intents.mjs';
// The words the screen uses for each kind of practice step.
const words={
 capture:{event:'Practice payment'},
 refund:{button:'Record practice refund',step:'refund',event:'Practice refund'},
 dispute:{button:'Record practice dispute',step:'dispute',event:'Practice dispute'},
 release:{button:'Record dispute won',step:'dispute won',event:'Practice dispute won'},
 loss:{button:'Record dispute lost',step:'dispute lost',event:'Practice dispute lost'}
};

const intents='/api/payments/intents';
const region=(page,name)=>page.getByRole('region',{name,exact:true});
const enter=(scope,label)=>button(scope,label).and(scope.locator('button:enabled')).press('Enter');
const show=(scope,text)=>scope.getByText(text,{exact:true}).waitFor();
const decimal=minor=>Math.floor(minor/1000)+'.'+String(minor%1000).padStart(3,'0');
const amount=minor=>'KWD '+decimal(minor);
const path=data=>intents+'/'+data.intent.intentId;

async function read(pending){
 const response=await pending;
 assert.equal(response.status(),200,new URL(response.url()).pathname);
 return response.json();
}

async function verify(page,pending,prior,event,balances){
 const response=await pending;
 assert.equal(new URL(response.url()).searchParams.get('page'),'1');
 const data=await read(response);
 if(event){
  const {updatedAt}=data.intent;
  assert.ok(Date.parse(updatedAt)>=Date.parse(prior.intent.updatedAt));
  const {at,eventId}=data.events[0];
  assert.match(eventId,/^[0-9a-f-]{36}$/);
  assert.ok(Number.isFinite(Date.parse(at)));
  const newest={...event,eventId,at,currency:'KWD',currencyScale:3};
  assert.deepEqual(data,{...prior,balances,intent:{...prior.intent,version:prior.intent.version+1,updatedAt},
   events:[newest,...prior.events]});
 }else assert.deepEqual(data,prior);
 assert.equal(new Set(data.events.map(item=>item.eventId)).size,data.events.length);
 const {capturedMinor,refundedMinor,disputedMinor,lostMinor,availableMinor}=data.balances;
 assert.equal(capturedMinor,12346);
 assert.equal(capturedMinor,refundedMinor+disputedMinor+lostMinor+availableMinor);
 assert.ok(Object.values(data.balances).every(minor=>Number.isSafeInteger(minor)&&minor>=0));
 const rows=region(page,'Practice history').getByRole('listitem');
 await rows.first().locator('code').filter({hasText:data.events[0].eventId}).waitFor();
 assert.equal(await rows.count(),data.events.length);
 for(const [index,item] of data.events.entries()){
  const row=rows.nth(index);
  await row.locator('code').filter({hasText:item.eventId}).waitFor();
  await show(row,words[item.type].event);
  await show(row,amount(item.amountMinor));
 }
 const totals=region(page,'Practice totals');
 for(const [name,value] of [['Practice payment',capturedMinor],['Refunded',refundedMinor],['In dispute',disputedMinor],
  ['Lost',lostMinor],['Available',availableMinor]]){
  const line=totals.locator('dl > div').filter({has:page.getByText(name,{exact:true})});
  await show(line,amount(value));
 }
 await banner(page,'test');
 await noOverflow(page);
 return data;
}

async function overRefund(page,form,data){
 const limit=data.balances.availableMinor;
 assert.equal(limit,7342);
 const endpoint=path(data)+'/refund';
 const posted=[];
 const watch=request=>{if(new URL(request.url()).pathname===endpoint&&request.method()==='POST')posted.push(request.url());};
 page.on('request',watch);
 await form.getByLabel(/^Amount/).fill(decimal(limit+1));
 await enter(form,'Review refund');
 await form.getByRole('alert').filter({hasText:'Enter an amount no greater than '+amount(limit)}).waitFor();
 assert.equal(await button(form,'Confirm refund').count(),0);
 page.off('request',watch);
 assert.deepEqual(posted,[]);

 // Verify the committed ledger still enforces the same boundary when
 // called by an authenticated writer outside the form.
 const status=await page.evaluate(async({endpoint,expectedVersion,amountMinor})=>{
  const me=await (await fetch('/api/auth/me')).json();
  if(!me.csrfToken)throw new Error('Missing CSRF token');
  const headers={'Content-Type':'application/json','X-CSRF-Token':me.csrfToken};
  const body=JSON.stringify({requestId:crypto.randomUUID(),expectedVersion,amountMinor});
  return (await fetch(endpoint,{method:'POST',headers,body})).status;
 },{endpoint,expectedVersion:data.intent.version,amountMinor:limit+1});
 assert.equal(status,409);
}

export async function adjust(page,prior,type,amountMinor,balances,{retry=false,excess=false}={}){
 const endpoint=path(prior)+'/'+type;
 const {button:label,step}=words[type];
 const form=page.getByRole('dialog',{name:label,exact:true});
 await enter(region(page,'Planned payment details'),label);
 const fields={expectedVersion:prior.intent.version};
 if(type==='refund'||type==='dispute'){
  if(excess)await overRefund(page,form,prior);
  const input=form.getByLabel(/^Amount/);
  await input.fill(decimal(amountMinor));
  await input.press('Tab');
  await button(form,'Review '+step).and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Enter');
  fields.amountMinor=amountMinor;
 }
 const submit='Confirm '+step;
 await button(form,submit).waitFor();
 assert.ok((await form.innerText()).includes(amount(amountMinor)));
 let first;
 if(retry){
  await checkPanel(page,form);
  // Only the injected test adapter runs. Interrupt the first HTTP reply
  // after commit and require the exact saved receipt on retry.
  await page.route('**'+endpoint,async route=>{
   const response=await route.fetch();
   first={status:response.status(),body:route.request().postDataJSON(),result:await response.json()};
   await route.abort('failed');
  },{times:1});
  await enter(form,submit);
  await form.getByRole('alert').filter({hasText:'Save unconfirmed.'}).waitFor();
  assert.equal(first.status,200);
  assert.equal(first.result.replayed,false);
  await enter(form,'Keep for retry');
  await form.waitFor({state:'hidden'});
  await enter(page,'Resume save');
 }
 const posting=responseFor(page,endpoint,'POST'),loading=responseFor(page,path(prior),'GET');
 await enter(form,retry?'Retry save':submit);
 const response=await posting,result=await read(response);
 const body=response.request().postDataJSON();
 assert.deepEqual(body,{requestId:result.requestId,...fields});
 assert.deepEqual(result,{requestId:body.requestId,intentId:prior.intent.intentId,version:prior.intent.version+1,
  status:'simulated',replayed:retry});
 if(first){
  assert.deepEqual(body,first.body);
  assert.deepEqual(result,{...first.result,replayed:true});
 }
 await form.waitFor({state:'hidden'});
 return verify(page,loading,prior,{type,amountMinor},balances);
}

async function exercise(page,viewer,account,mobile){
 const initial=await prepare(page,mobile,'test');
 const captured=await mutate(page,initial);
 const refund=await adjust(page,captured,'refund',2001,
  {...captured.balances,refundedMinor:2001,availableMinor:10345},{retry:true});
 const disputed=await adjust(page,refund,'dispute',3003,
  {...refund.balances,disputedMinor:3003,availableMinor:7342});
 const partial=await adjust(page,disputed,'refund',342,
  {...disputed.balances,refundedMinor:2343,availableMinor:7000},{excess:true});
 const released=await adjust(page,partial,'release',3003,
  {...partial.balances,disputedMinor:0,availableMinor:10003});
 const second=await adjust(page,released,'dispute',1001,
  {...released.balances,disputedMinor:1001,availableMinor:9002});
 const lost=await adjust(page,second,'loss',1001,
  {...second.balances,disputedMinor:0,lostMinor:1001});
 assert.deepEqual(lost.events.map(event=>event.type),['loss','dispute','release','refund','dispute','refund','capture']);
 const listing=responseFor(page,intents,'GET');
 await page.reload();
 assert.deepEqual(await read(listing),{provider:'test',intents:[lost.intent],page:1,hasMore:false});
 const loading=responseFor(page,path(lost),'GET');
 await enter(page,'Open planned payment');
 await verify(page,loading,lost);
 return {refunded:true,exactRetry:true,disputed:true,overRefundDenied:true,released:true,lost:true,
  conserved:true,history:true,reloaded:true,noCharge:true,keyboard:true,noOverflow:true};
}

export async function runPaymentAdjustments(options){
 return runWorkspace(options,exercise,{includePayments:true,paymentsTestOnly:true});
}
