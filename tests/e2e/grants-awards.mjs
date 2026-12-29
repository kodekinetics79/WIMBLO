import assert from 'node:assert/strict';
import {openPeople,noOverflow,responseFor} from './core-journey.mjs';
import {button,checkDialog,checkPanel,createParty,navigate,runWorkspace} from './core-workspace-browser.mjs';
import {configureDocumentStorage} from './document-storage-harness.mjs';

const root='/api/grants',name='Education award',received=120025;
const dialog=(page,name)=>page.getByRole('dialog',{name,exact:true});
const totals=page=>page.getByRole('region',{name:'Gifts and reconciliation',exact:true});

async function post(page,form,label,path,status=200){
 const pending=responseFor(page,path,'POST');
 await button(form,label).press('Enter');
 const response=await pending;
 assert.equal(response.status(),status,path);
 await form.waitFor({state:'hidden'});
 return response.json();
}

async function createGrant(page,mobile){
 await openPeople(page,mobile);
 const funder=await createParty(page,'organization','Harbor Arts');
 await navigate(page,mobile,'Grants');
 await button(page,'New grant').press('Enter');
 const form=page.getByRole('dialog',{name:'New grant',exact:true});
 await form.getByRole('searchbox',{name:/Funder/}).fill('Harbor');
 await form.getByRole('list',{name:'Matching organizations'}).getByRole('button',{name:/Harbor Arts/}).press('Enter');
 await form.getByLabel(/Grant name/).fill(name);
 await form.getByLabel(/^Currency/).fill('USD');
 await form.getByLabel(/^Requested amount/).fill('5000.00');
 await form.getByLabel(/^Application deadline/).fill('2025-03-31');
 const {grant}=await post(page,form,'Create grant',root,201);
 assert.equal(grant.funderPartyId,funder.partyId);
 assert.equal(grant.requestedCents,500000);
 await page.getByRole('heading',{name,exact:true}).waitFor();
 return grant;
}

// Use the signed-in browser's own session, CSRF token and real module routes.
async function api(page,path,method='GET',body,status=200){
 const result=await page.evaluate(async({path,method,body})=>{
  const me=await (await fetch('/api/auth/me')).json();
  if(!me.csrfToken)throw new Error('Missing CSRF token');
  const headers={'Content-Type':'application/json','X-CSRF-Token':me.csrfToken};
  if(path==='/api/fundraising/gifts'&&method==='POST')headers['Idempotency-Key']=crypto.randomUUID();
  const response=await fetch(path,{method,body:JSON.stringify(body),headers});
  return {status:response.status,body:await response.json()};
 },{path,method,body});
 assert.equal(result.status,status,method+' '+path);
 return result.body;
}

async function recordGift(page,partyId){
 const fund='/api/fundraising';
 await api(page,fund+'/settings','PUT',{baseCurrency:'USD',fiscalYearStartMonth:1,acknowledgementTaskEnabled:false,expectedVersion:0});
 const {designation}=await api(page,fund+'/designations','POST',{name:'Local education fund',status:'active'},201);
 const {gift}=await api(page,fund+'/gifts','POST',{
  partyId,amountCents:received,currency:'USD',giftType:'grant',paymentMethod:'check',giftDate:'2025-04-08',externalRef:'AWARD-108',
  allocations:[{designationId:designation.designationId,amountCents:received}]
 },201);
 assert.equal(gift.status,'posted');
 assert.equal(gift.partyId,partyId);
 assert.equal(gift.giftType,'grant');
 // Put an entire page of newer, ineligible gifts ahead of the matching award.
 const source=['external_ref,party_id,gift_date,amount_cents,currency,payment_method,designation_id,pledge_id,receipt_status',
  ...Array.from({length:100},(_,index)=>['LOCAL-'+index,partyId,'2025-05-01',100,'USD','check',designation.designationId,'','none'].join(','))].join('\n');
 const input={source,expectedCount:100,expectedCents:10000};
 const {reviewToken}=await api(page,fund+'/gift-imports/preview','POST',input);
 const batch=await api(page,fund+'/gift-imports/commit','POST',{...input,reviewToken},201);
 assert.equal(batch.giftIds.length,100);
 return gift;
}

