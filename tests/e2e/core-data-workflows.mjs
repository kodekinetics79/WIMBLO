import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {login,openPeople,responseFor,noOverflow} from './core-journey.mjs';

// A reversible creation must bind the mapped source and the original stored person,
// including PostgreSQL timestamps before the driver's millisecond conversion.
export async function personCreationProof(harness,account,mapping){
 const {rows:[row]}=await harness.tenantPool.withTenantSession(account.tenantId,db=>db.query(
  `SELECT jsonb_build_array(p.party_type,p.display_name,p.status,p.version,
    pe.first_name,pe.middle_name,pe.last_name,pe.preferred_name,pe.birth_date,pe.is_deceased,
    extract(epoch from pe.created_at),extract(epoch from pe.updated_at),
    extract(epoch from p.created_at),extract(epoch from p.updated_at),
    extract(epoch from m.created_at),extract(epoch from m.updated_at))::text AS snapshot
   FROM parties p JOIN people pe USING (tenant_id,party_id)
   JOIN crm_import_source_mappings m ON m.tenant_id=p.tenant_id AND m.target_subject_id=p.party_id
   WHERE p.tenant_id=$1 AND p.party_id=$2 AND m.last_batch_id=$3 AND m.external_key=$4`,
   [account.tenantId,mapping.target_subject_id,mapping.last_batch_id,mapping.external_key]));
 assert.ok(row?.snapshot);
 return {sourceRowHash:mapping.source_row_hash,targetSha256:createHash('sha256').update(row.snapshot).digest('hex')};
}

