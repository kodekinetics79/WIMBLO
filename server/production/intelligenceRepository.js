import {PERSISTENCE_CODES as C,persistenceFail,recordChecksum} from '../persistence/contract.js';

const denied=()=>persistenceFail(C.ISOLATION,'Intelligence is unavailable.');
const conflict=()=>persistenceFail(C.CONFLICT,'Review the current priority policy before continuing.');

export function createIntelligenceAccess({tenantPool,moduleService,auditService}){
 return async function access(auth,write,run){
  const role=auth?.membership?.role;
  if(!auth?.tenantId||!auth.identityId||auth.tenant?.status!=='active'||auth.membership?.status!=='active'||
     !['owner','admin','staff'].includes(role)||(write&&role==='staff'))denied();
  const {tenantId,identityId:actor}=auth;
  return tenantPool.withTransaction(tenantId,async db=>{
   await db.query('SELECT public.wimblo_crm_write_gate()');
   for(const namespace of ['membership','module']){
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('wimblo:' || $2::text || ':' || $1::text,0))",[tenantId,namespace]);
   }
   await auditService.assertActor(db,tenantId,actor,auth);
   const {rows:[current]}=await db.query(`/*intelligence:actor*/ SELECT public.wimblo_crm_customization_role($2::uuid) AS role,
    date_trunc('milliseconds',transaction_timestamp()) AS at
    FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key='intelligence' AND state='enabled' FOR SHARE`,
   [tenantId,actor]);
   if(current?.role!==role)denied();
   // Even reads require both packs to be enabled. A suspended pack cannot
   // generate new recommendations or confirm previously displayed work.
   for(const code of ['core','intelligence']){
    if(!(await moduleService.authorize({tenantId,code,action:'write'},db))?.allowed)denied();
   }
   const at=new Date(current.at).toISOString();
   const canReadSales=async()=>Boolean((await moduleService.authorize({tenantId,code:'sales',action:'read'},db))?.allowed);
   const audit=(transactionKey,details)=>auditService.recordInTransaction(db,{
    tenantId,actorIdentityId:actor,auditSession:auth,transactionKey,action:'intelligence.policy_changed',
    targetType:'intelligence_policy',targetId:tenantId,details
   });
   return run({db,tenantId,actor,role,at,audit,canReadSales});
  });
 };
}

export async function readPolicy({db,tenantId}){
 // Capture observation time after locks and authorization, including when
 // there has never been a policy decision. Only decisions use transaction time.
 const {rows:[row]}=await db.query(`/*intelligence:policy*/ SELECT date_trunc('milliseconds',statement_timestamp()) AS as_of,
  p.version,p.enabled,p.at FROM (SELECT 1) seed LEFT JOIN (
   SELECT version,enabled,at FROM intelligence_policy_events WHERE tenant_id=$1 ORDER BY version DESC LIMIT 1
  ) p ON true`,[tenantId]);
 return {asOf:new Date(row.as_of).toISOString(),version:row.version??0,enabled:row.enabled===true,
  changedAt:row.at==null?null:new Date(row.at).toISOString()};
}

async function insert(db,sql,args){
 if((await db.query(sql,args)).rowCount!==1)persistenceFail(C.UNAVAILABLE,'The priority policy could not be saved.');
}

export async function decidePolicy(ctx,body){
 const {tenantId,actor,db,at,audit}=ctx,{requestId,expectedVersion,enabled}=body;
 const digest=recordChecksum(body);
 const {rows:[prior]}=await db.query(`/*intelligence:request*/ SELECT actor_identity_id,request_sha256,result
  FROM intelligence_requests WHERE tenant_id=$1 AND request_id=$2`,[tenantId,requestId]);
 if(prior){
  if(prior.actor_identity_id!==actor||prior.request_sha256!==digest)conflict();
  return {...prior.result,replayed:true};
 }
 const current=await readPolicy(ctx);
 if(current.version!==expectedVersion||current.enabled===enabled||(current.changedAt&&current.changedAt>at))conflict();
 const version=current.version+1;
 const result={requestId,version,enabled,replayed:false};
 await insert(db,`/*intelligence:save*/ INSERT INTO intelligence_policy_events
  (tenant_id,version,enabled,actor_identity_id,request_id,at) VALUES ($1,$2,$3,$4,$5,$6)`,
 [tenantId,version,enabled,actor,requestId,at]);
 await insert(db,`/*intelligence:remember*/ INSERT INTO intelligence_requests
  (tenant_id,request_id,actor_identity_id,request_sha256,result,at) VALUES ($1,$2,$3,$4,$5::jsonb,$6)`,
 [tenantId,requestId,actor,digest,JSON.stringify(result),at]);
 await audit(requestId,{version,enabled});
 return result;
}

// Match Core task access for lead and opportunity subjects before paging.
// Task details, party data and CRM notes are never selected.
const ownTasks=`SELECT t.task_id,t.subject_id,t.version,t.title,t.due_at,t.status
 FROM crm_tasks t JOIN crm_subjects s ON s.tenant_id=t.tenant_id AND s.subject_id=t.subject_id
 WHERE t.tenant_id=$1 AND t.owner_identity_id=$2
 AND (s.subject_type='party' OR ($3::boolean AND s.subject_type IN ('lead','opportunity')))`;

export async function listDueTasks({db,tenantId,actor},sales,until,page){
 const {rows}=await db.query(`/*intelligence:list*/ ${ownTasks}
  AND t.status IN ('open','in_progress') AND t.due_at IS NOT NULL
  AND t.due_at>='0001-01-01T00:00:00Z'::timestamptz AND t.due_at<$4::timestamptz
  ORDER BY t.due_at,t.task_id LIMIT 26 OFFSET $5`,[tenantId,actor,sales,until,(page-1)*25]);
 return rows;
}

export async function getDueTask({db,tenantId,actor},sales,taskId){
 const {rows:[task]}=await db.query(`/*intelligence:verify*/ ${ownTasks} AND t.task_id=$4`,[tenantId,actor,sales,taskId]);
 if(!task)persistenceFail(C.NOT_FOUND,'The assigned task was not found.');
 return task;
}