async function transition(page,path,stage){
 await button(page,'Change stage').press('Enter');
 const form=dialog(page,'Change stage');
 await form.getByLabel(/^New stage/).selectOption(stage);
 if(stage==='submitted')await form.getByLabel(/^Submitted on/).fill('2025-03-21');
 if(stage==='awarded'){
  await form.getByLabel(/^Decision date/).fill('2025-04-02');
  await form.getByLabel(/^Award amount/).fill('3000.00');
  await noOverflow(page);
 }
 const {grant}=await post(page,form,'Change stage',path+'/stage');
 assert.equal(grant.stage,stage);
 await page.getByRole('status').filter({hasText:new RegExp('Stage changed to '+stage,'i')}).waitFor();
 // Let the updated detail load before selecting the next stage.
 await page.locator('.fr-status.is-'+stage).waitFor();
 return grant;
}

async function reconcile(page,pending,awardedCents,linkedCents){
 const response=await pending;
 assert.equal(response.status(),200);
 const result=await response.json();
 assert.equal(result.available,true);
 assert.equal(result.currency,'USD');
 assert.equal(result.awardedCents,awardedCents);
 assert.equal(result.linkedCents,linkedCents);
 assert.equal(result.receivedCents,linkedCents);
 assert.equal(result.balanceCents,awardedCents-linkedCents);
 assert.deepEqual(result.drift,[]);
 const usd=new Intl.NumberFormat('en-US',{style:'currency',currency:'USD'});
 for(const [label,cents] of [['Awarded',awardedCents],['Linked to gifts',linkedCents],['Received',linkedCents],['Balance remaining',awardedCents-linkedCents]]){
  const fact=totals(page).locator('dl > div').filter({has:page.getByText(label,{exact:true})});
  await fact.getByText(usd.format(cents/100),{exact:true}).waitFor();
 }
 await noOverflow(page);
 return result;
}

// axe does not know a modal is drawn above the page, and reports the rows behind it as covering its text. Hide the inert page.
async function inFront(page,form){
 const behind=visibility=>form.evaluate((node,value)=>{for(const other of node.parentElement.children)if(other!==node)other.style.visibility=value;},visibility);
 await behind('hidden');
 await checkDialog(page,form);
 await behind('');
}

// Staff report a result on an uploaded, scanned file. It counts only once the owner, who did not submit it, accepts it.
async function reportResult(page,staff,path,outcome,outcomes,mobile){
 await navigate(staff,mobile,'Grants');
 const staffOutcomes=staff.getByRole('region',{name:'Outcomes',exact:true}),refresh=responseFor(staff,path,'GET');
 await button(staff,'View grant '+name).press('Enter');
 assert.equal((await refresh).status(),200);
 await button(staffOutcomes,'Submit result for Students taught').press('Enter');
 let form=dialog(staff,'Submit result for Students taught');
 await form.getByText(/passed the file scan/).first().waitFor();
 assert.equal(await button(form,'Submit for review').isDisabled(),true);
 await button(form,'Upload evidence').press('Enter');
 const uploading=dialog(staff,'Upload evidence');
 await uploading.getByLabel(/^Document title/).fill('Attendance sheets');
 await uploading.getByLabel(/^Category/).selectOption('report');
 await uploading.getByLabel(/^Document status/).selectOption('final');
 await uploading.getByLabel(/^Evidence date/).fill('2025-05-01');
 await uploading.getByLabel(/^Evidence file/).setInputFiles({name:'attendance.txt',mimeType:'text/plain',buffer:Buffer.from('Forty-five students attended.\n')});
 await post(staff,uploading,'Upload file',path+'/evidence',201);
 await staff.getByRole('button',{name:'Download evidence Attendance sheets',exact:true}).waitFor();
 await button(staffOutcomes,'Submit result for Students taught').press('Enter');
 form=dialog(staff,'Submit result for Students taught');
 await form.getByLabel(/^Period start/).fill('2025-04-01');
 await form.getByLabel(/^Period end/).fill('2025-04-30');
 await form.getByLabel(/^Result for this period/).fill('45');
 await form.getByLabel(/^How the number was worked out/).fill('Counted from the attendance sheets');
 await form.getByLabel(/^Evidence/).selectOption({index:1});
 await inFront(staff,form);
 const {outcome:pending}=await post(staff,form,'Submit for review',path+'/outcomes/'+outcome.outcomeId+'/results',201);
 const [result]=pending.results;
 assert.equal(pending.value,null);
 await staffOutcomes.getByText('Waiting for review').waitFor();
 assert.equal(await staffOutcomes.getByRole('button',{name:/^(Accept|Reject) result/}).count(),0);
 const accepting={requestId:crypto.randomUUID(),expectedVersion:result.version},acceptPath=path+'/results/'+result.resultId+'/accept';
 await api(staff,acceptPath,'POST',accepting,403);
 await checkPanel(staff,staffOutcomes,{alignStart:true});
 await noOverflow(staff);

 // The owner's page loaded before the result arrived.
 await button(page,'Back to grants').press('Enter');
 const reading=responseFor(page,path,'GET');
 await button(page,'View grant '+name).press('Enter');
 assert.equal((await reading).status(),200);
 await outcomes.getByRole('button',{name:/^Accept result for Students taught/}).press('Enter');
 const review=dialog(page,'Accept result');
 await inFront(page,review);
 const {outcome:accepted}=await post(page,review,'Accept result',acceptPath);
 assert.deepEqual([accepted.value,accepted.met],['45',true]);
 await outcomes.getByText('Target met').waitFor();
}