const headers='external_key,display_name,first_name,last_name\r\n';
const cell=value=>/[",\r\n]/.test(value)?`"${value.replaceAll('"','""')}"`:value;
const csvFor=rows=>headers+rows.map(row=>[row.externalKey,row.displayName,row.firstName,row.lastName].map(cell).join(',')).join('\r\n')+'\r\n';
const sha=value=>createHash('sha256').update(value).digest('hex');
async function navigate(page,mobile,label,heading){
 if(mobile)await page.getByRole('button',{name:'Menu, open navigation',exact:true}).click();
 await page.getByRole('navigation',{name:'Workspace sections'}).getByRole('button',{name:label,exact:true}).click();
 await page.getByRole('heading',{name:heading,exact:true}).waitFor();
}
const openReports=(page,mobile)=>navigate(page,mobile,'Reports & data','Reports & data exchange');
async function json(response,status){assert.equal(response.status(),status,await response.text());return response.json();}
async function previewFile(page,csv,name){
 // The preceding commit can be acknowledged before the dashboard refresh releases the input.
 await page.locator('.import-card input[type=file]:enabled').waitFor();
 await page.getByLabel('CSV file',{exact:true}).setInputFiles({name,mimeType:'text/csv',buffer:Buffer.from(csv)});
 await page.locator('.import-card').getByText(name,{exact:true}).waitFor();
 const pending=responseFor(page,'/api/crm/imports/preview','POST');
 await page.getByRole('button',{name:'Preview file',exact:true}).click();
 const response=await pending;
 return {response,...await json(response,201)};
}
async function commitFile(page,batch){
 const pending=responseFor(page,`/api/crm/imports/${batch.batchId}/commit`,'POST');
 await page.getByRole('button',{name:'Commit import',exact:true}).click();
 const response=await pending,result=await json(response,200);
 await page.getByRole('status').filter({hasText:'Import committed:'}).waitFor();
 return {response,batch:result.batch};
}
async function facts(harness,account){
 return harness.tenantPool.withTenantSession(account.tenantId,async session=>{
  const parties=(await session.query('SELECT p.party_id,p.party_type,p.display_name,p.status,p.version,pe.first_name,pe.last_name FROM parties p LEFT JOIN people pe ON pe.tenant_id=p.tenant_id AND pe.party_id=p.party_id ORDER BY p.party_id')).rows;
  const mappings=(await session.query("SELECT external_key,target_subject_id,target_version,last_batch_id,source_row_hash FROM crm_import_source_mappings WHERE source_system='wimblo-ui' AND entity_type='people' ORDER BY external_key")).rows;
  const audit=(await session.query("SELECT action,actor_identity_id,target_id,details FROM wimblo_platform.sensitive_audit WHERE action IN ('export.report.generated','import.previewed','import.committed') ORDER BY audit_id")).rows;
  const events=(await session.query("SELECT target_id,action,actor_identity_id,details FROM party_events WHERE details ? 'batchId' ORDER BY at,event_id")).rows;
  return {parties,mappings,audit,events};
 });
}

// Called after the parent's relationship/work journey; it must leave the owner session alive.
export async function runCoreDataWorkflows({page,harness,account,mobile,party,displayName,observeContext}){
 const starting=await facts(harness,account);
 assert.equal(starting.parties.length,1,'Parent provides one saved relationship per tenant');
 assert.equal(starting.parties[0].party_id,party.partyId);assert.equal(starting.parties[0].display_name,displayName);
 await navigate(page,mobile,'Home',/^Welcome/);
 // The saved record is findable from the home page.
 const search=page.getByPlaceholder('Search people and organizations');
 await search.fill(displayName);
 await page.locator('.prod-search-results button').filter({hasText:displayName}).waitFor();
 await search.press('Escape');
 const dashboardPending=responseFor(page,'/api/crm/dashboard','GET');
 await openReports(page,mobile);
 const dashboard=(await json(await dashboardPending,200)).dashboard;
 assert.deepEqual(dashboard,{dataset:'parties',total:starting.parties.length});
 assert.equal((await page.locator('.report-number').innerText()).replace(/\s+/g,' ').trim(),`${starting.parties.length} parties in range`);
 const form=page.getByRole('form',{name:'Report definition',exact:true});
 await form.getByRole('button',{name:'Add filter',exact:true}).click();
 await form.getByLabel('Column 1',{exact:true}).selectOption('displayName');
 await form.getByLabel('Condition 1',{exact:true}).selectOption('eq');
 await form.getByLabel('Value 1',{exact:true}).fill(displayName);
 const definition={dataset:'parties',columns:['displayName','status'],filters:[{field:'displayName',operator:'eq',value:displayName}]};
 let expectedRows=[{displayName,status:starting.parties[0].status}];
 async function execute(){
  const pending=responseFor(page,'/api/crm/reports/execute','POST');
  await form.getByRole('button',{name:'Run preview',exact:true}).click();
  const response=await pending,result=await json(response,200);
  const submitted=response.request().postDataJSON().definition;assert.deepEqual({...submitted,filters:submitted.filters??[]},definition);assert.deepEqual(result,{dataset:'parties',rows:expectedRows,truncated:false});
  const table=page.getByRole('table',{name:'Preview of people and organizations'});
  await table.getByRole('cell',{name:displayName,exact:true}).waitFor();
  assert.deepEqual(await table.locator('tbody tr').allTextContents(),expectedRows.map(row=>`${row.displayName}${row.status}`));
 }
 await execute();
 const rangeDay=await harness.tenantPool.withTenantSession(account.tenantId,async session=>
  (await session.query("SELECT to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD') AS day FROM parties WHERE party_id=$1",[party.partyId])).rows[0].day);
 const fromDate=form.getByLabel('From date',{exact:true}),throughDate=form.getByLabel('Through date',{exact:true});
 const sortBy=form.getByLabel('Sort by',{exact:true}),direction=form.getByLabel('Sort direction',{exact:true});
 await fromDate.fill(rangeDay);
 assert.equal(await form.getByRole('table').count(),0,'A changed definition must hide the previous result');
 await throughDate.fill(rangeDay);
 await sortBy.selectOption('displayName');await direction.selectOption('asc');
 definition.dateRange={from:rangeDay,to:rangeDay};
 definition.sort={field:'displayName',direction:'asc'};
 await execute();
 const reportName=`Relationships ${randomUUID()}`;
 await page.getByLabel('Report name',{exact:true}).fill(reportName);
 const savePending=responseFor(page,'/api/crm/reports','POST');
 await page.getByRole('button',{name:'Save report',exact:true}).click();
 const {report}=await json(await savePending,201);assert.deepEqual(report.definition,definition);
 await page.getByRole('status').filter({hasText:'Report definition saved.'}).waitFor();
 // Save refreshes this list asynchronously. Finish that read before registering the
 // reload listener, otherwise it can capture the prior document's in-flight response.
 await page.getByRole('button',{name:reportName,exact:true}).waitFor();
 const reportsPending=responseFor(page,'/api/crm/reports','GET');
 await page.reload();
 const restored=(await json(await reportsPending,200)).reports.find(item=>item.reportId===report.reportId);
 assert.equal(restored?.name,reportName);assert.deepEqual(restored.definition,definition);
 await page.getByRole('button',{name:reportName,exact:true}).press('Enter');
 assert.equal(await fromDate.inputValue(),rangeDay);assert.equal(await throughDate.inputValue(),rangeDay);
 assert.equal(await sortBy.inputValue(),'displayName');assert.equal(await direction.inputValue(),'asc');
 assert.equal(await page.getByLabel('Value 1',{exact:true}).inputValue(),displayName);
 await execute();
 await form.getByRole('button',{name:'Clear dates',exact:true}).click();
 assert.equal(await fromDate.inputValue(),'');assert.equal(await throughDate.inputValue(),'');
 assert.equal(await form.getByRole('table').count(),0);
 // Change the saved sort through the authenticated API and verify the UI reads the latest version.
 definition.sort={field:'displayName',direction:'desc'};
 const sortedSave=await page.evaluate(async({report,definition})=>{
  const me=await fetch('/api/auth/me').then(response=>response.json());
  const response=await fetch(`/api/crm/reports/${report.reportId}`,{method:'PATCH',headers:{'Content-Type':'application/json','X-CSRF-Token':me.csrfToken},body:JSON.stringify({name:report.name,definition,expectedVersion:report.version})});
  return {status:response.status,body:await response.json()};
 },{report,definition});
 assert.equal(sortedSave.status,200);assert.deepEqual(sortedSave.body.report.definition,definition);
 const sortedReload=responseFor(page,'/api/crm/reports','GET');await page.reload();
 assert.deepEqual((await json(await sortedReload,200)).reports.find(item=>item.reportId===report.reportId).definition,definition);
 await page.getByRole('button',{name:reportName,exact:true}).click();await execute();
 const savedRows=await harness.tenantPool.withTenantSession(account.tenantId,session=>session.query('SELECT name,definition,owner_identity_id FROM crm_saved_reports WHERE report_id=$1',[report.reportId]));
 assert.deepEqual(savedRows.rows,[{name:reportName,definition,owner_identity_id:account.owner.identityId}]);

 const stamp=randomUUID(),inputs=[
  {externalKey:`${stamp}-a`,displayName:`Imported ${stamp}, Ada`,firstName:'Ada',lastName:stamp},
  {externalKey:`${stamp}-b`,displayName:`Imported ${stamp} Lin`,firstName:'Lin',lastName:stamp}
 ];
 const source=csvFor(inputs),fileName=`people-${stamp}.csv`;
 // A row-level validation error must be visible, preserve the exact selected file and block commit.
 const invalid=csvFor([{...inputs[0],displayName:''}]),invalidName=`invalid-${stamp}.csv`;
 const invalidPreview=await previewFile(page,invalid,invalidName);
 assert.equal(invalidPreview.batch.invalidCount,1);assert.equal(invalidPreview.batch.errors[0].field,'display_name');
 await page.getByRole('alert').filter({hasText:'Row 2: display_name — REQUIRED'}).waitFor();
 assert.equal(await page.getByRole('button',{name:'Commit import',exact:true}).isDisabled(),true);
 assert.deepEqual(await page.getByLabel('CSV file',{exact:true}).evaluate(async input=>({name:input.files[0].name,text:await input.files[0].text()})),{name:invalidName,text:invalid});
 assert.equal(await page.getByRole('status').filter({hasText:'Import committed:'}).count(),0);
 assert.deepEqual((await facts(harness,account)).parties,starting.parties);
 const {batch}=await previewFile(page,source,fileName);
 assert.equal(batch.sourceSha256,sha(source));assert.equal(batch.invalidCount,0);assert.equal(batch.validCount,inputs.length);assert.equal(batch.insertedCount,inputs.length);
 assert.deepEqual((await facts(harness,account)).parties,starting.parties,'Preview must not create people');
 const committed=await commitFile(page,batch);assert.equal(committed.batch.insertedCount,inputs.length);
 const postCommit=await facts(harness,account);
 assert.equal(postCommit.parties.length,starting.parties.length+inputs.length);assert.equal(postCommit.mappings.length,inputs.length);
 for(const input of inputs){
  const mapping=postCommit.mappings.find(row=>row.external_key===input.externalKey);assert.ok(mapping);
  const person=postCommit.parties.find(row=>row.party_id===mapping.target_subject_id);
  assert.deepEqual(person,{party_id:mapping.target_subject_id,party_type:'person',display_name:input.displayName,status:'active',version:1,first_name:input.firstName,last_name:input.lastName});
  assert.equal(mapping.target_version,person.version);assert.equal(mapping.last_batch_id,batch.batchId);
  assert.deepEqual(postCommit.events.filter(row=>row.target_id===person.party_id),[{target_id:person.party_id,action:'party.created',actor_identity_id:account.owner.identityId,details:{batchId:batch.batchId,sourceSystem:'wimblo-ui',externalKey:input.externalKey,...await personCreationProof(harness,account,mapping)}}]);
 }
 assert.equal(postCommit.audit.filter(row=>row.action==='import.committed'&&row.target_id===batch.batchId&&row.actor_identity_id===account.owner.identityId).length,1);
 // Reissue the exact successful commit with the original idempotency/version/source headers.
 const replay=await page.evaluate(async({batch,source})=>{
  const me=await fetch('/api/auth/me').then(response=>response.json());
  const response=await fetch(`/api/crm/imports/${batch.batchId}/commit`,{method:'POST',headers:{'Content-Type':'text/csv','X-CSRF-Token':me.csrfToken,'Idempotency-Key':batch.idempotencyKey,'X-Source-System':'wimblo-ui','If-Match':String(batch.version),'X-Source-SHA256':batch.sourceSha256},body:source});
  return {status:response.status,body:await response.json()};
 },{batch,source});
 assert.equal(replay.status,200);assert.deepEqual(replay.body.batch,committed.batch);
 assert.deepEqual(await facts(harness,account),postCommit,'Replayed commit cannot duplicate people, mappings, history or sensitive audit');
 const unchanged=await previewFile(page,source,fileName);assert.equal(unchanged.batch.insertedCount,0);assert.equal(unchanged.batch.updatedCount,0);assert.equal(unchanged.batch.unchangedCount,inputs.length);
 await commitFile(page,unchanged.batch);
 assert.deepEqual((await facts(harness,account)).parties,postCommit.parties,'Re-uploading identical source is unchanged');
 // Same source key with changed data must update the same target, not add a duplicate.
 inputs[0].displayName+= ' revised';
 const updatedSource=csvFor(inputs),update=await previewFile(page,updatedSource,fileName);
 assert.equal(update.batch.updatedCount,1);assert.equal(update.batch.unchangedCount,inputs.length-1);assert.equal(update.batch.insertedCount,0);
 await commitFile(page,update.batch);
 const updatedFacts=await facts(harness,account);
 assert.equal(updatedFacts.parties.length,postCommit.parties.length);
 for(const input of inputs){
  const mapping=updatedFacts.mappings.find(row=>row.external_key===input.externalKey),original=postCommit.mappings.find(row=>row.external_key===input.externalKey);
  assert.equal(mapping.target_subject_id,original.target_subject_id);
  const person=updatedFacts.parties.find(row=>row.party_id===mapping.target_subject_id);
  assert.equal(person.display_name,input.displayName);assert.equal(person.version,input===inputs[0]?2:1);assert.equal(mapping.target_version,person.version);
 }
 await page.reload();await openPeople(page,mobile);
 for(const input of inputs){
  await page.locator('.party-list').getByRole('button').filter({hasText:input.displayName}).click();
  await page.getByRole('heading',{name:input.displayName,exact:true}).waitFor();
  await page.locator('[data-action="edit"]').click();
  assert.equal(await page.getByRole('form',{name:'Edit relationship',exact:true}).getByLabel('Display name',{exact:true}).inputValue(),input.displayName);
 }
 await noOverflow(page);
 await openReports(page,mobile);
 await page.waitForFunction(total=>document.querySelector('.report-number')?.textContent.trim()===`${total} parties in range`,updatedFacts.parties.length);
 // Run a persisted descending definition over all three actual relationships, so sort also
 // has an observable effect on row order, rather than only being present in the HTTP request.
 definition.filters=[];
 // Derive both edges from persisted records, including a run across UTC midnight.
 const days=await harness.tenantPool.withTenantSession(account.tenantId,async session=>
  (await session.query("SELECT to_char(min(created_at) AT TIME ZONE 'UTC','YYYY-MM-DD') AS \"from\",to_char(max(created_at) AT TIME ZONE 'UTC','YYYY-MM-DD') AS \"to\" FROM parties")).rows[0]);
 definition.dateRange=days;
 // PostgreSQL locale controls punctuation order, which can differ from JavaScript code units.
 expectedRows=await harness.tenantPool.withTenantSession(account.tenantId,async session=>
  (await session.query('SELECT display_name AS "displayName",status FROM parties ORDER BY display_name DESC,party_id')).rows);
 assert.equal(expectedRows.length,3);assert.equal(expectedRows.at(-1).displayName,displayName);
 const allRowsSaved=await page.evaluate(async({reportId,version,reportName,definition})=>{
  const me=await fetch('/api/auth/me').then(response=>response.json());
  const response=await fetch(`/api/crm/reports/${reportId}`,{method:'PATCH',headers:{'Content-Type':'application/json','X-CSRF-Token':me.csrfToken},body:JSON.stringify({name:reportName,definition,expectedVersion:version})});
  return {status:response.status,body:await response.json()};
 },{reportId:report.reportId,version:sortedSave.body.report.version,reportName,definition});
 assert.equal(allRowsSaved.status,200);assert.deepEqual(allRowsSaved.body.report.definition,definition);
 const allRowsReload=responseFor(page,'/api/crm/reports','GET');await page.reload();
 assert.deepEqual((await json(await allRowsReload,200)).reports.find(item=>item.reportId===report.reportId).definition,definition);
 await page.getByRole('button',{name:reportName,exact:true}).click();await execute();
 const originalViewport=page.viewportSize();
 try{for(const width of [320,390,1440]){await page.setViewportSize({width,height:900});await noOverflow(page);}}finally{await page.setViewportSize(originalViewport);}

 let denied;
 const viewerContext=await page.context().browser().newContext({viewport:originalViewport,ignoreHTTPSErrors:true,serviceWorkers:'block'});
 try{
  await observeContext?.(viewerContext);
  const viewer=await viewerContext.newPage();await login(viewer,harness.origin,account.viewer,'viewer');await openReports(viewer,mobile);
  for(const name of ['Export complete CSV','Save report','Preview file','Commit import'])assert.equal(await viewer.getByRole('button',{name,exact:true}).isDisabled(),true);
  assert.equal(await viewer.getByLabel('CSV file',{exact:true}).isDisabled(),true);
  assert.equal(await viewer.getByRole('region',{name:'Scheduled reports'}).count(),0);
  assert.equal(await viewer.getByRole('button',{name:'Audit log',exact:true}).count(),0);
  const refused=await viewer.evaluate(()=>Promise.all(['/api/crm/report-schedules','/api/crm/audit'].map(async path=>(await fetch(path)).status)));
  assert.deepEqual(refused,[403,403]);
  denied=await viewer.evaluate(async({definition,batch,source})=>{
   const me=await fetch('/api/auth/me').then(response=>response.json()),headers={'X-CSRF-Token':me.csrfToken,'Content-Type':'text/csv','Idempotency-Key':batch.idempotencyKey,'X-Source-System':'wimblo-ui','If-Match':String(batch.version),'X-Source-SHA256':batch.sourceSha256};
   const results={role:me.membership.role,csrfPresent:Boolean(me.csrfToken)};
   for(const [name,path,body,type] of [['export','/api/crm/exports',JSON.stringify({definition}),'application/json'],['preview','/api/crm/imports/preview',source,'text/csv'],['commit',`/api/crm/imports/${batch.batchId}/commit`,source,'text/csv']]){
    const response=await fetch(path,{method:'POST',headers:{...headers,'Content-Type':type},body});results[name]=response.status;
   }
   return results;
  },{definition,batch,source});
  assert.deepEqual(denied,{role:'viewer',csrfPresent:true,export:403,preview:403,commit:403});await noOverflow(viewer);
 }finally{await viewerContext.close();}
 assert.deepEqual(await facts(harness,account),updatedFacts,'Viewer denied requests cannot change any business or audit fact');
 const exportPending=responseFor(page,'/api/crm/exports','POST');
 // Register both listeners before click. The CSV download must be a real browser download.
 const downloadPending=page.waitForEvent('download');downloadPending.catch(()=>{});
 await page.getByRole('button',{name:'Export complete CSV',exact:true}).click();
 const exported=await exportPending;
 const exportedDefinition=exported.request().postDataJSON().definition;
 assert.deepEqual({...exportedDefinition,filters:exportedDefinition.filters??[]},definition);
 assert.equal(exported.status(),200,await exported.text());
 const expectedCsv='displayName,status\r\n'+expectedRows.map(row=>`${cell(row.displayName)},${cell(row.status)}\r\n`).join('');
 assert.equal(await exported.text(),expectedCsv);
 const download=await downloadPending;assert.equal(download.suggestedFilename(),'wimblo-parties.csv');
 const stream=await download.createReadStream(),chunks=[];for await(const chunk of stream)chunks.push(chunk);
 assert.equal(Buffer.concat(chunks).toString('utf8'),expectedCsv);
 const exportedFacts=await facts(harness,account),exportAudit=exportedFacts.audit.filter(row=>row.action==='export.report.generated');
 assert.deepEqual(exportAudit,[{action:'export.report.generated',actor_identity_id:account.owner.identityId,target_id:'parties',details:{dataset:'parties',columns:definition.columns}}]);

 await verifyPreparation({page,harness,account,report:allRowsSaved.body.report,expectedRows});
 await verifyAuditLog({page,mobile,reportName,displayName});
 const owner=await page.evaluate(async()=>{const me=await fetch('/api/auth/me').then(response=>response.json());return {role:me.membership.role,identityId:me.identity.identityId};});
 assert.deepEqual(owner,{role:'owner',identityId:account.owner.identityId});
 return {dashboard:true,reportExecution:true,savedReportReload:true,savedSortReloadExecution:true,savedDateRangeReload:true,preparedReportReload:true,preparationCancellation:true,auditLogRead:true,privateToolsDenied:true,savedReportId:report.reportId,csvExactRows:expectedRows.length,exportAudit:true,invalidImportRetainsSource:true,importPreview:true,importCommit:true,fixedTemplateSourceMappings:true,importMappingUpdate:true,importReplay:true,importReload:true,importAudit:true,importedPartyIds:updatedFacts.mappings.map(row=>row.target_subject_id),expectedPartyCount:updatedFacts.parties.length,viewerDenied:denied,ownerSessionPreserved:true,noOverflow:true};
}

// The generated snapshot must survive a reload. Only the worker's clock advances.
async function verifyPreparation({page,harness,account,report,expectedRows}){
 const box=page.getByRole('region',{name:'Scheduled reports',exact:true});
 const button=name=>box.getByRole('button',{name,exact:true});
 const path='/api/crm/report-schedules';
 const future=minutes=>new Date(Date.now()+minutes*60000).toISOString().slice(0,16);
 async function schedule(minutes){
  const due=future(minutes);
  await box.getByLabel('Saved report',{exact:true}).selectOption(report.reportId);
  await box.getByLabel('Preparation time (UTC)',{exact:true}).fill(due);
  const created=responseFor(page,path,'POST');
  await button('Schedule report').press('Enter');
  const {schedule}=await json(await created,201);
  assert.equal(schedule.reportId,report.reportId);
  assert.equal(schedule.reportVersion,report.version);
  assert.equal(new Date(schedule.dueAt).toISOString(),due+':00.000Z');
  await box.getByText('Pending',{exact:true}).waitFor();
  return schedule;
 }
 const first=await schedule(5);
 const cancelling=responseFor(page,path+'/'+first.scheduleId+'/cancel','POST');
 await button('Cancel preparation').click();
 const cancelled=await json(await cancelling,200);
 assert.equal(cancelled.schedule.scheduleId,first.scheduleId);
 await box.getByText('Cancelled',{exact:true}).waitFor();
 const second=await schedule(10);
 const {createModuleService}=await import('../../server/production/moduleService.js');
 const {createCrmReportScheduleService}=await import('../../server/production/crmReportScheduleService.js');
 const {tenantPool}=harness,moduleService=createModuleService({tenantPool});
 const run=()=>createCrmReportScheduleService({tenantPool,moduleService,clock:()=>new Date(second.dueAt)}).runDue({tenantId:account.tenantId});
 const prepared=await run();assert.equal(prepared.ready,1);assert.equal(prepared.failed,0);
 assert.equal((await run()).ready,0,'A restarted worker must not repeat a completed occurrence');
 await button('Refresh schedules').click();
 await box.getByText('Ready',{exact:true}).waitFor();
 await page.reload();
 await box.getByText('Cancelled',{exact:true}).waitFor();
 await box.getByText('Ready',{exact:true}).waitFor();
 const read=responseFor(page,path+'/'+second.scheduleId+'/result','GET');
 await button('View prepared report').press('Enter');
 const {result}=await json(await read,200);
 assert.deepEqual(result.rows,expectedRows);assert.equal(result.truncated,false);
 const table=box.getByRole('table',{name:'Prepared report',exact:true});
 await table.getByRole('cell',{name:expectedRows[0].displayName,exact:true}).waitFor();
 assert.deepEqual(await table.locator('tbody tr').allTextContents(),expectedRows.map(row=>row.displayName+row.status));
 await reflow(page);
 await button('Close prepared report').click();
 assert.equal(await table.count(),0);
 // A monthly run keeps its original day after a short month. Retain the
 // completed occurrence if the owner cancels the remaining series.
 const anchor=new Date().getUTCFullYear()+2;
 const firstRun=anchor+'-01-31T11:45';
 await box.getByLabel('Saved report',{exact:true}).selectOption(report.reportId);
 await box.getByLabel('Preparation time (UTC)',{exact:true}).fill(firstRun);
 await box.getByRole('combobox',{name:'Repeat',exact:true}).selectOption('monthly');
 await box.getByRole('spinbutton',{name:'Number of runs',exact:true}).fill('3');
 await button('Review dates').press('Enter');
 const dates=box.getByRole('list',{name:'Run dates (UTC)'});
 await dates.waitFor();
 assert.equal(await dates.getByRole('listitem').count(),3);
 await reflow(page);
 const recurring=responseFor(page,path,'POST');
 await button('Confirm schedule').press('Enter');
 const {schedules}=await json(await recurring,201);
 assert.equal(schedules.length,3);
 assert.deepEqual(schedules.map(item=>item.dueAt),[0,1,2].map(month=>new Date(Date.UTC(anchor,month+1,0,11,45)).toISOString()));
 assert.deepEqual(schedules.map(item=>item.seriesIndex),[1,2,3]);
 assert.ok(schedules[0].seriesId&&schedules.every(item=>item.seriesId===schedules[0].seriesId));
 const worker=createCrmReportScheduleService({tenantPool,moduleService,clock:()=>new Date(schedules[0].dueAt)});
 assert.deepEqual(await worker.runDue({tenantId:account.tenantId}),{ready:1,failed:0});
 await page.reload();
 await button('Cancel series').first().waitFor();
 await button('Cancel series').first().click();
 const pending=page.waitForResponse(res=>res.request().method()==='POST'&&new URL(res.url()).pathname.endsWith('/cancel-series'));
 await button('Confirm cancellation').click();
 assert.equal((await json(await pending,200)).cancelledCount,2);
 await page.reload();
 await box.getByText('Cancelled',{exact:true}).first().waitFor();
 assert.equal(await button('Cancel series').count(),0);
 const seriesFacts=await tenantPool.withTenantSession(account.tenantId,async db=>(await db.query(
  'SELECT status FROM crm_report_schedules WHERE tenant_id=$1 AND series_id=$2 ORDER BY series_index',
  [account.tenantId,schedules[0].seriesId])).rows.map(row=>row.status));
 assert.deepEqual(seriesFacts,['ready','cancelled','cancelled']);
 await reflow(page);
}

async function reflow(page){
 const original=page.viewportSize();
 try{await page.setViewportSize({width:320,height:844});await noOverflow(page);}
 finally{await page.setViewportSize(original);}
}

async function verifyAuditLog({page,mobile,reportName,displayName}){
 const pending=responseFor(page,'/api/crm/audit','GET');
 await navigate(page,mobile,'Audit log','Audit log');
 const {events}=await json(await pending,200);
 assert.ok(events.some(event=>event.action==='export.report.generated'));
 for(const event of events)assert.deepEqual(Object.keys(event).sort(),['action','auditId','occurredAt','targetType']);
 const list=page.getByRole('list',{name:'Audit events',exact:true});
 await list.getByText('Report exported',{exact:true}).waitFor();
 assert.equal(await list.getByRole('listitem').count(),events.length);
 for(const privateValue of [reportName,displayName])assert.ok(!(await list.innerText()).includes(privateValue));
 await reflow(page);
 await page.reload();
 await list.getByText('Report exported',{exact:true}).waitFor();
 await noOverflow(page);
}
