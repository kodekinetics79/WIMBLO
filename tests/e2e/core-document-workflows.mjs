import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {chromium} from 'playwright-core';
import {fileURLToPath} from 'node:url';
import {createProductionHarness} from './production-harness.mjs';
import {closeCoreAcceptance} from './core-acceptance.mjs';
import {login,openPeople,responseFor,noOverflow} from './core-journey.mjs';
import {configureDocumentStorage,EICAR,SCAN_ENGINE} from './document-storage-harness.mjs';

const panel=page=>page.getByRole('region',{name:'Private documents',exact:true});
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const payload=(name,text,mimeType='text/plain')=>({name,mimeType,buffer:Buffer.from(text)});
const base=party=>`/api/crm/subjects/${party.partyId}/documents`;
async function json(pending,status){const response=await pending,body=await response.json();assert.equal(response.status(),status,JSON.stringify(body));return body;}
async function createPerson(page,name){
 await page.getByRole('button',{name:'Add relationship',exact:true}).click();const form=page.getByRole('form',{name:'Add relationship',exact:true});
 await form.getByLabel('Display name',{exact:true}).fill(name);await form.getByLabel('First name',{exact:true}).fill('Document');await form.getByLabel('Last name',{exact:true}).fill(name);
 const pending=responseFor(page,'/api/crm/people','POST');await form.getByRole('button',{name:'Create relationship',exact:true}).click();
 const {party}=await json(pending,201);await page.getByRole('heading',{name,exact:true}).waitFor();await panel(page).getByRole('button',{name:'Reload documents',exact:true}).waitFor();return party;
}
async function selectParty(page,party){await page.locator('.party-list').getByRole('button').filter({hasText:party.displayName}).click();await page.getByRole('heading',{name:party.displayName,exact:true}).waitFor();await panel(page).getByRole('button',{name:'Reload documents',exact:true}).waitFor();}
async function openDocument(page,party,document){
 const pending=responseFor(page,`${base(party)}/${document.documentId}/revisions`,'GET');await panel(page).getByRole('combobox',{name:'Saved document',exact:true}).selectOption(document.documentId);await json(pending,200);
 await panel(page).getByRole('button',{name:`Download revision ${document.currentRevision}`,exact:true}).waitFor();
}
async function reloadDocuments(page,party){const pending=responseFor(page,base(party),'GET');await panel(page).getByRole('button',{name:'Reload documents',exact:true}).click();await json(pending,200);await panel(page).getByRole('button',{name:'Reload documents',exact:true}).waitFor();}
async function upload(page,party,file,{document=null,status=201,setFile=true}={}){
 const form=panel(page).getByRole('form',{name:document?'Upload document revision':'Upload private document',exact:true});
 if(setFile)await form.getByLabel('Document file',{exact:true}).setInputFiles(file);
 const validation=await form.evaluate(form=>({valid:form.checkValidity(),invalid:[...form.elements].filter(field=>field.validity&&!field.validity.valid).map(field=>({type:field.type,required:field.required,valueMissing:field.validity.valueMissing,fileCount:field.files?.length}))}));assert.equal(validation.valid,true,`Upload draft must remain submittable: ${JSON.stringify(validation.invalid)}`);
 const pending=responseFor(page,document?`${base(party)}/${document.documentId}/revisions`:base(party),'POST');
 await form.getByRole('button',{name:document?'Upload revision':'Upload document',exact:true}).click();const result=await json(pending,status);
 if(status===201)await panel(page).getByRole('status').filter({hasText:document?'Document revision saved and scanned.':'Private document saved and scanned.'}).waitFor();
 return result.document;
}
async function download(page,party,document,revision,file){
 const pending=responseFor(page,`${base(party)}/${document.documentId}/revisions/${revision}/content`,'GET'),downloaded=page.waitForEvent('download');
 await panel(page).getByRole('button',{name:`Download revision ${revision}`,exact:true}).click();
 const response=await pending;assert.equal(response.status(),200);assert.deepEqual(await response.body(),file.buffer);
 const headers=response.headers();assert.match(headers['content-disposition'],/^attachment;/);assert.match(headers['cache-control'],/no-store/);assert.equal(headers['x-content-type-options'],'nosniff');assert.match(headers['content-security-policy'],/sandbox/);
 const artifact=await downloaded;assert.equal(artifact.suggestedFilename(),file.name);const stream=await artifact.createReadStream(),chunks=[];for await(const chunk of stream)chunks.push(chunk);assert.deepEqual(Buffer.concat(chunks),file.buffer);
}
async function policy(page,party,document,accessScope){
 const form=panel(page).getByRole('form',{name:'Document policy',exact:true});
 await form.getByRole('combobox',{name:'Document access',exact:true}).selectOption(accessScope);await form.getByRole('checkbox',{name:'Legal hold',exact:true}).check();await form.getByLabel('Retain until',{exact:true}).fill('2031-12-31');
 await form.getByRole('textbox',{name:'Reason for policy change',exact:true}).fill(`Reviewed ${accessScope} access and extended retention`);
 const pending=responseFor(page,`${base(party)}/${document.documentId}/policy`,'PATCH');await form.getByRole('button',{name:'Save document policy',exact:true}).click();const result=await json(pending,200);
 await panel(page).getByRole('status').filter({hasText:'Access, legal hold and retention saved with an audit reason.'}).waitFor();return result.document;
}
async function auditDocuments(source,label,{party,document,quarantine=false}){
 // CSP is initialized on navigation. A separate authenticated, read-only audit tab
 // permits only local test instrumentation; the functional journey keeps real CSP.
 const page=await source.context().newPage(),cdp=await source.context().newCDPSession(page);
 try{
  await cdp.send('Page.setBypassCSP',{enabled:true});await page.goto(source.url());await selectParty(page,party);
  if(document)await openDocument(page,party,document);
  if(quarantine){const pending=responseFor(page,`${base(party)}/quarantine`,'GET');await panel(page).getByRole('button',{name:'Review quarantined or unpublished uploads',exact:true}).click();await json(pending,200);await panel(page).getByRole('list',{name:'Quarantined or unpublished uploads',exact:true}).waitFor();}
  assert.equal(await panel(page).count(),1);assert.equal(await page.locator('.relationship-workspace').count(),1);
  await page.addScriptTag({path:fileURLToPath(import.meta.resolve('axe-core/axe.min.js'))});
  const result=await page.evaluate(async()=>{
   const report=await window.axe.run(document.querySelector('.relationship-workspace'));
   return {version:report.testEngine.version,violations:report.violations.map(item=>({id:item.id,impact:item.impact,nodes:item.nodes.map(node=>({target:node.target,failureSummary:node.failureSummary}))})),incomplete:report.incomplete.map(item=>({id:item.id,nodes:item.nodes.length})),passes:report.passes.length};
  });
  assert.deepEqual(result.violations,[],`${label}: axe violations in loaded relationship/document workspace`);
  console.log(`Core documents axe: ${label}: 0 violations (${result.passes} passing rules, ${result.incomplete.length} incomplete rules)`);
  return {state:label,...result};
 }finally{try{await cdp.detach();}finally{await page.close();}}
}
async function facts(harness,account){return harness.tenantPool.withTenantSession(account.tenantId,async session=>({
 documents:(await session.query('SELECT document_id,subject_id,access_scope,current_revision,version,legal_hold,retain_until::text FROM crm_documents ORDER BY document_id')).rows,
 revisions:(await session.query('SELECT document_id,revision,object_id,file_name,access_scope,actor_identity_id,scan_status FROM crm_document_revisions ORDER BY document_id,revision')).rows,
 objects:(await session.query('SELECT object_id,object_key,bucket,provider_version,sha256,ciphertext_sha256,encryption_algorithm,custody,state,legal_hold,retain_until::text FROM object_metadata ORDER BY object_id')).rows,
 scans:(await session.query('SELECT scan_id,object_id,file_name,status,sha256,engine,actor_identity_id FROM crm_document_scans ORDER BY created_at,scan_id')).rows,
 audit:(await session.query("SELECT action,actor_identity_id,details FROM wimblo_platform.sensitive_audit WHERE target_type='crm_document' ORDER BY at,audit_id")).rows
}));}

