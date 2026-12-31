import {reminderCycle} from './grants-worker.mjs';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {chromium} from 'playwright-core';
import {login,noOverflow,responseFor} from './core-journey.mjs';
import {createProductionHarness} from './production-harness.mjs';
import {closeCoreAcceptance} from './core-acceptance.mjs';

const axeSource=readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'),'utf8');
const button=(page,name)=>page.getByRole('button',{name,exact:true});
async function navigate(page,mobile,label){
 if(mobile)await button(page,'Menu, open navigation').click();
 await button(page.getByRole('navigation',{name:'Workspace sections'}),label).press('Enter');
}
// Axe cannot measure a text node that is only a symbol. Status badges carry one, hidden from assistive technology and
// drawn in the same colour as the label beside it, so that one incomplete result is dispositioned here and no other.
const isStatusGlyph=(row,node)=>row.id==='color-contrast'&&/^\.is-[a-z-]+ > span\[aria-hidden="true"\]$/.test(String(node.target))&&/only non-text characters/.test(node.failureSummary);

async function checkPanel(page,panel,{alignStart=false,allowStatusGlyphs=false,allowScrolledCells=false}={}){
 if(alignStart)await panel.evaluate(async node=>{
  await document.fonts.ready;
  await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  // Dashboard starts at the top of the page. Reset scroll after route focus
  // instead of positioning its very tall region underneath sticky controls.
  if(node.classList.contains('operating-brief'))window.scrollTo({top:0,behavior:'instant'});
  else{
   node.style.scrollMarginTop='108px';
   node.scrollIntoView({block:'start',behavior:'instant'});
   node.style.removeProperty('scroll-margin-top');
  }
  await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
 });
 // With the page behind scrolled, axe places its sticky header over a modal dialog that the browser draws on top of
 // everything, and then cannot measure contrast. Measure from the top of the page so nothing has to be excused.
 else if(await panel.evaluate(node=>node.matches(':modal')))await page.evaluate(()=>window.scrollTo({top:0,behavior:'instant'}));
 else await panel.scrollIntoViewIfNeeded();
 await page.evaluate(axeSource);
 const failures=await panel.evaluate(async element=>{
  const result=await window.axe.run(element,{runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21aa']}});
  // A wide data table scrolls sideways inside its wrapper at 320 px (allowed by WCAG 1.4.10), and axe cannot measure
  // the clipped cells. Mark only nodes whose wrapper really does scroll, so anything else obscured still fails.
  for(const row of result.incomplete)for(const node of row.nodes){
   const wrap=document.querySelector(node.target[0])?.closest('.fr-table-wrap,.report-table-wrap');
   node.scrolled=Boolean(wrap)&&wrap.scrollWidth>wrap.clientWidth&&/partially obscured/.test(node.failureSummary);
  }
  return {violations:result.violations,incomplete:result.incomplete};
 });
 const listed=[...failures.violations.map(row=>[row.id,row.nodes]),
  ...failures.incomplete.map(row=>[row.id,row.nodes.filter(node=>!(allowStatusGlyphs&&isStatusGlyph(row,node))&&!(allowScrolledCells&&row.id==='color-contrast'&&node.scrolled))])]
  .filter(([,nodes])=>nodes.length).map(([id,nodes])=>[id,nodes.map(node=>[node.target,node.failureSummary])]);
 assert.deepEqual(listed,[]);
 await noOverflow(page);
}

async function createParty(page, type, displayName) {
  await page.getByRole('button', {name: 'Add relationship', exact: true}).click();
  const form = page.getByRole('form', {name: 'Add relationship', exact: true});
  await form.getByRole('combobox', {name: 'Relationship type', exact: true}).selectOption(type);
  await form.getByLabel('Display name', {exact: true}).fill(displayName);
  if (type === 'person') {
    await form.getByLabel('First name', {exact: true}).fill('Élodie');
    await form.getByLabel('Last name', {exact: true}).fill('王');
  } else await form.getByLabel('Legal name', {exact: true}).fill(`${displayName} legal`);
  const pending = responseFor(page, type === 'person' ? '/api/crm/people' : '/api/crm/organizations', 'POST');
  await form.getByRole('button', {name: 'Create relationship', exact: true}).click();
  const response=await pending;assert.equal(response.status(),201);const {party}=await response.json();
  await page.getByRole('heading', {name: party.displayName, exact: true}).waitFor();
  return party;
}
export async function runWorkspace({root,chrome},workspace,{deliverInvitation=null,invitationDelivery=null,crossTenantViewer=false,includeStaff=false,localInbox=false,includeSales=false,includeFundraising=false,includeGrants=false,includeEvents=false,includePayments=false,paymentsTestOnly=false,includeIntelligence=false,includeMembership=false,includeService=false,includeMarketing=false,marketingTestOnly=false,includeVolunteer=false,includeStaffPage=false,includeHelper=false,grantWorker=false,failOnConsoleError=false,configureDocuments=null,viewports=['desktop','mobile'],quickbooks=null,quickbooksFetch,answeredOrigins=[]}={}){
 let browser,cleanup,schemaVersion;
 const journeys=[];
 try{
  const harness=await createProductionHarness(root,fn=>{cleanup=fn;},{deliverInvitation,invitationDelivery,includeStaff,localInbox,includeSales,includeFundraising,includeGrants,includeEvents,includePayments,paymentsTestOnly,includeIntelligence,includeMembership,includeService,includeMarketing,marketingTestOnly,includeVolunteer,includeHelper,configureDocuments,quickbooks,quickbooksFetch});
  schemaVersion=harness.schemaVersion;
  browser=await chromium.launch({executablePath:chrome,headless:true,args:['--disable-background-networking','--ignore-certificate-errors','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  for(const viewport of viewports){
   const mobile=viewport==='mobile',account=harness.accounts[viewport],errors=[];
   const recipient=crossTenantViewer?harness.accounts[mobile?'desktop':'mobile']:account;
   const open=async role=>{
    const context=await browser.newContext({viewport:mobile?{width:320,height:844}:{width:1440,height:900},isMobile:mobile,hasTouch:mobile,ignoreHTTPSErrors:true,serviceWorkers:'block'});
    context.setDefaultTimeout(10000);
    const page=await context.newPage();
    page.on('pageerror',err=>errors.push(err.message));
    // The signed-out probe of /api/auth/me answers 401 before every sign-in.
    if(failOnConsoleError)page.on('console',message=>{if(message.type()==='error'&&!(message.location().url.endsWith('/api/auth/me')&&message.text().includes('401')))errors.push(`${message.text()} ${message.location().url}`);});
    page.on('request',req=>{const {origin}=new URL(req.url());if(origin!==harness.origin&&!answeredOrigins.includes(origin))errors.push('nonlocal request');});
    page.on('response',res=>{if(res.status()>=500)errors.push('server error');});
    await login(page,harness.origin,role==='viewer'?recipient.viewer:account[role],role);
    return page;
   };
   const owner=await open('owner'),viewer=await open('viewer'),helper=includeHelper?await open('helper'):null,staff=includeStaffPage?await open('staff'):null;
   try{
    journeys.push({viewport,...await workspace(owner,viewer,account,mobile,recipient,harness.inbox,grantWorker?reminderCycle(harness.tenantPool,account.tenantId):null,helper,staff,harness)});
    assert.deepEqual(errors,[]);
   }catch(error){
    // A screen that never appears is often explained by a page error, which the assert above would not reach.
    if(errors.length)console.error('Page errors before the failure:',errors);
    throw error;
   }finally{await owner.context().close();await viewer.context().close();await helper?.context().close();await staff?.context().close();}
  }
 }finally{await closeCoreAcceptance(browser,cleanup);}
 return {journeys,cleanup:true,schemaVersion};
}

// A tall window for the axe pass, at the same width. axe cannot measure a dialog that is scrolled, or one opened over
// a page scrolled far down: it reports the text as overlapped by another element.
async function checkDialog(page,form){
 const size=page.viewportSize();
 await page.setViewportSize({width:size.width,height:2000});
 await checkPanel(page,form);
 await page.setViewportSize(size);
}
export {button,navigate,checkPanel,checkDialog,createParty};
