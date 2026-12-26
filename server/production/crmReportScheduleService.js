import {isSalesCurrency} from '../../shared/salesMoney.js';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {createCrmReportingService,isWorkDataset,REPORT_DATASETS,requireDataset,roleAllows,validateReportDefinition} from './crmReportingService.js';

const fail=(code,message)=>persistenceFail(code,message);
const allowed=role=>role==='owner'||role==='admin';
const uuid=z.string().uuid();
const timestamp=z.string().datetime().refine(value=>!value.startsWith('0000-')&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value.slice(0,10));
// Failures that belong to one report: data errors and program limits. Never connection loss. A statement timeout
// (57014) is not one: lock waits, a slow database and admin cancels raise it too, so it only rests the schedule.
const REPORT_FAULT=/^(22|54)/,MAX_REPORT_FAILURES=5,TRACKED_FAILURES=1000,TIMEOUT_REST_MS=15*60_000;
const recurrence=z.object({frequency:z.enum(['daily','weekly','monthly']),count:z.number().int().min(2).max(12)}).strict();
export const scheduleRequest=z.object({reportId:uuid,reportVersion:z.number().int().positive(),dueAt:timestamp,recurrence:recurrence.optional()}).strict();

// Anchor every month to the original day. A February clamp must not move March.
export function occurrenceDates(dueAt,rule){
 if(!timestamp.safeParse(dueAt).success||!recurrence.safeParse(rule).success)
  fail(C.INVALID,'Choose 2 to 12 daily, weekly or monthly runs at a UTC time.');
 const anchor=new Date(dueAt);
 return Array.from({length:rule.count},(_,index)=>{
  const next=new Date(anchor);
  if(rule.frequency==='monthly'){
   next.setUTCMonth(anchor.getUTCMonth()+index+1,0);
   next.setUTCDate(Math.min(anchor.getUTCDate(),next.getUTCDate()));
  }else next.setUTCDate(anchor.getUTCDate()+index*(rule.frequency==='weekly'?7:1));
  if(next.getUTCFullYear()>9999)fail(C.INVALID,'The final report falls outside the supported calendar.');
  return next.toISOString();
 });
}
const fields='schedule_id,report_id,report_version,due_at,status,created_at,updated_at,completed_at,version,series_id,series_index,series_count,frequency';
const iso=value=>value==null?null:new Date(value).toISOString();
const summary=row=>({scheduleId:row.schedule_id,reportId:row.report_id,reportVersion:Number(row.report_version),
 dueAt:iso(row.due_at),status:row.status,createdAt:iso(row.created_at),updatedAt:iso(row.updated_at),
 completedAt:iso(row.completed_at),version:Number(row.version),
 ...(row.series_id?{seriesId:row.series_id,seriesIndex:Number(row.series_index),seriesCount:Number(row.series_count),frequency:row.frequency}:{})});

