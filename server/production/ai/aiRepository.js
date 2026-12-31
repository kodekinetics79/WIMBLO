import {randomUUID} from 'node:crypto';
import {PERSISTENCE_CODES,persistenceFail} from '../../persistence/contract.js';

const DEFAULT_LIMIT=200;

export function createAiRepository({tenantPool,auditService,clock=()=>new Date()}){
 const now=()=>new Date(clock()).toISOString();
 const read=(session,tenantId,lock='')=>session.query(
  `/*ai:settings*/ SELECT enabled,monthly_limit,notice_version,version FROM ai_settings WHERE tenant_id=$1${lock}`,[tenantId]).then(result=>result.rows[0]);
 const shape=row=>({enabled:row?.enabled??false,monthlyLimit:row?.monthly_limit??DEFAULT_LIMIT,version:row?.version??0,noticeVersion:row?.notice_version??null});
 const counted=(session,tenantId,since)=>session.query(
  `/*ai:used*/ SELECT count(*)::int AS used FROM ai_usage WHERE tenant_id=$1 AND created_at>=$2::timestamptz AND status<>'failed'`,[tenantId,since]).then(result=>result.rows[0].used);

 return Object.freeze({
  settings:tenantId=>tenantPool.withTenantSession(tenantId,async session=>shape(await read(session,tenantId))),
  used:(tenantId,since)=>tenantPool.withTenantSession(tenantId,session=>counted(session,tenantId,since)),
  saveSettings:({tenantId,actorIdentityId,auditSession,enabled,monthlyLimit,expectedVersion,noticeVersion})=>tenantPool.withTransaction(tenantId,async session=>{
   await auditService.assertActor(session,tenantId,actorIdentityId,auditSession);
   const current=shape(await read(session,tenantId,' FOR UPDATE'));
   if(current.version!==expectedVersion)persistenceFail(PERSISTENCE_CODES.CONFLICT,'These settings changed. Reload and try again.');
   const version=current.version+1,values=[tenantId,enabled,monthlyLimit,noticeVersion,version,actorIdentityId,now()];
   if(current.version===0)await session.query(`/*ai:settings:insert*/ INSERT INTO ai_settings(tenant_id,enabled,monthly_limit,notice_version,version,actor_identity_id,updated_at)
     VALUES($1,$2,$3,$4,$5,$6,$7::timestamptz)`,values);
   else await session.query(`/*ai:settings:update*/ UPDATE ai_settings SET enabled=$2,monthly_limit=$3,notice_version=$4,version=$5,actor_identity_id=$6,updated_at=$7::timestamptz WHERE tenant_id=$1`,values);
   await auditService.recordInTransaction(session,{tenantId,actorIdentityId,auditSession,action:'ai.settings.changed',targetType:'workspace',targetId:tenantId,details:{enabled,monthlyLimit,noticeVersion}});
   return {enabled,monthlyLimit,version};
  }),
  // Locking the settings row makes requests take turns here, so two at once cannot both take the last one.
  reserve:(tenantId,{actorIdentityId,feature,ceiling,since})=>tenantPool.withTransaction(tenantId,async session=>{
   const current=shape(await read(session,tenantId,' FOR UPDATE'));
   if(!current.enabled)return {refused:'off'};
   if(await counted(session,tenantId,since)>=Math.min(current.monthlyLimit,ceiling))return {refused:'limit'};
   const usageId=randomUUID();
   await session.query(`/*ai:usage:start*/ INSERT INTO ai_usage(tenant_id,usage_id,actor_identity_id,feature,status,created_at) VALUES($1,$2,$3,$4,'started',$5::timestamptz)`,
    [tenantId,usageId,actorIdentityId,feature,now()]);
   return {usageId};
  }),
  finish:(tenantId,usageId,{status,inputTokens,outputTokens})=>tenantPool.withTransaction(tenantId,session=>session.query(
   `/*ai:usage:finish*/ UPDATE ai_usage SET status=$3,input_units=$4,output_units=$5,finished_at=$6::timestamptz WHERE tenant_id=$1 AND usage_id=$2 AND status='started'`,
   [tenantId,usageId,status,inputTokens,outputTokens,now()])),
  usage:tenantId=>tenantPool.withTenantSession(tenantId,async session=>{
   const month=`to_char(created_at AT TIME ZONE 'UTC','YYYY-MM')`;
   const {rows:months}=await session.query(`/*ai:usage:months*/ SELECT ${month} AS month,count(*) FILTER (WHERE status<>'failed')::int AS requests,
     sum(input_units)::text AS input_units,sum(output_units)::text AS output_units FROM ai_usage WHERE tenant_id=$1 GROUP BY 1 ORDER BY 1 DESC LIMIT 12`,[tenantId]);
   const {rows:members}=await session.query(`/*ai:usage:members*/ SELECT actor_identity_id,feature,count(*)::int AS requests FROM ai_usage
     WHERE tenant_id=$1 AND status<>'failed' AND ${month}=$2 GROUP BY 1,2 ORDER BY 3 DESC,1,2`,[tenantId,now().slice(0,7)]);
   return {months:months.map(row=>({month:row.month,requests:row.requests,inputUnits:Number(row.input_units),outputUnits:Number(row.output_units)})),
    members:members.map(row=>({identityId:row.actor_identity_id,feature:row.feature,requests:row.requests}))};
  })
 });
}
