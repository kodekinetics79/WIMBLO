import {PERSISTENCE_CODES as C,persistenceFail,recordChecksum} from '../persistence/contract.js';
import {recordedColumns,recordedFields} from './partyGroup.js';

const denied=()=>persistenceFail(C.ISOLATION,'Service access is unavailable.');
const missing=()=>persistenceFail(C.NOT_FOUND,'The queue, case or CRM record was not found.');
const size=25;
const pageRows=(rows,page,key,map)=>({[key]:rows.slice(0,size).map(map),page,hasMore:rows.length>size});

export function createServiceAccess({tenantPool,moduleService,auditService}){
 return async function access(auth,operation,run){
  const role=auth?.membership?.role,mode=operation==='read'?'read':'write';
  if(!auth?.tenantId||!auth.identityId||auth.tenant?.status!=='active'||auth.membership?.status!=='active'||
     !['owner','admin','staff'].includes(role)||(operation==='manage'&&role==='staff'))denied();
  const {tenantId,identityId:actor}=auth;
  return tenantPool.withTransaction(tenantId,async db=>{
   await db.query('SELECT public.wimblo_crm_write_gate()');
   for(const namespace of ['membership','module']){
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('wimblo:' || $2::text || ':' || $1::text,0))",[tenantId,namespace]);
   }
   await auditService.assertActor(db,tenantId,actor,auth);
   // Reads measure time after the write and membership locks. Writes must
   // use the same transaction time as the database history guards.
   const timestamp=mode==='read'?'statement_timestamp()':'transaction_timestamp()';
   const {rows:[current]}=await db.query(`/*service:actor*/ SELECT public.wimblo_crm_customization_role($2::uuid) AS role,
    date_trunc('milliseconds',${timestamp}) AS at
    FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key='service'
    AND (state='enabled' OR ($3='read' AND state IN ('suspended','retiring'))) FOR SHARE`,[tenantId,actor,mode]);
   if(current?.role!==role)denied();
   if(!(await moduleService.authorize({tenantId,code:'core',action:'write'},db))?.allowed||
      !(await moduleService.authorize({tenantId,code:'service',action:mode},db))?.allowed)denied();
   const at=new Date(current.at).toISOString();
   const audit=(transactionKey,action,targetType,targetId,details)=>auditService.recordInTransaction(db,{
    tenantId,actorIdentityId:actor,auditSession:auth,transactionKey,action,targetType,targetId,details
   });
   return run({db,tenantId,actor,role,at,audit});
  });
 };
}

export async function insertService(db,sql,args){
 if((await db.query(sql,args)).rowCount!==1)persistenceFail(C.UNAVAILABLE,'The case or queue change could not be saved.');
}

export async function serviceOnce(ctx,input,work){
 const {db,tenantId,actor,at}=ctx,{requestId}=input.body;
 const hash=recordChecksum(input);
 const {rows:[prior]}=await db.query(`/*service:request*/ SELECT actor_identity_id,request_sha256,result
  FROM service_requests WHERE tenant_id=$1 AND request_id=$2`,[tenantId,requestId]);
 if(prior){
  if(prior.actor_identity_id!==actor||prior.request_sha256!==hash)persistenceFail(C.CONFLICT,'That request ID was already used.');
  return {...prior.result,replayed:true};
 }
 const result={requestId,...await work(),replayed:false};
 await insertService(db,`/*service:remember*/ INSERT INTO service_requests
  (tenant_id,request_id,actor_identity_id,request_sha256,result,at) VALUES ($1,$2,$3,$4,$5::jsonb,$6::timestamptz)`,
 [tenantId,requestId,actor,hash,JSON.stringify(result),at]);
 return result;
}

const latestQueues=`SELECT DISTINCT ON (queue_id) queue_id,name,description,active,target_hours,version,at
 FROM service_queues WHERE tenant_id=$1 ORDER BY queue_id,version DESC`;
const queueView=r=>({queueId:r.queue_id,name:r.name,description:r.description,active:r.active,targetHours:r.target_hours??null,version:r.version});

export async function serviceQueues({db,tenantId},page){
 const {rows}=await db.query(`/*service:queues*/ SELECT * FROM (${latestQueues}) latest
  ORDER BY at DESC,queue_id LIMIT 26 OFFSET $2`,[tenantId,(page-1)*size]);
 return pageRows(rows,page,'queues',queueView);
}

