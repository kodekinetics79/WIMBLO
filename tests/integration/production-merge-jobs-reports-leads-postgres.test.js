// Task reminders, the gift acknowledgement job, saved reports, report filters and lead conversion after two records
// are merged.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createCrmRepository} from '../../server/production/crmRepository.js';
import {createJobRepository} from '../../server/production/jobRepository.js';
import {createWorkerTaskRepository} from '../../server/production/workerTaskRepository.js';
import {createCrmReportingService} from '../../server/production/crmReportingService.js';
import {createFundraisingRepository} from '../../server/production/fundraisingRepository.js';
import {ACKNOWLEDGEMENT_TASK_KIND,createFundraisingJobHandlers} from '../../server/production/fundraisingJobs.js';
import {createMembershipService} from '../../server/production/membershipService.js';
import {createTestPaymentProvider} from '../../server/production/providers/paymentProvider.js';
import {createPaymentService} from '../../server/production/paymentService.js';
import {DUE,TERMINAL,backup,funds,merged,mergeFixture,reason,restoresEqual} from './partyMergeFixture.js';
// A service refusal: its status, code and sentence.
const conflict=sentence=>error=>error.status===409&&error.code==='PERSISTENCE_CONFLICT'&&sentence.test(error.message);

test('jobs, reports and leads follow a merged person in PostgreSQL',async t=>{
 const f=await mergeFixture(t),w=await f.world({modules:['core','sales','membership','payments']});
 const jobs=createJobRepository({tenantPool:f.deps.tenantPool});
  const owner=()=>w.input(),call=fn=>w.run(fn),{gift}=await funds(f,w);
 // Signed-in calls carry the session they run under.
 const signedIn=service=>new Proxy({},{get:(_,key)=>args=>call(auth=>service[key]({...args,auditSession:auth}))});
 const worker=createCrmRepository({tenantPool:f.deps.tenantPool,auditService:f.deps.auditService,jobRepository:jobs});
 const reports=signedIn(createCrmReportingService({tenantPool:f.deps.tenantPool,moduleService:f.deps.moduleService,auditService:f.deps.auditService}));
 const crm=signedIn(worker);
 const [a,b]=[await w.person('Old record'),await w.person('New record')];
 const later=hours=>new Date(Date.now()+hours*3_600_000).toISOString();

 // Sales before the merge: one lead already converted, two still open.
 const stages=['open','won','lost'].map((kind,i)=>({kind,name:kind,stageId:randomUUID(),position:i+1,probability:[50,100,0][i]}));
 const {pipelineId}=await crm.ensureDefaultPipeline({...owner(),name:'Sales',stages});
 const terms={currency:'USD',probability:50,expectedCloseDate:'2027-04-30'};
 const leadFor=partyId=>({...owner(),...terms,leadId:randomUUID(),partyId,pipelineId,stageId:stages[0].stageId,source:'Referral',expectedValueCents:100});
 const convert=(lead,name)=>({...owner(),...terms,leadId:lead.leadId,opportunityId:randomUUID(),expectedVersion:lead.version,name});
 const done=await crm.createLead(leadFor(a)),open=await crm.createLead(leadFor(a)),moving=await crm.createLead(leadFor(a));
 const doneRequest=convert(done,'Before the merge'),converted=await crm.convertLead(doneRequest);
 assert.equal(converted.opportunity.partyId,a);
 const task=await crm.createTask({...owner(),subjectId:a,title:'Call',ownerIdentityId:w.identityId,dueAt:DUE,reminderAt:later(24)});
 const giftId=await gift(a,2500);
 const membership=createMembershipService(f.deps),payments=createPaymentService({...f.deps,provider:createTestPaymentProvider()});
 const today=new Date().toISOString().slice(0,10);
 const {planId}=await call(auth=>membership.savePlan({auth,body:{requestId:randomUUID(),expectedVersion:0,name:'Plan',description:'Members',active:true,graceDays:0}}));
 await call(async auth=>membership.mutate({auth,action:'enroll',body:{requestId:randomUUID(),planId,planVersion:1,partyId:a,partyVersion:await w.partyVersion(a),startsOn:today,endsOn:today,reason}}));
 await call(async auth=>payments.mutate({auth,action:'prepare',body:{requestId:randomUUID(),partyId:a,partyVersion:await w.partyVersion(a),amountMinor:100,currency:'USD',currencyScale:2}}));
 const giftsBy=partyId=>({...owner(),name:`Gifts ${randomUUID()}`,definition:{dataset:'gifts',columns:['partyId','amountCents'],filters:[{field:'partyId',operator:'eq',value:partyId}]}});
 const saved=await reports.saveReport(giftsBy(a)),other=await reports.saveReport(giftsBy(b));
 await w.merge(a,b);

 await t.test('a due task recorded on the earlier record is named for the survivor',async()=>{
  const {rows}=await reports.dueTasks({...owner(),through:DUE.slice(0,10)});
  assert.deepEqual(rows.find(row=>row.title==='Call').record,{id:b,name:'New record'});
 });

 await t.test('the reminder of an existing task can change; nothing new names the earlier record',async()=>{
  const moved=await crm.updateTask({...owner(),taskId:task.taskId,expectedVersion:task.version,reminderAt:later(48)});
  assert.equal(moved.subjectId,a);
  const named=await w.q("SELECT payload FROM wimblo_platform.durable_jobs WHERE payload->>'taskId'=$1",[task.taskId]);
  assert.equal(named.length,2);
  await assert.rejects(()=>crm.createTask({...owner(),subjectId:a,title:'New',ownerIdentityId:w.identityId,dueAt:DUE,reminderAt:later(24)}),TERMINAL);
  const enqueue=(kind,payload)=>w.tx(s=>jobs.enqueueInTransaction(s,{tenantId:w.tenantId,kind,idempotencyKey:randomUUID(),payload}));
  await assert.rejects(()=>enqueue('crm.task_reminder',{taskId:randomUUID(),subjectId:a,expectedTaskVersion:1}),TERMINAL);
  await assert.rejects(()=>enqueue('other.kind',{taskId:task.taskId,subjectId:a}),TERMINAL);
 });

 await t.test('an acknowledgement queued before the merge creates its task on the survivor',async()=>{
  const handlers=createFundraisingJobHandlers({fundraisingRepository:createFundraisingRepository({tenantPool:f.deps.tenantPool}),crmRepository:createWorkerTaskRepository({tenantPool:f.deps.tenantPool,crmRepository:worker}),moduleService:f.deps.moduleService});
  const result=await handlers[ACKNOWLEDGEMENT_TASK_KIND]({tenantId:w.tenantId,jobId:randomUUID(),payload:{giftId,partyId:a}});
  assert.equal(result.outcome,'delivered',JSON.stringify(result));assert.equal(result.subjectId,b);
 });

 await t.test('an open lead converts to the survivor, and both requests replay',async()=>{
  const request=convert(open,'After the merge'),result=await crm.convertLead(request);
  assert.equal(result.opportunity.partyId,b);assert.equal(result.lead.partyId,a);
  assert.equal((await crm.convertLead(request)).opportunity.opportunityId,result.opportunity.opportunityId);
  assert.equal((await crm.convertLead(doneRequest)).opportunity.partyId,a);
  await assert.rejects(()=>crm.convertLead({...request,name:'Different'}),conflict(/The Sales record changed or that ID is already in use/));
 });

 await t.test('a lead of the earlier record can still be qualified, but no new one is created for it',async()=>{
  const request={...owner(),leadId:moving.leadId,status:'working',expectedVersion:moving.version,expectedOwnerVersion:1};
  const changed=await crm.changeLeadStatus(request);
  assert.equal(changed.status,'working');assert.equal(changed.partyId,a);
  assert.equal((await crm.changeLeadStatus(request)).version,changed.version);
  await assert.rejects(()=>crm.createLead(leadFor(a)),merged(b));
  assert.equal((await crm.createLead(leadFor(b))).partyId,b);
 });

 await t.test('a saved report naming the earlier record keeps working; a new one is refused with the survivor',async()=>{
  const run=definition=>reports.executeReport({...owner(),definition});
  const definition={dataset:'gifts',columns:['partyId','amountCents'],filters:[{field:'partyId',operator:'eq',value:a}]};
  assert.deepEqual((await run(definition)).rows,[{partyId:a,amountCents:2500}]);
  const renamed=await reports.updateReport({...owner(),definition,name:'Renamed',reportId:saved.reportId,expectedVersion:saved.version});
  assert.equal(renamed.name,'Renamed');
  await assert.rejects(()=>reports.saveReport(giftsBy(a)),merged(b));
  await assert.rejects(()=>reports.updateReport({...owner(),definition,name:'Moved',reportId:other.reportId,expectedVersion:other.version}),merged(b));
 });

 await t.test('membership and payment reports filtered by the survivor include the earlier record',async()=>{
  for(const dataset of ['memberships','payment_records']){
   const result=await reports.executeReport({...owner(),definition:{dataset,columns:['partyId'],filters:[{field:'partyId',operator:'eq',value:b}]}});
   assert.deepEqual(result.rows.map(row=>row.partyId),[a],dataset);
   const excluded=await reports.executeReport({...owner(),definition:{dataset,columns:['partyId'],filters:[{field:'partyId',operator:'neq',value:b}]}});
   assert.deepEqual(excluded.rows,[],dataset);
  }
 });

 await t.test('a restored workspace equals the merged one',async()=>{
  await restoresEqual(await backup(f,w.tenantId));
 });
});
