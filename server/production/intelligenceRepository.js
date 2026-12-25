import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const uuid=v=>{if(typeof v!=='string'||!UUID.test(v))persistenceFail(PERSISTENCE_CODES.INVALID,'Tenant or actor identity is invalid.');return v.toLowerCase();};
export function createIntelligenceRepository({tenantPool}={}){
 if(!tenantPool||typeof tenantPool.withTenantSession!=='function')throw new TypeError('A tenant PostgreSQL pool is required.');
 const session=(tenant,fn)=>tenantPool.withTenantSession(tenant,fn);
 return Object.freeze({
  async priorities({tenantId}){const tenant=uuid(tenantId);return session(tenant,async s=>{const {rows}=await s.query(`/*intelligence:priorities*/ SELECT 'task' AS kind,t.task_id::text AS source_id,t.title AS title,t.due_at::text AS due_at,t.version FROM crm_tasks t WHERE t.tenant_id=$1 AND t.status IN ('open','in_progress') ORDER BY t.due_at NULLS LAST,t.task_id LIMIT 50`,[tenant]);return rows.map(r=>({kind:r.kind,sourceId:r.source_id,title:r.title,dueAt:r.due_at,version:Number(r.version),readOnly:true}));});},
  async policy({tenantId}){const tenant=uuid(tenantId);return session(tenant,async s=>{const {rows:[row]}=await s.query('/*intelligence:policy*/ SELECT enabled,provider_mode,version FROM intelligence_policies WHERE tenant_id=$1',[tenant]);return row?{enabled:row.enabled,providerMode:row.provider_mode,version:Number(row.version)}:{enabled:false,providerMode:'disabled',version:0};});}
 });
}
