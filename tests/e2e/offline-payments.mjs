// Dues paid by hand: assess, part pay by cheque, meet the duplicate warning, pay the rest, correct, return and void.
// Every control is used by keyboard, on a desktop window and at 320 px.
import assert from 'node:assert/strict';
import {noOverflow,responseFor} from './core-journey.mjs';
import {button,checkPanel,createParty,navigate,runWorkspace} from './core-workspace-browser.mjs';

const payments='/api/payments/offline',membership='/api/membership';
const long='WIRE'+'9'.repeat(76);
const region=(page,name)=>page.getByRole('region',{name,exact:true});
const dialog=(page,name)=>page.getByRole('dialog',{name,exact:true});
const enter=(scope,label)=>button(scope,label).and(scope.locator('button:enabled')).press('Enter');
const show=(scope,text)=>scope.getByText(text,{exact:true}).first().waitFor();
const panel=page=>region(page,'Payments for this term');
const list=page=>panel(page).getByRole('list',{name:'Payments'}).getByRole('listitem');
const term=page=>region(page,'Membership dues').getByRole('list',{name:'Dues by term'}).getByRole('listitem').first();
const focused=(page,locator)=>locator.and(page.locator(':focus')).waitFor();
const notice=(page,text)=>focused(page,panel(page).getByRole('status').filter({hasText:text}));

async function post(page,path,data){
 const result=await page.evaluate(async({path,data})=>{
  const me=await (await fetch('/api/auth/me')).json();
  if(!me.csrfToken)throw new Error('Missing CSRF token');
  const response=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':me.csrfToken},
   body:JSON.stringify({requestId:crypto.randomUUID(),...data})});
  return {status:response.status,data:response.ok?await response.json():null};
 },{path,data});
 assert.equal(result.status,200,path);
 return result.data;
}
async function assessed(page,mobile){
 await navigate(page,mobile,'People & organizations');
 const person=await createParty(page,'person','Riley Morgan');
 const {planId}=await post(page,membership+'/plans',{expectedVersion:0,name:'Workshop supporters',description:'Local workshop plan',active:true,graceDays:0});
 const {enrollmentId}=await post(page,membership+'/enrollments',{planId,planVersion:1,partyId:person.partyId,
  partyVersion:person.version,startsOn:'2025-01-01',endsOn:'2035-12-31',reason:'Local enrollment'});
 await post(page,membership+'/enrollments/'+enrollmentId+'/dues/1',{action:'assess',expectedTermVersion:1,expectedVersion:0,
  currency:'USD',currencyScale:2,amountMinor:10000,reason:'Annual dues'});
 return enrollmentId;
}
async function openDues(page,mobile){
 await navigate(page,mobile,'Membership');
 await enter(page,'Open enrollment');
}
async function fill(page,form,{amount,method,reference,reason}){
 if(amount!==undefined)await form.getByLabel(/^Amount/).fill(amount);
 if(method){
  const picker=form.getByRole('combobox',{name:'Method',exact:true});
  await picker.selectOption(method);
  await picker.press('Tab');
 }
 if(reference!==undefined)await form.getByLabel(method==='cheque'?/^Cheque number/:/^Transfer reference/).fill(reference);
 if(reason!==undefined)await form.getByLabel(/^Reason/).fill(reason);
}
async function saved(page,path,form,label){
 const posting=responseFor(page,path,'POST');
 await enter(form,label);
 const response=await posting;
 assert.equal(response.status(),200,path);
 await form.waitFor({state:'hidden'});
 return {result:await response.json(),body:response.request().postDataJSON()};
}