export function createCrmReportScheduleService({tenantPool,moduleService,clock=()=>new Date(),log=entry=>process.stderr.write(JSON.stringify(entry)+'\n'),datasets=REPORT_DATASETS}={}){
 if(!tenantPool?.withTransaction||!moduleService?.authorize)throw new TypeError('Schedule transactions and module authorization are required.');
 const now=()=>new Date(clock()).toISOString();

 async function capability(session,tenantId,code,action){
  const access=await moduleService.authorize({tenantId,code,action},session);
  if(!access?.allowed||(access.state!==undefined&&access.state!=='enabled'))fail(C.ISOLATION,'Scheduled reporting is unavailable.');
 }
 async function authorize(session,tenantId,actorIdentityId,action){
  const {rows:[actor]}=await session.query('/*schedule:role*/ SELECT public.wimblo_crm_schedule_role($1::uuid) AS role',[actorIdentityId]);
  if(!allowed(actor?.role))fail(C.ISOLATION,'Current administrator access is required.');
  await capability(session,tenantId,'core',action);
  return actor.role;
 }
 async function asOwner(input,action,fn){
  if(!allowed(input.actorRole)||!uuid.safeParse(input.actorIdentityId).success)fail(C.ISOLATION,'Administrator access is required.');
  return tenantPool.withTransaction(input.tenantId,async session=>{
   return fn(session,await authorize(session,input.tenantId,input.actorIdentityId,action));
  });
 }
 // action is requireDataset's: the owner's current role is checked against the dataset at create, run and read.
 async function reportFor(session,tenantId,actorRole,reportId,version,action){
  const {rows:[row]}=await session.query(`/*schedule:report*/ SELECT dataset,definition,version FROM crm_saved_reports
   WHERE tenant_id=$1 AND report_id=$2 AND state='active' AND kind='report' FOR SHARE`,[tenantId,reportId]);
  if(!row)fail(C.NOT_FOUND,'Saved report not found.');
  // Before the version check: a role refusal at create must not differ from a missing report.
  if(action==='schedule'&&Object.hasOwn(datasets,row.dataset)&&!roleAllows({actorRole},row.dataset,action,datasets))fail(C.NOT_FOUND,'Saved report not found.');
  if(Number(row.version)!==version)fail(C.CONFLICT,'Saved report version changed.');
  const definition=validateReportDefinition(row.definition,datasets);
  if(row.dataset!==definition.dataset)fail(C.CONFLICT,'Saved report dataset changed.');
  const code=datasets[definition.dataset].module;
  if(code)await session.query('/*schedule:modules*/ SELECT module_key FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key=$2 FOR SHARE',[tenantId,code]);
  await requireDataset({tenantId,actorRole},definition.dataset,action,{datasets,clock,
   allows:async(module,moduleAction)=>{await capability(session,tenantId,module,moduleAction);return true;}});
  return definition;
 }
 async function createSeries(session,input){
  const {tenantId,actorIdentityId,reportId,reportVersion,dueAt,recurrence:rule}=input;
  const times=occurrenceDates(dueAt,rule);
  const key=[tenantId,actorIdentityId,reportId,reportVersion,times];
  const {rows:existing}=await session.query(`/*schedule:overlap*/ SELECT ${fields} FROM crm_report_schedules
   WHERE tenant_id=$1 AND owner_identity_id=$2 AND report_id=$3 AND report_version=$4 AND due_at=ANY($5::timestamptz[])
   ORDER BY due_at FOR UPDATE`,key);
  if(existing.length){
   const id=existing[0].series_id;
   if(!id||existing.length!==rule.count||existing.some((row,i)=>row.series_id!==id||
     row.series_index!==i+1||row.series_count!==rule.count||row.frequency!==rule.frequency))
    fail(C.CONFLICT,'One or more runs overlap an existing schedule.');
   const schedules=existing.map(summary);
   return {schedule:schedules[0],schedules};
  }
  const created=now();
  if(Date.parse(times[0])<=Date.parse(created))fail(C.INVALID,'Choose a future UTC time.');
  const {rows}=await session.query(`/*schedule:series*/ INSERT INTO crm_report_schedules
   (tenant_id,owner_identity_id,report_id,report_version,due_at,schedule_id,series_id,series_index,series_count,frequency,status,created_at,updated_at)
   SELECT $1,$2,$3,$4,due,gen_random_uuid(),$6,idx::int,$7,$8,'pending',$9,$9
   FROM unnest($5::timestamptz[]) WITH ORDINALITY AS run(due,idx) RETURNING ${fields}`,
   [...key,randomUUID(),rule.count,rule.frequency,created]);
  if(rows.length!==rule.count)fail(C.CONFLICT,'The schedule could not be saved in full.');
  const schedules=rows.map(summary).sort((a,b)=>a.seriesIndex-b.seriesIndex);
  return {schedule:schedules[0],schedules};
 }
 async function createSchedule(input){
  const {reportId,reportVersion,dueAt,tenantId,actorIdentityId}=input;
  if(!scheduleRequest.safeParse({reportId,reportVersion,dueAt,recurrence:input.recurrence}).success)fail(C.INVALID,'A saved report version and UTC time are required.');
  return asOwner(input,'write',async(session,actorRole)=>{
   await reportFor(session,tenantId,actorRole,reportId,reportVersion,'schedule');
   if(input.recurrence)return createSeries(session,input);
   // withTransaction holds the tenant write gate. Replays retain the original terminal state.
   const {rows:[existing]}=await session.query(`/*schedule:existing*/ SELECT ${fields} FROM crm_report_schedules
    WHERE tenant_id=$1 AND owner_identity_id=$2 AND report_id=$3 AND report_version=$4 AND due_at=$5`,
    [tenantId,actorIdentityId,reportId,reportVersion,dueAt]);
   if(existing?.series_id)fail(C.CONFLICT,'The requested time belongs to a recurring schedule.');
   if(existing)return {schedule:summary(existing)};
   const created=now();
   if(Date.parse(dueAt)<=Date.parse(created))fail(C.INVALID,'Choose a future UTC time.');
   const {rows:[row]}=await session.query(`/*schedule:create*/ INSERT INTO crm_report_schedules
    (tenant_id,schedule_id,report_id,report_version,owner_identity_id,due_at,status,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,'pending',$7,$7) RETURNING ${fields}`,
    [tenantId,randomUUID(),reportId,reportVersion,actorIdentityId,dueAt,created]);
   return {schedule:summary(row)};
  });
 }
 async function listSchedules(input){
  const {tenantId,actorIdentityId,limit=50,cursor}=input;
  if(!Number.isSafeInteger(limit)||limit<1||limit>100)fail(C.INVALID,'Invalid schedule limit.');
  if(cursor!==undefined&&!uuid.safeParse(cursor).success)fail(C.INVALID,'Invalid schedule cursor.');
  return asOwner(input,'read',async session=>{
   const args=[tenantId,actorIdentityId,limit+1];
   let boundary='';
   if(cursor!==undefined){
    // Resolve the immutable anchor in this private inbox. Preserve PostgreSQL timestamp precision.
    const {rows:[anchor]}=await session.query(`/*schedule:cursor*/ SELECT created_at::text AS created_at FROM crm_report_schedules
     WHERE tenant_id=$1 AND owner_identity_id=$2 AND schedule_id=$3`,[tenantId,actorIdentityId,cursor]);
    if(!anchor)fail(C.NOT_FOUND,'Schedule not found.');
    args.push(anchor.created_at,cursor);
    boundary='AND (created_at<$4::timestamptz OR (created_at=$4::timestamptz AND schedule_id>$5::uuid))';
   }
   const {rows}=await session.query(`/*schedule:list*/ SELECT ${fields} FROM crm_report_schedules
    WHERE tenant_id=$1 AND owner_identity_id=$2 ${boundary} ORDER BY created_at DESC,schedule_id LIMIT $3`,args);
   const schedules=rows.slice(0,limit).map(summary),hasMore=rows.length>limit;
   return {schedules,hasMore,...(hasMore?{nextCursor:schedules.at(-1).scheduleId}:{})};
  });
 }
 async function get(session,input,cancelling){
  if(!uuid.safeParse(input.scheduleId).success)fail(C.INVALID,'Invalid schedule identity.');
  const {rows:[row]}=await session.query(`/*schedule:get*/ SELECT ${fields}${cancelling?'':',result,work_scope'} FROM crm_report_schedules
   WHERE tenant_id=$1 AND schedule_id=$2 AND owner_identity_id=$3 ${cancelling?'FOR UPDATE':''}`,
   [input.tenantId,input.scheduleId,input.actorIdentityId]);
  if(!row)fail(C.NOT_FOUND,'Schedule not found.');
  return row;
 }
 async function finish(session,tenantId,id,status,result=null,scope=null){
  const {rows:[row]}=await session.query(`/*schedule:finish*/ UPDATE crm_report_schedules
   SET status=$3,result=$4::jsonb,completed_at=$5,updated_at=$5,version=version+1,work_scope=$6
   WHERE tenant_id=$1 AND schedule_id=$2 AND status='pending' RETURNING ${fields}`,[tenantId,id,status,result,now(),scope]);
  if(!row)fail(C.CONFLICT,'Schedule is no longer pending.');
  return summary(row);
 }
 const cancelSchedule=input=>asOwner(input,'write',async session=>{
  const row=await get(session,input,true);
  if(row.status!=='pending')fail(C.CONFLICT,'Schedule is no longer pending.');
  return {schedule:await finish(session,input.tenantId,row.schedule_id,'cancelled')};
 });
 const cancelSeries=input=>asOwner(input,'write',async session=>{
  const row=await get(session,input,true);
  if(!row.series_id)fail(C.CONFLICT,'This schedule is a single run.');
  const {rowCount}=await session.query(`/*schedule:cancel-series*/ UPDATE crm_report_schedules
   SET status='cancelled',completed_at=$4,updated_at=$4,version=version+1
   WHERE tenant_id=$1 AND owner_identity_id=$2 AND series_id=$3 AND status='pending'`,
   [input.tenantId,input.actorIdentityId,row.series_id,now()]);
  return {cancelledCount:rowCount};
 });
 const readResult=input=>asOwner(input,'read',async(session,actorRole)=>{
  const row=await get(session,input,false);
  if(row.status!=='ready')fail(C.CONFLICT,'Report is not ready.');
  const definition=await reportFor(session,input.tenantId,actorRole,row.report_id,Number(row.report_version),'result');
  if(row.result?.dataset!==definition.dataset)fail(C.CONFLICT,'Report changed.');
  // Older snapshots have no scope marker and may include commercial work.
  if(isWorkDataset(definition.dataset)&&row.work_scope!=='party'){
   await lockSales(session,input.tenantId);
   await capability(session,input.tenantId,'sales','read');
  }
  const result={...row.result,columns:definition.columns};
  // Old snapshots can predate currency validation. Keep their original
  // cents-only contract when no currency column was selected.
  if(datasets[definition.dataset].module==='sales'&&definition.columns.includes('currency')){
   const cents=definition.dataset==='leads'?'expectedValueCents':'amountCents';
   if(definition.columns.includes(cents))result.rows=result.rows.map(item=>
    isSalesCurrency(item.currency)?item:{...item,[cents]:null});
  }
  if(isWorkDataset(definition.dataset))result.workScope=row.work_scope??'unknown';
  return {schedule:summary(row),result};
 });

 const lockSales=(session,tenantId)=>session.query("/*schedule:modules*/ SELECT module_key FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key=$2 FOR SHARE",[tenantId,'sales']);
 async function prepare(session,tenantId,row){
  const actorRole=await authorize(session,tenantId,row.owner_identity_id,'job');
  const definition=await reportFor(session,tenantId,actorRole,row.report_id,Number(row.report_version),'job');
  let scope=null;
  if(isWorkDataset(definition.dataset)){
   await lockSales(session,tenantId);
   const sales=await moduleService.authorize({tenantId,code:'sales',action:'job'},session);
   scope=sales?.allowed&&sales.state==='enabled'?'sales':'party';
  }
  // Run the normal bounded report on the connection holding the schedule and access locks.
  const reports=createCrmReportingService({
   datasets,clock,
   tenantPool:{withTenantSession:(_,fn)=>fn(session)},
   moduleService:{authorize:input=>input.code==='sales'&&scope==='party'?{allowed:false}:moduleService.authorize(input,session)}
  });
  try{
   const result=await reports.executeReport({tenantId,actorRole,definition});
   const json=JSON.stringify(result);
   const {rows:[size]}=await session.query('/*schedule:size*/ SELECT octet_length($1::jsonb::text)<=10485760 AS fits',[json]);
   if(!size?.fits)fail(C.INVALID,'Prepared report is too large.');
   return {json,scope};
  }catch(error){
   if(REPORT_FAULT.test(error.detail?.pgCode??''))error.reportFault=true;
   throw error;
  }
 }
 // runDue progress: each call tries a schedule at most once, never-failed rows first (by due time), then failed rows
 // oldest failure first, so one broken report cannot block the tenant, even at limit 1. A report fault (REPORT_FAULT,
 // raised while preparing) rolls back, the call continues and then rethrows it; the fifth one marks the schedule
 // 'failed'. After a statement timeout the call also continues, and the schedule is left out of due selection for 15 minutes.
 // Other operational errors are thrown at once. Neither is counted, so neither ever fails a schedule. Data errors
 // already classed as invalid input, and revoked or unsupported requests, are terminal. Counts and rests live only
 // in this process (newest 1000 rows each): a restarted or second worker starts again from zero.
 const failures=new Map(),resting=new Map();
 const remember=(map,key,value)=>{map.delete(key);map.set(key,value);if(map.size>TRACKED_FAILURES)map.delete(map.keys().next().value);};
 const retired=(tenantId,scheduleId,error)=>log({level:'error',event:'report_schedule_retired',tenantId,scheduleId,code:error.code,...(error.detail?.pgCode?{pgCode:error.detail.pgCode}:{})});
 const retire=(tenantId,id)=>tenantPool.withTransaction(tenantId,async session=>{
  const {rows:[row]}=await session.query(`/*schedule:retire*/ SELECT schedule_id FROM crm_report_schedules
   WHERE tenant_id=$1 AND schedule_id=$2 AND status='pending' FOR UPDATE SKIP LOCKED`,[tenantId,id]);
  return row?finish(session,tenantId,row.schedule_id,'failed'):null;
 });
 async function runDue({tenantId,limit=10}){
  if(!Number.isSafeInteger(limit)||limit<1||limit>100)fail(C.INVALID,'Invalid schedule batch size.');
  const counts={ready:0,failed:0};
  // A nonlocking hint keeps idle polls off the tenant write gate. Recheck after acquiring it.
  const pending=await tenantPool.withTenantSession(tenantId,session=>session.query(
   "/*schedule:pending*/ SELECT 1 FROM crm_report_schedules WHERE tenant_id=$1 AND status='pending' AND due_at<=$2 LIMIT 1",[tenantId,now()]));
  if(!pending.rows.length)return counts;
  const attempted=[],prefix=tenantId+'/';
  for(const [key,until] of resting){
   if(until<=Date.parse(now()))resting.delete(key);
   else if(key.startsWith(prefix))attempted.push(key.slice(prefix.length));
  }
  let fault;
  for(let i=0;i<limit;i++){
   const behind=[...failures.keys()].filter(key=>key.startsWith(prefix)).map(key=>key.slice(prefix.length));
   let id,outcome,terminal;
   try{
    // The same transaction helper takes the gate before either the worker or cancellation locks a row.
    outcome=await tenantPool.withTransaction(tenantId,async session=>{
     const {rows:[row]}=await session.query(`/*schedule:due*/ SELECT schedule_id,owner_identity_id,report_id,report_version
      FROM crm_report_schedules WHERE tenant_id=$1 AND status='pending' AND due_at<=$2 AND schedule_id<>ALL($3::uuid[])
      ORDER BY COALESCE(array_position($4::uuid[],schedule_id),0),due_at,schedule_id LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [tenantId,now(),attempted,behind]);
     if(!row)return null;
     id=row.schedule_id;
     let result;
     try{result=await prepare(session,tenantId,row);}
     catch(error){
      // Invalid or revoked requests are terminal. A database error has aborted this transaction, so it must leave
      // it first; like other operational errors it rolls back and the schedule remains pending.
      if(error.detail?.pgCode||![C.INVALID,C.CONFLICT,C.NOT_FOUND,C.ISOLATION].includes(error.code))throw error;
      terminal=error;
      return finish(session,tenantId,id,'failed');
     }
     return finish(session,tenantId,id,'ready',result.json,result.scope);
    });
   }catch(error){
    if(!id)throw error;
    attempted.push(id);
    const key=prefix+id,count=(failures.get(key)??0)+(error.reportFault?1:0);
    remember(failures,key,count);
    if(error.detail?.pgCode==='57014'){remember(resting,key,Date.parse(now())+TIMEOUT_REST_MS);fault??=error;continue;}
    if(!error.reportFault)throw error;
    if(count<MAX_REPORT_FAILURES){fault??=error;continue;}
    if(await retire(tenantId,id)){failures.delete(key);counts.failed++;retired(tenantId,id,error);}
    continue;
   }
   if(!outcome)break;
   attempted.push(id);
   failures.delete(prefix+id);
   if(terminal)retired(tenantId,id,terminal);
   counts[outcome.status]++;
  }
  if(fault)throw fault;
  return counts;
 }
 return Object.freeze({createSchedule,listSchedules,cancelSchedule,cancelSeries,readResult,runDue});
}
