// Automation (migration 102): three fixed rules that create follow-up tasks, against real PostgreSQL.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {createAutomationService} from '../../server/production/automationService.js';
import {installGiftImportRoutes} from '../../server/production/fundraisingImport.js';
import {createFundraisingRepository} from '../../server/production/fundraisingRepository.js';
import {ACKNOWLEDGEMENT_TASK_KIND,createFundraisingJobHandlers} from '../../server/production/fundraisingJobs.js';
import {createGivingRepository} from '../../server/production/giving/givingRepository.js';
import {createJobRepository} from '../../server/production/jobRepository.js';
import {createMembershipService} from '../../server/production/membershipService.js';
import {backup,funds,mergeFixture,restoresEqual,pgCode,H} from './partyMergeFixture.js';
import {member} from './eventTicketFixture.js';

const denied=error=>['42501','23514'].includes(pgCode(error));
const day=n=>new Date(Date.now()+n*86_400_000).toISOString().slice(0,10);
const unique=prefix=>prefix+randomBytes(6).toString('hex');

async function setup(t){
 const f=await mergeFixture(t),deps={...f.deps,crmRepository:f.repository};
 const service=(over={})=>createAutomationService({...deps,...over,controlRepository:{listAssignmentMembers:async tenantId=>(await f.owner.withAdminSession(s=>s.query(
  `SELECT m.identity_id AS "identityId",i.display_name AS "displayName",m.role FROM wimblo_platform.memberships m
   JOIN wimblo_platform.global_identities i USING(identity_id) WHERE m.tenant_id=$1 AND m.status='active'`,[tenantId]))).rows},log:()=>{},...over});
 const automation=service();
 const organization=async()=>{
  const w=await f.world({modules:['core','payments','membership']}),T=w.tenantId,A=w.identityId;
  await funds(f,w);
  const staffId=await member(f,w,'staff');
  const [{designation_id:designation}]=await w.q('SELECT designation_id FROM fundraising_designations');
  const save=(rule,over={})=>w.run(async auth=>{
   const now=(await automation.settings(auth)).rules.find(item=>item.rule===rule);
   return automation.saveRule(auth,rule,{enabled:true,assigneeIdentityId:staffId,expectedVersion:now.version,
    ...rule==='gift_thank_you'?{minimumCents:1000}:{},...rule==='membership_lapsing'?{daysBefore:14}:{},...over});
  });
  const gift=(partyId,amount=5000,{date=day(0),acknowledged=false,recordedDaysAgo=0}={})=>w.tx(async db=>{
   const id=randomUUID();
   await db.query(`INSERT INTO fundraising_gifts(tenant_id,gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,recorded_by_identity_id,acknowledged_on,acknowledgement_channel,created_at)
    VALUES($1,$2,$3,$4,$5,'USD','cash','check',$6,$7,$8,now()-make_interval(days=>$9))`,[T,id,partyId,date,amount,A,acknowledged?date:null,acknowledged?'post':null,recordedDaysAgo]);
   await db.query("INSERT INTO fundraising_gift_allocations VALUES($1,$2,$3,$4,'USD')",[T,id,designation,amount]);
   return id;
  });
  const tasks=()=>w.q('SELECT task_id,subject_id,title,status,owner_identity_id FROM crm_tasks ORDER BY created_at,task_id');
  return {...w,staffId,save,gift,tasks,sweep:()=>automation.sweep(T),settings:()=>w.run(auth=>automation.settings(auth))};
 };
 return {f,automation,service,organization};
}

test('every rule starts off, and nothing is created until one is switched on',async t=>{
 const {organization}=await setup(t),o=await organization(),party=await o.person();
 const {rules,members}=await o.settings();
 assert.deepEqual(rules.map(rule=>[rule.rule,rule.enabled,rule.version]),
  [['gift_thank_you',false,0],['payment_failed',false,0],['membership_lapsing',false,0]]);
 assert.ok(members.some(item=>item.identityId===o.staffId));
 assert.ok(!members.some(item=>item.identityId===o.helperId),'helpers cannot be assigned');
 await o.gift(party);
 assert.deepEqual(await o.sweep(),{created:0,cancelled:0});
 assert.deepEqual(await o.tasks(),[]);
});

