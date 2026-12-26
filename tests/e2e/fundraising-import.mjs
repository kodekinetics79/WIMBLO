import assert from 'node:assert/strict';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {login,logout,openPeople,noOverflow,responseFor} from './core-journey.mjs';
import {button,navigate,checkPanel,createParty,runWorkspace} from './core-workspace-browser.mjs';

const root='/api/fundraising';
const preview=root+'/gift-imports/preview',commit=root+'/gift-imports/commit';
const tab=(page,name)=>page.getByRole('tab',{name,exact:true});
async function exercise(page,viewer,account,mobile,evidenceDir){
 const capture=async(subject,name)=>{if(evidenceDir)await subject.screenshot({path:join(evidenceDir,(mobile?'mobile':'desktop')+'-'+name+'.png'),animations:'disabled'});};
 async function send(path,trigger,status=200,method='POST'){
  const pending=responseFor(page,path,method);
  await trigger.click();
  const res=await pending;
  const payload=await res.json();
  assert.equal(res.status(),status,path);
  return payload;
 }
 await openPeople(page,mobile);
 const donor=await createParty(page,'person','Riley Morgan');
 await navigate(page,mobile,'Fundraising');
 const setup=page.getByRole('form',{name:'Fundraising setup'});
 await setup.getByLabel(/Organization currency/).fill('USD');
 const {settings}=await send(root+'/settings',button(setup,'Save setup'),200,'PUT');
 assert.equal(settings.baseCurrency,'USD');
 await tab(page,'Designations').click();
 await button(page,'Add designation').click();
 const dialog=page.getByRole('dialog',{name:'Add designation'});
 await dialog.getByLabel(/Designation name/).fill('Education fund');
 const {designation}=await send(root+'/designations',button(dialog,'Add designation'),201);
 assert.equal(designation.status,'active');
 await button(page,'Edit designation Education fund').waitFor();
 await button(page,'Add designation').click();
 await dialog.getByLabel(/Designation name/).fill('Community fund');
 const {designation:community}=await send(root+'/designations',button(dialog,'Add designation'),201);
 await button(page,'Edit designation Community fund').waitFor();

 await tab(page,'Campaigns').click();
 await button(page,'Add campaign').click();
 const campaignDialog=page.getByRole('dialog',{name:'Add campaign'});
 await campaignDialog.getByLabel(/Campaign name/).fill('Historical appeal');
 await campaignDialog.getByLabel(/^Type/).selectOption('annual');
 const {campaign}=await send(root+'/campaigns',button(campaignDialog,'Add campaign'),201);
 const campaignId=campaign.campaignId;
 await tab(page,'Pledges').click();
 await button(page,'Record pledge').click();
 const form=page.getByRole('dialog',{name:'Record pledge'});
 await form.getByRole('searchbox',{name:/Donor/}).fill('Riley');
 await form.getByRole('list',{name:'Matching donors'}).getByRole('button',{name:/Riley Morgan/}).click();
 await form.getByLabel(/Pledge name/).fill('Spring scholarship');
 await form.getByLabel(/Total pledged/).fill('100.00');
 await form.getByLabel(/First installment due/).fill('2025-03-01');
 await form.getByLabel(/Number of installments/).fill('4');
 await form.getByLabel('Designation',{exact:true}).selectOption({label:'Education fund'});
 const {pledge}=await send(root+'/pledges',button(form,'Record pledge'),201);
 assert.equal(pledge.status,'active');
 assert.equal(pledge.partyId,donor.partyId);
 assert.equal(pledge.designationId,designation.designationId);
 assert.equal(pledge.amountCents,10000);
 assert.equal(pledge.currency,'USD');
 await button(page,'Edit pledge Spring scholarship').waitFor();

 const historicalSource=[
  'pledge_id,party_id,name,amount_cents,currency,start_date,installments,frequency,designation_id,campaign_id',
  ['SOURCE-PLEDGE-1',donor.partyId,'Archived major gift',250000,'USD','2024-01-31',5,'quarterly',designation.designationId,campaignId].join(',')
 ].join('\n');
 const historicalDigest=createHash('sha256').update(historicalSource).digest('hex');
 await tab(page,'Pledges').click();
 await button(page,'Import historical pledge').click();
 const historicalForm=page.getByRole('dialog',{name:'Import historical pledge'});
 await historicalForm.getByLabel('Donor record ID',{exact:true}).fill(donor.partyId);
 await historicalForm.getByLabel('Original pledge name',{exact:true}).fill('Archived major gift');
 await historicalForm.getByLabel('Original pledged amount',{exact:true}).fill('250000');
 await historicalForm.getByLabel('First installment due',{exact:true}).fill('2024-01-31');
 await historicalForm.getByLabel('Installments',{exact:true}).fill('5');
 await historicalForm.getByLabel('Frequency',{exact:true}).selectOption('quarterly');
 await historicalForm.getByLabel('Designation',{exact:true}).selectOption({label:'Education fund'});
 await historicalForm.getByLabel('Campaign',{exact:true}).selectOption({label:'Historical appeal'});
 await historicalForm.getByLabel('Original source reference',{exact:true}).fill('SOURCE-PLEDGE-1');
 await historicalForm.getByLabel('Source SHA-256',{exact:true}).fill(historicalDigest);
 const historicalReply=await send(root+'/pledge-imports',button(historicalForm,'Import commitment'),201);
 const archivedPledge=historicalReply.pledge;
 assert.equal(archivedPledge.externalRef,'SOURCE-PLEDGE-1');
 assert.equal(archivedPledge.importSourceSha256,historicalDigest);
 assert.equal(archivedPledge.amountCents,250000);
 assert.equal(archivedPledge.receivedCents,0);
 await page.getByRole('table',{name:'Pledges with applied receipts and remaining commitment'}).getByText('Archived major gift',{exact:false}).first().waitFor();
 const replayImport=await page.evaluate(async body=>{
  const me=await (await fetch('/api/auth/me')).json();
  const response=await fetch('/api/fundraising/pledge-imports',{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':me.csrfToken},body:JSON.stringify(body)});
  return {status:response.status,body:await response.json()};
 },{partyId:donor.partyId,name:'Archived major gift',amountCents:250000,startDate:'2024-01-31',
  installments:5,frequency:'quarterly',status:'active',designationId:designation.designationId,campaignId,
  externalRef:'SOURCE-PLEDGE-1',importSourceSha256:historicalDigest});
 assert.equal(replayImport.status,200);
 assert.equal(replayImport.body.pledge.pledgeId,archivedPledge.pledgeId);
 assert.equal(replayImport.body.pledge.replayed,true);

 const panel=page.getByRole('tabpanel',{name:'Import gifts',exact:true});
 // Build the file with IDs available to the operator. The creation receipts only verify what is displayed.
 await tab(page,'Import gifts').click();
 await button(panel,'Find record IDs').press('Enter');
 await panel.getByLabel('Search donors',{exact:true}).fill('Riley');
 await panel.getByRole('list',{name:'Matching donors'}).getByRole('button',{name:/Riley Morgan/}).click();
 const donorField=panel.getByLabel('Donor ID',{exact:true});
 const fundField=panel.getByLabel('Designation ID for Education fund',{exact:true});
 await donorField.waitFor();
 await fundField.waitFor();
 const secondFundField=panel.getByLabel('Designation ID for Community fund',{exact:true});
 await secondFundField.waitFor();
 const secondId=await secondFundField.inputValue();
 assert.equal(secondId,community.designationId);
 const pledgeField=panel.getByLabel('Pledge ID for Spring scholarship',{exact:true});
 await pledgeField.waitFor();
 const campaignField=panel.getByLabel('Campaign ID for Historical appeal',{exact:true});
 await campaignField.waitFor();
 assert.equal(await campaignField.inputValue(),campaignId);
 const pledgeId=await pledgeField.inputValue();
 assert.equal(pledgeId,pledge.pledgeId);
 const partyId=await donorField.inputValue(),designationId=await fundField.inputValue();
 assert.equal(partyId,donor.partyId);
 assert.equal(designationId,designation.designationId);
 await noOverflow(page);
 await button(panel,'Find record IDs').click();
 const source=[
  'external_ref,party_id,gift_date,amount_cents,currency,payment_method,designation_id,pledge_id,receipt_status,campaign_id,split_allocations',
  ['ARCHIVE-01',partyId,'2025-03-01',1251,'USD','check',designationId,pledgeId,'none',campaignId,''].join(','),
  ['ARCHIVE-02',partyId,'2025-03-02',1250,'USD','cash','','','none','',designationId+':750;'+secondId+':500'].join(',')
 ].join('\n');
 const total=panel.getByLabel('Expected total in cents');
 const review=button(panel,'Review import');
 async function upload(cents){
  await tab(page,'Import gifts').click();
  await panel.getByLabel('Gift CSV file').setInputFiles({name:'giving.csv',mimeType:'text/csv',buffer:Buffer.from(source)});
  await panel.getByLabel('Expected gift count').fill('2');
  await total.fill(cents);
 }
 await upload('2500');
 await capture(page,'import-upload');
 await send(preview,review,400);
 await panel.getByRole('alert').filter({hasText:'The CSV totals 2501 cents. You expected 2500. Reconcile the difference with your original records.'}).waitFor();
 assert.equal(await button(panel,'Post gifts').count(),0);
 await total.fill('2501');
 const report=await send(preview,review);
 assert.equal(report.committed,false);
 assert.equal(report.count,2);
 assert.equal(report.totalCents,2501);
 assert.equal(report.currency,'USD');
 assert.equal(report.receiptCount,0);
 assert.equal(report.rows[0].campaignId,campaignId);
 assert.equal(report.rows[0].campaignName,'Historical appeal');
 assert.equal(Object.hasOwn(report.rows[1],'campaignId'),false);
 const split=[{designationId,name:'Education fund',amountCents:750},{designationId:secondId,name:'Community fund',amountCents:500}].sort((a,b)=>a.designationId.localeCompare(b.designationId));
 assert.deepEqual(report.rows[1].allocations,split);
 assert.deepEqual([...report.designations].sort((a,b)=>a.designationId.localeCompare(b.designationId)),split.map(a=>({...a,amountCents:a.designationId===designationId?2001:500})));
 const balances=[{pledgeId,name:'Spring scholarship',beforeCents:10000,afterCents:8749}];
 assert.deepEqual(report.pledges,balances);
 const balanceText='Spring scholarship · USD 100.00 to USD 87.49';
 const reconciliation=panel.getByRole('region',{name:'Gift reconciliation'});
 await reconciliation.getByText('Riley Morgan',{exact:false}).first().waitFor();
 await reconciliation.getByText('Education fund',{exact:false}).first().waitFor();
 await reconciliation.getByText('Community fund',{exact:false}).first().waitFor();
 await reconciliation.getByText(balanceText).waitFor();
 await reconciliation.getByText('Campaign Historical appeal',{exact:false}).first().waitFor();
 await checkPanel(page,reconciliation,{alignStart:true});
 await capture(reconciliation,'import-review');
 const post=button(panel,'Post gifts');
 assert.equal(await post.isDisabled(),true);
 await panel.getByLabel('I approve posting these gifts').check();

 // Drop the receipt only after a real transaction commits, then demand the identical request.
 let original;
 await page.route('**'+commit,async route=>{
  const result=await route.fetch();
  original={status:result.status(),body:await result.json(),request:route.request().postDataJSON()};
  await route.abort('failed');
 },{times:1});
 await post.click();
 const retry=button(panel,'Retry posting');
 await retry.waitFor();
 assert.equal(original.status,201);
 assert.deepEqual(original.request,{source,expectedCount:2,expectedCents:2501,reviewToken:report.reviewToken});
 const replay=page.waitForRequest(req=>new URL(req.url()).pathname===commit&&req.method()==='POST');
 const posted=await send(commit,retry);
 assert.deepEqual((await replay).postDataJSON(),original.request);
 assert.equal(posted.replayed,true);
 assert.deepEqual(posted.pledges,balances);
 assert.equal(posted.committed,true);
 assert.equal(posted.batchId,original.body.batchId);
 assert.deepEqual(posted.giftIds,original.body.giftIds);
 assert.equal(new Set(posted.giftIds).size,2);
 const confirmation=panel.getByRole('region',{name:'Import confirmation'});
 await confirmation.getByText(posted.batchId,{exact:false}).waitFor();
 await noOverflow(page);
 await page.reload();
 await upload('2501');
 const restored=await send(preview,review);
 assert.equal(restored.committed,true);
 assert.equal(restored.replayed,true);
 assert.equal(restored.batchId,posted.batchId);
 assert.deepEqual(restored.giftIds,posted.giftIds);
 assert.deepEqual(restored.pledges,balances);
 await confirmation.getByText(balanceText).waitFor();
 await confirmation.getByText(posted.batchId,{exact:false}).waitFor();
 assert.equal(await button(panel,'Post gifts').count(),0);
 const register=await send(root+'/gifts',tab(page,'Gifts'),200,'GET');
 assert.equal(register.nextCursor,null);
 assert.deepEqual(register.gifts.map(g=>g.giftId).sort(),[...posted.giftIds].sort());
 assert.deepEqual(register.gifts.map(g=>g.amountCents),[1250,1251]);
 for(const gift of register.gifts){
  assert.equal(gift.partyId,donor.partyId);
  assert.equal(gift.status,'posted');
  assert.equal(gift.pledgeId,gift.amountCents===1251?pledgeId:null);
  assert.equal(gift.giftKind,gift.amountCents===1251?'pledge_payment':'one_time');
  assert.equal(gift.campaignId,gift.amountCents===1251?campaignId:null);
  assert.equal(gift.activeReceipt,null);
  assert.equal(gift.acknowledgement,null);
  const expected=gift.amountCents===1251?[{designationId,amountCents:1251,currency:'USD'}]:split.map(({designationId,amountCents})=>({designationId,amountCents,currency:'USD'}));
  assert.deepEqual([...gift.allocations].sort((a,b)=>a.designationId.localeCompare(b.designationId)),expected);
 }
 const rows=page.getByRole('table',{name:'Gifts, newest first'}).locator('tbody tr');
 await rows.nth(1).waitFor();
 assert.equal(await rows.count(),2);
 await noOverflow(page);

 const {pledges}=await send(root+'/pledges',tab(page,'Pledges'),200,'GET');
 assert.equal(pledges.length,2);
 const activePledge=pledges.find(item=>item.pledgeId===pledgeId);
 const archived=pledges.find(item=>item.pledgeId===archivedPledge.pledgeId);
 assert.ok(activePledge&&archived);
 assert.equal(archived.externalRef,'SOURCE-PLEDGE-1');
 assert.equal(archived.receivedCents,0);
 assert.equal(archived.balanceCents,250000);
 // Pledges are newest first; the archived 2024 commitment sorts after the 2025 pledge.
 assert.equal(activePledge.receivedCents,1251);
 assert.equal(activePledge.balanceCents,8749);
 const commitmentTable=page.getByRole('table',{name:'Pledges with applied receipts and remaining commitment'});
 const commitment=commitmentTable.locator(':scope > tbody > tr');
 await commitmentTable.waitFor();
 assert.equal(await commitment.count(),2);
 const amounts=commitment.locator(':scope > td.fr-num');
 const activeRow=commitment.filter({hasText:'Spring scholarship'});
 const activeAmounts=activeRow.locator(':scope > td.fr-num');
 assert.match(await activeAmounts.nth(1).innerText(),/12[.]51/);
 assert.match(await activeAmounts.nth(2).innerText(),/87[.]49/);
 const archivedRow=commitment.filter({hasText:'Archived major gift'});
 assert.match(await archivedRow.locator(':scope > td.fr-num').nth(0).innerText(),/2,500[.]00/);
 await noOverflow(page);

 // The imported gift has no receipt. Comparing an external register must explain
 // that exception without issuing a receipt or changing the batch or pledge.
 const listPath=root+'/gift-imports',directPath=listPath+'/'+posted.batchId;
 const receiptPath=listPath+'/receipt-check';
 const receiptSource=[
  'external_ref,party_id,gift_date,amount_cents,currency,receipt_number,issue_date,receipt_status',
  ['ARCHIVE-01',partyId,'2025-03-01',1251,'USD','LEGACY-001','2025-03-05','issued'].join(',')
 ].join('\n');
 const receiptInput={source:receiptSource,expectedCount:1,expectedCents:1251};
 const snapshot=()=>page.evaluate(async path=>{
  const response=await fetch(path,{cache:'no-store'});
  if(!response.ok)throw new Error('Could not verify the batch');
  return response.json();
 },directPath);
 const before=await snapshot();
 const commands=[];
 const observe=req=>{if(req.method()!=='GET'&&new URL(req.url()).pathname.startsWith(root+'/'))commands.push(new URL(req.url()).pathname);};
 page.on('request',observe);
 await tab(page,'Import gifts').click();
 await panel.getByText('Compare prior receipts',{exact:true}).press('Enter');
 const prior=panel.getByRole('region',{name:'Prior receipt comparison',exact:true});
 await prior.getByRole('link',{name:'Download receipt template'}).waitFor();
 await prior.getByLabel('Prior receipts CSV').setInputFiles({name:'prior.csv',mimeType:'text/csv',buffer:Buffer.from(receiptSource)});
 await prior.getByLabel('Expected receipt count').fill('1');
 const cents=prior.getByLabel('Expected receipt total (cents)');
 await cents.fill('1250');
 const compare=button(prior,'Compare receipts');
 await send(receiptPath,compare,400);
 await prior.getByRole('alert').filter({hasText:'Expected 1250 cents, but the file totals 1251 cents.'}).waitFor();
 await cents.fill('1251');
 const checked=await send(receiptPath,compare);
 assert.equal(checked.count,1);
 assert.equal(checked.totalCents,1251);
 assert.equal(checked.currency,'USD');
 assert.equal(checked.matchedCount,0);
 assert.equal(checked.matchedCents,0);
 assert.deepEqual(checked.rows,[{externalRef:'ARCHIVE-01',partyId,giftDate:'2025-03-01',amountCents:1251,currency:'USD',
  receiptNumber:'LEGACY-001',issueDate:'2025-03-05',receiptStatus:'issued',issues:['receipt_missing']}]);
 const results=panel.getByRole('region',{name:'Receipt comparison results',exact:true});
 for(const label of ['Matched 0 · USD 0.00','Exceptions 1 · USD 12.51','No matching individual receipt']){
  await results.getByText(label,{exact:false}).first().waitFor();
 }
 await checkPanel(page,prior,{alignStart:true});
 await cents.fill('1250');
 await results.waitFor({state:'hidden'});
 page.off('request',observe);
 assert.deepEqual(commands,[receiptPath,receiptPath]);
 assert.deepEqual(await snapshot(),before);

 await navigate(viewer,mobile,'Fundraising Read-only');
 await tab(viewer,'Gifts').waitFor();
 assert.equal(await tab(viewer,'Import gifts').count(),0);
 const denied=await viewer.evaluate(async({preview,commit,command,receiptPath,receiptInput})=>{
  const me=await (await fetch('/api/auth/me')).json();
  const headers={'Content-Type':'application/json','X-CSRF-Token':me.csrfToken};
  const {reviewToken,...input}=command;
  const attempt=async(url,body)=>(await fetch(url,{method:'POST',headers,body:JSON.stringify(body)})).status;
  return [me.membership.role,Boolean(me.csrfToken),await attempt(preview,input),await attempt(commit,command),await attempt(receiptPath,receiptInput)];
 },{preview,commit,command:original.request,receiptPath,receiptInput});
 assert.deepEqual(denied,['viewer',true,403,403,403]);
 assert.deepEqual(await viewer.evaluate(async paths=>{
  const statuses=[];
  for(const path of paths)statuses.push((await fetch(path)).status);
  return statuses;
 },[listPath,directPath]),[403,403]);
 await noOverflow(viewer);

 // Give an unused fixture identity admin rights. A separate session must be
 // able to reconcile the owner's earlier batch without the source file.
 const origin=new URL(viewer.url()).origin;
 await logout(viewer,mobile);
 await navigate(page,mobile,'Workspace settings');
 const access=page.getByRole('region',{name:'Workspace access',exact:true});
 const staff=access.getByRole('listitem').filter({hasText:'Browser staff'});
 await staff.getByLabel('Role for Browser staff',{exact:true}).selectOption('admin');
 await button(staff,'Change role').click();
 const {member}=await send('/api/auth/members/'+account.staff.identityId,button(access,'Confirm change'),200,'PATCH');
 assert.equal(member.role,'admin');
 const admin=viewer;
 await login(admin,origin,account.staff,'admin');
 await navigate(admin,mobile,'Fundraising');
 await tab(admin,'Import gifts').waitFor();
 await admin.reload();
 await tab(admin,'Import gifts').click();
 const uploads=[];
 admin.on('request',req=>{
  if(req.method()==='POST'&&new URL(req.url()).pathname.startsWith(listPath+'/'))uploads.push(req.url());
 });
 const importPanel=admin.getByRole('tabpanel',{name:'Import gifts',exact:true});
 assert.equal(await importPanel.getByLabel('Gift CSV file').inputValue(),'');
 async function read(path,trigger){
  const pending=responseFor(admin,path,'GET');
  await trigger.click();
  const response=await pending;
  assert.equal(response.status(),200,path);
  const data=await response.json();
  assert.doesNotMatch(JSON.stringify(data),/"(?:reviewToken|source|sourceHash|sourceSha256)"\s*:/);
  return data;
 }
 const recent=await read(listPath,button(importPanel,'Review earlier batches'));
 assert.equal(recent.batches.length,1);
 assert.equal(recent.batches[0].batchId,posted.batchId);
 assert.equal(recent.batches[0].totalCents,2501);
 const history=importPanel.getByRole('region',{name:'Import history',exact:true});
 await history.getByLabel('Batch ID',{exact:true}).fill(posted.batchId);
 const query=admin.waitForRequest(req=>new URL(req.url()).pathname===listPath&&req.method()==='GET');
 const result=await read(listPath,button(history,'Find batch'));
 assert.equal(new URL((await query).url()).searchParams.get('batchId'),posted.batchId);
 assert.deepEqual(result,recent);
 const comparison=await read(directPath,button(history,'Reconcile '+posted.batchId));
 assert.equal(comparison.batchId,posted.batchId);
 assert.equal(comparison.totalCents,2501);
 assert.equal(comparison.original.receiptCount,0);
 assert.deepEqual(comparison.original.giftIds,posted.giftIds);
 assert.equal(comparison.original.rows[0].campaignId,campaignId);
 assert.equal(comparison.current.rows[0].campaignId,campaignId);
 assert.equal(comparison.current.rows[1].campaignId,null);
 assert.deepEqual(comparison.original.rows[1].allocations,split);
 assert.deepEqual(comparison.current.rows[1].allocations,split);
 assert.deepEqual(comparison.original.pledges,balances);
 assert.equal(comparison.current.postedCount,2);
 assert.equal(comparison.current.postedCents,2501);
 assert.deepEqual(comparison.current.rows.map(g=>g.giftId),posted.giftIds);
 assert.deepEqual(comparison.current.rows.map(g=>g.amountCents),[1251,1250]);
 assert.deepEqual(comparison.current.pledges,[{pledgeId,name:'Spring scholarship',outstandingCents:8749}]);
 const detail=admin.getByRole('region',{name:'Batch reconciliation',exact:true});
 for(const total of ['original','current']){
  assert.equal(await detail.locator('[data-history-total="'+total+'"]').innerText(),'USD 25.01');
 }
 const currentBalance=detail.locator('[data-history-pledge="'+pledgeId+'"] [data-history-total="outstanding"]');
 assert.equal(await currentBalance.innerText(),'USD 87.49');
 for(const gift of comparison.current.rows){
  assert.equal(gift.changed,false);
  assert.deepEqual(gift.receipts,[]);
  const item=detail.locator('[data-history-gift="'+gift.giftId+'"]');
  await item.getByText('Gift unchanged',{exact:true}).waitFor();
  await item.getByText('No linked receipts.',{exact:true}).waitFor();
 }
 await detail.getByText('Campaign Historical appeal',{exact:false}).first().waitFor();
 await detail.getByText('Community fund',{exact:false}).first().waitFor();
 await checkPanel(admin,detail,{alignStart:true});
 await capture(detail,'import-history');
 assert.deepEqual(await read(directPath,button(detail,'Refresh comparison')),comparison);
 await detail.waitFor();
 assert.deepEqual(uploads,[]);
 await noOverflow(admin);

 // Void one imported gift through the register. Import history must keep what was posted beside what is true now.
 const voidedId=posted.giftIds[1];
 await tab(admin,'Gifts').click();
 await admin.getByRole('button',{name:/^View gift of .*12[.]50/}).click();
 await button(admin,'Void gift').click();
 const voidDialog=admin.getByRole('dialog',{name:'Void gift'});
 await voidDialog.getByLabel(/^Reason/).fill('Imported twice in the previous system');
 const voiding=responseFor(admin,root+'/gifts/'+voidedId+'/void','POST');
 await button(voidDialog,'Void gift').click();
 assert.equal((await voiding).status(),200);
 await voidDialog.waitFor({state:'hidden'});
 await tab(admin,'Import gifts').click();
 await read(listPath,button(importPanel,'Review earlier batches'));
 await history.getByLabel('Batch ID',{exact:true}).fill(posted.batchId);
 await read(listPath,button(history,'Find batch'));
 const revised=await read(directPath,button(history,'Reconcile '+posted.batchId));
 assert.deepEqual(revised.original,comparison.original);
 assert.equal(revised.current.postedCount,1);
 assert.equal(revised.current.postedCents,1251);
 assert.deepEqual(revised.current.rows.map(g=>[g.status,g.changed]),[['posted',false],['voided',true]]);
 assert.equal(await detail.locator('[data-history-total="original"]').innerText(),'USD 25.01');
 assert.equal(await detail.locator('[data-history-total="current"]').innerText(),'USD 12.51');
 const voidedItem=detail.locator('[data-history-gift="'+voidedId+'"]');
 await voidedItem.getByText('Gift changed',{exact:true}).waitFor();
 await voidedItem.getByText('Original · USD 12.50',{exact:true}).waitFor();
 await voidedItem.getByText('voided',{exact:false}).first().waitFor();
 await checkPanel(admin,detail,{alignStart:true});
 await capture(detail,'import-history-voided');

 // Only the owner may approve the receipt policy, so the owner session does it before the admin issues.
 assert.equal(await page.evaluate(async({root,policy})=>{
  const me=await (await fetch('/api/auth/me')).json();
  return (await fetch(root+'/receipt-policy',{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':me.csrfToken},body:JSON.stringify(policy)})).status;
 },{root,policy:{jurisdictionCode:'US-CA',receiptWording:'Synthetic receipt wording for tests only.',statementWording:'Synthetic statement wording for tests only.',statementTitle:'Giving statement',includeReceiptedGifts:true,effectiveFrom:'2025-01-01',approvalReference:'SYNTHETIC-E2E-1',approved:true,expectedVersion:0}}),201);
 // A gift covered only by an issued annual receipt keeps its Void button, so the refusal has to say why.
 const covered=await admin.evaluate(async({root,partyId,designationId})=>{
  const me=await (await fetch('/api/auth/me')).json();
  const post=async(path,body,extra={})=>{
   const response=await fetch(root+path,{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':me.csrfToken,...extra},body:JSON.stringify(body)});
   const data=await response.json();
   if(!response.ok)throw new Error(path+' '+response.status+' '+JSON.stringify(data));
   return data;
  };
  const {gift}=await post('/gifts',{partyId,giftDate:'2025-04-01',amountCents:3333,currency:'USD',giftType:'employee_giving',paymentMethod:'payroll',allocations:[{designationId,amountCents:3333}]},{'Idempotency-Key':'annual-covered-'+crypto.randomUUID()});
  const {profile}=await post('/receipt-profile',{organizationName:'Browser Foundation',address:'1 Main Street',taxIdentifier:'12-3456789',signatureLabel:'Treasurer',customFooter:'',approved:true,expectedProfileVersion:0});
  const {annualReceipt}=await post('/annual-receipts',{partyId,calendarYear:2025,currency:'USD',profileVersion:profile.profileVersion});
  await post('/annual-receipts/'+annualReceipt.annualReceiptId+'/issue',{expectedVersion:annualReceipt.version,preparationDigest:annualReceipt.snapshotSha256,issueDate:new Date().toISOString().slice(0,10),channel:'print',printed:true,handSigned:true});
  return gift.giftId;
 },{root,partyId:donor.partyId,designationId:designation.designationId});
 await tab(admin,'Gifts').click();
 await admin.getByRole('button',{name:/^View gift of .*33[.]33/}).click();
 await button(admin,'Void gift').click();
 await voidDialog.getByLabel(/^Reason/).fill('Entered against the wrong donor');
 const refused=responseFor(admin,root+'/gifts/'+covered+'/void','POST');
 await button(voidDialog,'Void gift').click();
 assert.equal((await refused).status(),409);
 await voidDialog.getByRole('alert').getByText('This gift is part of an issued annual receipt. Void the annual receipt first.',{exact:true}).waitFor();
 assert.equal(await button(voidDialog,'Reload').count(),0);
 await capture(voidDialog,'void-refused-annual-receipt');
 return {historicalPledge:true,provenance:true,replayConflict:true,splitAllocation:true,receiptCheck:true,history:true,
  adminReview:true,voidedAfterImport:true,annualRefusalShown:true,mismatch:true,reconciled:true,exactRetry:true,reloaded:true,postedOnce:true,viewerDenied:true,noOverflow:true};
}

export async function runFundraisingImport(options){
 // Each scenario needs three independent MFA logins. Keep a fresh application and
 // isolated data for each viewport so the production IP limiter remains intact.
 const journeys=[];
 let schemaVersion;
 for(const viewport of ['desktop','mobile']){
  const result=await runWorkspace(options,(page,viewer,account,mobile)=>exercise(page,viewer,account,mobile,options.evidenceDir),{includeFundraising:true,includeStaff:true,viewports:[viewport]});
  assert.equal(result.cleanup,true);
  if(schemaVersion!==undefined)assert.equal(result.schemaVersion,schemaVersion);
  schemaVersion=result.schemaVersion;
  journeys.push(...result.journeys);
 }
 return {journeys,cleanup:true,schemaVersion};
}
