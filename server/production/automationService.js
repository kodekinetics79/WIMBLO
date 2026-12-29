// Three fixed automation rules (migration 102). Each only creates a follow-up task for a person to do: nothing here
// sends a message or moves money. There is no timer: a sweep runs when the organization's own requests or provider
// events arrive (see nudge), so it works on the web service alone and an idle database stays asleep.
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {runWithAuditSession} from './auditContext.js';
import {formatMinorUnits} from './fundraisingJobs.js';
import {followUpTaskId} from './membershipService.js';

export const AUTOMATION_RULES=Object.freeze(['gift_thank_you','payment_failed','membership_lapsing']);
export const SWEEP_PAUSE_MS=10*60*1000;
const PER_SWEEP=100;
// Only gifts recorded this recently are looked at, so a sweep does not grow with the age of the rule.
export const GIFT_SCAN_DAYS=30;
const MODULES={gift_thank_you:['core','fundraising'],payment_failed:['core','payments','fundraising'],membership_lapsing:['core','membership']};
const ADMIN=['owner','admin'],ASSIGNABLE=['owner','admin','staff'];
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const base={enabled:z.boolean(),assigneeIdentityId:z.string().uuid(),expectedVersion:z.number().int().min(0)};
const SCHEMAS={
 gift_thank_you:z.object({...base,minimumCents:z.number().int().min(0).max(100_000_000_000)}).strict(),
 payment_failed:z.object(base).strict(),
 membership_lapsing:z.object({...base,daysBefore:z.number().int().min(1).max(120)}).strict()
};

// The living, active record behind a party ID today: a merged record means its survivor, a held one means nobody.
const person=id=>`JOIN parties p ON p.tenant_id=$1 AND p.party_id=(public.wimblo_crm_party_group(${id}))[1] AND p.status='active' AND p.import_retired_at IS NULL
  JOIN crm_subjects s ON s.tenant_id=p.tenant_id AND s.subject_id=p.party_id AND s.subject_type='party' AND s.party_id=p.party_id
  LEFT JOIN people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id`;
const REACHABLE=`coalesce(person.is_deceased,false)=false AND p.party_id NOT IN (SELECT public.wimblo_crm_held_parties())`;
const RULE=name=>`JOIN crm_automation_rules r ON r.tenant_id=$1 AND r.rule='${name}' AND r.enabled`;
const unseen=(name,key)=>`NOT EXISTS(SELECT 1 FROM crm_automation_tasks a WHERE a.tenant_id=$1 AND a.rule='${name}' AND a.source_key=${key})`;

// New gifts only: recorded after the rule was switched on, not back-dated more than thirty days before it, and recorded
// recently (read through crm_automation_gift_scan). An imported gift is history, and an acknowledged one is already thanked.
const RECENT=`transaction_timestamp()-interval '${GIFT_SCAN_DAYS} days'`;
const GIFTS=`SELECT g.gift_id::text AS key,p.party_id AS subject_id,g.amount_cents::text AS amount_cents,g.currency,g.gift_date::text AS gift_date,job.job_id
  FROM fundraising_gifts g ${RULE('gift_thank_you')} ${person('g.party_id')}
  LEFT JOIN wimblo_platform.durable_jobs job ON job.tenant_id=$1 AND job.kind='fundraising.acknowledgement_task'
   AND job.idempotency_key='fundraising.ack-task:'||g.gift_id::text
  WHERE g.tenant_id=$1 AND g.status='posted' AND g.acknowledged_on IS NULL AND g.gift_type IN ('cash','in_kind','employee_giving','sponsorship')
   AND g.created_at>${RECENT} AND g.amount_cents>=r.minimum_cents AND g.created_at>r.enabled_at AND g.gift_date>=(r.enabled_at AT TIME ZONE 'UTC')::date-30
   AND g.gift_id::text NOT IN (SELECT jsonb_array_elements_text(i.summary->'giftIds') FROM fundraising_gift_imports i
     WHERE i.tenant_id=$1 AND i.created_at>${RECENT} AND i.summary ? 'giftIds')
   AND ${unseen('gift_thank_you','g.gift_id::text')} AND ${REACHABLE}
  ORDER BY g.created_at,g.gift_id LIMIT ${PER_SWEEP}`;

