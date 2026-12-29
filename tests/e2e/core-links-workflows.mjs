import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {chromium} from 'playwright-core';
import {createProductionHarness} from './production-harness.mjs';
import {closeCoreAcceptance} from './core-acceptance.mjs';
import {login,openPeople,responseFor,noOverflow} from './core-journey.mjs';

const section=page=>page.getByRole('region',{name:'Relationship links',exact:true});
const row=(page,id)=>section(page).locator(`[data-relationship-id="${id}"]`);
async function result(pending,status){const response=await pending,body=await response.json();assert.equal(response.status(),status,JSON.stringify(body));return body;}
async function selectParty(page,party){
 await page.locator('.party-list').getByRole('button').filter({hasText:party.displayName}).click();
 await page.getByRole('heading',{name:party.displayName,exact:true}).waitFor();
 await section(page).getByRole('button',{name:'Reload links',exact:true}).waitFor();
}
async function createParty(page,type,name){
 await page.getByRole('button',{name:'Add relationship',exact:true}).click();
 const form=page.getByRole('form',{name:'Add relationship',exact:true});
 await form.getByLabel('Relationship type').selectOption(type);await form.getByLabel('Display name',{exact:true}).fill(name);
 if(type==='person'){await form.getByLabel('First name',{exact:true}).fill('Link');await form.getByLabel('Last name',{exact:true}).fill(name);}
 else await form.getByLabel('Legal name',{exact:true}).fill(name);
 const pending=responseFor(page,type==='person'?'/api/crm/people':'/api/crm/organizations','POST');
 await form.getByRole('button',{name:'Create relationship',exact:true}).click();const {party}=await result(pending,201);
 await page.getByRole('heading',{name,exact:true}).waitFor();return party;
}
async function createLink(page,toParty,{endDate='',expected=201}={}){
 const links=section(page),search=links.getByRole('form',{name:'Search link parties',exact:true});
 await search.getByLabel('Search parties',{exact:true}).fill(toParty.displayName);
 const pendingSearch=responseFor(page,'/api/crm/parties','GET');await search.getByRole('button',{name:'Search parties',exact:true}).click();
 const found=await result(pendingSearch,200);assert.ok(found.parties.some(item=>item.partyId===toParty.partyId));
 const form=links.getByRole('form',{name:'Create relationship link',exact:true});
 await form.getByRole('combobox',{name:'Linked party',exact:true}).selectOption(toParty.partyId);await form.getByRole('combobox',{name:'Link type',exact:true}).selectOption('employee');
 await form.getByLabel('Start date',{exact:true}).fill('2026-12-01');if(endDate)await form.getByLabel('End date (required for ended links)',{exact:true}).fill(endDate);
 const pending=responseFor(page,'/api/crm/relationships','POST');await form.getByRole('button',{name:'Create link',exact:true}).click();const body=await result(pending,expected);
 if(expected===201){await links.getByRole('status').filter({hasText:'Relationship link created.'}).waitFor();await row(page,body.relationship.relationshipId).waitFor();}
 return body.relationship;
}
async function change(page,link,status,{reason='Confirmed lifecycle change by owner',expected=200}={}){
 await row(page,link.relationshipId).getByRole('button',{name:status==='ended'?'End link':'Reactivate link',exact:true}).click();
 const form=section(page).getByRole('form',{name:'Change relationship link',exact:true});
 if(status==='ended')await form.getByLabel('End date',{exact:true}).fill('2026-12-18');
 await form.getByRole('textbox',{name:'Reason',exact:true}).fill(reason);
 return submitChange(page,link,status,expected);
}
async function submitChange(page,link,status,expected=200){
 const pending=responseFor(page,`/api/crm/relationships/${link.relationshipId}`,'PATCH');
 await section(page).getByRole('form',{name:'Change relationship link',exact:true}).getByRole('button',{name:status==='ended'?'Confirm end link':'Confirm reactivate link',exact:true}).click();
 const body=await result(pending,expected);
 if(expected===200){assert.equal(body.relationship.effectiveFrom,'2026-12-01');assert.equal(body.relationship.effectiveTo,status==='ended'?'2026-12-18':null);await row(page,link.relationshipId).getByText(new RegExp(`Version ${body.relationship.version}$`)).waitFor();}
 return body.relationship;
}
async function review(page){
 const form=section(page).getByRole('form',{name:'Change relationship link',exact:true});
 await form.getByRole('button',{name:'Reload links for review',exact:true}).click();
 await form.getByRole('button',{name:'I reviewed the current link',exact:true}).click();
}
async function facts(harness,account){
 return harness.tenantPool.withTenantSession(account.tenantId,async session=>({
  links:(await session.query('SELECT relationship_id,from_party_id,to_party_id,type,status,effective_from::text,effective_to::text,version FROM relationships ORDER BY relationship_id')).rows,
  events:(await session.query("SELECT target_id,action,actor_identity_id,details FROM party_events WHERE target_type='relationship' ORDER BY at,event_id")).rows,
  partyCount:(await session.query('SELECT count(*)::int AS count FROM parties')).rows[0].count
 }));
}

