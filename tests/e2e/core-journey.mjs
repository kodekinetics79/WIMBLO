import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {chromium} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createProductionHarness} from './production-harness.mjs';

const viewports=[{name:'desktop',width:1440,height:900},{name:'mobile',width:390,height:844}];
const excluded=['sales','fundraising','grants','marketing','volunteer','other capability packs in core-only journeys'];
const responseFor=(page,path,method)=>page.waitForResponse(response=>new URL(response.url()).pathname===path&&response.request().method()===method);
export {responseFor,noOverflow,login,openPeople,logout};
async function noOverflow(page){
 const overflow=await page.evaluate(()=>({width:document.documentElement.scrollWidth,viewport:innerWidth,items:[...document.querySelectorAll('main *')].map(element=>({tag:element.tagName,class:element.className,right:Math.round(element.getBoundingClientRect().right),width:Math.round(element.getBoundingClientRect().width)})).filter(item=>item.right>innerWidth+1).slice(0,8)}));
 assert.ok(overflow.width<=page.viewportSize().width&&overflow.viewport<=page.viewportSize().width,`Horizontal overflow at ${page.viewportSize().width}px: ${JSON.stringify(overflow)}`);
}
async function relationshipLayout(page){
 const original=page.viewportSize(),measurements=[];
 try{
  for(const key of ['edit','contact','activity','task','note','owner'])await page.locator(`[data-action="${key}"]`).click();
  for(const width of [320,390,701,768,900,1024,1440]){
   await page.setViewportSize({width,height:900});
   await noOverflow(page);
   const cards=await page.locator('.relationship-workflows form').evaluateAll(forms=>forms.map(form=>{
    const rect=form.getBoundingClientRect();
    return {name:form.getAttribute('aria-label'),width:rect.width,controlsFit:[...form.querySelectorAll('input,select,textarea,button')].every(control=>{const bounds=control.getBoundingClientRect();return bounds.left>=rect.left&&bounds.right<=rect.right+1;})};
   }));
   assert.equal(cards.length,6,'All six relationship action forms render once opened; private documents have their own workspace');
   for(const card of cards){
    assert.ok(card.width>=240,`${width}px: ${card.name} collapsed to ${card.width}px`);
    assert.equal(card.controlsFit,true,`${width}px: controls escape ${card.name}`);
   }
   measurements.push({width,minFormWidth:Math.round(Math.min(...cards.map(card=>card.width)))});
  }
 }finally{await page.setViewportSize(original);}
 return measurements;
}
// The menu button also holds a few words of help, so compare its name alone.
const currentSection=page=>page.locator('nav [aria-current=page] > span:first-child').evaluate(el=>el.firstChild.textContent);
async function historyNavigation(page,origin,mobile){
 const routes={home:{label:'Home',heading:/^Welcome/},people:{label:'People & organizations',heading:'People & organizations'},reports:{label:'Reports & data',heading:'Reports & data exchange'}};
 async function check(key){
  await page.getByRole('heading',{name:routes[key].heading,exact:true}).waitFor();
  assert.equal(new URL(page.url()).searchParams.get('view'),key==='home'?null:key);
  assert.equal(await currentSection(page),routes[key].label);
  // The page takes focus; returning to a person's record then moves it to their name once that loads.
  await page.waitForFunction(()=>document.activeElement.matches('#production-main,#production-main h2[tabindex="-1"]'));
  if(mobile)assert.equal(await page.getByRole('button',{name:'Menu, open navigation',exact:true}).getAttribute('aria-expanded'),'false');
 }
 async function navigate(key){
  if(mobile)await page.getByRole('button',{name:'Menu, open navigation',exact:true}).click();
  await page.getByRole('navigation',{name:'Workspace sections'}).getByRole('button',{name:routes[key].label,exact:true}).click();
  await check(key);
 }
 await navigate('home');await navigate('people');await navigate('reports');
 const length=await page.evaluate(()=>history.length);
 for(const key of ['people','home']){await page.goBack();await check(key);}
 for(const key of ['people','reports']){await page.goForward();await check(key);}
 assert.equal(await page.evaluate(()=>history.length),length,'History traversal must not push extra entries');
 // Real document loads exercise invalid and unavailable route admission without substituting API data.
 for(const view of ['unknown-view','marketing']){
  await page.goto(`${origin}/?view=${view}`);
  await page.getByRole('heading',{name:routes.home.heading,exact:true}).waitFor();
  assert.equal(await currentSection(page),routes.home.label);
  await navigate('people');
  await page.goBack();await check('home');
 }
 await navigate('people');
}
async function login(page,origin,account,role){
 await page.goto(origin);
 await page.getByRole('heading',{name:'Sign in to Wimblo',exact:true}).waitFor();
 await noOverflow(page);
 await page.getByLabel('Email address',{exact:true}).fill(account.email);
 await page.getByLabel('Password',{exact:true}).fill(account.password);
 const passwordResponse=responseFor(page,'/api/auth/login','POST');
 await page.getByRole('button',{name:'Enter workspace',exact:true}).click();
 const password=await passwordResponse;
 assert.equal(password.status(),200);
 assert.equal((await password.json()).mfaRequired,true);
 await page.getByLabel('Authenticator or recovery code',{exact:true}).fill(totp(account.secret,Date.now()));
 const mfaResponse=responseFor(page,'/api/auth/mfa/verify','POST');
 await page.getByRole('button',{name:'Verify and continue',exact:true}).click();
 assert.equal((await mfaResponse).status(),200,'Real MFA challenge must succeed');
 await page.getByRole('heading',{name:role==='helper'?'Event check-in':/^Welcome/,exact:true}).waitFor();
 const session=await page.evaluate(async()=>{const response=await fetch('/api/auth/me');return {status:response.status,body:await response.json()};});
 assert.equal(session.status,200);
 assert.equal(session.body.identity.identityId,account.identityId);
 assert.equal(session.body.membership.role,role);
 assert.ok(session.body.mfaVerifiedAt);
 assert.ok((await page.context().cookies()).some(cookie=>cookie.name==='wimblo_session'&&cookie.secure&&cookie.httpOnly),'Sign-in must establish a secure HttpOnly session');
 await noOverflow(page);
}
async function openPeople(page,mobile){
 if(mobile)await page.getByRole('button',{name:'Menu, open navigation',exact:true}).click();
 const navigation=page.getByRole('navigation',{name:'Workspace sections'});
 assert.equal(await navigation.getByRole('button',{name:/marketing|volunteer/i}).count(),0,'Modules not enabled in the core-only harness must not become navigation destinations');
 await navigation.getByRole('button',{name:'People & organizations',exact:true}).click();
 await page.getByRole('heading',{name:'People & organizations',exact:true}).waitFor();
 await noOverflow(page);
}
async function logout(page,mobile){
 if(mobile)await page.getByRole('button',{name:'Menu, open navigation',exact:true}).click();
 const response=responseFor(page,'/api/auth/logout','POST');
 await page.getByRole('button',{name:'Sign out',exact:true}).click();
 assert.equal((await response).status(),200);
 await page.getByRole('heading',{name:'Sign in to Wimblo',exact:true}).waitFor();
 const status=await page.evaluate(async()=>(await fetch('/api/crm/parties')).status);
 assert.equal(status,401,'Logout must revoke access to saved CRM data');
}
async function persisted(harness,account,party,displayName,type){
 const result=await harness.tenantPool.withTenantSession(account.tenantId,async session=>{
  const records=await session.query('SELECT party_id,party_type,display_name,version FROM parties WHERE party_id=$1',[party.partyId]);
  const details=await session.query(type==='person'?'SELECT first_name,last_name FROM people WHERE party_id=$1':'SELECT legal_name FROM organizations WHERE party_id=$1',[party.partyId]);
  const events=await session.query('SELECT action,actor_identity_id FROM party_events WHERE target_id=$1',[party.partyId]);
  const count=await session.query('SELECT count(*)::int AS count FROM parties');
  return {records:records.rows,details:details.rows,events:events.rows,count:count.rows[0].count};
 });
 assert.deepEqual(result.records,[{party_id:party.partyId,party_type:type,display_name:displayName,version:1}]);
 assert.deepEqual(result.details,type==='person'?[{first_name:'Browser',last_name:displayName}]:[{legal_name:displayName}]);
 assert.deepEqual(result.events,[{action:'party.created',actor_identity_id:account.owner.identityId}]);
 assert.equal(result.count,1,'No seeded or unauthorized extra business records');
}