test('a new gift at or above the minimum gets exactly one thank-you task, and older gifts get none',async t=>{
 const {organization,service,automation}=await setup(t),o=await organization(),party=await o.person('Dana Lee'),held=await o.person('Held One'),gone=await o.person('Gone One');
 await o.gift(party);
 await o.save('gift_thank_you');
 assert.deepEqual(await o.sweep(),{created:0,cancelled:0},'recorded before the rule was on');
 await o.gift(party,999);
 await o.gift(party,5000,{date:day(-90)});
 await o.gift(party,5000,{acknowledged:true});
 await o.q("INSERT INTO party_contact_holds(tenant_id,party_id,version,held,reason,actor_identity_id,request_id,request_sha256) VALUES($1,$2,1,true,'Asked us to stop',$3,$4,$5)",[o.tenantId,held,o.identityId,randomUUID(),H]);
 await o.gift(held);
 await o.q('UPDATE people SET is_deceased=true WHERE party_id=$1',[gone]);
 await o.gift(gone);
 assert.equal((await o.sweep()).created,0);
 await o.gift(party,1000);
 // Two processes at once, then a retry.
 const results=await Promise.all([automation.sweep(o.tenantId),service().sweep(o.tenantId),service().sweep(o.tenantId)]);
 assert.equal(results.reduce((sum,result)=>sum+result.created,0),1);
 assert.equal((await o.sweep()).created,0);
 const [task,...more]=await o.tasks();
 assert.equal(more.length,0);
 assert.match(task.title,/thank/i);assert.match(task.title,/USD 10\.00/);
 assert.equal(task.owner_identity_id,o.staffId);assert.equal(task.status,'open');
});

test('imported gifts get no thank-you task',async t=>{
 const {f,organization}=await setup(t),o=await organization(),party=await o.person();
 await o.save('gift_thank_you');
 const [{designation_id:designation}]=await o.q('SELECT designation_id FROM fundraising_designations');
 // The real import screen's two steps: review, then post.
 const routes={},app={get:()=>{},post:(path,...handlers)=>{routes[path]=handlers.at(-1);}},pass=(req,res,next)=>next();
 installGiftImportRoutes(app,{tenantPool:f.tenantPool,moduleService:f.moduleService,auditService:f.auditService,reviewSecret:'r'.repeat(40),
  requireTenantSession:pass,requireCsrf:pass,requireRecentAuthentication:pass});
 const post=(step,body)=>o.run(async auth=>{let sent;const res={status:()=>res,json:value=>{sent=value;}};
  await routes['/api/fundraising/gift-imports/'+step]({productionSession:auth,body},res);return sent;});
 const body={source:'external_ref,party_id,gift_date,amount_cents,currency,payment_method,designation_id,pledge_id,receipt_status\n'
  +`OLD-1,${party},${day(0)},5000,USD,check,${designation},,none`,expectedCount:1,expectedCents:5000};
 const {reviewToken}=await post('preview',body);
 assert.equal((await post('commit',{...body,reviewToken})).committed,true);
 assert.equal((await o.sweep()).created,0);
 assert.equal((await o.q('SELECT count(*)::int AS n FROM fundraising_gifts'))[0].n,1);
});

