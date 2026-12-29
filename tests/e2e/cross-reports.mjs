import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright-core';
import {createPostgresPool} from '../../server/persistence/index.js';
import {closeCoreAcceptance} from './core-acceptance.mjs';
import {login,noOverflow,responseFor} from './core-journey.mjs';
import {button,checkPanel,navigate} from './core-workspace-browser.mjs';
import {createProductionHarness,localDatabaseUrl} from './production-harness.mjs';

// Reports, "Across modules": an owner runs one question and exports it, meets a form error, and a viewer is offered
// only what that role may read. Real UI, API and PostgreSQL; the three records behind the answer are seeded.
const day=ago=>new Date(Date.now()-ago*86_400_000).toISOString().slice(0,10);
const FORMULA='=HYPERLINK(1)';
const MEMBERS='Which members also gave in this period?',EVENT='Who came to this event and gave within the days you choose?';

async function seed(harness,account){
 const url=localDatabaseUrl();url.pathname='/'+harness.database;
 const admin=createPostgresPool({connectionString:url.toString(),max:1,statementTimeoutMs:60_000});
 const tenant_id=account.tenantId,actor=account.owner.identityId,party_id=randomUUID(),plan_id=randomUUID();
 try{await admin.withAdminSession(async db=>{
  const put=(table,row)=>db.query(`INSERT INTO ${table}(${Object.keys(row)}) VALUES(${Object.keys(row).map((_,index)=>'$'+(index+1))})`,Object.values(row));
  await db.query("SET session_replication_role='replica'");
  try{
   await put('parties',{tenant_id,party_id,party_type:'person',display_name:FORMULA,status:'active'});
   await put('fundraising_gifts',{tenant_id,gift_id:randomUUID(),party_id,gift_date:day(0),amount_cents:1250,currency:'USD',gift_type:'cash',payment_method:'check',recorded_by_identity_id:actor});
   await put('membership_plans',{tenant_id,plan_id,version:1,name:'Friends',description:'Seeded',active:true,actor_identity_id:actor,request_id:randomUUID()});
   await put('membership_terms',{tenant_id,enrollment_id:randomUUID(),version:1,action:'enroll',plan_id,plan_version:1,party_id,party_version:1,
    starts_on:day(30),ends_on:day(-300),reason:'Seeded',actor_identity_id:actor,request_id:randomUUID()});
  }finally{await db.query("SET session_replication_role='origin'");}
 });}finally{await admin.end();}
}

async function openSection(page,mobile){
 await navigate(page,mobile,'Reports & data');
 const section=page.getByRole('region',{name:'Across modules',exact:true});
 await section.getByRole('radio').first().waitFor();
 return section;
}

// On a phone the action bar stays at the bottom of the window, and the audit cannot judge what it covers. The same
// width in a taller window shows the whole section at once.
async function accessible(page,section){
 const size=page.viewportSize();
 await page.setViewportSize({width:size.width,height:2400});
 try{await checkPanel(page,section,{alignStart:true,allowScrolledCells:true});}finally{await page.setViewportSize(size);}
}

async function owner(page,mobile){
 const section=await openSection(page,mobile);
 assert.equal(await section.getByRole('radio').count(),5);
 // Keyboard only: the chosen question, then Enter on the button.
 const members=section.getByRole('radio',{name:MEMBERS});
 await members.focus();
 await page.keyboard.press('ArrowDown');
 assert.equal(await section.getByRole('radio',{name:EVENT}).isChecked(),true);
 await button(section,'Run report').press('Enter');
 const problem=section.getByRole('alert');
 await problem.and(page.locator(':focus')).waitFor();
 assert.match(await problem.innerText(),/Choose an event/);
 assert.equal(await section.getByLabel('Event',{exact:true}).getAttribute('aria-invalid'),'true');
 await accessible(page,section);
 await section.getByRole('radio',{name:EVENT}).focus();
 await page.keyboard.press('ArrowUp');
 assert.equal(await members.isChecked(),true);
 const running=responseFor(page,'/api/crm/cross-reports/members_giving/run','POST');
 await button(section,'Run report').press('Enter');
 assert.equal((await running).status(),200);
 const table=section.getByRole('table',{name:'Members who gave'});
 await table.getByRole('rowheader',{name:FORMULA,exact:true}).waitFor();
 await table.getByRole('cell',{name:'USD 12.50',exact:true}).waitFor();
 await section.getByRole('status').filter({hasText:'1 row.'}).waitFor();
 await accessible(page,section);
 const downloading=page.waitForEvent('download');
 await button(section,'Export CSV').press('Enter');
 const download=await downloading;
 assert.equal(download.suggestedFilename(),'wimblo-members_giving.csv');
 const lines=(await readFile(await download.path(),'utf8')).split('\r\n');
 assert.ok(lines[0].startsWith('personName,personId,'),lines[0]);
 assert.ok(lines[1].startsWith(`'${FORMULA},`),lines[1]);
 await noOverflow(page);
}

async function viewer(page,mobile){
 const section=await openSection(page,mobile);
 assert.equal(await section.getByRole('radio').count(),1,'A viewer is offered only the event question');
 assert.equal(await section.getByRole('radio',{name:EVENT}).isChecked(),true);
 assert.equal(await button(section,'Export CSV').count(),0);
 const refused=await page.evaluate(async body=>{
  const {csrfToken}=await (await fetch('/api/auth/me')).json();
  const response=await fetch('/api/crm/cross-reports/members_giving/run',{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':csrfToken},body:JSON.stringify(body)});
  return {status:response.status,body:await response.json()};
 },{from:day(30),to:day(0)});
 assert.deepEqual(refused,{status:403,body:{error:'This could not be done. Refresh the page, check what you entered and try again. If it still fails, ask your workspace owner.',code:'REQUEST_REFUSED'}});
 await accessible(page,section);
}

export async function runCrossReports({root,chrome}){
 let browser,cleanup,schemaVersion;
 const journeys=[];
 try{
  const harness=await createProductionHarness(root,fn=>{cleanup=fn;},{includeEvents:true,includeFundraising:true,includeMembership:true,includeVolunteer:true,includePayments:true});
  schemaVersion=harness.schemaVersion;
  browser=await chromium.launch({executablePath:chrome,headless:true,args:['--disable-background-networking','--ignore-certificate-errors','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  for(const viewport of ['desktop','mobile']){
   const mobile=viewport==='mobile',account=harness.accounts[viewport],errors=[];
   await seed(harness,account);
   const open=async role=>{
    const context=await browser.newContext({viewport:mobile?{width:320,height:844}:{width:1440,height:900},isMobile:mobile,hasTouch:mobile,ignoreHTTPSErrors:true,serviceWorkers:'block'});
    context.setDefaultTimeout(10000);
    const page=await context.newPage();
    page.on('pageerror',error=>errors.push(error.message));
    page.on('request',request=>{const url=new URL(request.url());if(url.protocol!=='blob:'&&url.origin!==harness.origin)errors.push('nonlocal request');});
    page.on('response',response=>{if(response.status()>=500)errors.push('server error');});
    await login(page,harness.origin,account[role],role);
    return page;
   };
   const first=await open('owner'),second=await open('viewer');
   try{
    await owner(first,mobile);await viewer(second,mobile);
    assert.deepEqual(errors,[]);
    journeys.push({viewport,ownerRunAndExport:true,formError:true,keyboard:true,viewerRefused:true,accessibility:true});
   }finally{await first.context().close();await second.context().close();}
  }
 }finally{await closeCoreAcceptance(browser,cleanup);}
 return {journeys,cleanup:true,schemaVersion};
}
