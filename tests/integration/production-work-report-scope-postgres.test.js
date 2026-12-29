import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';
import {PERSISTENCE_CODES as C,createPostgresPool} from '../../server/persistence/index.js';
import {createCrmRepository} from '../../server/production/crmRepository.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createCrmReportingService} from '../../server/production/crmReportingService.js';
import {createCrmReportScheduleService} from '../../server/production/crmReportScheduleService.js';

const root=fileURLToPath(new URL('../../',import.meta.url));
const dateRange={from:'2026-03-01',to:'2026-03-31'};
const datasets=[['tasks','title'],['activities','summary']];
const mixed=['Lead work','Opportunity work','Party work'],coreOnly=['Party work'];
const definition=(dataset,field)=>({dataset,columns:[field],dateRange,sort:{field,direction:'asc'}});
const rows=(field,names)=>names.map(name=>({[field]:name}));

function actor({tenantId,owner,staff},delegatedVersion){
 const identityId=delegatedVersion?staff.identityId:owner.identityId;
 const role=delegatedVersion?'staff':'owner',version=delegatedVersion??1;
 const membership={tenantId,identityId,role,status:'active',version,
  ...(delegatedVersion?{coreProfile:'manager',coreExport:true,coreBulk:false}:{})};
 return {tenantId,actorIdentityId:identityId,actorRole:role,auditSession:{
  tenantId,identityId,tenant:{tenantId,status:'active'},identity:{identityId,status:'active'},
  membership,membershipVersion:version,mfaVerifiedAt:new Date().toISOString()
 }};
}

async function seedWork(tenantPool,owner){
 const crm=createCrmRepository({tenantPool,clock:()=>new Date('2026-03-10T12:00:00Z')});
 const {partyId}=await crm.createPerson({...owner,firstName:'Casey',lastName:'Lee',displayName:'Casey Lee'});
 const stages=['open','won','lost'].map((kind,i)=>({kind,name:kind,stageId:randomUUID(),position:i+1,probability:[50,100,0][i]}));
 const {pipelineId}=await crm.ensureDefaultPipeline({...owner,name:'Sales',stages});
 const terms={currency:'USD',probability:50,expectedCloseDate:'2026-04-30'};
 const lead=await crm.createLead({...owner,...terms,partyId,pipelineId,stageId:stages[0].stageId,source:'Referral',expectedValueCents:100});
 const {opportunity}=await crm.convertLead({...owner,...terms,leadId:lead.leadId,expectedVersion:lead.version,name:'Renewal'});
 for(const [subjectId,label] of [[partyId,'Party work'],[lead.leadId,'Lead work'],[opportunity.opportunityId,'Opportunity work']]){
  await crm.createTask({...owner,subjectId,title:label,ownerIdentityId:owner.actorIdentityId});
  await crm.createActivity({...owner,subjectId,activityType:'call',summary:label});
 }
}