test('a reversed gift loses its open task, keeps finished work, and gets none afterwards',async t=>{
 const {f,organization}=await setup(t),o=await organization(),party=await o.person();
 const fundraising=createFundraisingRepository({tenantPool:f.tenantPool,auditService:f.deps.auditService});
 const voidGift=giftId=>o.run(auth=>fundraising.voidGift({...o.input(),auditSession:auth,giftId,expectedVersion:1,reason:'Entered twice by mistake'}));
 await o.save('gift_thank_you');
 const first=await o.gift(party,2000),second=await o.gift(party,3000);
 assert.equal((await o.sweep()).created,2);
 const [a,b]=await o.tasks(),done=a.title.includes('30.00')?a:b;
 await o.run(auth=>f.repository.updateTask({tenantId:o.tenantId,taskId:done.task_id,actorIdentityId:o.identityId,expectedVersion:1,status:'completed'}));
 await voidGift(first);await voidGift(second);
 const third=await o.gift(party,4000);await voidGift(third);
 await o.save('gift_thank_you',{enabled:false});
 assert.deepEqual(await o.sweep(),{created:0,cancelled:1});
 assert.deepEqual((await o.tasks()).map(task=>task.status).sort(),['cancelled','completed']);
 assert.deepEqual(await o.sweep(),{created:0,cancelled:0});
});

test('the older acknowledgement job and the rule never make two tasks for one gift',async t=>{
 const {f,organization}=await setup(t),o=await organization(),party=await o.person();
 const fundraising=createFundraisingRepository({tenantPool:f.tenantPool,auditService:f.deps.auditService});
 const jobs=createJobRepository({tenantPool:f.tenantPool});
 const handler=createFundraisingJobHandlers({fundraisingRepository:fundraising,crmRepository:f.repository,moduleService:f.moduleService})[ACKNOWLEDGEMENT_TASK_KIND];
 const queued=async(giftId)=>{
  const payload={giftId,partyId:party};
  await jobs.enqueue({tenantId:o.tenantId,kind:ACKNOWLEDGEMENT_TASK_KIND,idempotencyKey:`fundraising.ack-task:${giftId}`,payload});
  const {rows:[job]}=await f.owner.withAdminSession(s=>s.query('SELECT job_id FROM wimblo_platform.durable_jobs WHERE tenant_id=$1 AND idempotency_key=$2',[o.tenantId,`fundraising.ack-task:${giftId}`]));
  return ()=>o.run(()=>handler({tenantId:o.tenantId,jobId:job.job_id,payload}));
 };
 await o.save('gift_thank_you');
 const ruleFirst=await o.gift(party,2000),runRuleFirst=await queued(ruleFirst);
 assert.equal((await o.sweep()).created,1);
 assert.equal((await runRuleFirst()).replayed,true);
 const jobFirst=await o.gift(party,3000),runJobFirst=await queued(jobFirst);
 assert.equal((await runJobFirst()).replayed,false);
 assert.equal((await o.sweep()).created,0);
 assert.equal((await o.tasks()).length,2);
});

test('a failing monthly gift gets one task for each failure, matched to the donor',async t=>{
 const {f,organization}=await setup(t),o=await organization(),party=await o.person('Sam Lee');
 await o.q("INSERT INTO contact_points(tenant_id,contact_id,party_id,type,normalized_value,display_value,is_primary) VALUES($1,$2,$3,'email','sam@example.invalid','Sam@example.invalid',true)",[o.tenantId,randomUUID(),party]);
 const giving=createGivingRepository(f.deps),account=unique('acct_');
 await o.run(auth=>giving.connectAccount(auth,{account}));
 const {slug}=await o.run(auth=>giving.createPage(auth,{slug:unique('give-'),title:'Monthly',designationId:null,minimumMinor:500,maximumMinor:100000,dailyLimit:20,status:'open'}));
 const monthly=async email=>{
  const {monthlyId}=await giving.reserveMonthly({tenantId:o.tenantId,slug,donorName:'Sam Lee',donorEmail:email,amountMinor:2500}),subscriptionId=unique('sub_');
  let version=0;
  return state=>giving.saveMonthlyState({tenantId:o.tenantId,monthlyId,subscriptionId,state,version:++version});
 };
 const old=await monthly('sam@example.invalid');await old('active');await old('failing');
 await o.save('payment_failed');
 assert.equal((await o.sweep()).created,0,'already failing before the rule was on');
 const move=await monthly('Sam@example.invalid');await move('active');await move('failing');
 assert.equal((await o.sweep()).created,1);
 assert.equal((await o.sweep()).created,0);
 await move('active');assert.equal((await o.sweep()).created,0);
 await move('failing');
 assert.equal((await o.sweep()).created,1);
 const stranger=await monthly('nobody@example.invalid');await stranger('active');await stranger('failing');
 assert.equal((await o.sweep()).created,0);
 assert.equal((await o.settings()).unmatchedPayments,1);
 const tasks=await o.tasks();
 assert.equal(tasks.length,2);
 for(const task of tasks){assert.match(task.title,/payment/i);assert.equal(task.owner_identity_id,o.staffId);}
});

