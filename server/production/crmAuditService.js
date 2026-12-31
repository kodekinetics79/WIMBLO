import {createHmac,timingSafeEqual} from 'node:crypto';
import {z} from 'zod';
import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';

const controls=z.object({
 limit:z.string().regex(/^(?:[1-9][0-9]?|100)$/).optional(),
 cursor:z.string().max(64).regex(/^[1-9][0-9]{0,18}\.[A-Za-z0-9_-]{43}$/).optional()
}).strict();
const uuid=z.string().uuid();
const invalid=()=>persistenceFail(PERSISTENCE_CODES.INVALID,'Audit page controls are invalid.');
const denied=()=>persistenceFail(PERSISTENCE_CODES.ISOLATION,'Audit access is unavailable.');
// Retain the existing audit trail while translating the two historical action names.
const knownActions=new Map([
 ['crm.connection.enableNotices','crm.connection.enable_notices'],
 ['crm.connection.disableNotices','crm.connection.disable_notices']
]);
const code=value=>typeof value==='string'&&/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/.test(value)?value:'other';

// This viewer is deliberately narrower than the operator audit API. No identity,
// transaction, record identifier or details payload is read from the event row.
export function createCrmAuditService({tenantPool,auditCursorSecret}={}){
 if(typeof tenantPool?.withTransaction!=='function'||typeof auditCursorSecret!=='string'||auditCursorSecret.length<32)
  throw new TypeError('CRM audit requires a tenant pool and a dedicated cursor key.');
 const signature=(tenantId,identityId,after)=>createHmac('sha256',auditCursorSecret)
  .update(`crm-audit/v1/${tenantId}/${identityId}/${after}`).digest('base64url');

 const administrator=session=>{
  const {tenantId,identityId,membership,tenant}=session??{};
  if(!uuid.safeParse(tenantId).success||!uuid.safeParse(identityId).success||
    tenant?.status!=='active'||tenant.tenantId!==tenantId||membership?.status!=='active'||
    membership.tenantId!==tenantId||membership.identityId!==identityId||!['owner','admin'].includes(membership.role))denied();
  return {tenantId,identityId,membership};
 };

 // What Wimblo's operators did to this workspace's members. Unlike the list below it names the member and gives the reason.
 async function listPlatformActions(session){
  const {tenantId}=administrator(session);
  return tenantPool.withTransaction(tenantId,async db=>{
   const {rows}=await db.query('SELECT audit_id::text AS id,at,action,member,reason FROM wimblo_platform.workspace_operator_actions()');
   return {actions:rows.map(row=>({id:row.id,at:new Date(row.at).toISOString(),action:row.action,member:row.member,reason:row.reason}))};
  },{readOnlySnapshot:true});
 }

 async function list(session,query={}){
  const {tenantId,identityId,membership}=administrator(session);
  const parsed=controls.safeParse(query);
  if(!parsed.success)invalid();
  const limit=Number(parsed.data.limit??25),cursor=parsed.data.cursor;
  let after=null;
  if(cursor){
   const [id,tag]=cursor.split('.');
   if(!timingSafeEqual(Buffer.from(tag),Buffer.from(signature(tenantId,identityId,id))))invalid();
   after=id;
  }
  return tenantPool.withTransaction(tenantId,async db=>{
   // Recheck the current role and Core read states in the same snapshot as the page.
   const access=await db.query(`SELECT 1 FROM tenants t
    JOIN wimblo_platform.tenant_modules m ON m.tenant_id=t.tenant_id AND m.module_key='core'
    WHERE t.tenant_id=$1 AND t.status='active' AND m.state IN ('enabled','suspended','retiring')
    AND wimblo_platform.membership_role($1,$2)=$3`,[tenantId,identityId,membership.role]);
   if(!access.rows.length)denied();
   // Keep the bigint as text on the wire, but compare and order it as a bigint in PostgreSQL.
   const {rows}=await db.query(`SELECT a.audit_id::text AS audit_id,a.at,a.action,a.target_type
    FROM wimblo_platform.sensitive_audit a
    WHERE a.tenant_id=$1 AND a.action<>'volunteer.reminder_preference' AND ($2::bigint IS NULL OR a.audit_id<$2)
    ORDER BY a.audit_id DESC LIMIT $3`,[tenantId,after,limit+1]);
   const events=rows.slice(0,limit).map(row=>({
    auditId:row.audit_id,occurredAt:new Date(row.at).toISOString(),action:knownActions.get(row.action)??code(row.action),targetType:code(row.target_type)
   }));
   const hasMore=rows.length>limit,last=events.at(-1)?.auditId;
   return {events,hasMore,nextCursor:hasMore?`${last}.${signature(tenantId,identityId,last)}`:null};
  },{readOnlySnapshot:true});
 }
 return Object.freeze({list,listPlatformActions});
}