test('Core work reports respect Sales subject access across interactive and scheduled results',async t=>{
 const {accounts,tenantPool,database}=await createProductionHarness(root,cleanup=>t.after(cleanup),{includeStaff:true});
 const account=accounts.desktop,owner=actor(account),{tenantId}=owner;
 const base=localDatabaseUrl();base.pathname='/'+database;
 const fixture=createPostgresPool({connectionString:base.toString(),max:1,acquireAttempts:1});
 try{
  const {rows:[grant]}=await fixture.withAdminSession(db=>db.query(
   `UPDATE wimblo_platform.memberships SET core_profile='manager',core_export=true,version=version+1
    WHERE tenant_id=$1 AND identity_id=$2 AND role='staff' RETURNING version`,[tenantId,account.staff.identityId]));
  const manager=actor(account,Number(grant.version));
  const moduleService=createModuleService({tenantPool});
  const reports=createCrmReportingService({tenantPool,moduleService});
  let now=Date.now();
  const schedules=createCrmReportScheduleService({tenantPool,moduleService,clock:()=>new Date(now)});
  const sales={tenantId,code:'sales',reason:'Verify mixed subject reports'};
  const enabled=await moduleService.enable({...sales,expectedVersion:0});
  await seedWork(tenantPool,owner);

  async function checkReports(state,expected){
   for(const [dataset,field] of datasets){
    const report=definition(dataset,field);
    await t.test(dataset+' preview with Sales '+state,async()=>{
     const result=await reports.executeReport({...manager,definition:report});
     assert.deepEqual(result.rows,rows(field,expected));
     assert.equal(result.truncated,false);
    });
    await t.test(dataset+' dashboard with Sales '+state,async()=>{
     const result=await reports.dashboard({...owner,dataset,...dateRange});
     assert.equal(result.total,expected.length);
    });
    for(const [caller,visible] of [[owner,expected],[manager,coreOnly]]){
     await t.test(dataset+' '+(caller===manager?'Manager':'owner')+' CSV with Sales '+state,async()=>{
      const result=await reports.exportReport({...caller,definition:report});
      assert.equal(result.csv,[field,...visible,''].join('\r\n'));
      assert.equal(result.rowCount,visible.length);
     });
    }
   }
  }
  await checkReports('enabled',mixed);
  const queued=[];
  for(const [dataset,field] of datasets){
   const report=await reports.saveReport({...owner,name:dataset,definition:definition(dataset,field)});
   const {schedules:runs}=await schedules.createSchedule({...owner,reportId:report.reportId,
    reportVersion:report.version,dueAt:new Date(now+60000).toISOString(),recurrence:{frequency:'daily',count:3}});
   queued.push({dataset,field,first:runs[0].scheduleId,second:runs[1].scheduleId,third:runs[2].scheduleId});
  }
  const read=async scheduleId=>(await schedules.readResult({...owner,scheduleId})).result.rows;
  now+=60000;
  assert.deepEqual(await schedules.runDue({tenantId}),{ready:2,failed:0});
  for(const item of queued){
   assert.deepEqual(await read(item.first),rows(item.field,mixed));
   // Restore a historical result with the pre-41 column list. Its subject coverage is unknown.
   const {rows:[legacy]}=await fixture.withTransaction(tenantId,db=>db.query(
    `INSERT INTO crm_report_schedules(tenant_id,schedule_id,report_id,report_version,owner_identity_id,
      due_at,status,result,created_at,updated_at,completed_at,version)
     SELECT tenant_id,gen_random_uuid(),report_id,report_version,owner_identity_id,
      due_at-interval '1 second',status,result,created_at,updated_at,completed_at,version
     FROM crm_report_schedules WHERE tenant_id=$1 AND schedule_id=$2 AND work_scope='sales'
     RETURNING schedule_id,work_scope`,[tenantId,item.first]));
   assert.equal(legacy.work_scope,null);
   item.legacy=legacy.schedule_id;
   assert.deepEqual(await read(item.legacy),rows(item.field,mixed));
  }

  const retiring=await moduleService.beginRetirement({...sales,expectedVersion:enabled.version,dependencyReview:true,exportReview:true});
  const disabled=await moduleService.disable({...sales,expectedVersion:retiring.version});
  await checkReports('disabled',coreOnly);
  now+=86400000;
  assert.deepEqual(await schedules.runDue({tenantId}),{ready:2,failed:0});
  for(const {dataset,field,first,second,legacy} of queued){
   await t.test(dataset+' historical snapshot without a scope requires Sales',async()=>{
    await assert.rejects(()=>read(legacy),{code:C.ISOLATION});
   });
   await t.test(dataset+' mixed snapshot is unavailable after Sales is disabled',async()=>{
    await assert.rejects(()=>read(first),{code:C.ISOLATION});
   });
   await t.test(dataset+' queued report prepares only party work after Sales is disabled',async()=>{
    const {rows:[stored]}=await tenantPool.withTenantSession(tenantId,db=>db.query(
     'SELECT result,work_scope FROM crm_report_schedules WHERE tenant_id=$1 AND schedule_id=$2',[tenantId,second]));
    assert.equal(stored.work_scope,'party');
    assert.deepEqual(stored.result.rows,rows(field,coreOnly));
    assert.deepEqual(await read(second),rows(field,coreOnly));
   });
  }
  await moduleService.enable({...sales,expectedVersion:disabled.version});
  now+=86400000;
  assert.deepEqual(await schedules.runDue({tenantId}),{ready:2,failed:0});
  for(const {dataset,field,first,second,third,legacy} of queued){
   await t.test(dataset+' prepared scope survives Sales reactivation on a daily series',async()=>{
    for(const [scheduleId,scope,expected] of [[first,'sales',mixed],[second,'party',coreOnly],[third,'sales',mixed],[legacy,'unknown',mixed]]){
     const {result}=await schedules.readResult({...owner,scheduleId});
     assert.equal(result.workScope,scope);
     assert.deepEqual(result.rows,rows(field,expected));
    }
   });
  }
 }finally{await fixture.end();}
});