test('a membership about to end gets one task for that period',async t=>{
 const {f,organization}=await setup(t),o=await organization();
 const membership=createMembershipService({...f.deps,crmRepository:f.repository});
 const soon=await o.person('Soon'),later=await o.person('Later'),lapsed=await o.person('Lapsed'),cancelled=await o.person('Cancelled');
 const {planId}=await o.run(auth=>membership.savePlan({auth,body:{requestId:randomUUID(),expectedVersion:0,name:'Garden',description:'Garden plan',active:true,graceDays:0}}));
 const enroll=(partyId,from,to)=>o.run(auth=>membership.mutate({auth,action:'enroll',body:{requestId:randomUUID(),partyId,partyVersion:1,planId,planVersion:1,startsOn:day(from),endsOn:day(to),reason:'Verify automation'}}));
 const first=await enroll(soon,-30,7);
 await enroll(later,-30,60);await enroll(lapsed,-30,-1);
 const gone=await enroll(cancelled,-30,5);
 await o.run(auth=>membership.mutate({auth,action:'cancel',enrollmentId:gone.enrollmentId,body:{requestId:randomUUID(),expectedVersion:1,reason:'Verify automation'}}));
 await o.save('membership_lapsing');
 assert.equal((await o.sweep()).created,1);
 assert.equal((await o.sweep()).created,0);
 const [task,...more]=await o.tasks();
 assert.equal(more.length,0);assert.match(task.title,/Garden/);assert.equal(task.owner_identity_id,o.staffId);
 // The membership screen's own follow-up button finds the same task.
 const again=await o.run(auth=>membership.followUp({auth,enrollmentId:first.enrollmentId,body:{expectedVersion:1}}));
 assert.equal(again.created,false);
 // A renewal is a new period with its own task.
 await o.run(auth=>membership.mutate({auth,action:'renew',enrollmentId:first.enrollmentId,body:{requestId:randomUUID(),expectedVersion:1,partyVersion:1,planVersion:1,endsOn:day(12),reason:'Verify automation'}}));
 assert.equal((await o.sweep()).created,1);
 assert.equal((await o.tasks()).length,2);
});

