import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import express from 'express';
import {MIGRATIONS,SCHEMA_VERSION} from '../server/persistence/migrations.js';
import {membershipStatus,membershipAccess,renewalOpen} from '../shared/membershipStatus.js';
import {MEMBERSHIP_STATUS_SQL} from '../server/production/membershipRepository.js';
import {createMembershipService} from '../server/production/membershipService.js';
import {installMembershipRoutes} from '../server/production/membershipRoutes.js';

test('migration 92 adds the grace period and the dues date and moves the guards with them',()=>{
 const migration=MIGRATIONS[91];
 assert.equal(migration.version,92);assert.equal(migration.name,'membership-grace-and-dues-dates');
 assert.equal(SCHEMA_VERSION,MIGRATIONS.at(-1).version);
 const sql=migration.statements.join('\n');
 assert.match(sql,/ADD COLUMN grace_days integer NOT NULL DEFAULT 0 CHECK \(grace_days BETWEEN 0 AND 90\)/);
 assert.match(sql,/ADD COLUMN due_on date/);
 assert.match(sql,/SET due_on=t\.starts_on/);
 assert.match(sql,/ALTER COLUMN due_on SET NOT NULL/);
 // The immutability guard is off only for the backfill and is back on before the column is required.
 const off=sql.indexOf('DISABLE TRIGGER membership_dues_guard'),fill=sql.indexOf('SET due_on=t.starts_on'),
  on=sql.indexOf('ENABLE TRIGGER membership_dues_guard'),required=sql.indexOf('SET NOT NULL');
 assert.ok(off>0&&off<fill&&fill<on&&on<required);
 for(const guard of ['wimblo_crm_membership_guard','wimblo_crm_membership_self_guard','wimblo_crm_membership_dues_guard'])
  assert.match(sql,new RegExp('pg_get_functiondef\\(\'public\\.'+guard+'\\(\\)'));
 assert.match(sql,/max\(version\) FROM public\.wimblo_schema_migrations\)=92/);
});

test('grace runs for the plan days after the last covered day, then the membership lapses',()=>{
 const term={startsOn:'2028-01-01',endsOn:'2028-01-31',graceDays:5,cancelled:false};
 const on=(asOf,change={})=>membershipStatus({...term,...change},asOf);
 assert.equal(on('2027-12-31'),'scheduled');
 assert.equal(on('2028-01-31'),'active');
 assert.equal(on('2028-02-01'),'grace');
 assert.equal(on('2028-02-05'),'grace');
 assert.equal(on('2028-02-06'),'lapsed');
 assert.equal(on('2028-02-01',{graceDays:0}),'lapsed');
 assert.equal(on('2028-01-15',{cancelled:true}),'cancelled');
 assert.equal(on('9999-12-31',{endsOn:'9999-12-31'}),'active');
 assert.deepEqual(['cancelled','scheduled','active','grace','lapsed'].map(membershipAccess),[false,false,true,true,false]);
 // Renewing keeps coverage continuous: through grace, and never less than the day after the end.
 assert.equal(renewalOpen('2028-01-31',0,'2028-02-01'),true);
 assert.equal(renewalOpen('2028-01-31',0,'2028-02-02'),false);
 assert.equal(renewalOpen('2028-01-31',5,'2028-02-05'),true);
 assert.equal(renewalOpen('2028-01-31',5,'2028-02-06'),false);
 assert.match(MEMBERSHIP_STATUS_SQL,/'grace'/);assert.match(MEMBERSHIP_STATUS_SQL,/plan\.grace_days/);
 assert.match(MEMBERSHIP_STATUS_SQL,/'lapsed'/);assert.doesNotMatch(MEMBERSHIP_STATUS_SQL,/expired/);
});

const tenantId=randomUUID(),partyId=randomUUID(),survivorId=randomUUID(),enrollmentId=randomUUID(),at='2028-03-01T10:00:00.000Z';
const session=role=>({tenantId,identityId:randomUUID(),tenant:{status:'active'},membership:{role,status:'active'}});
const row=()=>({enrollment_id:enrollmentId,version:2,action:'renew',plan_id:randomUUID(),plan_version:1,plan_name:'Garden club',
 party_id:partyId,party_version:1,party_type:'person',party_name:'Ada',current_party_version:1,party_active:true,
 subject_id:survivorId,renewal_requested:false,initial_start:'2027-01-01',starts_on:'2028-01-01',ends_on:'2028-02-28',
 cancelled_on:null,grace_days:5,due_on:'2028-01-01',status:'grace',at});
