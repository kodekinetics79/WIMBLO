import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {openPeople,noOverflow,responseFor} from './core-journey.mjs';
import {button,navigate,checkPanel,createParty,runWorkspace} from './core-workspace-browser.mjs';

const root='/api/fundraising';
const tab=(page,name)=>page.getByRole('tab',{name,exact:true});
async function send(page,path,trigger,status=200,method='POST'){
 const pending=responseFor(page,path,method);
 await trigger();
 const response=await pending;
 assert.equal(response.status(),status,path);
 return response.json();
}
const click=locator=>()=>locator.click();
async function choose(scope,label,search,name){
 await scope.getByLabel(label).fill(search);
 await scope.getByRole('list',{name:'Matching donors'}).getByRole('button',{name}).click();
}
// Focus must never be dropped on <body> after a dialog closes: keyboard users would restart from the top.
async function focusKept(page,where){
 await page.waitForFunction(()=>document.activeElement&&document.activeElement!==document.body,null,{timeout:3000})
  .catch(()=>assert.fail(`focus was lost ${where}`));
}
async function recordGift(page,{donor,date,amount,type,method,reference}){
 await tab(page,'Gifts').click();
 await button(page,'Record gift').click();
 const form=page.getByRole('form',{name:'Record gift'});
 await choose(form,/^Donor/,donor,new RegExp(donor));
 await form.getByLabel(/Gift date/).fill(date);
 await form.getByLabel(/Gift amount/).fill(amount);
 if(type)await form.getByLabel(/Gift type/).selectOption(type);
 if(method)await form.getByLabel(/Payment method/).selectOption(method);
 await form.getByLabel('External reference').fill(reference);
 await form.getByLabel(/Designation 1/).selectOption({label:'Education fund'});
 await button(form,'Fill remainder 1').click();
 const {gift}=await send(page,root+'/gifts',click(button(form,'Record gift')),201);
 await button(page,'Done').click();
 return gift;
}
async function fillPrepare(dialog){
 await dialog.getByLabel(/Goods or services assessment/).selectOption('None provided');
 await dialog.getByLabel(/Classification/).selectOption('Contribution');
}
async function confirmIssue(dialog){
 await dialog.getByLabel('This receipt was printed').check();
 await dialog.getByLabel('This receipt was signed by hand').check();
}

// The bytes saved by the browser are the bytes the server says it stored, and a repeat download returns them again.
async function downloadPdf(page,scope,path){
 const answered=page.waitForResponse(response=>new URL(response.url()).pathname===path),downloading=page.waitForEvent('download');
 await button(scope,'Download PDF').click();
 const response=await answered,download=await downloading,file=await readFile(await download.path());
 assert.equal(response.status(),200);
 assert.equal(file.subarray(0,5).toString(),'%PDF-');
 const hash=createHash('sha256').update(file).digest('hex');
 assert.equal(hash,response.headers()['x-content-sha256']);
 await scope.getByText('PDF downloaded.').waitFor();
 return hash;
}