test('only an owner or administrator sets rules, a missing member pauses them, and tenants stay apart',async t=>{
 const {f,automation,organization}=await setup(t),o=await organization(),other=await organization(),party=await o.person();
 const body={enabled:true,assigneeIdentityId:o.staffId,minimumCents:0,expectedVersion:0};
 const staff=o.context(o.staffId,'staff');
 await assert.rejects(o.run(auth=>automation.settings(auth),staff),error=>error.status===403);
 await assert.rejects(o.run(auth=>automation.saveRule(auth,'gift_thank_you',body),staff),error=>error.status===403);
 await assert.rejects(o.save('gift_thank_you',{assigneeIdentityId:o.helperId}),error=>error.status===409||error.status===400);
 await assert.rejects(o.save('gift_thank_you',{assigneeIdentityId:other.staffId}),error=>error.status===409||error.status===400);
 await assert.rejects(o.save('delete_everything'));
 await o.save('gift_thank_you');
 await assert.rejects(o.save('gift_thank_you',{expectedVersion:0}),error=>error.status===409);
 await o.gift(party);
 assert.equal((await other.sweep()).created,0);
 assert.deepEqual((await other.settings()).rules.map(rule=>rule.enabled),[false,false,false]);
 await f.owner.withAdminSession(s=>s.query("UPDATE wimblo_platform.memberships SET status='suspended',version=version+1 WHERE tenant_id=$1 AND identity_id=$2",[o.tenantId,o.staffId]));
 assert.equal((await o.sweep()).created,0);
 assert.equal((await o.settings()).rules[0].problem,'assignee_inactive');
 // The guards hold when the service is skipped.
 const raw=(sql,values=[])=>f.tenantPool.withTransaction(o.tenantId,db=>db.query(sql,values));
 await assert.rejects(raw("UPDATE crm_automation_rules SET enabled=false,version=version+1"),denied,'no actor');
 await assert.rejects(o.q("UPDATE crm_automation_rules SET enabled=false"),denied,'no version step');
 for(const sql of ['DELETE FROM crm_automation_rules','UPDATE crm_automation_tasks SET task_id=task_id','DELETE FROM crm_automation_tasks'])await assert.rejects(o.q(sql),denied,sql);
 await o.q("UPDATE crm_automation_rules SET enabled=false,version=version+1,actor_identity_id=$1",[o.identityId]);
 await o.q("UPDATE crm_automation_rules SET enabled=true,version=version+1,actor_identity_id=$1,enabled_at='2000-01-01'",[o.identityId]).catch(error=>assert.ok(denied(error)));
 const [rule]=await o.q('SELECT enabled_at FROM crm_automation_rules');
 assert.ok(rule.enabled_at===null||new Date(rule.enabled_at)>new Date(Date.now()-60_000),'the start time cannot be backdated');
});

test('rules and their history survive a backup and restore',async t=>{
 const {f,organization}=await setup(t),o=await organization(),party=await o.person();
 await o.save('gift_thank_you');
 await o.gift(party);
 assert.equal((await o.sweep()).created,1);
 const copy=await backup(f,o.tenantId);
 assert.equal(copy.dump.tenantData.crm_automation_rules.length,1);
 assert.equal(copy.dump.tenantData.crm_automation_tasks.length,1);
 await restoresEqual(copy);
});

test('a write runs the sweep at once, reads are throttled, and failures stay inside',async t=>{
 const {organization,service}=await setup(t),o=await organization(),party=await o.person(),automation=service();
 await o.save('gift_thank_you');
 automation.nudge(o.tenantId);await automation.idle();
 await o.gift(party);
 automation.nudge(o.tenantId);await automation.idle();
 assert.equal((await o.tasks()).length,0,'a read inside the pause does nothing');
 automation.nudge(o.tenantId,{force:true});await automation.idle();
 assert.equal((await o.tasks()).length,1);
 automation.nudge('not-a-tenant',{force:true});await automation.idle();
});

// Switches the rules on as if that happened long ago; only the table owner can do this.
const enabledDaysAgo=(f,o,days)=>f.owner.withAdminSession(async session=>{
 await session.query('ALTER TABLE crm_automation_rules DISABLE TRIGGER automation_rule_guard');
 await o.q(`UPDATE crm_automation_rules SET enabled_at=now()-interval '${Number(days)} days'`);
 await session.query('ALTER TABLE crm_automation_rules ENABLE TRIGGER automation_rule_guard');
});

test('a sweep with nothing to do never waits for the organization write gate',async t=>{
 const {f,organization}=await setup(t),o=await organization(),party=await o.person();
 const whileWritesAreHeld=()=>f.tenantPool.withTransaction(o.tenantId,async()=>{
  let timer;
  const late=new Promise(resolve=>{timer=setTimeout(resolve,4000,'blocked');});
  const running=o.sweep();
  const first=await Promise.race([running,late]);
  clearTimeout(timer);
  return {first,running};
 });
 const none=await whileWritesAreHeld();
 assert.deepEqual(none.first,{created:0,cancelled:0},'no rules');await none.running;
 await o.save('gift_thank_you');await o.save('payment_failed');await o.save('membership_lapsing');
 await o.gift(party,999);
 const quiet=await whileWritesAreHeld();
 assert.deepEqual(quiet.first,{created:0,cancelled:0},'rules on, no candidates');await quiet.running;
});