export async function runCoreDocuments({root,chrome}){
 let browser,harness,cleanupHarness,storage,stopping=false;const journeys=[];
 const interrupted=async()=>{if(stopping)return;stopping=true;try{await closeCoreAcceptance(browser,cleanupHarness);}catch(error){console.error(`Core documents cleanup: ${error.message}`);}process.exit(130);};
 process.once('SIGINT',interrupted);process.once('SIGTERM',interrupted);
 try{
  harness=await createProductionHarness(root,cleanup=>{cleanupHarness=cleanup;},{configureDocuments:async input=>{storage=await configureDocumentStorage(input);return storage;}});
  browser=await chromium.launch({executablePath:chrome,headless:true,args:['--disable-background-networking','--ignore-certificate-errors','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  for(const viewport of [{name:'desktop',width:1440,height:900},{name:'mobile',width:390,height:844}]){
   console.log(`Core documents: ${viewport.name} (real MinIO, synthetic scan contract)`);
   const mobile=viewport.name==='mobile',account=harness.accounts[viewport.name];
   const options={viewport:{width:viewport.width,height:viewport.height},isMobile:mobile,hasTouch:mobile,ignoreHTTPSErrors:true,serviceWorkers:'block',acceptDownloads:true};
   const context=await browser.newContext(options);context.setDefaultTimeout(15_000);
   const errors=[],remote=[],serverErrors=[],uploads=[],accessibility=[];
   const observe=observed=>observed.on('page',page=>{
    page.on('pageerror',error=>errors.push(error.message));
    page.on('request',request=>{const url=new URL(request.url());if(url.origin!==harness.origin)remote.push(url.origin);if(request.method()==='POST'&&url.pathname.includes('/documents'))uploads.push(url.pathname);});
    page.on('response',response=>{if(response.status()>=500)serverErrors.push(`${response.status()} ${new URL(response.url()).pathname}`);});
   });observe(context);
   let viewerContext;
   try{
    const empty=await facts(harness,account);assert.ok(Object.values(empty).every(rows=>rows.length===0));
    const page=await context.newPage();await login(page,harness.origin,account.owner,'owner');await openPeople(page,mobile);
    const party=await createPerson(page,`Document person ${randomUUID()}`);await panel(page).getByText('No private documents saved.',{exact:true}).waitFor();
    const invalid=payload(`invalid-${randomUUID()}.pdf`,'This is not a PDF','application/pdf');await upload(page,party,invalid,{status:400});await panel(page).getByRole('alert').waitFor();
    assert.equal(await panel(page).getByLabel('Document file',{exact:true}).evaluate(input=>input.files[0].name),invalid.name);assert.deepEqual(await facts(harness,account),empty);
    const files=[payload(`original-${randomUUID()}.txt`,'Original private document: café — one\n'),payload(`revision-${randomUUID()}.txt`,'Second private document revision\n'),payload(`stale-draft-${randomUUID()}.txt`,'Preserved third revision draft\n')];
    let document=await upload(page,party,files[0]);assert.equal(document.version,1);assert.equal(document.currentRevision,1);await openDocument(page,party,document);await download(page,party,document,1,files[0]);await noOverflow(page);accessibility.push(await auditDocuments(page,`${viewport.name} owner loaded document`,{party,document}));
    const stale=await context.newPage();await stale.goto(page.url());await selectParty(stale,party);await openDocument(stale,party,document);
    document=await upload(page,party,files[1],{document});assert.equal(document.version,2);assert.equal(document.currentRevision,2);
    const beforeStale=await facts(harness,account);await upload(stale,party,files[2],{document,status:409});await panel(stale).getByRole('alert').filter({hasText:'changed elsewhere'}).waitFor();
    assert.deepEqual(await facts(harness,account),beforeStale,'A stale revision publishes no bytes, scan, revision or audit');
    assert.deepEqual(await panel(stale).getByLabel('Document file',{exact:true}).evaluate(async input=>({name:input.files[0].name,text:await input.files[0].text()})),{name:files[2].name,text:files[2].buffer.toString()});
    const posts=uploads.length;await reloadDocuments(stale,party);assert.equal(uploads.length,posts,'Reload cannot automatically retry the retained file');await openDocument(stale,party,document);
    document=await upload(stale,party,files[2],{document,setFile:false});assert.equal(document.currentRevision,3);assert.equal(document.version,3);await stale.close();
    await page.reload();await selectParty(page,party);await openDocument(page,party,document);for(let i=0;i<files.length;i++)await download(page,party,document,i+1,files[i]);
    console.log(`Core documents: ${viewport.name} upload/revisions/download/stale passed`);
    document=await policy(page,party,document,'administrators');assert.equal(document.version,4);assert.equal(document.legalHold,true);assert.equal(document.retainUntil,'2031-12-31');
    viewerContext=await browser.newContext(options);viewerContext.setDefaultTimeout(15_000);observe(viewerContext);const viewer=await viewerContext.newPage();await login(viewer,harness.origin,account.viewer,'viewer');await openPeople(viewer,mobile);await selectParty(viewer,party);
    await panel(viewer).getByText('Documents are read-only for your role.',{exact:true}).waitFor();await panel(viewer).getByText('No private documents saved.',{exact:true}).waitFor();assert.equal(await panel(viewer).getByRole('form').count(),0);
    const restricted=await viewer.evaluate(async({base,id})=>({revisions:(await fetch(`${base}/${id}/revisions`)).status,download:(await fetch(`${base}/${id}/revisions/1/content`)).status}),{base:base(party),id:document.documentId});assert.deepEqual(restricted,{revisions:404,download:404});
    await openDocument(page,party,document);const privateFile=payload(`restricted-${randomUUID()}.txt`,'Administrative historical revision\n');document=await upload(page,party,privateFile,{document});assert.equal(document.currentRevision,4);assert.equal(document.version,5);
    await openDocument(page,party,document);document=await policy(page,party,document,'tenant');assert.equal(document.version,6);
    await reloadDocuments(viewer,party);await panel(viewer).getByText('No private documents saved.',{exact:true}).waitFor();
    await openDocument(page,party,document);const sharedFile=payload(`shared-${randomUUID()}.txt`,'Current tenant-visible revision\n');document=await upload(page,party,sharedFile,{document});assert.equal(document.currentRevision,5);assert.equal(document.version,7);
    await reloadDocuments(viewer,party);await openDocument(viewer,party,document);await download(viewer,party,document,5,sharedFile);
    assert.equal(await panel(viewer).getByRole('button',{name:'Download revision 4',exact:true}).count(),0);
    const history=await viewer.evaluate(async({base,id})=>({list:await fetch(`${base}/${id}/revisions`).then(r=>r.json()),hidden:(await fetch(`${base}/${id}/revisions/4/content`)).status}),{base:base(party),id:document.documentId});assert.deepEqual(history.list.revisions.map(item=>item.revision),[5,3,2,1]);assert.equal(history.hidden,404);
    const beforeDenied=await facts(harness,account);
    const denied=await viewer.evaluate(async({base,id})=>{
     const me=await fetch('/api/auth/me').then(r=>r.json()),headers={'Content-Type':'application/octet-stream','X-CSRF-Token':me.csrfToken};
     const query=new URLSearchParams({fileName:'denied.txt',contentType:'text/plain;charset=utf-8'});
     const create=await fetch(`${base}?${query}`,{method:'POST',headers,body:'Forbidden viewer upload'}),revision=await fetch(`${base}/${id}/revisions?${query}&expectedVersion=7`,{method:'POST',headers,body:'Forbidden viewer revision'});
     const policy=await fetch(`${base}/${id}/policy`,{method:'PATCH',headers:{'Content-Type':'application/json','X-CSRF-Token':me.csrfToken},body:JSON.stringify({expectedVersion:7,accessScope:'tenant',legalHold:false,retainUntil:'2031-12-31',reason:'Viewer cannot change document policy'})});
     const quarantine=await fetch(`${base}/quarantine`);return {csrf:Boolean(me.csrfToken),role:me.membership.role,create:create.status,revision:revision.status,policy:policy.status,quarantine:quarantine.status};
    },{base:base(party),id:document.documentId});assert.deepEqual(denied,{csrf:true,role:'viewer',create:403,revision:403,policy:403,quarantine:403});assert.deepEqual(await facts(harness,account),beforeDenied);
    console.log(`Core documents: ${viewport.name} policy/history/viewer passed`);
    const eicar=payload(`eicar-${randomUUID()}.txt`,EICAR);await upload(page,party,eicar,{status:422});await panel(page).getByRole('alert').waitFor();
    assert.equal(await panel(page).getByLabel('Document file',{exact:true}).evaluate(input=>input.files[0].name),eicar.name);assert.equal(await panel(page).getByRole('status').filter({hasText:'Private document saved and scanned.'}).count(),0);
    const quarantined=responseFor(page,`${base(party)}/quarantine`,'GET');await panel(page).getByRole('button',{name:'Review quarantined or unpublished uploads',exact:true}).click();const review=await json(quarantined,200);assert.ok(review.uploads.some(item=>item.fileName===eicar.name&&item.status==='quarantined'));
    await panel(page).getByRole('list',{name:'Quarantined or unpublished uploads',exact:true}).getByText(new RegExp(eicar.name)).waitFor();
    accessibility.push(await auditDocuments(page,`${viewport.name} owner quarantine review`,{party,quarantine:true}));accessibility.push(await auditDocuments(viewer,`${viewport.name} viewer loaded document`,{party,document}));
    const final=await facts(harness,account);assert.equal(final.documents.length,1);assert.equal(final.revisions.length,5);assert.equal(final.objects.length,6);assert.equal(final.scans.length,12);
    assert.ok(final.scans.every(scan=>scan.actor_identity_id===account.owner.identityId));assert.ok(final.revisions.every(item=>item.actor_identity_id===account.owner.identityId&&item.scan_status==='clean'));
    const eicarScans=final.scans.filter(scan=>scan.file_name===eicar.name);assert.deepEqual(eicarScans.map(scan=>scan.status).sort(),['pending','quarantined']);assert.equal(eicarScans.find(scan=>scan.status==='quarantined').engine,SCAN_ENGINE);assert.ok(!final.revisions.some(revision=>revision.object_id===eicarScans[0].object_id));
    const known=[...files,privateFile,sharedFile,eicar];for(const object of final.objects){const file=known.find(file=>hash(file.buffer)===object.sha256.trim());assert.ok(file);assert.equal(object.encryption_algorithm,'AES-256-GCM');assert.equal(object.custody,'application-managed-key');await storage.verifyCiphertext(object,file.buffer);if(file!==eicar){assert.equal(object.legal_hold,true);assert.equal(object.retain_until,'2031-12-31');}}
    assert.equal(final.audit.filter(item=>item.action==='crm_document_revision_published').length,5);assert.equal(final.audit.filter(item=>item.action==='crm_document_policy_changed').length,2);assert.equal(final.audit.filter(item=>item.action==='crm_document_scan_recorded').length,12);assert.ok(final.audit.every(item=>item.actor_identity_id===account.owner.identityId));
    if(journeys.length){const other=journeys[0];const isolation=await page.evaluate(async other=>{const base=`/api/crm/subjects/${other.partyId}/documents`;return {list:(await fetch(base)).status,revision:(await fetch(`${base}/${other.documentId}/revisions`)).status,download:(await fetch(`${base}/${other.documentId}/revisions/1/content`)).status};},other);assert.deepEqual(isolation,{list:404,revision:404,download:404});}
    await page.reload();await selectParty(page,party);await openDocument(page,party,document);await download(page,party,document,5,sharedFile);await noOverflow(page);await noOverflow(viewer);
    assert.deepEqual(errors,[]);assert.deepEqual(remote,[]);assert.deepEqual(serverErrors,[]);
    journeys.push({viewport:viewport.name,partyId:party.partyId,documentId:document.documentId,upload:true,revisionHistory:true,exactDownloads:true,invalidDraftRetained:true,staleDraftRetry:true,accessPolicy:true,retentionAndHold:true,historicalRestriction:true,viewerDenied:true,encryptedProviderBytes:true,eicarQuarantined:true,scanEngine:SCAN_ENGINE,malwareDetectionCertified:false,crossTenant:mobile,noOverflow:true,accessibility});
   }finally{try{await viewerContext?.close();}finally{await context.close();}}
  }
  assert.equal(harness.securityEvents.filter(event=>event.status>=500).length,0);
 }finally{try{await closeCoreAcceptance(browser,cleanupHarness);}finally{process.removeListener('SIGINT',interrupted);process.removeListener('SIGTERM',interrupted);}}
 assert.equal(storage.cleaned,true,'All isolated bucket versions and the bucket must be removed');
 return {mode:'journey',scope:'core-private-documents',storage:'real-local-MinIO',scanEngine:SCAN_ENGINE,malwareDetectionCertified:false,journeys,cleanup:true,schemaVersion:harness.schemaVersion};
}