// Record spending and a result, correct the spending, and check the screen's own totals at each step.
async function spendAndMeasure(page,staff,path,mobile){
 const spending=page.getByRole('region',{name:'Spending',exact:true}),outcomes=page.getByRole('region',{name:'Outcomes',exact:true});
 const remaining=value=>spending.locator('dl > div').filter({has:page.getByText('Remaining',{exact:true})}).getByText(value,{exact:true}).waitFor();
 await remaining('$2,500.75');
 await button(spending,'Record spending').press('Enter');
 const form=dialog(page,'Record spending'),amount=form.getByLabel(/^Amount spent/);
 await amount.fill('2500.76');
 await form.getByLabel(/^Spent on/).fill('2025-04-20');
 await form.getByLabel(/^Category/).fill('Supplies');
 await form.getByLabel(/^Description/).fill('Workshop materials');
 await button(form,'Record spending').press('Enter');
 await form.getByText('Only $2,500.75 is remaining on this award.',{exact:true}).waitFor();
 assert.equal(await amount.getAttribute('aria-invalid'),'true');
 await checkDialog(page,form);
 await amount.fill('800.25');
 const {expenditure}=await post(page,form,'Record spending',path+'/expenditures',201);
 assert.equal(expenditure.amountCents,80025);
 await remaining('$1,700.50');

 await button(outcomes,'Add outcome').press('Enter');
 const adding=dialog(page,'Add outcome');
 await adding.getByLabel(/^Outcome/).fill('Students taught');
 await adding.getByLabel(/^How it is measured/).fill('Students who attended a full course');
 await adding.getByLabel(/^Unit/).selectOption('count');
 await adding.getByLabel(/^Target(?! (date|is))/).fill('40');
 await adding.getByLabel(/^Target date/).fill('2025-12-31');
 await inFront(page,adding);
 const {outcome}=await post(page,adding,'Add outcome',path+'/outcomes',201);
 await outcomes.getByText('No accepted results yet').waitFor();
 await reportResult(page,staff,path,outcome,outcomes,mobile);
 await checkPanel(page,outcomes,{alignStart:true});

 await spending.getByRole('button',{name:/^Reverse spending of/}).press('Enter');
 const reversing=dialog(page,'Reverse spending');
 await reversing.getByLabel(/^Reason/).fill('Charged to the wrong grant');
 const reversePath=root+'/expenditures/'+expenditure.expenditureId+'/reverse';
 await post(page,reversing,'Reverse spending',reversePath,201);
 await remaining('$2,500.75');
 await spending.getByRole('row').filter({hasText:'Reversal: Workshop materials'}).waitFor();
 assert.equal(await spending.getByRole('button',{name:/^Reverse spending of/}).count(),0);
 await checkPanel(page,spending,{alignStart:true});
 await noOverflow(page);
 return {expenditure,outcome};
}