function setup(change={}){
 const state={row:row(),held:false,tasks:new Map(),created:[],audits:[],list:[],queries:[],paymentsOn:true,...change};
 let readOnly=false;
 const db={async query(sql,args=[]){
  state.queries.push({sql,args});
  // PostgreSQL refuses row locks in a READ ONLY transaction.
  if(readOnly)assert.doesNotMatch(sql,/FOR (NO KEY )?(SHARE|UPDATE)/);
  if(sql.includes('wimblo_crm_write_gate')||sql.includes('pg_advisory_xact_lock'))return {rows:[]};
  if(sql.includes('/*party:group*/'))return {rows:[{party_id:survivorId,survivor_id:survivorId,party_type:'person'},
   {party_id:partyId,survivor_id:survivorId,party_type:'person'}]};
  if(sql.includes('/*permission:holds*/')){
   assert.deepEqual([...args[1]].sort(),[partyId,survivorId].sort());
   return {rows:state.held?[{party_id:survivorId,version:1,held:true,at:new Date(at)}]:[]};
  }
  const op=sql.match(/\/\*membership:([a-z-]+)\*\//)?.[1];
  if(op==='actor')return {rows:[{role:state.role,at:new Date(at)}]};
  if(op==='enrollment')return {rows:[state.row]};
  if(op==='payments-on')return {rows:state.paymentsOn?[{payments:true}]:[]};
  if(op==='attention')return {rows:state.list};
  if(op==='follow-up-task')return {rows:state.tasks.has(args[1])?[{task_id:args[1]}]:[]};
  assert.fail(sql);
 }};
 const service=createMembershipService({
  // Like server/persistence/pool.js: every transaction takes the tenant write gate unless it is a read-only snapshot.
  tenantPool:{async withTransaction(id,fn,{readOnlySnapshot=false}={}){
   readOnly=readOnlySnapshot;
   if(!readOnlySnapshot)await db.query('SELECT public.wimblo_crm_write_gate()');
   return fn(db);
  }},
  moduleService:{async authorize(){return {allowed:true};}},
  auditService:{async assertActor(){},async recordInTransaction(tx,entry){state.audits.push(entry);}},
  crmRepository:{async createTaskInTransaction(tx,input){
   assert.equal(tx,db);state.created.push(input);state.tasks.set(input.taskId,input);return {taskId:input.taskId};
  }}
 });
 const call=(role,method,input)=>{state.role=role;return service[method]({auth:session(role),...input});};
 return {state,call};
}
const follow={enrollmentId,body:{expectedVersion:2}};

test('one follow-up task per term, on the current record, owned by the person who asked',async()=>{
 const {state,call}=setup();
 const first=await call('staff','followUp',follow),second=await call('staff','followUp',follow);
 assert.equal(first.created,true);assert.equal(second.created,false);assert.equal(second.taskId,first.taskId);
 assert.match(first.taskId,/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
 assert.equal(state.created.length,1);assert.equal(state.audits.length,1);
 const [task]=state.created;
 assert.equal(task.subjectId,survivorId);assert.equal(task.ownerIdentityId,task.actorIdentityId);
 assert.equal(task.title,'Membership follow-up: Garden club');
 assert.match(task.details,/2028-02-28/);assert.match(task.details,/contact permissions/i);
 // A renewal is a new term and gets its own task.
 state.row={...state.row,version:3};
 const third=await call('staff','followUp',{enrollmentId,body:{expectedVersion:3}});
 assert.notEqual(third.taskId,first.taskId);
});

test('a follow-up is refused for held, inactive, cancelled or changed records',async()=>{
 for(const [change,message] of [[{held:true},/do not contact/i],[{row:{...row(),party_active:false}},/unavailable/],
  [{row:{...row(),action:'cancel',status:'cancelled',cancelled_on:'2028-02-01'}},/changed|cancelled/],
  [{row:{...row(),version:4}},/changed/]]){
  const {state,call}=setup(change);
  await assert.rejects(call('admin','followUp',follow),message);
  assert.equal(state.created.length,0);
 }
});

test('attention views filter by the shared status, page by 25 and keep unpaid dues to administrators',async()=>{
 const list=Array.from({length:26},()=>({...row(),enrollment_id:randomUUID(),overdue_since:'2028-01-01'}));
 for(const [view,filter] of [['ending',/status='active'[^]*<=30/],['grace',/status='grace'/],['lapsed',/status='lapsed'/],
  ['overdue',/wimblo_crm_payment_status\('dues'/]]){
  const {state,call}=setup({list});
  const result=await call('owner','attention',{view,page:2});
  assert.ok(!state.queries.some(q=>/write_gate|pg_advisory/.test(q.sql)),view+' must not queue behind saves');
  assert.equal(result.view,view);assert.equal(result.asOf,'2028-03-01');assert.equal(result.page,2);
  assert.equal(result.hasMore,true);assert.equal(result.enrollments.length,25);
  const {sql,args}=state.queries.at(-1);
  assert.match(sql,filter,view);assert.match(sql,/LIMIT 26/);assert.deepEqual(args,[tenantId,25]);
  assert.equal(result.enrollments[0].graceDays,5);assert.equal(result.enrollments[0].access,true);
  assert.equal(result.enrollments[0].overdueSince,view==='overdue'?'2028-01-01':undefined);
 }
 const {call}=setup({list});
 await call('staff','attention',{view:'grace',page:1});
 await assert.rejects(call('staff','attention',{view:'overdue',page:1}),/unavailable|Administrator/i);
});

test('attention reads without the write lock, asks payment status in batches and never calls dues unpaid when Payments is off',async()=>{
 const list=[{...row(),overdue_since:'2028-01-01'}];
 const on=setup({list});
 const result=await on.call('owner','attention',{view:'overdue',page:1});
 assert.equal(result.paymentsKnown,true);assert.equal(result.enrollments.length,1);
 assert.ok(!on.state.queries.some(q=>/write_gate|pg_advisory/.test(q.sql)));
 // The status function takes at most 100 terms, so it is called per batch and not per term.
 assert.match(on.state.queries.at(-1).sql,/\/100 AS batch[^]*array_agg[^]*wimblo_crm_payment_status\('dues',batch\.ids,batch\.parts\)/);
 assert.match(on.state.queries.at(-1).sql,/paid\.status NOT IN \([^)]*'unavailable'/);
 const off=setup({list,paymentsOn:false});
 const unknown=await off.call('admin','attention',{view:'overdue',page:1});
 assert.equal(unknown.paymentsKnown,false);assert.deepEqual(unknown.enrollments,[]);assert.equal(unknown.hasMore,false);
 assert.ok(!off.state.queries.some(q=>/wimblo_crm_payment_status/.test(q.sql)));
});
test('attention and follow-up routes use the membership guards and strict input',async()=>{
 const calls=[],app=express();app.use(express.json());
 const role={value:'staff'},pass=(req,res,next)=>next();
 installMembershipRoutes(app,{
  service:{attention:async input=>{calls.push(input);return {ok:true};},followUp:async input=>{calls.push(input);return {ok:true};}},
  requireTenantSession:(req,res,next)=>{req.productionSession={tenantId,identityId:randomUUID(),membership:{role:role.value}};next();},
  requireCsrf:pass,requireRecentAuthentication:pass,requireModule:()=>pass
 });
 app.use((error,req,res,next)=>res.status(400).json({error:error.message}));
 const server=app.listen(0,'127.0.0.1');
 await new Promise(done=>server.once('listening',done));
 const url='http://127.0.0.1:'+server.address().port+'/api/membership/';
 const post=body=>fetch(url+'enrollments/'+enrollmentId+'/follow-up',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
 try{
  assert.equal((await fetch(url+'attention?view=ending&page=2')).status,200);
  assert.equal(calls[0].view,'ending');assert.equal(calls[0].page,2);
  for(const query of ['','?view=expired','?view=grace&page=0','?view=grace&extra=1'])
   assert.equal((await fetch(url+'attention'+query)).status,400,query);
  assert.equal((await post({expectedVersion:2})).status,200);
  assert.deepEqual(calls[1].body,{expectedVersion:2});
  for(const body of [{},{expectedVersion:0},{expectedVersion:2,ownerIdentityId:randomUUID()}])assert.equal((await post(body)).status,400);
  role.value='viewer';
  assert.equal((await fetch(url+'attention?view=grace')).status,400);
  assert.equal((await post({expectedVersion:2})).status,400);
  assert.equal(calls.length,2);
 }finally{server.close();}
});