async function exercise(page,viewer,account,mobile){
 await assessed(page,mobile);
 await openDues(page,mobile);
 await show(term(page),'Not paid');
 await enter(term(page),'Payments');
 await show(panel(page),'Paid USD 0.00 of USD 100.00');

 // Closing without saving returns to the button that opened the form.
 await enter(panel(page),'Record payment');
 let form=dialog(page,'Record payment');
 await focused(page,form.getByLabel(/^Amount/));
 assert.equal(await form.getByLabel(/^Amount/).inputValue(),'100.00');
 await enter(form,'Go back');
 await focused(page,button(panel(page),'Record payment'));

 await enter(panel(page),'Record payment');
 await enter(form,'Record payment');
 await focused(page,form.getByRole('alert'));
 await fill(page,form,{amount:'40.00',method:'cheque',reference:'1042'});
 await checkPanel(page,form);
 const first=await saved(page,payments,form,'Record payment');
 assert.equal(first.body.amountMinor,4000);assert.equal(first.body.confirmDuplicate,false);
 await notice(page,'Payment recorded.');
 await show(panel(page),'Paid USD 40.00 of USD 100.00');

 await enter(panel(page),'Record payment');
 assert.equal(await form.getByLabel(/^Amount/).inputValue(),'60.00');
 await fill(page,form,{method:'cheque',reference:'1042'});
 const warned=responseFor(page,payments,'POST');
 await enter(form,'Record payment');
 assert.equal((await warned).status(),409);
 const warning=form.getByRole('alert').filter({hasText:'already recorded'});
 await focused(page,warning);
 assert.equal(await form.getByLabel(/^Cheque number/).inputValue(),'1042');
 // Focus moved to the warning and scrolled the dialog, so only the warning is wholly in view for the contrast check.
 await checkPanel(page,warning);
 const second=await saved(page,payments,form,'Record anyway');
 assert.equal(second.body.confirmDuplicate,true);
 await notice(page,'Payment recorded.');
 await show(panel(page),'Paid USD 100.00 of USD 100.00');
 assert.equal(await button(panel(page),'Record payment').count(),0);

 const newest=list(page).filter({hasText:'USD 60.00'});
 await enter(newest,'Correct');
 form=dialog(page,'Correct payment');
 await fill(page,form,{amount:'50.00',method:'transfer',reference:long,reason:'Wrong amount and method entered'});
 await saved(page,payments+'/'+second.result.paymentId+'/correct',form,'Save correction');
 await notice(page,'Payment corrected.');
 await show(panel(page),'Paid USD 90.00 of USD 100.00');
 await noOverflow(page);

 // The reply is lost after the server saved it: the same request is resumed, not sent again as a new one.
 const older=list(page).filter({hasText:'USD 40.00'}),returning=payments+'/'+first.result.paymentId+'/return';
 await enter(older,'Record money returned');
 form=dialog(page,'Record money returned');
 await fill(page,form,{amount:'15.00',reason:'Cheque partly refunded'});
 let original;
 await page.route('**'+returning,async route=>{
  const response=await route.fetch();
  original={body:route.request().postDataJSON(),status:response.status()};
  await route.abort('failed');
 },{times:1});
 await enter(form,'Record return');
 await form.getByRole('alert').filter({hasText:'Save unconfirmed.'}).waitFor();
 assert.equal(original.status,200);
 await enter(form,'Keep for retry');
 await form.waitFor({state:'hidden'});
 assert.equal(await button(panel(page),'Back to dues').count(),0);
 await enter(panel(page),'Resume save');
 const retried=await saved(page,returning,form,'Retry save');
 assert.deepEqual(retried.body,original.body);assert.equal(retried.result.replayed,true);
 await notice(page,'Money returned was recorded.');
 await show(panel(page),'Paid USD 75.00 of USD 100.00');
 assert.equal(await button(older,'Correct').count(),0);

 const moved=list(page).filter({hasText:long});
 await enter(moved,'Void');
 form=dialog(page,'Void payment');
 await focused(page,form.getByLabel(/^Reason/));
 await fill(page,form,{reason:'Entered twice by mistake'});
 await saved(page,payments+'/'+second.result.paymentId+'/void',form,'Confirm void');
 await notice(page,'Payment voided.');
 await show(panel(page),'Paid USD 25.00 of USD 100.00');
 await show(moved,'Void');
 assert.equal(await moved.getByRole('button').count(),1);
 await checkPanel(page,panel(page),{alignStart:true});

 await enter(moved,'History');
 for(const word of ['Voided','Corrected','Recorded','Entered twice by mistake'])await show(panel(page),word);
 await checkPanel(page,panel(page),{alignStart:true});
 await enter(panel(page),'Back to payments');
 await enter(panel(page),'Back to dues');
 await show(term(page),'Part paid');

 await page.reload();
 await openDues(page,mobile);
 await show(term(page),'Part paid');
 await checkPanel(page,region(page,'Membership dues'),{alignStart:true});
 await enter(term(page),'Void dues');
 await show(dialog(page,'Void dues'),'Payments already recorded stay on this term.');
 await enter(dialog(page,'Void dues'),'Go back');

 await navigate(page,mobile,'Payments');
 await show(page,'Cash, cheques and bank transfers for membership dues are recorded on the membership.');
 await noOverflow(page);
 return {recorded:true,warned:true,paid:true,corrected:true,returned:true,exactRetry:true,voided:true,history:true,
  reloaded:true,duesWarning:true,accessibility:true,keyboard:true,noOverflow:true};
}

export async function runOfflinePayments(options){
 return runWorkspace(options,exercise,{includePayments:true,includeMembership:true});
}