// One key for each time a monthly gift starts failing. Its donor is the person on its latest recorded month, and
// otherwise the one person who holds the address given at checkout.
const FAILING=`failing AS (
  SELECT m.monthly_id::text||':'||extract(epoch FROM m.state_at)::text AS key,m.state_at,coalesce(
    (SELECT g.party_id FROM online_donations d JOIN fundraising_gifts g ON g.tenant_id=d.tenant_id AND g.external_ref=d.provider_reference
      WHERE d.tenant_id=$1 AND d.monthly_id=m.monthly_id ORDER BY g.created_at DESC,g.gift_id LIMIT 1),
    public.wimblo_crm_donor_party(lower(m.donor_email))) AS party_id
  FROM online_monthly_gifts m ${RULE('payment_failed')}
  WHERE m.tenant_id=$1 AND m.state='failing' AND m.state_at>r.enabled_at)`;
const PAYMENTS=`WITH ${FAILING} SELECT f.key,p.party_id AS subject_id FROM failing f ${person('f.party_id')}
  WHERE ${unseen('payment_failed','f.key')} AND ${REACHABLE} ORDER BY f.state_at,f.key LIMIT ${PER_SWEEP}`;
const UNMATCHED=`WITH ${FAILING} SELECT count(*)::int AS unmatched FROM failing f
  WHERE f.party_id IS NULL AND ${unseen('payment_failed','f.key')}`;

// The latest term of each enrollment that is not cancelled and ends within the window, unless the same person already
// holds a later enrollment in the same plan (the membership screen's own rule for "they have joined again").
const TODAY=`(transaction_timestamp() AT TIME ZONE 'UTC')::date`;
const newer=term=>`EXISTS(SELECT 1 FROM membership_terms c WHERE c.tenant_id=$1 AND c.enrollment_id=${term}.enrollment_id AND c.version>${term}.version)`;
const MEMBERSHIPS=`SELECT t.enrollment_id||':'||t.version AS key,t.enrollment_id,t.version,p.party_id AS subject_id,t.ends_on::text AS ends_on,plan.name AS plan_name
  FROM membership_terms t ${RULE('membership_lapsing')} ${person('t.party_id')}
  JOIN membership_plans plan ON plan.tenant_id=$1 AND plan.plan_id=t.plan_id AND plan.version=t.plan_version
  WHERE t.tenant_id=$1 AND t.action<>'cancel' AND t.ends_on BETWEEN ${TODAY} AND ${TODAY}+r.days_before AND NOT ${newer('t')}
   AND NOT EXISTS(SELECT 1 FROM membership_terms n WHERE n.tenant_id=$1 AND n.plan_id=t.plan_id AND n.enrollment_id<>t.enrollment_id
     AND n.party_id=ANY((SELECT public.wimblo_crm_party_group(t.party_id))::uuid[]) AND n.ends_on>t.ends_on AND n.action<>'cancel' AND NOT ${newer('n')})
   AND ${unseen('membership_lapsing',"t.enrollment_id||':'||t.version")} AND ${REACHABLE}
  ORDER BY t.ends_on,t.enrollment_id LIMIT ${PER_SWEEP}`;

// Work nobody has started for a gift that was since voided or refunded.
const REVERSED=`SELECT t.task_id,t.version FROM crm_automation_tasks a
  JOIN crm_tasks t ON t.tenant_id=a.tenant_id AND t.task_id=a.task_id AND t.status='open'
  JOIN fundraising_gifts g ON g.tenant_id=$1 AND g.gift_id=a.source_key::uuid AND g.status<>'posted'
  WHERE a.tenant_id=$1 AND a.rule='gift_thank_you' LIMIT ${PER_SWEEP}`;

const QUERIES={gift_thank_you:GIFTS,payment_failed:PAYMENTS,membership_lapsing:MEMBERSHIPS};
const taskFor=(tenantId,rule,row)=>{
 if(rule==='gift_thank_you')return {taskId:row.job_id??randomUUID(),
  title:`Thank the donor: gift of ${formatMinorUnits(Number(row.amount_cents),row.currency)} received ${row.gift_date}`};
 if(rule==='payment_failed')return {taskId:randomUUID(),title:'Follow up: a monthly gift payment failed',
  details:'The bank or card declined a payment of this monthly gift. Get in touch with the donor.'};
 // The membership screen's follow-up button uses the same ID, so the two never make a second task.
 return {taskId:followUpTaskId(tenantId,row.enrollment_id,row.version),title:`Membership ending ${row.ends_on}: ${row.plan_name}`.slice(0,300)};
};

const RULE_ROWS=`SELECT rule,enabled,assignee_identity_id,minimum_cents::text AS minimum_cents,days_before,version,actor_identity_id
  FROM crm_automation_rules WHERE tenant_id=$1`;