export async function currentServiceQueue({db,tenantId},id){
 const {rows:[row]}=await db.query(`/*service:queue*/ SELECT queue_id,name,description,active,target_hours,version,at
  FROM service_queues WHERE tenant_id=$1 AND queue_id=$2 ORDER BY version DESC LIMIT 1`,[tenantId,id]);
 if(!row)missing();
 return row;
}

export async function checkQueueName({db,tenantId},id,name){
 const {rows:[row]}=await db.query(`/*service:name*/ SELECT 1 FROM (${latestQueues}) latest
  WHERE active AND queue_id<>$2 AND lower(name)=lower($3::text) LIMIT 1`,[tenantId,id,name]);
 if(row)persistenceFail(C.CONFLICT,'An active queue already uses this name.');
}

const active=`(p.status='active' AND p.import_retired_at IS NULL AND
 ((p.party_type='person' AND person.is_deceased=false) OR (p.party_type='organization' AND org.party_id IS NOT NULL))) IS TRUE`;
const subtypes=`LEFT JOIN people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
 LEFT JOIN organizations org ON org.tenant_id=p.tenant_id AND org.party_id=p.party_id`;

export async function requireServiceParty({db,tenantId},id,version){
 const {rows:[row]}=await db.query(`/*service:party*/ SELECT own.version,${active} AS active FROM parties own
  JOIN parties p ON p.tenant_id=own.tenant_id AND p.party_id=(public.wimblo_crm_party_group(own.party_id))[1]
  ${subtypes} WHERE own.tenant_id=$1 AND own.party_id=$2 FOR SHARE OF p,own`,[tenantId,id]);
 if(!row)missing();
 if(!row.active||row.version!==version)persistenceFail(C.CONFLICT,'Choose a current, active CRM record.');
}

export async function requireServiceOwner({db,tenantId},id){
 const {rows:[owner]}=await db.query(`/*service:owner*/ SELECT public.wimblo_crm_customization_role($2::uuid) AS role
  WHERE public.wimblo_current_tenant()=$1::uuid`,[tenantId,id]);
 if(!['owner','admin','staff'].includes(owner?.role))persistenceFail(C.CONFLICT,'Choose an active owner, admin or staff member.');
}

// Filter only after selecting the latest case revision. Current queue and
// membership state can change without a case amendment.
const caseSource=one=>`SELECT c.case_id,c.version,c.status,c.subject,c.at,c.owner_identity_id,c.due_at,c.escalated,
 CASE WHEN c.owner_identity_id IS NULL THEN false ELSE
  (public.wimblo_crm_customization_role(c.owner_identity_id) IN ('owner','admin','staff')) IS TRUE END AS owner_active,
 c.party_id,p.party_id AS person_id,p.display_name AS party_name,own.version AS party_version,${active} AS party_active,${recordedColumns('c')},
 c.queue_id,q.name AS queue_name,q.version AS queue_version,q.active AS queue_active,q.target_hours AS queue_target_hours
 FROM (SELECT DISTINCT ON (case_id) * FROM service_cases
  WHERE tenant_id=$1 ${one?'AND case_id=$2':''} ORDER BY case_id,version DESC) c
 JOIN parties own ON own.tenant_id=c.tenant_id AND own.party_id=c.party_id
 JOIN parties p ON p.tenant_id=c.tenant_id AND p.party_id=(public.wimblo_crm_party_group(c.party_id))[1] ${subtypes}
 JOIN LATERAL (SELECT name,version,active,target_hours FROM service_queues
  WHERE tenant_id=c.tenant_id AND queue_id=c.queue_id ORDER BY version DESC LIMIT 1) q ON true`;

export const serviceDeadline=value=>value==null?null:new Date(value).toISOString();

export function serviceCaseView(row,asOf){
 const dueAt=serviceDeadline(row.due_at);
 const overdue=row.status!=='closed'&&dueAt!==null&&dueAt<=asOf;
 return {caseId:row.case_id,version:row.version,queueId:row.queue_id,queueName:row.queue_name,
  queueVersion:row.queue_version,queueActive:row.queue_active,partyId:row.party_id,partyName:row.party_name,
  partyActive:row.party_active,subject:row.subject,status:row.status,ownerIdentityId:row.owner_identity_id,
  ownerActive:row.owner_active,dueAt,escalated:row.escalated,overdue,updatedAt:new Date(row.at).toISOString(),...recordedFields(row)};
}