async function exercise(page,viewer,account,mobile){
 await openPeople(page,mobile);
 await createParty(page,'organization','Harbor Arts');
 await createParty(page,'person','Riley Morgan');
 await navigate(page,mobile,'Fundraising');
 const setup=page.getByRole('form',{name:'Fundraising setup'});
 await setup.getByLabel(/Organization currency/).fill('USD');
 await send(page,root+'/settings',click(button(setup,'Save setup')),200,'PUT');
 await tab(page,'Designations').click();
 await button(page,'Add designation').click();
 const add=page.getByRole('dialog',{name:'Add designation'});
 await add.getByLabel(/Designation name/).fill('Education fund');
 await send(page,root+'/designations',click(button(add,'Add designation')),201);
 await button(page,'Edit designation Education fund').waitFor();

 await tab(page,'Settings').click();
 await page.getByLabel(/Organization name/).fill('Synthetic Trust');
 await page.getByLabel(/^Address/).fill('1 Example Road, Testville');
 await page.getByLabel(/Tax identifier/).fill('SYN-0001');
 await page.getByLabel(/Signature label/).fill('Treasurer');
 await page.getByLabel('I have reviewed this receipt text and approve it for use on receipts').check();
 await send(page,root+'/receipt-profile',click(button(page,'Approve receipt profile')),201);

 // Nothing can be receipted until an owner approves the wording; the screen says so.
 await page.getByText('No receipt policy is in force, so no receipt can be issued.').waitFor();
 await page.getByLabel(/Jurisdiction code/).fill('US-CA');
 await page.getByLabel(/Receipt wording/).fill('Synthetic receipt wording for tests only.');
 await page.getByLabel(/Statement title/).fill('Giving statement');
 await page.getByLabel(/Statement wording/).fill('Synthetic statement wording for tests only.');
 await page.getByLabel('Statements list gifts that already have a receipt').check();
 await page.getByLabel(/Effective from/).fill('2025-01-01');
 await page.getByLabel(/Approval reference/).fill('SYNTHETIC-E2E-1');
 await page.getByLabel('I approve this exact wording for receipts and statements').check();
 await send(page,root+'/receipt-policy',click(button(page,'Approve receipt policy')),201);
 await page.getByText(/^Receipt policy version 1 approved\./).waitFor();
 await checkPanel(page,page.getByRole('tabpanel',{name:'Settings',exact:true}),{alignStart:true,allowStatusGlyphs:true,allowScrolledCells:true});

 const cash=await recordGift(page,{donor:'Harbor',date:'2025-03-01',amount:'45.67',reference:'RCT-001'});
 await recordGift(page,{donor:'Riley',date:'2025-06-15',amount:'20.00',type:'employee_giving',method:'payroll',reference:'PAY-001'});

 // Prepare from the gift, keyboard only for opening and dismissing the dialog.
 await tab(page,'Gifts').click();
 await page.getByRole('button',{name:/^View gift of \$45\.67/}).click();
 const prepare=button(page,'Prepare receipt');
 await prepare.focus();
 await page.keyboard.press('Enter');
 const dialog=name=>page.getByRole('dialog',{name,exact:true});
 await dialog('Prepare receipt').getByLabel(/Classification/).waitFor();
 await page.keyboard.press('Escape');
 await dialog('Prepare receipt').waitFor({state:'detached'});
 await prepare.and(page.locator(':focus')).waitFor();
 await page.keyboard.press('Enter');
 await fillPrepare(dialog('Prepare receipt'));
 await checkPanel(page,dialog('Prepare receipt'));
 const {receipt}=await send(page,root+'/receipts',click(button(dialog('Prepare receipt'),'Prepare receipt')),201);
 assert.equal(receipt.status,'prepared');
 assert.equal(receipt.giftId,cash.giftId);
 assert.equal(receipt.monetaryCents,4567);
 await dialog('Prepare receipt').waitFor({state:'detached'});
 await focusKept(page,'after preparing a receipt');

 // Issue: the dialog refuses without both confirmations and focus moves to the problem.
 await tab(page,'Receipts').click();
 const receipts=page.getByRole('tabpanel',{name:'Receipts',exact:true});
 await button(receipts,/^View receipt prepared/).click();
 await button(receipts,'Issue receipt').click();
 const issue=dialog('Issue receipt');
 await button(issue,'Issue receipt').click();
 await issue.getByText('Confirm the receipt was printed.').waitFor();
 await focusKept(page,'on an invalid issue form');
 await confirmIssue(issue);
 await checkPanel(page,issue);
 const issued=(await send(page,`${root}/receipts/${receipt.receiptId}/issue`,click(button(issue,'Issue receipt')))).receipt;
 assert.equal(issued.status,'issued');
 assert.ok(issued.receiptNumber);
 await issue.waitFor({state:'detached'});
 await button(receipts,'Void receipt').waitFor();
 await focusKept(page,'after issuing a receipt');
 await checkPanel(page,receipts,{alignStart:true,allowStatusGlyphs:true,allowScrolledCells:true});

 // Void, then prepare and issue the replacement; the voided number is never reused.
 await button(receipts,'Void receipt').click();
 await dialog('Void receipt').getByLabel(/Reason/).fill('Synthetic correction');
 const voided=(await send(page,`${root}/receipts/${receipt.receiptId}/void`,click(button(dialog('Void receipt'),'Void receipt')))).receipt;
 assert.equal(voided.status,'voided');
 assert.equal(voided.receiptNumber,issued.receiptNumber);
 await button(receipts,'Prepare replacement receipt').waitFor();
 await focusKept(page,'after voiding a receipt');
 await button(receipts,'Prepare replacement receipt').click();
 const replace=dialog('Prepare replacement receipt');
 await replace.getByLabel(/Reason for the replacement/).fill('Synthetic replacement');
 await fillPrepare(replace);
 const next=(await send(page,`${root}/receipts/${receipt.receiptId}/reissue`,click(button(replace,'Prepare replacement receipt')),201)).receipt;
 assert.notEqual(next.receiptId,receipt.receiptId);
 assert.equal(next.status,'prepared');
 await button(receipts,'Issue receipt').waitFor();
 await focusKept(page,'after preparing a replacement');
 await button(receipts,'Issue receipt').click();
 await confirmIssue(dialog('Issue receipt'));
 const second=(await send(page,`${root}/receipts/${next.receiptId}/issue`,click(button(dialog('Issue receipt'),'Issue receipt')))).receipt;
 assert.notEqual(second.receiptNumber,issued.receiptNumber);
 await dialog('Issue receipt').waitFor({state:'detached'});
 const pdfPath=`${root}/receipts/${next.receiptId}/pdf`,pdfHash=await downloadPdf(page,receipts,pdfPath);
 assert.equal(await downloadPdf(page,receipts,pdfPath),pdfHash);
 await checkPanel(page,receipts,{alignStart:true,allowStatusGlyphs:true,allowScrolledCells:true});
 await button(receipts,'Back to receipts').click();
 await receipts.getByRole('table',{name:'Receipt register'}).waitFor();
 await checkPanel(page,receipts,{alignStart:true,allowStatusGlyphs:true,allowScrolledCells:true});

 // Annual employee receipt for the payroll gift.
 const check=receipts.getByRole('form',{name:'Check annual receipt gifts'});
 await choose(check,/^Employee/,'Riley',/Riley Morgan/);
 await check.getByLabel(/Calendar year/).fill('2025');
 await button(check,'Check eligible gifts').click();
 await receipts.getByRole('table',{name:/^Eligible gifts for Riley Morgan in 2025/}).waitFor();
 await button(receipts,'Prepare annual receipt').click();
 const annual=(await send(page,root+'/annual-receipts',click(button(dialog('Prepare annual receipt'),'Prepare annual receipt')),201)).annualReceipt;
 assert.equal(annual.status,'prepared');
 assert.equal(annual.monetaryCents,2000);
 await button(receipts.page(),'Issue annual receipt').click();
 await confirmIssue(dialog('Issue annual receipt'));
 const annualIssued=(await send(page,`${root}/annual-receipts/${annual.annualReceiptId}/issue`,click(button(dialog('Issue annual receipt'),'Issue annual receipt')))).annualReceipt;
 assert.equal(annualIssued.status,'issued');
 await dialog('Issue annual receipt').waitFor({state:'detached'});
 await button(page,'Void annual receipt').waitFor();
 await focusKept(page,'after issuing an annual receipt');
 await downloadPdf(page,receipts,`${root}/annual-receipts/${annual.annualReceiptId}/pdf`);
 await noOverflow(page);

 // Giving statement: preview writes nothing, issue freezes it, a refund makes it out of date, replace brings it up to date.
 const extra=await recordGift(page,{donor:'Harbor',date:'2025-04-01',amount:'10.00',reference:'RCT-002'});
 await tab(page,'Statements').click();
 const statements=page.getByRole('tabpanel',{name:'Statements',exact:true});
 await statements.getByText('No statements yet').waitFor();
 const ask=statements.getByRole('form',{name:'Preview a statement'});
 await choose(ask,/^Donor/,'Harbor',/Harbor Arts/);
 await ask.locator('#fr-statement-year').fill('2025');
 const preview=await send(page,root+'/statements/preview',click(button(ask,'Preview statement')));
 assert.equal(preview.snapshot.cashCents,5567);
 assert.deepEqual(preview.blockers,[]);
 await statements.getByText('Preview. Nothing is saved until the statement is issued.').waitFor();
 await statements.getByText('Synthetic statement wording for tests only.').waitFor();
 await checkPanel(page,statements,{alignStart:true,allowStatusGlyphs:true,allowScrolledCells:true});
 await button(statements,'Issue statement').click();
 await checkPanel(page,dialog('Issue statement'));
 const statement=(await send(page,root+'/statements',click(button(dialog('Issue statement'),'Issue statement')),201)).statement;
 assert.equal(statement.status,'issued');
 await dialog('Issue statement').waitFor({state:'detached'});
 await statements.getByText(/^Issued \d{4}-\d{2}-\d{2}\.$/).waitFor();
 await focusKept(page,'after issuing a statement');

 await tab(page,'Gifts').click();
 await page.getByRole('button',{name:/^View gift of \$10\.00/}).click();
 await button(page,'Refund gift').click();
 await dialog('Refund gift').getByLabel(/^Reason/).fill('Synthetic refund');
 await dialog('Refund gift').getByLabel(/Refund date/).fill(new Date().toISOString().slice(0,10));
 await send(page,`${root}/gifts/${extra.giftId}/refund`,click(button(dialog('Refund gift'),'Refund gift')));
 await dialog('Refund gift').waitFor({state:'detached'});

 await tab(page,'Statements').click();
 await button(statements,/^View statement for Harbor Arts/).click();
 await statements.getByText(/^Out of date\./).waitFor();
 await checkPanel(page,statements,{alignStart:true,allowStatusGlyphs:true,allowScrolledCells:true});
 await button(statements,'Replace statement').click();
 const swap=dialog('Replace statement');
 await swap.getByLabel(/^Reason/).selectOption('gift_changed');
 const replaced=(await send(page,`${root}/statements/${statement.statementId}/reissue`,click(button(swap,'Replace statement')),201)).statement;
 assert.equal(replaced.cashCents,4567);
 await swap.waitFor({state:'detached'});
 await statements.getByText('This statement replaces an earlier one.').waitFor();
 await focusKept(page,'after replacing a statement');
 await downloadPdf(page,statements,`${root}/statements/${replaced.statementId}/pdf`);
 await noOverflow(page);

 // Reconciliation: the on-screen total is the server's, and the downloaded file is the one the screen names.
 await tab(page,'Overview').click();
 const overview=page.getByRole('tabpanel',{name:'Overview',exact:true});
 const period=overview.getByRole('form',{name:'Prepare a reconciliation export'});
 await period.locator('#fr-reconciliation-year').fill('2025');
 const exported=await send(page,root+'/reconciliation-export',click(button(period,'Prepare export')));
 assert.equal(exported.manifest.status,'matched');
 assert.equal(exported.manifest.totals.postedCashCents,6567);
 await overview.getByText('Matched. No exceptions.').waitFor();
 await overview.getByText('$65.67').first().waitFor();
 const downloading=page.waitForEvent('download');
 await overview.getByRole('button',{name:'Download reconciliation-calendar-2025.csv'}).click();
 const file=await readFile(await (await downloading).path());
 assert.equal(createHash('sha256').update(file).digest('hex'),exported.manifest.csvSha256);
 await checkPanel(page,overview,{alignStart:true,allowStatusGlyphs:true,allowScrolledCells:true});
 await noOverflow(page);

 // A viewer reads the register and the receipt but has no write control, and the server refuses writes.
 await navigate(viewer,mobile,'Fundraising Read-only');
 await tab(viewer,'Statements').click();
 const seen=viewer.getByRole('tabpanel',{name:'Statements',exact:true});
 await seen.getByRole('button',{name:/^View statement for Harbor Arts/}).first().click();
 await button(seen,'Back to statements').waitFor();
 await seen.getByText('Money given').waitFor();
 assert.equal(await button(seen,'Void statement').count(),0);
 assert.equal(await button(seen,'Replace statement').count(),0);
 await tab(viewer,'Receipts').click();
 const view=viewer.getByRole('tabpanel',{name:'Receipts',exact:true});
 await view.getByRole('button',{name:`View receipt ${second.receiptNumber}`,exact:true}).click();
 await button(viewer,'Back to receipts').waitFor();
 assert.equal(await button(viewer,'Void receipt').count(),0);
 assert.equal(await button(viewer,'Issue receipt').count(),0);
 assert.equal(await button(viewer,'Download PDF').count(),0);
 const denied=await viewer.evaluate(async id=>{
  const me=await (await fetch('/api/auth/me')).json();
  const headers={'Content-Type':'application/json','X-CSRF-Token':me.csrfToken};
  return [me.membership.role,(await fetch(`/api/fundraising/receipts/${id}/void`,{method:'POST',headers,body:JSON.stringify({expectedVersion:2,reason:'x'})})).status,
   (await fetch(`/api/fundraising/statements`,{method:'POST',headers,body:'{}'})).status,
   (await fetch(`/api/fundraising/reconciliation-export`,{method:'POST',headers,body:JSON.stringify({basis:'calendar',year:2025})})).status,
   (await fetch(`/api/fundraising/receipts/${id}/pdf`,{method:'POST',headers})).status];
 },next.receiptId);
 assert.deepEqual(denied,['viewer',403,403,403,403]);
 await noOverflow(viewer);
 return {prepared:true,issued:true,voided:true,replaced:true,annualIssued:true,statement:true,pdf:true,outOfDate:true,reconciliation:true,keyboardDialog:true,axe:true,viewerDenied:true,noOverflow:true};
}

export function runFundraisingReceipts(options){
 return runWorkspace(options,exercise,{includeFundraising:true});
}
