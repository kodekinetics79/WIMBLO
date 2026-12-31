import {personCreationProof} from './core-data-workflows.mjs';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';
import {createProductionHarness} from './production-harness.mjs';
import {closeCoreAcceptance} from './core-acceptance.mjs';
import {login,openPeople,responseFor,noOverflow} from './core-journey.mjs';

const sha=value=>createHash('sha256').update(value).digest('hex');
const cell=value=>/[",\r\n]/.test(value)?`"${value.replaceAll('"','""')}"`:value;
const fields=['externalKey','displayName','firstName','lastName'];
const mapping={externalKey:'Identifiant, clé',displayName:'Nom affiché / 表示名',firstName:'Prénom',lastName:'姓'};
const headers=['external_key',...Object.values(mapping),'Preferred display'];
const fixed={externalKey:'external_key',displayName:'display_name',firstName:'first_name',lastName:'last_name'};
const sourceFor=rows=>headers.map(cell).join(',')+'\r\n'+rows.map(row=>headers.map(header=>cell(row[header])).join(',')).join('\r\n')+'\r\n';
const selector=field=>`select[name="importMapping-${field}"]`;
const panel=page=>page.locator('.import-card');
const button=(page,name)=>panel(page).getByRole('button',{name,exact:true});
const pathFor=(path,selected)=>selected?`${path}?mapping=${encodeURIComponent(JSON.stringify(selected))}`:path;

async function json(response,status){assert.equal(response.status(),status,await response.text());return response.json();}
async function reports(page,mobile){
 if(mobile)await page.getByRole('button',{name:'Menu, open navigation',exact:true}).click();
 await page.getByRole('navigation',{name:'Workspace sections'}).getByRole('button',{name:'Reports & data',exact:true}).click();
 await page.getByRole('heading',{name:'Reports & data exchange',exact:true}).waitFor();
}
async function upload(page,source,name){
 await panel(page).getByLabel('CSV file',{exact:true}).setInputFiles({name,mimeType:'text/csv',buffer:Buffer.from(source)});
 await panel(page).getByText(name,{exact:true}).waitFor();
 await panel(page).getByRole('group',{name:'Map CSV columns',exact:true}).waitFor();
}
async function choose(page,selected=mapping){for(const field of fields)await page.locator(selector(field)).selectOption(selected[field]);}
async function retained(page,source,name){
 assert.deepEqual(await panel(page).getByLabel('CSV file',{exact:true}).evaluate(async input=>({name:input.files[0]?.name,bytes:Array.from(new Uint8Array(await input.files[0].arrayBuffer()))})),{name,bytes:Array.from(Buffer.from(source))});
}
function checkRequest(response,source,selected){
 assert.deepEqual(response.request().postDataBuffer(),Buffer.from(source),'Original UTF-8 file bytes must reach the production API');
 const query=new URL(response.url()).searchParams;
 assert.deepEqual([...query.keys()],selected?['mapping']:[]);
 if(selected)assert.deepEqual(JSON.parse(query.get('mapping')),selected);
}
async function preview(page,source,selected=mapping,status=201){
 const pending=responseFor(page,'/api/crm/imports/preview','POST');
 await button(page,'Preview file').click();
 const response=await pending;checkRequest(response,source,selected);
 const result=await json(response,status);
 if(status===201){
  assert.equal(result.batch.sourceSha256,sha(source));
  assert.equal(result.batch.mappingSha256,sha(JSON.stringify(selected??fixed)));
  await panel(page).locator(':scope > dl').waitFor();
 }
 return result;
}
async function commit(page,batch,source,selected=mapping,status=200){
 const pending=responseFor(page,`/api/crm/imports/${batch.batchId}/commit`,'POST');
 await button(page,'Commit import').click();
 const response=await pending;checkRequest(response,source,selected);
 const result=await json(response,status);
 if(status===200){
  assert.equal(result.batch.status,'committed');
  await panel(page).getByRole('status').filter({hasText:'Import committed:'}).waitFor();
  assert.equal(await panel(page).getByLabel('CSV file',{exact:true}).inputValue(),'');
  assert.equal(await panel(page).locator('select').count(),0);
 }
 return result;
}
async function facts(harness,account){
 return harness.tenantPool.withTenantSession(account.tenantId,async session=>{
  const queries={
   parties:'SELECT p.party_id,p.party_type,p.display_name,p.status,p.version,pe.first_name,pe.last_name FROM parties p LEFT JOIN people pe ON pe.tenant_id=p.tenant_id AND pe.party_id=p.party_id ORDER BY p.party_id',
   mappings:"SELECT external_key,target_subject_id,target_version,last_batch_id,source_row_hash FROM crm_import_source_mappings WHERE source_system='wimblo-ui' AND entity_type='people' ORDER BY external_key",
   batches:'SELECT * FROM crm_import_batches ORDER BY batch_id',
   events:'SELECT * FROM party_events ORDER BY event_id',
   audit:"SELECT action,actor_identity_id,target_id,details FROM wimblo_platform.sensitive_audit WHERE action LIKE 'import.%' ORDER BY audit_id"
  },result={};
  for(const [key,sql] of Object.entries(queries))result[key]=(await session.query(sql)).rows;
  return result;
 });
}
// Use actual authenticated fetch only for adversarial requests; consume every response body.
async function post(page,path,{source,selected=mapping,batch,body}={}){
 return page.evaluate(async({path,source,batch,body})=>{
  const me=await fetch('/api/auth/me').then(response=>response.json());
  const headers={'Content-Type':body?'application/json':'text/csv','X-CSRF-Token':me.csrfToken,'X-Source-System':'wimblo-ui','Idempotency-Key':batch?.idempotencyKey??crypto.randomUUID()};
  if(batch){headers['If-Match']=String(batch.version);headers['X-Source-SHA256']=batch.sourceSha256;}
  const response=await fetch(path,{method:'POST',headers,body:body?JSON.stringify(body):source});
  return {status:response.status,body:await response.json(),role:me.membership.role,csrfPresent:Boolean(me.csrfToken)};
 },{path:pathFor(path,selected),source,batch,body});
}
async function savedPeople(page,mobile,rows){
 await page.reload();await openPeople(page,mobile);
 for(const row of rows){
  const name=row[mapping.displayName];
  await page.locator('.party-list').getByRole('button').filter({hasText:name}).click();
  await page.getByRole('heading',{name,exact:true}).waitFor();
  await page.locator('[data-action="edit"]').click();
  assert.equal(await page.getByRole('form',{name:'Edit relationship',exact:true}).getByLabel('Display name',{exact:true}).inputValue(),name);
 }
}
async function editTarget(page,partyId,name){
 await page.locator('[data-action="edit"]').click();
 const form=page.getByRole('form',{name:'Edit relationship',exact:true});
 await form.getByLabel('Display name',{exact:true}).fill(name);
 const pending=responseFor(page,`/api/crm/parties/${partyId}`,'PATCH');
 await form.getByRole('button',{name:'Save relationship',exact:true}).click();
 const {party}=await json(await pending,200);
 assert.equal(party.displayName,name);
 await page.getByRole('status').filter({hasText:'Relationship updated.'}).waitFor();
 return party;
}
async function reviewed(page,source){
 const pending=responseFor(page,'/api/crm/imports/mappings/review','POST');
 pending.catch(()=>{}); // Preserve the primary failure if preview never initiates review.
 // A failed preview must lead to a fresh signed review, not replay an obsolete approval.
 await preview(page,source,mapping,409);
 const response=await pending;checkRequest(response,source,mapping);
 const result=await json(response,200);
 assert.equal(result.conflicts.length,1);
 await panel(page).getByRole('region',{name:'Review import mapping conflict',exact:true}).waitFor();
 return result.conflicts[0];
}
async function axePanel(sourcePage,mobile,source,name){
 // Only this extra audit document bypasses CSP so the installed local axe script can execute.
 // Functional pages retain the production CSP and all responses come from the real API.
 const page=await sourcePage.context().newPage(),cdp=await sourcePage.context().newCDPSession(page);
 try{
  await cdp.send('Page.setBypassCSP',{enabled:true});
  await page.goto(sourcePage.url());await page.getByRole('heading',{name:'Reports & data exchange',exact:true}).waitFor();
  await upload(page,source,name);await choose(page);await preview(page,source);
  await page.addScriptTag({path:fileURLToPath(import.meta.resolve('axe-core/axe.min.js'))});
  await panel(page).scrollIntoViewIfNeeded();
  const result=await page.evaluate(async()=>{
   const report=await window.axe.run(document.querySelector('.import-card'));
   const extract=item=>({id:item.id,impact:item.impact,nodes:item.nodes.map(node=>({target:node.target,summary:node.failureSummary,checks:[...node.any,...node.all,...node.none].map(check=>({id:check.id,message:check.message,data:check.data}))}))});
   return {version:report.testEngine.version,violations:report.violations.map(extract),incomplete:report.incomplete.map(extract),passes:report.passes.length};
  });
  assert.deepEqual(result.violations,[],`Mapped import axe violations: ${JSON.stringify(result)}`);
  assert.deepEqual(result.incomplete,[],`Mapped import axe requires manual disposition: ${JSON.stringify(result)}`);
  for(const width of mobile?[320,390]:[1440]){
   await page.setViewportSize({width,height:900});await noOverflow(page);
   const overflowing=await panel(page).locator('input,select,button').evaluateAll(elements=>elements.filter(element=>{const box=element.getBoundingClientRect();return box.left<0||box.right>innerWidth+1;}).map(element=>({name:element.name,text:element.textContent})));
   assert.deepEqual(overflowing,[],`Import controls overflow at ${width}px`);
  }
  return result;
 }finally{await cdp.detach();await page.close();}
}

async function journey({page,otherPage,harness,account,otherAccount,mobile,browser,observe}){
 const empty=await facts(harness,account);assert.deepEqual(empty,{parties:[],mappings:[],batches:[],events:[],audit:[]});
 await reports(page,mobile);
 const stamp=randomUUID(),rows=[
  {'external_key':`decoy-${stamp}-a`,[mapping.externalKey]:`clé-${stamp}-a`,[mapping.displayName]:`Zoë, "山田" ${stamp}`,[mapping.firstName]:'Zoë',[mapping.lastName]:'山田','Preferred display':`Alternate A ${stamp}`},
  {'external_key':`decoy-${stamp}-b`,[mapping.externalKey]:`clé-${stamp}-b`,[mapping.displayName]:`Émile Nguyễn ${stamp}`,[mapping.firstName]:'Émile',[mapping.lastName]:'Nguyễn','Preferred display':`Alternate B ${stamp}`}
 ];
 const source=sourceFor(rows),name=`mapped-${stamp}.csv`,alternate={...mapping,displayName:'Preferred display'};
 await upload(page,source,name);
 assert.equal(await panel(page).locator('select').count(),4);
 for(const field of fields){
  assert.deepEqual(await page.locator(selector(field)).locator('option').evaluateAll(options=>options.map(option=>option.value)),['',...headers]);
  assert.equal(await page.locator(selector(field)).inputValue(),field==='externalKey'?'external_key':'');
 }
 assert.equal(await button(page,'Preview file').isDisabled(),true);
 await choose(page);
 await page.locator(selector('firstName')).selectOption(mapping.lastName);
 assert.equal(await button(page,'Preview file').isDisabled(),true);
 await panel(page).getByRole('status').filter({hasText:'Select four distinct source columns before previewing.'}).waitFor();
 assert.equal(await button(page,'Commit import').isDisabled(),true);
 await page.locator(selector('firstName')).selectOption(mapping.firstName);
 assert.deepEqual(await facts(harness,account),empty,'Invalid mappings cannot persist any fact');
 const first=(await preview(page,source)).batch;
 assert.equal(first.insertedCount,2);assert.equal(first.invalidCount,0);
 await page.locator(selector('displayName')).selectOption(alternate.displayName);
 assert.equal(await button(page,'Commit import').isDisabled(),true);
 assert.equal(await panel(page).locator(':scope > dl').count(),0);
 await retained(page,source,name);
 const approved=await facts(harness,account);
 const tampered=await post(page,`/api/crm/imports/${first.batchId}/commit`,{source,selected:alternate,batch:first});
 assert.equal(tampered.status,409);assert.deepEqual(await facts(harness,account),approved,'Changed mapping cannot mutate an approved batch or any business/audit fact');
 const changed=(await preview(page,source,alternate)).batch;
 assert.notEqual(changed.idempotencyKey,first.idempotencyKey);assert.notEqual(changed.mappingSha256,first.mappingSha256);assert.equal(changed.sourceSha256,first.sourceSha256);
 await page.locator(selector('displayName')).selectOption(mapping.displayName);
 const batch=(await preview(page,source)).batch;
 assert.notEqual(batch.idempotencyKey,changed.idempotencyKey);
 assert.equal((await facts(harness,account)).parties.length,0,'All previews leave the tenant business-empty');
 const committed=(await commit(page,batch,source)).batch;
 assert.equal(committed.insertedCount,2);
 const saved=await facts(harness,account);
 assert.equal(saved.parties.length,2);assert.equal(saved.mappings.length,2);
 const storedBatch=saved.batches.find(item=>item.batch_id===batch.batchId);
 assert.equal(storedBatch.source_sha256,sha(source));assert.equal(storedBatch.mapping_sha256,sha(JSON.stringify(mapping)));assert.equal(storedBatch.status,'committed');assert.equal(Number(storedBatch.byte_count),Buffer.byteLength(source));
 for(const row of rows){
  const entry=saved.mappings.find(item=>item.external_key===row[mapping.externalKey]);assert.ok(entry);
  assert.equal(entry.source_row_hash,sha(JSON.stringify({mapping,values:row})));assert.equal(entry.last_batch_id,batch.batchId);
  assert.deepEqual(saved.parties.find(item=>item.party_id===entry.target_subject_id),{party_id:entry.target_subject_id,party_type:'person',display_name:row[mapping.displayName],status:'active',version:1,first_name:row[mapping.firstName],last_name:row[mapping.lastName]});
  const event=saved.events.find(item=>item.target_id===entry.target_subject_id&&item.action==='party.created');
  assert.equal(event.actor_identity_id,account.owner.identityId);assert.deepEqual(event.details,{batchId:batch.batchId,sourceSystem:'wimblo-ui',externalKey:row[mapping.externalKey],...await personCreationProof(harness,account,entry)});
 }
 for(const action of ['import.previewed','import.committed'])assert.equal(saved.audit.filter(item=>item.action===action&&item.target_id===batch.batchId&&item.actor_identity_id===account.owner.identityId).length,1);
 const replay=await post(page,`/api/crm/imports/${batch.batchId}/commit`,{source,batch});assert.equal(replay.status,200);assert.deepEqual(replay.body.batch,committed);assert.deepEqual(await facts(harness,account),saved);
 await savedPeople(page,mobile,rows);await reports(page,mobile);

 // A separate real tab changes the mapped target after preview. No server-side business seeding.
 rows[0][mapping.displayName]+=' imported revision';
 const revised=sourceFor(rows);await upload(page,revised,name);await choose(page);
 const staleBatch=(await preview(page,revised)).batch;
 const target=saved.mappings.find(item=>item.external_key===rows[0][mapping.externalKey]);
 const editor=await page.context().newPage();
 let current,review;
 try{
  await editor.goto(harness.origin);await openPeople(editor,mobile);
  await editor.locator('.party-list').getByRole('button').filter({hasText:saved.parties.find(item=>item.party_id===target.target_subject_id).display_name}).click();
  current=await editTarget(editor,target.target_subject_id,`Manual revision ${stamp}`);
  const beforeStale=await facts(harness,account);
  await commit(page,staleBatch,revised,mapping,409);
  await page.getByRole('alert').filter({hasText:'The import preview is stale.'}).waitFor();
  await retained(page,revised,name);assert.deepEqual(await facts(harness,account),beforeStale);
  review=await reviewed(page,revised);
  assert.equal(review.externalKey,rows[0][mapping.externalKey]);assert.equal(review.targetSubjectId,target.target_subject_id);assert.equal(review.currentTargetVersion,current.version);assert.equal(review.mappingTargetVersion,1);
  // Mapping edits invalidate the signed review without reselecting the native file.
  await page.locator(selector('externalKey')).selectOption('external_key');
  assert.equal(await panel(page).getByRole('region',{name:'Review import mapping conflict'}).count(),0);
  assert.equal(await button(page,'Commit import').isDisabled(),true);await retained(page,revised,name);
  await page.locator(selector('externalKey')).selectOption(mapping.externalKey);
  review=await reviewed(page,revised);
  current=await editTarget(editor,target.target_subject_id,`Manual revision two ${stamp}`);
  const beforeReview=await facts(harness,account);
  await panel(page).getByRole('textbox',{name:'Reconciliation reason',exact:true}).fill('Reviewed the independently edited target before importing.');
  const rejected=responseFor(page,'/api/crm/imports/mappings/reconcile','POST');
  await button(page,'Accept reviewed target version').click();await json(await rejected,409);
  await page.getByRole('alert').filter({hasText:'This reconciliation review is stale.'}).waitFor();
  assert.deepEqual(await facts(harness,account),beforeReview);
  review=await reviewed(page,revised);
  assert.equal(review.currentTargetVersion,current.version);assert.equal(review.externalKey,rows[0][mapping.externalKey]);
 }finally{await editor.close();}
 // Valid tokens and batches from this tenant cannot read/write another tenant's mappings.
 const beforeForeign=await facts(harness,otherAccount),beforeOwn=await facts(harness,account);
 const foreignCommit=await post(otherPage,`/api/crm/imports/${batch.batchId}/commit`,{source,batch});assert.equal(foreignCommit.status,404);assert.equal(foreignCommit.role,'owner');assert.equal(foreignCommit.csrfPresent,true);
 const foreignReview=await post(otherPage,'/api/crm/imports/mappings/review',{source:revised});assert.equal(foreignReview.status,200);assert.deepEqual(foreignReview.body.conflicts,[]);
 const reason='Reviewed the exact mapped target and preserved its current version.';
 const foreignReconcile=await post(otherPage,'/api/crm/imports/mappings/reconcile',{selected:null,body:{reviewedToken:review.reviewedToken,reason}});assert.equal(foreignReconcile.status,409);
 assert.deepEqual(await facts(harness,otherAccount),beforeForeign);assert.deepEqual(await facts(harness,account),beforeOwn);

 const viewerContext=await browser.newContext({viewport:page.viewportSize(),isMobile:mobile,hasTouch:mobile,ignoreHTTPSErrors:true,serviceWorkers:'block'});observe(viewerContext);viewerContext.setDefaultTimeout(15_000);
 let viewerDenied;
 try{
  const viewer=await viewerContext.newPage();await login(viewer,harness.origin,account.viewer,'viewer');await reports(viewer,mobile);
  assert.equal(await panel(viewer).getByLabel('CSV file',{exact:true}).isDisabled(),true);
  for(const name of ['Preview file','Commit import'])assert.equal(await button(viewer,name).isDisabled(),true);
  viewerDenied=[];
  for(const [path,args] of [
   ['/api/crm/imports/preview',{source}],
   [`/api/crm/imports/${batch.batchId}/commit`,{source,batch}],
   ['/api/crm/imports/mappings/review',{source:revised}],
   ['/api/crm/imports/mappings/reconcile',{selected:null,body:{reviewedToken:review.reviewedToken,reason}}]
  ]){const denied=await post(viewer,path,args);assert.equal(denied.status,403);assert.equal(denied.role,'viewer');assert.equal(denied.csrfPresent,true);viewerDenied.push({path,status:denied.status,validCsrf:true});}
  await noOverflow(viewer);
 }finally{await viewerContext.close();}
 assert.deepEqual(await facts(harness,account),beforeOwn,'Viewer cannot change business, batches or import audit');
 await panel(page).getByRole('textbox',{name:'Reconciliation reason',exact:true}).fill(reason);
 const reconcilePending=responseFor(page,'/api/crm/imports/mappings/reconcile','POST'),previewPending=responseFor(page,'/api/crm/imports/preview','POST');
 previewPending.catch(()=>{});
 await button(page,'Accept reviewed target version').click();
 const reconcileResponse=await reconcilePending;
 assert.deepEqual(reconcileResponse.request().postDataJSON(),{reviewedToken:review.reviewedToken,reason});
 const reconciled=(await json(reconcileResponse,200)).mapping;
 assert.equal(reconciled.externalKey,rows[0][mapping.externalKey]);assert.equal(reconciled.targetVersion,current.version);
 const recoveredResponse=await previewPending;checkRequest(recoveredResponse,revised,mapping);const recovered=(await json(recoveredResponse,201)).batch;
 assert.equal(recovered.updatedCount,1);assert.equal(recovered.unchangedCount,1);assert.equal(recovered.insertedCount,0);
 await commit(page,recovered,revised);
 const final=await facts(harness,account);
 assert.equal(final.parties.length,2);assert.equal(final.mappings.length,2);
 assert.equal(final.parties.find(item=>item.party_id===target.target_subject_id).display_name,rows[0][mapping.displayName]);
 assert.equal(final.parties.find(item=>item.party_id===target.target_subject_id).version,current.version+1);
 const reconciliationEvent=final.events.filter(item=>item.action==='import_mapping_reconciled');
 assert.equal(reconciliationEvent.length,1);assert.equal(reconciliationEvent[0].target_id,target.target_subject_id);assert.equal(reconciliationEvent[0].details.externalKey,rows[0][mapping.externalKey]);assert.equal(reconciliationEvent[0].details.reason,reason);
 await savedPeople(page,mobile,rows);await reports(page,mobile);

 const axe=await axePanel(page,mobile,revised,name);
 await noOverflow(page);
 return {uploadedHeaders:headers,exactUtf8Bytes:true,mappingValidation:true,mappingInvalidatesApproval:true,changedMappingCommit:409,exactDatabaseNamesKeysAndHashes:true,audit:true,replay:true,reload:true,staleCommit:409,staleSignedReview:409,selectedKeyReconciliation:true,crossTenant:[404,200,409],viewerDenied,noOverflowWidths:mobile?[320,390]:[1440],axe};
}

async function compatibility({page,harness,account,mobile}){
 const empty=await facts(harness,account);assert.deepEqual(empty,{parties:[],mappings:[],batches:[],events:[],audit:[]});
 await reports(page,mobile);
 const stamp=randomUUID(),row={'external_key':`decoy-${stamp}`,[mapping.externalKey]:`key-${stamp}`,[mapping.displayName]:`Élodie ${stamp}`,[mapping.firstName]:'Élodie',[mapping.lastName]:'山田','Preferred display':`Alternate ${stamp}`},source=sourceFor([row]);
 await upload(page,source,`validation-${stamp}.csv`);await choose(page);
 const malformedMappingStatuses=[];
 for(const invalid of [{externalKey:mapping.externalKey},{...mapping,firstName:mapping.lastName},{...mapping,firstName:'Absent source header'}]){
  const denied=await post(page,'/api/crm/imports/preview',{source,selected:invalid});assert.equal(denied.status,400);assert.equal(denied.csrfPresent,true);malformedMappingStatuses.push(denied.status);
 }
 assert.deepEqual(await facts(harness,account),empty,'Malformed mappings cannot persist business, batch or audit facts');
 // Independent default-template compatibility uses native file upload and query-free API calls.
 const name=`Legacy ${stamp}`,raw={external_key:`legacy-${stamp}`,display_name:name,first_name:'Legacy',last_name:'Person'};
 const sourceLegacy=Object.values(fixed).join(',')+'\r\n'+Object.values(raw).join(',')+'\r\n';
 await upload(page,sourceLegacy,`legacy-${stamp}.csv`);
 for(const field of fields)assert.equal(await page.locator(selector(field)).inputValue(),fixed[field]);
 const batch=(await preview(page,sourceLegacy,null)).batch;await commit(page,batch,sourceLegacy,null);
 const saved=await facts(harness,account);assert.equal(saved.parties.length,1);assert.equal(saved.mappings.length,1);
 assert.deepEqual(saved.parties[0],{party_id:saved.mappings[0].target_subject_id,party_type:'person',display_name:name,status:'active',version:1,first_name:'Legacy',last_name:'Person'});
 assert.equal(saved.mappings[0].external_key,raw.external_key);assert.equal(saved.mappings[0].source_row_hash,sha(JSON.stringify(raw)));
 assert.equal(saved.batches[0].source_sha256,sha(sourceLegacy));assert.equal(saved.batches[0].mapping_sha256,sha(JSON.stringify(fixed)));assert.equal(saved.batches[0].status,'committed');
 for(const action of ['import.previewed','import.committed'])assert.equal(saved.audit.filter(item=>item.action===action&&item.target_id===batch.batchId&&item.actor_identity_id===account.owner.identityId).length,1);
 await savedPeople(page,mobile,[{[mapping.displayName]:name}]);await noOverflow(page);
 return {malformedMappingStatuses,validCsrf:true,negativeNonmutation:true,fixedTemplate:true,exactDatabaseNamesKeysAndHashes:true,audit:true,reload:true};
}

export async function runCoreImportMapping({root,chrome}){
 let harness,browser,cleanupHarness;const journeys=[],compatibilityJourneys=[];
 let stopping=false;
 const interrupted=async()=>{if(stopping)return;stopping=true;try{await closeCoreAcceptance(browser,cleanupHarness);}finally{process.exit(130);}};
 process.once('SIGINT',interrupted);process.once('SIGTERM',interrupted);
 try{
  browser=await chromium.launch({executablePath:chrome,headless:true,args:['--disable-background-networking','--ignore-certificate-errors','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  const errors=[],remote=[],serverErrors=[];
  const observe=context=>{const origin=harness.origin;context.on('page',page=>{page.on('pageerror',error=>errors.push(error.message));page.on('request',request=>{if(new URL(request.url()).origin!==origin)remote.push(request.url());});page.on('response',response=>{if(response.status()>=500)serverErrors.push(`${response.status()} ${new URL(response.url()).pathname}`);});});};
  const views=[{name:'desktop',width:1440,height:900},{name:'mobile',width:390,height:844}];
  async function sessionFor(view,account){
   const mobile=view.name==='mobile',context=await browser.newContext({viewport:{width:view.width,height:view.height},isMobile:mobile,hasTouch:mobile,ignoreHTTPSErrors:true,serviceWorkers:'block'});
   observe(context);context.setDefaultTimeout(15_000);
   const page=await context.newPage();await login(page,harness.origin,account.owner,'owner');return {page,context,account,mobile};
  }
  // Each end-to-end mapping workflow has an empty tenant and a separate foreign owner.
  // Independent API-validation/template cases use a third real fixture below. Production
  // identity/IP quotas remain enabled, and every unexpected 429 still fails the journey.
  for(const view of views){
   harness=await createProductionHarness(root,cleanup=>{cleanupHarness=cleanup;});
   console.log(`Core import mapping: ${view.name}`);
   const own=await sessionFor(view,harness.accounts[view.name]),other=await sessionFor(view,harness.accounts[view.name==='desktop'?'mobile':'desktop']);
   try{
    journeys.push({viewport:view.name,...await journey({...own,otherPage:other.page,otherAccount:other.account,harness,browser,observe})});
    assert.equal(harness.securityEvents.filter(event=>event.status>=500).length,0);
   }finally{await own.context.close();await other.context.close();await cleanupHarness();}
  }
  harness=await createProductionHarness(root,cleanup=>{cleanupHarness=cleanup;});
  try{
   for(const view of views){
    console.log(`Core import mapping compatibility: ${view.name}`);
    const own=await sessionFor(view,harness.accounts[view.name]);
    try{compatibilityJourneys.push({viewport:view.name,...await compatibility({...own,harness})});}finally{await own.context.close();}
   }
   assert.equal(harness.securityEvents.filter(event=>event.status>=500).length,0);
  }finally{await cleanupHarness();}
  for(const result of journeys){const proof=compatibilityJourneys.find(item=>item.viewport===result.viewport);assert.ok(proof);result.fixedTemplate=proof.fixedTemplate;}
  assert.deepEqual(errors,[]);assert.deepEqual(remote,[]);assert.deepEqual(serverErrors,[]);
 }finally{
  try{await closeCoreAcceptance(browser,cleanupHarness);}finally{process.removeListener('SIGINT',interrupted);process.removeListener('SIGTERM',interrupted);}
 }
 return {mode:'journey',scope:'core-import-mapping',schemaVersion:harness.schemaVersion,journeys,phases:{mappedImportFixtures:2,malformedMappingAndFixedTemplate:{separateFixture:true,journeys:compatibilityJourneys}},productionRateLimitsUnchanged:true,cleanup:true};
}