test('only gifts recorded in the last thirty days are scanned, through an index',async t=>{
 const {f,organization}=await setup(t),o=await organization(),party=await o.person();
 await o.save('gift_thank_you');
 await enabledDaysAgo(f,o,90);
 await o.gift(party,2000,{recordedDaysAgo:31});
 await o.gift(party,3000,{recordedDaysAgo:29});
 assert.equal((await o.sweep()).created,1);
 assert.match((await o.tasks())[0].title,/30\.00/);
 assert.equal((await o.q("SELECT count(*)::int AS n FROM pg_indexes WHERE indexname='crm_automation_gift_scan'"))[0].n,1);
});

test('a member who already joined again in the same plan gets no ending task',async t=>{
 const {f,organization}=await setup(t),o=await organization();
 const membership=createMembershipService({...f.deps,crmRepository:f.repository});
 const party=await o.person('Again');
 const {planId}=await o.run(auth=>membership.savePlan({auth,body:{requestId:randomUUID(),expectedVersion:0,name:'Garden',description:'Garden plan',active:true,graceDays:0}}));
 const enroll=(from,to)=>o.run(auth=>membership.mutate({auth,action:'enroll',body:{requestId:randomUUID(),partyId:party,partyVersion:1,planId,planVersion:1,startsOn:day(from),endsOn:day(to),reason:'Verify automation'}}));
 await enroll(-30,7);
 await enroll(8,370);
 await o.save('membership_lapsing');
 assert.equal((await o.sweep()).created,0);
});

test('open tasks of reversed gifts stay while the fundraising pack is off',async t=>{
 const {f,organization}=await setup(t),o=await organization(),party=await o.person();
 const fundraising=createFundraisingRepository({tenantPool:f.tenantPool,auditService:f.deps.auditService});
 await o.save('gift_thank_you');
 const gift=await o.gift(party,2000);
 assert.equal((await o.sweep()).created,1);
 await o.run(auth=>fundraising.voidGift({...o.input(),auditSession:auth,giftId:gift,expectedVersion:1,reason:'Entered twice by mistake'}));
 await f.owner.withAdminSession(s=>s.query("UPDATE wimblo_platform.tenant_modules SET state='disabled' WHERE tenant_id=$1 AND module_key='fundraising'",[o.tenantId]));
 assert.deepEqual(await o.sweep(),{created:0,cancelled:0});
 await f.owner.withAdminSession(s=>s.query("UPDATE wimblo_platform.memberships SET status='suspended',version=version+1 WHERE tenant_id=$1 AND identity_id=$2",[o.tenantId,o.staffId]));
 assert.deepEqual(await o.sweep(),{created:0,cancelled:0},'off and no assignee');
 assert.equal((await o.tasks())[0].status,'open');
});

test('a cancellation that fails does not stop new thank-you tasks',async t=>{
 const {f,organization,service}=await setup(t),o=await organization(),party=await o.person();
 const fundraising=createFundraisingRepository({tenantPool:f.tenantPool,auditService:f.deps.auditService});
 await o.save('gift_thank_you');
 const gift=await o.gift(party,2000);
 assert.equal((await o.sweep()).created,1);
 await o.run(auth=>fundraising.voidGift({...o.input(),auditSession:auth,giftId:gift,expectedVersion:1,reason:'Entered twice by mistake'}));
 await o.gift(party,3000);
 const broken=service({crmRepository:{...f.repository,updateTask:async()=>{throw new Error('Cancellation is broken');}}});
 assert.deepEqual(await broken.sweep(o.tenantId),{created:1,cancelled:0});
});