// Disposable, empty tenants; UI-created business records and real API mutations only.
export async function runCoreLinks({root,chrome}){
 let browser,harness,cleanupHarness,stopping=false;const journeys=[];
 const interrupted=async()=>{if(stopping)return;stopping=true;try{await closeCoreAcceptance(browser,cleanupHarness);}catch(error){console.error(`Core links cleanup: ${error.message}`);}process.exit(130);};
 process.once('SIGINT',interrupted);process.once('SIGTERM',interrupted);
 try{
  harness=await createProductionHarness(root,cleanup=>{cleanupHarness=cleanup;});
  browser=await chromium.launch({executablePath:chrome,headless:true,args:['--disable-background-networking','--ignore-certificate-errors','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  for(const viewport of [{name:'desktop',width:1440,height:900},{name:'mobile',width:390,height:844}]){
   console.log(`Core links: ${viewport.name}`);
   const mobile=viewport.name==='mobile',account=harness.accounts[viewport.name];
   const options={viewport:{width:viewport.width,height:viewport.height},isMobile:mobile,hasTouch:mobile,ignoreHTTPSErrors:true,serviceWorkers:'block'};
   const context=await browser.newContext(options);context.setDefaultTimeout(15_000);
   const errors=[],remote=[],serverErrors=[],writes=[];
   const observe=observed=>observed.on('page',page=>{
    page.on('pageerror',error=>errors.push(error.message));
    page.on('request',request=>{const url=new URL(request.url());if(url.origin!==harness.origin)remote.push(url.origin);if(request.method()==='PATCH'&&url.pathname.startsWith('/api/crm/relationships/'))writes.push(request.postDataJSON());});
    page.on('response',response=>{if(response.status()>=500)serverErrors.push(`${response.status()} ${new URL(response.url()).pathname}`);});
   });observe(context);
   try{
    assert.deepEqual(await facts(harness,account),{links:[],events:[],partyCount:0});
    const page=await context.newPage();await login(page,harness.origin,account.owner,'owner');await openPeople(page,mobile);
    const person=await createParty(page,'person',`Link person ${randomUUID()}`),organization=await createParty(page,'organization',`Link organization ${randomUUID()}`);
    await selectParty(page,person);await section(page).getByText('No relationship links saved.',{exact:true}).waitFor();
    let link=await createLink(page,organization);assert.equal(link.version,1);assert.equal(link.effectiveFrom,'2026-12-01','POST must return calendar dates');assert.equal(link.effectiveTo,null);assert.equal(link.fromPartyId,person.partyId);assert.equal(link.toPartyId,organization.partyId);
    await createLink(page,organization,{expected:409});
    const rejectedForm=section(page).getByRole('form',{name:'Create relationship link',exact:true});assert.equal(await rejectedForm.getByRole('combobox',{name:'Linked party',exact:true}).inputValue(),organization.partyId);assert.equal(await rejectedForm.getByLabel('Start date',{exact:true}).inputValue(),'2026-12-01');assert.equal(await section(page).getByRole('status').filter({hasText:'Relationship link created.'}).count(),0);
    console.log(`Core links: ${viewport.name} created and duplicate creation retained draft`);
    await noOverflow(page);await page.reload();await selectParty(page,person);await row(page,link.relationshipId).getByText('Outgoing · employee',{exact:true}).waitFor();
    await selectParty(page,organization);await row(page,link.relationshipId).getByText('Incoming · employee',{exact:true}).waitFor();await selectParty(page,person);
    // This tab retains version 1 while another authenticated tab ends/reactivates the link.
    const stale=await context.newPage();await stale.goto(page.url());await selectParty(stale,person);await row(stale,link.relationshipId).getByText(/Version 1$/).waitFor();
    const listed=await page.evaluate(async id=>(await fetch(`/api/crm/relationships?partyId=${id}&direction=both&limit=20&offset=0`).then(r=>r.json())).relationships,person.partyId);assert.equal(listed[0].effectiveFrom,'2026-12-01','GET must return calendar dates');
    link=await change(page,link,'ended');assert.equal(link.version,2);link=await change(page,link,'active');assert.equal(link.version,3);
    const reason='Preserved draft after concurrent link changes';
    await change(stale,link,'ended',{reason,expected:409});
    const editor=section(stale).getByRole('form',{name:'Change relationship link',exact:true});
    await section(stale).getByRole('alert').filter({hasText:'changed elsewhere'}).waitFor();
    assert.equal(await editor.getByRole('textbox',{name:'Reason',exact:true}).inputValue(),reason);assert.equal(await editor.getByLabel('End date',{exact:true}).inputValue(),'2026-12-18');
    assert.equal(await editor.getByRole('button',{name:'Confirm end link',exact:true}).isDisabled(),true);
    const beforeReview=writes.length;
    await editor.getByRole('button',{name:'Reload links for review',exact:true}).click();await editor.getByRole('button',{name:'I reviewed the current link',exact:true}).waitFor();
    assert.equal(writes.length,beforeReview,'Reload must not silently retry');assert.equal(await editor.getByRole('button',{name:'Confirm end link',exact:true}).isDisabled(),true);
    await editor.getByRole('button',{name:'I reviewed the current link',exact:true}).click();link=await submitChange(stale,link,'ended');assert.equal(link.version,4);assert.equal(writes.at(-1).expectedVersion,3);
    link=await change(stale,link,'active');assert.equal(link.version,5);await stale.close();console.log(`Core links: ${viewport.name} lifecycle and stale recovery passed`);
    await page.reload();await selectParty(page,person);await row(page,link.relationshipId).getByText(/Version 5$/).waitFor();
    // A competing active edge must prevent reactivation without losing the attempted reason.
    link=await change(page,link,'ended');assert.equal(link.version,6);
    let competing=await createLink(page,organization,{endDate:'2027-01-01'});assert.equal(competing.status,'active');assert.equal(competing.effectiveTo,'2027-01-01');
    const beforeDuplicate=await facts(harness,account);await change(page,link,'active',{reason:'Reviewed reactivation of the original link',expected:409});
    assert.deepEqual(await facts(harness,account),beforeDuplicate,'Duplicate refusal must not change rows or audit');
    assert.equal(await section(page).getByRole('status').filter({hasText:'Relationship link reactivated.'}).count(),0);
    await review(page);await submitChange(page,link,'active',409);assert.deepEqual(await facts(harness,account),beforeDuplicate);
    await section(page).getByRole('button',{name:'Cancel link change',exact:true}).click();
    competing=await change(page,competing,'ended');link=await change(page,link,'active');assert.equal(link.version,7);assert.equal(link.effectiveFrom,'2026-12-01');
    await page.reload();await selectParty(page,person);await row(page,link.relationshipId).getByText(/Version 7$/).waitFor();await noOverflow(page);
    console.log(`Core links: ${viewport.name} duplicate reactivation conflict passed`);
    const final=await facts(harness,account);assert.equal(final.partyCount,2);assert.equal(final.links.length,2);assert.equal(final.events.length,9);
    const original=final.links.find(item=>item.relationship_id===link.relationshipId);assert.equal(original.status,'active');assert.equal(original.effective_to,null);assert.equal(original.effective_from,'2026-12-01');assert.equal(original.version,7);
    assert.ok(final.events.every(event=>event.actor_identity_id===account.owner.identityId));
    const history=final.events.filter(event=>event.target_id===link.relationshipId&&event.action==='relationship.updated').sort((a,b)=>a.details.toVersion-b.details.toVersion);
    assert.deepEqual(history.map(event=>[event.details.fromVersion,event.details.toVersion,event.details.fromStatus,event.details.toStatus]),[[1,2,'active','ended'],[2,3,'ended','active'],[3,4,'active','ended'],[4,5,'ended','active'],[5,6,'active','ended'],[6,7,'ended','active']]);assert.ok(history.every(event=>event.details.reason.length>=10));
    if(journeys.length){
     const other=journeys[0];const isolated=await page.evaluate(async other=>{
      const me=await fetch('/api/auth/me').then(r=>r.json());
      const read=await fetch(`/api/crm/parties/${other.personId}`),list=await fetch(`/api/crm/relationships?partyId=${other.personId}&direction=both&limit=20&offset=0`).then(r=>r.json());
      const write=await fetch(`/api/crm/relationships/${other.relationshipId}`,{method:'PATCH',headers:{'Content-Type':'application/json','X-CSRF-Token':me.csrfToken},body:JSON.stringify({expectedVersion:7,status:'ended',effectiveTo:'2026-12-18',reason:'Cross tenant update must be denied'})});
      return {read:read.status,links:list.relationships,write:write.status};
     },other);assert.deepEqual(isolated,{read:404,links:[],write:404});assert.deepEqual(await facts(harness,account),final);
    }
    const viewerContext=await browser.newContext(options);viewerContext.setDefaultTimeout(15_000);observe(viewerContext);
    try{
     const viewer=await viewerContext.newPage();await login(viewer,harness.origin,account.viewer,'viewer');await openPeople(viewer,mobile);await selectParty(viewer,person);
     await section(viewer).getByText('Relationship links are read-only.',{exact:true}).waitFor();await row(viewer,link.relationshipId).waitFor();assert.equal(await section(viewer).getByRole('form').count(),0);
     const denied=await viewer.evaluate(async({personId,organizationId,relationshipId})=>{
      const me=await fetch('/api/auth/me').then(r=>r.json()),headers={'Content-Type':'application/json','X-CSRF-Token':me.csrfToken};
      const create=await fetch('/api/crm/relationships',{method:'POST',headers,body:JSON.stringify({fromPartyId:personId,toPartyId:organizationId,type:'partner',status:'active',effectiveFrom:'2026-12-01'})});
      const update=await fetch(`/api/crm/relationships/${relationshipId}`,{method:'PATCH',headers,body:JSON.stringify({expectedVersion:7,status:'ended',effectiveTo:'2026-12-18',reason:'Viewer cannot end a saved link'})});
      return {role:me.membership.role,csrf:Boolean(me.csrfToken),create:create.status,update:update.status};
     },{personId:person.partyId,organizationId:organization.partyId,relationshipId:link.relationshipId});
     assert.deepEqual(denied,{role:'viewer',csrf:true,create:403,update:403});assert.deepEqual(await facts(harness,account),final);await viewer.reload();await selectParty(viewer,person);await noOverflow(viewer);
    }finally{await viewerContext.close();}
    assert.deepEqual(errors,[]);assert.deepEqual(remote,[]);assert.deepEqual(serverErrors,[]);
    journeys.push({viewport:viewport.name,personId:person.partyId,organizationId:organization.partyId,relationshipId:link.relationshipId,create:true,reload:true,incomingOutgoing:true,endReactivate:true,staleReviewRetry:true,duplicateActiveConflict:true,scheduledEnd:true,databaseAudit:true,viewerRead:true,viewerWriteDenied:true,noOverflow:true,crossTenant:mobile});
   }finally{await context.close();}
  }
  assert.equal(harness.securityEvents.filter(event=>event.status>=500).length,0);
 }finally{try{await closeCoreAcceptance(browser,cleanupHarness);}finally{process.removeListener('SIGINT',interrupted);process.removeListener('SIGTERM',interrupted);}}
 return {mode:'journey',scope:'core-relationship-links',journeys,cleanup:true,schemaVersion:harness.schemaVersion};
}