test('Due tasks name their record only for a caller who may read the task',async t=>{
 const {tenantPool,accounts}=await createProductionHarness(root,cleanup=>t.after(cleanup),{includeStaff:true});
 const owner=actor(accounts.desktop),other=actor(accounts.mobile),{tenantId}=owner;
 const moduleService=createModuleService({tenantPool});
 const reports=createCrmReportingService({tenantPool,moduleService});
 const sales={tenantId,code:'sales',reason:'Verify the record named on a due task'};
 const enabled=await moduleService.enable({...sales,expectedVersion:0});
 const crm=createCrmRepository({tenantPool,clock:()=>new Date('2026-03-10T12:00:00Z')});
 const person=(caller,firstName,lastName)=>crm.createPerson({...caller,firstName,lastName,displayName:firstName+' '+lastName});
 const task=(caller,subjectId,title,day)=>crm.createTask({...caller,subjectId,title,ownerIdentityId:caller.actorIdentityId,dueAt:day+'T12:00:00Z'});
 const casey=await person(owner,'Casey','Lee'),dana=await person(owner,'Dana','Prospect'),omar=await person(owner,'Omar','Deal');
 const stages=['open','won','lost'].map((kind,i)=>({kind,name:kind,stageId:randomUUID(),position:i+1,probability:[50,100,0][i]}));
 const {pipelineId}=await crm.ensureDefaultPipeline({...owner,name:'Sales',stages});
 const terms={currency:'USD',probability:50,expectedCloseDate:'2026-04-30'};
 const lead=partyId=>crm.createLead({...owner,...terms,partyId,pipelineId,stageId:stages[0].stageId,source:'Referral',expectedValueCents:100});
 const danaLead=await lead(dana.partyId),omarLead=await lead(omar.partyId);
 const {opportunity}=await crm.convertLead({...owner,...terms,leadId:omarLead.leadId,expectedVersion:omarLead.version,name:'Renewal'});
 await task(owner,casey.partyId,'Call Casey','2026-03-11');
 await task(owner,danaLead.leadId,'Ring the lead','2026-03-12');
 await task(owner,opportunity.opportunityId,'Send the proposal','2026-03-13');
 await task(owner,casey.partyId,'Much later','2026-05-01');
 const foreign=await person(other,'Foreign','Person');
 await task(other,foreign.partyId,'Foreign task','2026-03-11');
 const named=(title,party)=>[title,{id:party.partyId,name:party.displayName}];
 const due=async caller=>(await reports.dueTasks({...caller,through:'2026-03-31'})).rows;
 const listed=async caller=>(await due(caller)).map(row=>[row.title,row.record]);
 const all=[named('Call Casey',casey),named('Ring the lead',dana),named('Send the proposal',omar)];
 const staff={tenantId,actorIdentityId:accounts.desktop.staff.identityId,actorRole:'staff'};
 for(const caller of [owner,staff,{...staff,actorRole:'viewer'}]){
  await t.test(caller.actorRole+' sees the record each task is about',async()=>assert.deepEqual(await listed(caller),all));
 }
 await t.test('another organization gets only its own records',async()=>assert.deepEqual(await listed(other),[named('Foreign task',foreign)]));
 await t.test('a role without report access gets nothing',async()=>assert.rejects(()=>due({...owner,actorRole:'volunteer'}),{code:C.ISOLATION}));
 const retiring=await moduleService.beginRetirement({...sales,expectedVersion:enabled.version,dependencyReview:true,exportReview:true});
 await moduleService.disable({...sales,expectedVersion:retiring.version});
 await t.test('with Sales off, Sales work and the names on it stay hidden',async()=>{
  const rows=await due(owner);
  assert.deepEqual(rows.map(row=>[row.title,row.record]),[named('Call Casey',casey)]);
  assert.doesNotMatch(JSON.stringify(rows),/Dana Prospect|Omar Deal|Foreign Person/);
 });
});

test('Saved report pages use the last visible report as a tenant-scoped cursor across timestamp ties',async t=>{
 const {tenantPool,accounts}=await createProductionHarness(root,cleanup=>t.after(cleanup));
 const owner=actor(accounts.desktop),other=actor(accounts.mobile);
 const moduleService=createModuleService({tenantPool});
 const sales={tenantId:owner.tenantId,code:'sales',reason:'Verify saved report cursor eligibility'};
 const enabled=await moduleService.enable({...sales,expectedVersion:0});
 let now=Date.now();
 const reports=createCrmReportingService({tenantPool,moduleService,clock:()=>new Date(now)});
 const id=i=>'00000000-0000-4000-8000-'+String(i).padStart(12,'0');
 const parties={dataset:'parties',columns:['displayName']};
 const save=(caller,i,definition=parties)=>reports.saveReport({...caller,reportId:id(i),name:'Report '+i,definition});
 // Newest has the largest ID, oldest the smallest. A cursor on the ID alone would lose the oldest.
 const oldest=await save(owner,1);
 now+=1000;
 const tied=[];
 for(let i=1;i<=101;i++)tied.push(await save(owner,i*2));
 const foreign=await save(other,7);
 const commercial=await save(owner,5,{dataset:'leads',columns:['status']});
 now+=1000;
 const newest=await save(owner,500);
 const page=before=>reports.listReports({...owner,limit:100,...(before===undefined?{}:{before})});
 const retiring=await moduleService.beginRetirement({...sales,expectedVersion:enabled.version,dependencyReview:true,exportReview:true});
 await moduleService.disable({...sales,expectedVersion:retiring.version});
 await t.test('two pages include every visible report once in descending timestamp and ascending ID order',async()=>{
  const first=await page();
  assert.deepEqual(first,{reports:[newest,...tied.slice(0,99)],hasMore:true});
  const second=await page(first.reports.at(-1).reportId);
  assert.deepEqual(second,{reports:[...tied.slice(99),oldest],hasMore:false});
  assert.deepEqual(await page(oldest.reportId),{reports:[],hasMore:false});
 });
 for(const [name,before,code] of [['unknown',randomUUID(),C.NOT_FOUND],['foreign',foreign.reportId,C.NOT_FOUND],
   ['disabled Sales',commercial.reportId,C.NOT_FOUND],['malformed','invalid',C.INVALID]]){
  await t.test(name+' cursor is rejected',async()=>assert.rejects(()=>page(before),{code}));
 }
});