export function createAutomationService({tenantPool,moduleService,auditService,crmRepository,controlRepository,clock=()=>new Date(),open=async()=>true,log=error=>console.error('automation_failed',error?.code??error?.name)}){
 // Why a rule that is on cannot run, or null.
 async function problem(db,tenantId,row){
  const role=async id=>(await db.query('SELECT public.wimblo_crm_customization_role($1::uuid) AS role',[id])).rows[0]?.role;
  const setter=await role(row.actor_identity_id);
  if(!ADMIN.includes(setter))return {problem:'setter_inactive'};
  for(const code of MODULES[row.rule])if(!(await moduleService.authorize({tenantId,code,action:'job'},db)).allowed)return {problem:'module_off',setter};
  if(!ASSIGNABLE.includes(await role(row.assignee_identity_id)))return {problem:'assignee_inactive',setter};
  return {problem:null,setter};
 }
 const readRules=async(db,tenantId)=>(await db.query(RULE_ROWS,[tenantId])).rows;

 const view=(rule,row,reason)=>({rule,enabled:row?.enabled===true,assigneeIdentityId:row?.assignee_identity_id??null,version:Number(row?.version??0),
  ...rule==='gift_thank_you'?{minimumCents:Number(row?.minimum_cents??0)}:{},...rule==='membership_lapsing'?{daysBefore:Number(row?.days_before??30)}:{},problem:reason});

 const administrator=auth=>{if(!ADMIN.includes(auth?.membership?.role))persistenceFail(C.ISOLATION,'Administrator access is required for automation.');};
 const eligible=async tenantId=>(await controlRepository.listAssignmentMembers(tenantId))
  .filter(member=>ASSIGNABLE.includes(member.role)).map(({identityId,displayName,role})=>({identityId,displayName,role}));

 async function settings(auth){
  administrator(auth);
  const {tenantId,identityId}=auth,members=await eligible(tenantId);
  return tenantPool.withTransaction(tenantId,async db=>{
   await auditService.assertActor(db,tenantId,identityId,auth);
   const rows=new Map((await readRules(db,tenantId)).map(row=>[row.rule,row])),rules=[];
   for(const rule of AUTOMATION_RULES){
    const row=rows.get(rule);
    rules.push(view(rule,row,row?.enabled?(await problem(db,tenantId,row)).problem:null));
   }
   let unmatchedPayments=0;
   if(rows.get('payment_failed')?.enabled&&rules[1].problem===null)unmatchedPayments=(await db.query(UNMATCHED,[tenantId])).rows[0].unmatched;
   return {rules,members,unmatchedPayments};
  });
 }

 async function saveRule(auth,rule,body){
  administrator(auth);
  if(!AUTOMATION_RULES.includes(rule))persistenceFail(C.INVALID,'That automation rule does not exist.');
  const parsed=SCHEMAS[rule].safeParse(body);
  if(!parsed.success)persistenceFail(C.INVALID,'Check the automation settings.');
  const {enabled,assigneeIdentityId,expectedVersion,minimumCents=null,daysBefore=null}=parsed.data,{tenantId,identityId}=auth;
  if(enabled&&!(await eligible(tenantId)).some(member=>member.identityId===assigneeIdentityId))
   persistenceFail(C.CONFLICT,'Choose an active owner, administrator or staff member.');
  return tenantPool.withTransaction(tenantId,async db=>{
   await db.query('SELECT public.wimblo_crm_write_gate()');
   await auditService.assertActor(db,tenantId,identityId,auth);
   const current=(await readRules(db,tenantId)).find(row=>row.rule===rule);
   if(Number(current?.version??0)!==expectedVersion)persistenceFail(C.CONFLICT,'The rule changed. Reload before saving.');
   const values=[tenantId,rule,enabled,assigneeIdentityId,minimumCents,daysBefore,identityId];
   const {rows:[saved]}=await db.query(current
    ?`UPDATE crm_automation_rules SET enabled=$3,assignee_identity_id=$4,minimum_cents=$5,days_before=$6,actor_identity_id=$7,version=version+1
      WHERE tenant_id=$1 AND rule=$2 RETURNING rule,enabled,assignee_identity_id,minimum_cents::text AS minimum_cents,days_before,version`
    // The guard sets the start time; this value only satisfies the column list.
    :`INSERT INTO crm_automation_rules(tenant_id,rule,enabled,assignee_identity_id,minimum_cents,days_before,actor_identity_id)
      VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING rule,enabled,assignee_identity_id,minimum_cents::text AS minimum_cents,days_before,version`,values);
   await auditService.recordInTransaction(db,{tenantId,actorIdentityId:identityId,auditSession:auth,transactionKey:randomUUID(),
    action:'automation.rule_saved',targetType:'automation_rule',targetId:rule,details:{enabled,version:Number(saved.version)}});
   return view(rule,saved,null);
  });
 }

 // A sweep acts as the administrator who saved the rule, checked again every time.
 const asSetter=(tenantId,row,role,fn)=>{
  const principal={tenantId,identityId:row.actor_identity_id,tenant:{status:'active'},membership:{status:'active',role},source:'durable-worker'};
  return runWithAuditSession(principal,()=>fn(principal));
 };

 const runRule=(tenantId,row,role)=>asSetter(tenantId,row,role,principal=>tenantPool.withTransaction(tenantId,async db=>{
  // Every writer queues here, so two processes cannot both see the same gift as new.
  await db.query('SELECT public.wimblo_crm_write_gate()');
  await auditService.assertActor(db,tenantId,principal.identityId,principal);
  const {rows}=await db.query(QUERIES[row.rule],[tenantId]);
  if(!rows.length)return 0;
  const work=rows.map(found=>({...found,...taskFor(tenantId,row.rule,found)}));
  const existing=new Set((await db.query('SELECT task_id FROM crm_tasks WHERE tenant_id=$1 AND task_id=ANY($2::uuid[])',[tenantId,work.map(item=>item.taskId)])).rows.map(found=>found.task_id));
  let created=0;
  for(const item of work){
   if(!existing.has(item.taskId)){
    await crmRepository.createTaskInTransaction(db,{tenantId,actorIdentityId:principal.identityId,ownerIdentityId:row.assignee_identity_id,
     taskId:item.taskId,subjectId:item.subject_id,title:item.title,details:item.details});
    created++;
   }
   await db.query('INSERT INTO crm_automation_tasks(tenant_id,rule,source_key,task_id) VALUES($1,$2,$3,$4)',[tenantId,row.rule,item.key,item.taskId]);
  }
  return created;
 }));

 // This applies even after the rule is off, but not while its module is off.
 async function cancelReversed(tenantId,tasks,row,role){
  let cancelled=0;
  for(const task of tasks)await asSetter(tenantId,row,role,async principal=>{
   try{
    await crmRepository.updateTask({tenantId,taskId:task.task_id,actorIdentityId:principal.identityId,expectedVersion:Number(task.version),status:'cancelled'});
    cancelled++;
   }catch(error){if(error.code!==C.CONFLICT)throw error;}
  });
  return cancelled;
 }

 // What there is to do, read without the organization's write gate, so a quiet sweep never holds up its writes.
 const findWork=tenantId=>tenantPool.withTenantSession(tenantId,async db=>{
  const rows=await readRules(db,tenantId),work=[];
  if(!rows.length)return work;
  const {rows:[tenant]}=await db.query('SELECT status FROM tenants WHERE tenant_id=$1',[tenantId]);
  if(tenant?.status!=='active')return work;
  for(const row of rows){
   let due=false,reversed=[];
   // A broken rule must not stop the others, nor cancellation stop new tasks.
   if(row.enabled)try{due=(await db.query(QUERIES[row.rule],[tenantId])).rows.length>0;}catch(error){log(error);}
   if(row.rule==='gift_thank_you')try{reversed=(await db.query(REVERSED,[tenantId])).rows;}catch(error){log(error);}
   if(due||reversed.length)work.push({row,due,reversed});
  }
  return work;
 });

 async function sweep(tenantId){
  const result={created:0,cancelled:0};
  if(!UUID.test(tenantId??'')||!await open(tenantId))return result;
  for(const {row,due,reversed} of await findWork(tenantId)){
   let state;
   try{state=await tenantPool.withTransaction(tenantId,db=>problem(db,tenantId,row));}
   catch(error){log(error);continue;}
   const {problem:reason,setter}=state;
   if(reversed.length&&reason!=='module_off'&&ADMIN.includes(setter??''))
    try{result.cancelled+=await cancelReversed(tenantId,reversed,row,setter);}catch(error){log(error);}
   if(due&&!reason)try{result.created+=await runRule(tenantId,row,setter);}catch(error){log(error);}
  }
  return result;
 }

 // Reads wait out a pause for each organization; a change (force) runs at once, and once more if one arrives meanwhile.
 const states=new Map();
 function nudge(tenantId,{force=false}={}){
  if(!UUID.test(tenantId??''))return;
  let state=states.get(tenantId);
  if(!state)states.set(tenantId,state={at:-Infinity,again:false,running:null});
  if(state.running){state.again||=force;return;}
  const time=new Date(clock()).getTime();
  if(!force&&time-state.at<SWEEP_PAUSE_MS)return;
  state.at=time;
  state.running=(async()=>{
   do{state.again=false;await sweep(tenantId);}while(state.again);
  })().catch(log).finally(()=>{state.running=null;});
 }
 const idle=async()=>{await Promise.all([...states.values()].map(state=>state.running));};

 return Object.freeze({settings,saveRule,sweep,nudge,idle});
}
