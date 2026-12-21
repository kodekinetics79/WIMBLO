import {z} from 'zod';
import {PERSISTENCE_CODES as codes,persistenceFail} from '../persistence/contract.js';

const id=z.string().uuid().toLowerCase();
const name=max=>z.string().trim().min(1).max(max).regex(/^[^\u0000-\u001f\u007f]+$/u);
export const pipelineSettingsSchema=z.object({
 pipelineId:id,expectedVersion:z.number().int().positive(),name:name(200),
 stages:z.array(z.object({stageId:id,name:name(160),probability:z.number().int().min(0).max(100)}).strict()).min(3).max(100)
}).strict();
const command=pipelineSettingsSchema.extend({tenantId:id,actorIdentityId:id,actorRole:z.string(),namedPipeline:z.boolean().optional(),auditSession:z.unknown().optional()});
const invalid=()=>persistenceFail(codes.INVALID,'Check the pipeline name, stage names, order and probabilities.');
const denied=()=>persistenceFail(codes.ISOLATION,'Pipeline administration is unavailable.');
const stale=()=>persistenceFail(codes.CONFLICT,'The pipeline changed. Reload before saving.');
const administrator=role=>role==='owner'||role==='admin';

function present(pipeline,stages){
 const timestamps=row=>({version:Number(row.version),createdAt:row.created_at,updatedAt:row.updated_at});
 const ids={tenantId:pipeline.tenant_id,pipelineId:pipeline.pipeline_id};
 return {...ids,name:pipeline.name,status:pipeline.status,isDefault:pipeline.is_default,...timestamps(pipeline),
  stages:stages.map(row=>({...ids,stageId:row.stage_id,name:row.name,kind:row.kind,
   position:Number(row.position),probability:Number(row.probability),...timestamps(row)}))};
}

export async function updatePipelineSettings({tenantPool,auditService,clock},input){
 const parsed=command.safeParse(input);
 if(!parsed.success)invalid();
 const {tenantId,actorIdentityId,actorRole,pipelineId,expectedVersion,name,stages}=parsed.data;
 if(!administrator(actorRole)||typeof auditService?.recordInTransaction!=='function')denied();
 if(new Set(stages.map(s=>s.name.normalize('NFKC').toLowerCase())).size!==stages.length)invalid();
 return tenantPool.withTransaction(tenantId,async session=>{
  const {rows:[writer]}=await session.query(
   `/*settings:authority*/ SELECT public.wimblo_crm_customization_role($2::uuid) AS role
    FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key='sales' AND state='enabled' FOR SHARE`,
   [tenantId,actorIdentityId]);
  if(!administrator(writer?.role))denied();
  await session.query("/*settings:lock*/ SELECT pg_advisory_xact_lock(hashtextextended('wimblo:pipeline-default:' || $1::text,0))",[tenantId]);
  const keys=[tenantId,pipelineId];
  const {rows:[current]}=await session.query(
   `/*settings:pipeline*/ SELECT * FROM pipelines
    WHERE tenant_id=$1 AND pipeline_id=$2 AND (is_default OR $3::boolean) AND status='active' FOR UPDATE`,[...keys,parsed.data.namedPipeline===true]);
  if(!current)persistenceFail(codes.NOT_FOUND,'Active pipeline not found.');
  if(Number(current.version)!==expectedVersion)stale();
  const {rows:prior}=await session.query(
   `/*settings:stages*/ SELECT * FROM pipeline_stages
    WHERE tenant_id=$1 AND pipeline_id=$2 ORDER BY position FOR UPDATE`,keys);
  if(prior.length!==stages.length)invalid();
  const changes=[],updates=[],renamedIds=[];
  // Reuse the original (possibly sparse) positions. Only open stages can trade slots.
  const remaining=new Map(prior.map(row=>[row.stage_id,row]));
  for(const [i,stage] of stages.entries()){
   const old=remaining.get(stage.stageId),slot=prior[i];
   if(!old)invalid();
   remaining.delete(stage.stageId);
   if(old!==slot&&(old.kind!=='open'||slot.kind!=='open'))invalid();
   if((old.kind==='won'&&stage.probability!==100)||(old.kind==='lost'&&stage.probability!==0))invalid();
   const renamed=stage.name!==old.name,previousProbability=Number(old.probability);
   const previousPosition=Number(old.position),position=Number(slot.position);
   if(!renamed&&stage.probability===previousProbability&&position===previousPosition)continue;
   if(renamed)renamedIds.push(stage.stageId);
   changes.push({stageId:stage.stageId,renamed,previousProbability,probability:stage.probability,
    ...(position===previousPosition?{}:{previousPosition,position})});
   updates.push({...stage,position});
  }
  const renamed=current.name!==name;
  if(!renamed&&!changes.length)return present(current,prior);
  // History renders names from live stages. Never relabel a referenced ID.
  // Exclusive stage locks also serialize concurrent foreign-key references.
  if(renamedIds.length){
   const used=await session.query(
    `/*settings:references*/ SELECT 1 FROM leads WHERE tenant_id=$1 AND pipeline_id=$2 AND stage_id=ANY($3::uuid[])
     UNION ALL SELECT 1 FROM opportunities WHERE tenant_id=$1 AND pipeline_id=$2 AND stage_id=ANY($3::uuid[])
     UNION ALL SELECT 1 FROM opportunity_stage_events WHERE tenant_id=$1 AND pipeline_id=$2
       AND (from_stage_id=ANY($3::uuid[]) OR to_stage_id=ANY($3::uuid[])) LIMIT 1`,[...keys,renamedIds]);
   if(used.rows.length)persistenceFail(codes.CONFLICT,'A stage in use cannot be renamed. Keep its original name.');
  }

  if(renamed){
   const other=await session.query(
    `/*settings:duplicate*/ SELECT 1 FROM pipelines
     WHERE tenant_id=$1 AND pipeline_id<>$2 AND lower(btrim(name))=lower(btrim($3::text)) LIMIT 1`,[...keys,name]);
   if(other.rows.length)persistenceFail(codes.CONFLICT,'Choose a different pipeline name.');
  }
  const at=new Date(clock()).toISOString();
  const {rows:[saved]}=await session.query(
   `/*settings:rename*/ UPDATE pipelines SET name=$3,updated_at=$4::timestamptz,version=version+1
    WHERE tenant_id=$1 AND pipeline_id=$2 AND version=$5 RETURNING *`,[...keys,name,at,expectedVersion]);
  if(!saved)stale();
  const changed=new Map();
  if(updates.length){
   const {rows}=await session.query(
    `/*settings:defaults*/ UPDATE pipeline_stages s SET name=v.name,probability=v.probability,position=v.position,updated_at=$4::timestamptz,version=s.version+1
     FROM jsonb_to_recordset($3::jsonb) AS v("stageId" uuid,name text,probability integer,position integer)
     WHERE s.tenant_id=$1 AND s.pipeline_id=$2 AND s.stage_id=v."stageId" RETURNING s.*`,[...keys,JSON.stringify(updates),at]);
   for(const row of rows)changed.set(row.stage_id,row);
   if(changed.size!==updates.length||updates.some(s=>Number(changed.get(s.stageId)?.position)!==s.position))stale();
  }
  await auditService.recordInTransaction(session,{auditSession:parsed.data.auditSession,tenantId,actorIdentityId,action:'sales.pipeline.updated',targetType:'pipeline',
   targetId:pipelineId,details:{previousVersion:expectedVersion,version:Number(saved.version),renamed,changes}});
  return present(saved,prior.map(s=>changed.get(s.stage_id)??s).sort((a,b)=>Number(a.position)-Number(b.position)));
 });
}