const metrics=['open','waiting','closed','unassigned','overdue','escalated','mine'];
export async function serviceOverview({db,tenantId,actor,at}){
 // Start with all current queues, including active queues with no work.
 // Count only the latest case revision, so a move never counts twice.
 const {rows}=await db.query(`/*service:overview*/ WITH queues AS (${latestQueues}), cases AS (
   SELECT DISTINCT ON (case_id) case_id,queue_id,status,owner_identity_id,due_at,escalated
   FROM service_cases WHERE tenant_id=$1 ORDER BY case_id,version DESC
  ) SELECT q.queue_id,q.name AS queue_name,q.active AS queue_active,
   count(*) FILTER (WHERE c.status='open') AS open,
   count(*) FILTER (WHERE c.status='waiting') AS waiting,
   count(*) FILTER (WHERE c.status='closed') AS closed,
   count(*) FILTER (WHERE c.status<>'closed' AND c.owner_identity_id IS NULL) AS unassigned,
   count(*) FILTER (WHERE c.status<>'closed' AND c.due_at<=$3::timestamptz) AS overdue,
   count(*) FILTER (WHERE c.status<>'closed' AND c.escalated) AS escalated,
   count(*) FILTER (WHERE c.status<>'closed' AND c.owner_identity_id=$2::uuid) AS mine
  FROM queues q LEFT JOIN cases c ON c.queue_id=q.queue_id
  WHERE q.active OR c.case_id IS NOT NULL GROUP BY q.queue_id,q.name,q.active ORDER BY lower(q.name),q.queue_id`,
 [tenantId,actor,at]);
 const totals=Object.fromEntries(metrics.map(key=>[key,0]));
 const queues=rows.map(row=>{
  const queue={queueId:row.queue_id,queueName:row.queue_name,queueActive:row.queue_active};
  for(const key of metrics){
   queue[key]=Number(row[key]);
   totals[key]+=queue[key];
  }
  return queue;
 });
 return {asOf:at,totals,queues};
}

export async function serviceCases({db,tenantId,actor,at},{q='',queueId=null,status=null,owner=null,attention=null,page=1}){
 const {rows}=await db.query(`/*service:list*/ ${caseSource(false)}
  WHERE (strpos(lower(p.display_name),lower($2::text))>0 OR strpos(lower(c.subject),lower($2::text))>0)
   AND ($3::uuid IS NULL OR c.queue_id=$3) AND ($4::text IS NULL OR c.status=$4 OR ($4='unresolved' AND c.status<>'closed'))
   AND ($5::text IS NULL OR ($5='mine' AND c.owner_identity_id=$6::uuid) OR ($5='unassigned' AND c.owner_identity_id IS NULL))
   AND ($7::text IS NULL OR (c.status<>'closed' AND
    (($7='overdue' AND c.due_at<=$8::timestamptz) OR ($7='escalated' AND c.escalated))))
  ORDER BY c.at DESC,c.case_id LIMIT 26 OFFSET $9`,[tenantId,q,queueId,status,owner,actor,attention,at,(page-1)*size]);
 return pageRows(rows,page,'cases',row=>serviceCaseView(row,at));
}

export async function currentServiceCase({db,tenantId},id){
 const {rows:[row]}=await db.query(`/*service:case*/ ${caseSource(true)}`,[tenantId,id]);
 if(!row)missing();
 return row;
}

export async function serviceHistory(ctx,caseId,page){
 const current=await currentServiceCase(ctx,caseId);
 const {rows}=await ctx.db.query(`/*service:history*/ SELECT c.version,c.action,c.status,c.owner_identity_id,c.due_at,c.escalated,
   c.queue_id,c.queue_version,q.name AS queue_name,c.reason,c.actor_identity_id,c.at
  FROM service_cases c JOIN service_queues q
   ON q.tenant_id=c.tenant_id AND q.queue_id=c.queue_id AND q.version=c.queue_version
  WHERE c.tenant_id=$1 AND c.case_id=$2 ORDER BY c.version DESC LIMIT 26 OFFSET $3`,
 [ctx.tenantId,caseId,(page-1)*size]);
 return {case:serviceCaseView(current,ctx.at),...pageRows(rows,page,'events',r=>({
  version:r.version,action:r.action,status:r.status,ownerIdentityId:r.owner_identity_id,queueId:r.queue_id,
  dueAt:serviceDeadline(r.due_at),escalated:r.escalated,queueName:r.queue_name,queueVersion:r.queue_version,reason:r.reason,actorIdentityId:r.actor_identity_id,at:new Date(r.at).toISOString()
 }))};
}