export async function runCoreJourney({root,chrome}){
 let harness,browser,cleanupHarness;
 const journeys=[];
 let stopping=false;
 const interrupted=async()=>{
  if(stopping)return;stopping=true;
  try{await browser?.close();await cleanupHarness?.();}catch(error){console.error(`Product E2E cleanup: ${error.message}`);}
  process.exit(130);
 };
 process.once('SIGINT',interrupted);process.once('SIGTERM',interrupted);
 try{
  console.log('Product E2E: building local production app with disposable PostgreSQL; scope=admitted-core only.');
  harness=await createProductionHarness(root,cleanup=>{cleanupHarness=cleanup;});
  browser=await chromium.launch({executablePath:chrome,headless:true,args:['--disable-background-networking','--ignore-certificate-errors','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  for(const viewport of viewports){
   const mobile=viewport.name==='mobile',account=harness.accounts[viewport.name];
   const type=mobile?'organization':'person',displayName=`Browser ${viewport.name} ${randomUUID()}`;
   const context=await browser.newContext({viewport:{width:viewport.width,height:viewport.height},isMobile:mobile,hasTouch:mobile,ignoreHTTPSErrors:true,serviceWorkers:'block'});
   context.setDefaultTimeout(15_000);
   const errors=[],remoteRequests=[],serverErrors=[];
   context.on('page',page=>{
    page.on('pageerror',error=>errors.push(error.message));
    page.on('request',request=>{if(new URL(request.url()).origin!==harness.origin)remoteRequests.push(request.url());});
    page.on('response',response=>{if(response.status()>=500)serverErrors.push(`${response.status()} ${new URL(response.url()).pathname}`);});
   });
   try{
    console.log(`Product E2E: ${viewport.name} ${viewport.width}x${viewport.height}: password + TOTP, UI create, reload, viewer deny.`);
    const page=await context.newPage();
    await login(page,harness.origin,account.owner,'owner');
    await openPeople(page,mobile);
    await page.getByRole('heading',{name:'No relationships yet',exact:true}).waitFor();
    await page.getByRole('button',{name:'Add relationship',exact:true}).click();
    const form=page.getByRole('form',{name:'Add relationship',exact:true});
    await form.getByLabel('Relationship type').selectOption(type);
    await form.getByLabel('Display name',{exact:true}).fill(displayName);
    if(type==='person'){
     await form.getByLabel('First name',{exact:true}).fill('Browser');
     await form.getByLabel('Last name',{exact:true}).fill(displayName);
    }else await form.getByLabel('Legal name',{exact:true}).fill(displayName);
    await noOverflow(page);
    const invalidName=displayName.padEnd(201,'x');
    await form.getByLabel('Display name',{exact:true}).fill(invalidName);
    const refused=responseFor(page,type==='person'?'/api/crm/people':'/api/crm/organizations','POST');
    await form.getByRole('button',{name:'Create relationship',exact:true}).focus();
    await page.keyboard.press('Enter');
    assert.equal((await refused).status(),400,'Production validation must reject an overlong display name');
    await form.getByRole('alert').waitFor();
    assert.equal(await form.getByLabel('Display name',{exact:true}).inputValue(),invalidName,'Rejected creation retains the draft');
    assert.equal(await page.getByRole('status').filter({hasText:'Relationship created:'}).count(),0,'Rejected creation must not announce success');
    await form.getByLabel('Display name',{exact:true}).fill(displayName);
    const creation=responseFor(page,type==='person'?'/api/crm/people':'/api/crm/organizations','POST');
    await form.getByRole('button',{name:'Create relationship',exact:true}).focus();
    await page.keyboard.press('Enter');
    const response=await creation;
    assert.equal(response.status(),201,`UI create failed: ${await response.text()}`);
    const {party}=await response.json();
    assert.equal(party.displayName,displayName);
    assert.equal(party.partyType,type);
    await page.getByRole('heading',{name:displayName,exact:true}).waitFor();
    await page.waitForFunction(name=>document.activeElement.tagName==='H2'&&document.activeElement.textContent===name,displayName);
    await page.getByRole('status').filter({hasText:`Relationship created: ${displayName}`}).waitFor();
    // Editing a field must not retrigger the creation focus effect on an ordinary rerender.
    await page.locator('[data-action="edit"]').click();
    const editName=page.getByRole('form',{name:'Edit relationship',exact:true}).getByLabel('Display name',{exact:true});
    await editName.fill(displayName+' draft');
    assert.equal(await editName.evaluate(element=>element===document.activeElement),true);
    await editName.fill(displayName);
    const layout=await relationshipLayout(page);
    await noOverflow(page);
    await persisted(harness,account,party,displayName,type);
    const restored=responseFor(page,'/api/crm/parties','GET');
    await page.reload();
    const reloadResponse=await restored;
    assert.equal(reloadResponse.status(),200);
    assert.ok((await reloadResponse.json()).parties.some(item=>item.partyId===party.partyId&&item.displayName===displayName));
    await page.getByRole('heading',{name:displayName,exact:true}).waitFor();
    await page.locator('[data-action="edit"]').click();
    assert.equal(await page.getByRole('form',{name:'Edit relationship',exact:true}).getByLabel('Display name',{exact:true}).inputValue(),displayName);
    await noOverflow(page);
    await historyNavigation(page,harness.origin,mobile);
    await logout(page,mobile);
    await login(page,harness.origin,account.viewer,'viewer');
    await openPeople(page,mobile);
    await page.getByRole('heading',{name:displayName,exact:true}).waitFor();
    await page.getByText('This relationship is read-only.',{exact:true}).waitFor();
    assert.equal(await page.getByRole('button',{name:'Add relationship',exact:true}).count(),0);
    assert.equal(await page.getByRole('form',{name:'Edit relationship',exact:true}).count(),0);
    // Exercise the server guard from the authenticated viewer browser with VALID CSRF. A missing-CSRF
    // refusal would not prove role enforcement. These are real fetches, never intercepted fixtures.
    const denied=await page.evaluate(async({partyId,displayName,type})=>{
     const me=await fetch('/api/auth/me').then(response=>response.json());
     const headers={'Content-Type':'application/json','X-CSRF-Token':me.csrfToken};
     const body=type==='person'?{displayName,firstName:'Forbidden',lastName:'Viewer'}:{displayName,legalName:displayName};
     const create=await fetch(type==='person'?'/api/crm/people':'/api/crm/organizations',{method:'POST',headers,body:JSON.stringify(body)});
     const update=await fetch(`/api/crm/parties/${partyId}`,{method:'PATCH',headers,body:JSON.stringify({displayName,expectedVersion:1})});
     return {role:me.membership.role,csrfPresent:Boolean(me.csrfToken),create:create.status,update:update.status};
    },{partyId:party.partyId,displayName:`Denied ${randomUUID()}`,type});
    assert.deepEqual(denied,{role:'viewer',csrfPresent:true,create:403,update:403});
    await persisted(harness,account,party,displayName,type);
    await page.reload();
    await page.getByRole('heading',{name:displayName,exact:true}).waitFor();
    await noOverflow(page);
    await logout(page,mobile);
    assert.deepEqual(errors,[],'Browser runtime errors');
    assert.deepEqual(serverErrors,[],'Unexpected server failures');
    assert.deepEqual(remoteRequests,[],'Only the local production application may be requested');
    journeys.push({viewport:viewport.name,width:viewport.width,height:viewport.height,partyType:type,partyId:party.partyId,passwordLogin:true,mfaLogin:true,createParty:true,reloadPersistence:true,databasePersistence:true,auditActor:true,viewerRead:true,viewerWriteDenied:true,logout:true,noOverflow:true,rejectedCreationRetainsDraft:true,keyboardCreationFeedback:true,historyNavigation:true,layout});
   }finally{await context.close();}
  }
  assert.equal(harness.securityEvents.filter(event=>event.status>=500).length,0,'Production runtime logged a server error');
 }finally{
  try{await browser?.close();}finally{
   try{await cleanupHarness?.();}finally{process.removeListener('SIGINT',interrupted);process.removeListener('SIGTERM',interrupted);}
  }
 }
 return {mode:'journey',scope:'admitted-core',excluded,schemaVersion:harness.schemaVersion,database:harness.database,journeys,cleanup:true};
}