async function exercise(page,viewer,account,mobile,recipient,inbox,reminders,helper,staff){
 const initial=await createGrant(page,mobile);
 const path=root+'/'+initial.grantId;
 const balance=browser=>responseFor(browser,path+'/reconciliation','GET');
 const open=async browser=>{
  const reading=responseFor(browser,path,'GET');
  await button(browser,'View grant '+name).press('Enter');
  const result=await reading;
  assert.equal(result.status(),200);
  return result.json();
 };
 await transition(page,path,'preparing');
 await transition(page,path,'submitted');
 const awardedBalance=balance(page);
 const awarded=await transition(page,path,'awarded');
 await reconcile(page,awardedBalance,300000,0);
 const gift=await recordGift(page,initial.funderPartyId);
 const giftPath='/api/fundraising/gifts/'+gift.giftId;
 const linking=dialog(page,'Link a gift');
 const linkPath=path+'/gift-links';
 async function chooseGift(reviewed){
  await button(totals(page),'Link gift').press('Enter');
  const select=linking.getByRole('combobox',{name:/^Gift/});
  const more=button(linking,'Load more gifts');
  await more.waitFor();
  assert.equal(await button(linking,'Link gift').isDisabled(),true);
  await more.press('Enter');
  const option=select.locator('option').filter({hasText:'AWARD-108'});
  await option.waitFor({state:'attached'});
  assert.ok((await option.textContent()).includes(reviewed.giftDate));
  await select.and(page.locator(':focus')).waitFor();
  await select.selectOption(reviewed.giftId);
  assert.equal(await select.inputValue(),reviewed.giftId);
  await page.keyboard.press('Tab');
  await button(linking,'Link gift').and(page.locator(':focus')).waitFor();
 }
 const reviewedBody=reviewed=>({giftId:reviewed.giftId,expectedGiftVersion:reviewed.version,expectedGrantVersion:awarded.version});
 await chooseGift(gift);
 await checkPanel(page,linking);

 // Correct a gift after selection. The date stays eligible, so only the changed version can invalidate this review.
 const originalGrant=await api(page,path);
 assert.deepEqual(originalGrant.giftLinks,[]);
 const {gift:corrected}=await api(page,giftPath+'/corrections','POST',{
  expectedVersion:gift.version,giftDate:'2025-04-09',reason:'Corrected the check date'
 });
 assert.equal(corrected.giftDate,'2025-04-09');
 assert.equal(corrected.version,gift.version+1);
 assert.equal(corrected.amountCents,received);
 const before=await api(page,giftPath);
 const refused=responseFor(page,linkPath,'POST');
 await button(linking,'Link gift').press('Enter');
 const stale=await refused;
 assert.deepEqual(stale.request().postDataJSON(),reviewedBody(gift));
 assert.equal(stale.status(),409);
 const conflict=linking.getByRole('alert');
 await conflict.waitFor();
 assert.deepEqual(await api(page,path),originalGrant);
 assert.deepEqual(await api(page,giftPath),before);
 const reload=responseFor(page,path,'GET');
 await button(conflict,'Reload').press('Enter');
 assert.deepEqual(await (await reload).json(),originalGrant);
 await linking.waitFor({state:'hidden'});

 await chooseGift(corrected);
 const linkedBalance=balance(page);
 const retry=page.waitForRequest(req=>req.method()==='POST'&&new URL(req.url()).pathname===linkPath);
 const {giftLink}=await post(page,linking,'Link gift',linkPath,201);
 assert.deepEqual((await retry).postDataJSON(),reviewedBody(corrected));
 assert.equal(giftLink.giftDateAtLink,corrected.giftDate);
 assert.equal(giftLink.giftId,gift.giftId);
 assert.equal(giftLink.amountCentsAtLink,received);
 await reconcile(page,linkedBalance,300000,received);

 await button(page,'Amend award').press('Enter');
 const amend=dialog(page,'Amend award'),amount=amend.getByLabel(/^Award amount/);
 const reason='Revised internal award estimate';
 await amount.fill('1200.24');
 await amend.getByLabel(/^Reason/).fill(reason);
 await button(amend,'Amend award').press('Enter');
 await amend.getByText('The award cannot be below the $1,200.25 already linked to gifts.',{exact:true}).waitFor();
 await amount.and(page.locator(':focus')).waitFor();
 assert.equal(await amount.getAttribute('aria-invalid'),'true');
 await api(page,path+'/award','POST',{expectedVersion:awarded.version,awardedCents:received-1,reason},409);
 assert.equal((await api(page,path)).grant.awardedCents,300000);
 await amount.fill('2500.75');
 const amendedBalance=balance(page);
 const {grant}=await post(page,amend,'Amend award',path+'/award');
 assert.equal(grant.version,awarded.version+1);
 assert.equal(grant.awardedCents,250075);
 const amended=await reconcile(page,amendedBalance,250075,received);
 await checkPanel(page,totals(page),{alignStart:true});

 const {expenditure}=await spendAndMeasure(page,staff,path,mobile);

 // A viewer can reconcile the active link but cannot change either side of it.
 await navigate(viewer,mobile,'Grants Read-only');
 const viewedBalance=balance(viewer);
 const visible=await open(viewer);
 assert.equal(visible.giftLinks[0].linkId,giftLink.linkId);
 await reconcile(viewer,viewedBalance,250075,received);
 assert.equal(visible.expenditures.length,2);
 assert.deepEqual([visible.outcomes[0].value,visible.outcomes[0].met,visible.outcomes[0].results[0].status],['45',true,'accepted']);
 await viewer.getByRole('region',{name:'Outcomes',exact:true}).getByText('Target met').waitFor();
 assert.equal(await viewer.getByRole('button',{name:/^(Submit|Accept|Reject|Withdraw) result|^(Revise|Retire) outcome/}).count(),0);
 for(const label of ['Amend award','Change stage','Link gift','Edit grant','Record spending','Add outcome'])assert.equal(await button(viewer,label).count(),0);
 const unlinkButton=browser=>totals(browser).getByRole('button',{name:/^Unlink gift of/});
 assert.equal(await unlinkButton(viewer).count(),0);
 const unlinkPath=root+'/gift-links/'+giftLink.linkId+'/unlink';
 const unlinkReason='Correcting the selected award';
 await api(viewer,unlinkPath,'POST',{expectedVersion:giftLink.version,reason:unlinkReason},403);
 await api(viewer,path+'/award','POST',{expectedVersion:grant.version,awardedCents:300000,reason},403);
 await api(viewer,path+'/expenditures','POST',{requestId:crypto.randomUUID(),amountCents:100,spentOn:'2025-04-20',category:'Supplies',description:'Viewer'},403);
 await api(viewer,root+'/expenditures/'+expenditure.expenditureId+'/reverse','POST',{requestId:crypto.randomUUID(),reason:'Viewer'},403);

 await unlinkButton(page).press('Enter');
 const unlink=dialog(page,'Unlink gift');
 await unlink.getByLabel(/^Reason/).fill(unlinkReason);
 const unlinkedBalance=balance(page);
 const {giftLink:removed}=await post(page,unlink,'Unlink gift',unlinkPath);
 assert.equal(removed.unlinked.reason,unlinkReason);
 await reconcile(page,unlinkedBalance,250075,0);
 await page.reload();
 const refreshedBalance=balance(page);
 const saved=await open(page);
 assert.equal(saved.grant.awardedCents,250075);
 assert.deepEqual(saved.giftLinks,[removed]);
 const refreshed=await reconcile(page,refreshedBalance,250075,0);
 await totals(page).getByRole('row').filter({hasText:unlinkReason}).waitFor();
 assert.equal(await unlinkButton(page).count(),0);
 assert.deepEqual(await api(page,giftPath),before);
 return {
  grantCreated:true,awarded:true,secondPage:true,reviewedVersion:true,giftLinked:true,rejectedAmendment:true,amended:true,spent:true,outcomeAccepted:true,
  reconciled:true,unlinked:true,reloaded:true,giftUnchanged:true,viewerDenied:true,noOverflow:true,
  awardCents:amended.awardedCents,receivedCents:amended.receivedCents,
  balanceCents:amended.balanceCents,finalBalanceCents:refreshed.balanceCents
 };
}

export async function runGrantsAwards(options){
 const journeys=[];
 let schemaVersion;
 // Each viewport has its own disposable workspace and private file storage.
 for(const viewport of ['desktop','mobile']){
  let store;
  const result=await runWorkspace(options,exercise,{includeGrants:true,includeFundraising:true,includeStaff:true,includeStaffPage:true,viewports:[viewport],
   configureDocuments:async config=>{store=await configureDocumentStorage(config);return store;}});
  assert.equal(result.cleanup,true);
  assert.equal(store.cleaned,true);
  journeys.push(...result.journeys);
  schemaVersion=result.schemaVersion;
 }
 return {journeys,cleanup:true,schemaVersion};
}
