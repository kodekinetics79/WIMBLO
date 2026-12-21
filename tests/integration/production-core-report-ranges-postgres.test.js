import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {createProductionHarness} from '../e2e/production-harness.mjs';
import {PERSISTENCE_CODES} from '../../server/persistence/index.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createCrmReportingService} from '../../server/production/crmReportingService.js';

const root=fileURLToPath(new URL('../../',import.meta.url));
const actor=(account,actorRole='owner')=>({tenantId:account.tenantId,actorRole,actorIdentityId:account[actorRole].identityId});
const base={dataset:'parties',columns:['displayName'],filters:[]};
const dateRange={from:'2024-02-29',to:'2024-03-10'};
const sort={field:'createdAt',direction:'desc'};

// Fixed UUID order differs from creation and name order. PostgreSQL preserves the
// last microsecond of each day, which a JavaScript Date fixture would truncate.
async function seed(tenantPool,tenantId,entries){
 await tenantPool.withTransaction(tenantId,async session=>{
  for(const [id,name,createdAt] of entries){
   await session.query(`INSERT INTO parties(tenant_id,party_id,party_type,display_name,created_at)
    VALUES($1,$2,'person',$3,$4::timestamptz)`,[tenantId,`00000000-0000-4000-8000-${String(id).padStart(12,'0')}`,name,createdAt]);
  }
 });
}

test('saved Core party reports preserve optional sort and UTC date ranges across PostgreSQL sessions',async t=>{
 const {tenantPool,accounts}=await createProductionHarness(root,cleanup=>t.after(cleanup));
 const owner=actor(accounts.desktop),viewer=actor(accounts.desktop,'viewer'),other=actor(accounts.mobile);
 const moduleService=createModuleService({tenantPool});
 const reports=createCrmReportingService({tenantPool,moduleService});
 const inZone=zone=>createCrmReportingService({moduleService,tenantPool:{
  withTenantSession:(tenantId,fn)=>tenantPool.withTransaction(tenantId,async session=>{
   const {rows:[setting]}=await session.query("SELECT set_config('TimeZone',$1,true) AS zone",[zone]);
   assert.equal(setting.zone,zone);
   return fn(session);
  })
 }});
 await seed(tenantPool,owner.tenantId,[
  [1,'Before','2024-02-28T23:59:59.999999Z'],
  [2,'Start','2024-02-29T00:00:00Z'],
  [5,'Alpha','2024-02-29T23:59:59.999999Z'],
  [4,'Zulu','2024-02-29T23:59:59.999999Z'],
  [3,'End','2024-03-10T23:59:59.999999Z'],
  [6,'After','2024-03-11T00:00:00Z']
 ]);
 await seed(tenantPool,other.tenantId,[[2,'Other tenant','2024-02-29T00:00:00Z']]);

 const cases=[
  ['Range and hidden sort column',{...base,dateRange,sort},['End','Zulu','Alpha','Start']],
  ['Leap day only',{...base,dateRange:{from:'2024-02-29',to:'2024-02-29'}},['Start','Zulu','Alpha']],
  ['Sort only',{...base,sort:{field:'displayName',direction:'asc'}},['After','Alpha','Before','End','Start','Zulu']],
  ['No range or sort',base,['Before','Start','End','Zulu','Alpha','After']]
 ];
 for(const [name,definition,expected] of cases){
  await t.test(name,async()=>{
   const saved=await reports.saveReport({...owner,name,definition});
   assert.deepEqual(saved.definition,definition);
   for(const zone of ['America/Los_Angeles','Pacific/Auckland']){
    const reader=inZone(zone);
    const reopened=(await reader.listReports(viewer)).reports.find(row=>row.reportId===saved.reportId);
    assert.deepEqual(reopened,saved,zone);
    const result=await reader.executeReport({...viewer,definition:reopened.definition});
    assert.deepEqual(result,{dataset:'parties',rows:expected.map(displayName=>({displayName})),truncated:false},zone);
   }
  });
 }

 await t.test('a different tenant cannot reopen or overwrite a report and sees only its own matching party',async()=>{
  const before=await reports.listReports(owner);
  assert.equal(before.reports.length,cases.length);
  const {reportId,version}=before.reports[0];
  assert.deepEqual(await reports.listReports(other),{reports:[],hasMore:false});
  await assert.rejects(()=>reports.updateReport({...other,reportId,expectedVersion:version,name:'Foreign update',definition:base}),{code:PERSISTENCE_CODES.NOT_FOUND});
  const result=await reports.executeReport({...other,definition:{...base,dateRange,sort}});
  assert.deepEqual(result.rows,[{displayName:'Other tenant'}]);
  assert.deepEqual(await reports.listReports(owner),before);
 });

 await t.test('a viewer can reopen reports but cannot create or change a saved definition',async()=>{
  const before=await reports.listReports(viewer);
  const {reportId,version}=before.reports[0];
  const request={...viewer,name:'Viewer change',definition:{...base,dateRange,sort}};
  await assert.rejects(()=>reports.saveReport(request),{code:PERSISTENCE_CODES.ISOLATION});
  await assert.rejects(()=>reports.updateReport({...request,reportId,expectedVersion:version}),{code:PERSISTENCE_CODES.ISOLATION});
  assert.deepEqual(await reports.listReports(owner),before);
 });

 await t.test('invalid calendar days, reversed dates and excessive windows are refused before persistence',async()=>{
  const before=await reports.listReports(owner);
  for(const range of [
   {from:'2025-02-29',to:'2025-03-01'},
   {from:'2024-04-01',to:'2024-04-31'},
   {from:'2024-03-01',to:'2024-02-29'},
   {from:'2024-01-01',to:'2025-01-02'}
  ]){
   const definition={...base,dateRange:range};
   await assert.rejects(()=>reports.saveReport({...owner,name:'Invalid range',definition}),{code:PERSISTENCE_CODES.INVALID});
   await assert.rejects(()=>reports.executeReport({...owner,definition}),{code:PERSISTENCE_CODES.INVALID});
  }
  assert.deepEqual(await reports.listReports(owner),before);
 });

 await t.test('editing a saved report clears its range and replaces its sort without retaining stale fields',async()=>{
  const original=(await reports.listReports(owner)).reports.find(row=>row.name===cases[0][0]);
  const definition={...base,sort:{field:'createdAt',direction:'asc'}};
  const updated=await reports.updateReport({...owner,reportId:original.reportId,name:original.name,expectedVersion:original.version,definition});
  assert.equal(updated.version,original.version+1);
  const reader=inZone('Pacific/Auckland');
  const reopened=(await reader.listReports(viewer)).reports.find(row=>row.reportId===original.reportId);
  assert.deepEqual(reopened,updated);
  assert.deepEqual(reopened.definition,definition);
  const result=await reader.executeReport({...viewer,definition:reopened.definition});
  assert.deepEqual(result.rows.map(row=>row.displayName),['Before','Start','Zulu','Alpha','End','After']);
 });
});
