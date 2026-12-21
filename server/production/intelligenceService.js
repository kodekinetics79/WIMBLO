import {createHmac,timingSafeEqual} from 'node:crypto';
import {z} from 'zod';
import {canonicalJson,PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {createIntelligenceAccess,readPolicy,decidePolicy,listDueTasks,getDueTask} from './intelligenceRepository.js';

const decision=z.object({requestId:z.string().uuid().transform(s=>s.toLowerCase()),
 expectedVersion:z.number().int().min(0).max(2147483646),enabled:z.boolean()}).strict();
const stale=()=>persistenceFail(C.CONFLICT,'Refresh the priorities to check this task again.');
const windowMs=5*60*1000;
function tomorrow(asOf){
 const date=new Date(asOf);
 date.setUTCHours(24,0,0,0);
 return date.toISOString();
}
async function observation(ctx){
 const policy=await readPolicy(ctx);
 if(!policy.enabled)persistenceFail(C.ISOLATION,'Task priorities are turned off.');
 return policy;
}

export function createIntelligenceService(options){
 const access=createIntelligenceAccess(options);
 if(!Buffer.isBuffer(options.proofSecret)||options.proofSecret.length<32){
  persistenceFail(C.INVALID,'A dedicated priority verification key is required.');
 }
 const key=Buffer.from(options.proofSecret);

 function item(ctx,policyVersion,task,asOf){
  if(!['open','in_progress'].includes(task.status)||task.due_at==null||!Number.isFinite(new Date(task.due_at).getTime()))stale();
  const dueAt=new Date(task.due_at).toISOString();
  if(dueAt>=tomorrow(asOf))stale();
  const overdue=dueAt<asOf;
  const facts={taskId:task.task_id,taskVersion:task.version,title:task.title,dueAt,
   priority:overdue?'overdue':'today',basis:overdue?'past_due':'due_today'};
  const proof=createHmac('sha256',key).update('wimblo/intelligence/task-priority/v1\n')
   .update(canonicalJson({tenantId:ctx.tenantId,identityId:ctx.actor,role:ctx.role,policyVersion,asOf,
    subjectId:task.subject_id,status:task.status,...facts})).digest('hex');
  return {...facts,proof};
 }

 function policy({auth}){
  return access(auth,false,async ctx=>{
   const {version,enabled,changedAt}=await readPolicy(ctx);
   return {version,enabled,changedAt,provider:'disabled'};
  });
 }
 async function savePolicy({auth,body}){
  const input=decision.safeParse(body);
  if(!input.success)persistenceFail(C.INVALID,'Check the priority policy and its version.');
  return access(auth,true,ctx=>decidePolicy(ctx,input.data));
 }
 function list({auth,page=1}){
  return access(auth,false,async ctx=>{
   const sales=await ctx.canReadSales();
   const {asOf,version:policyVersion}=await observation(ctx);
   const tasks=await listDueTasks(ctx,sales,tomorrow(asOf),page);
   return {asOf,policyVersion,items:tasks.slice(0,25).map(task=>item(ctx,policyVersion,task,asOf)),page,hasMore:tasks.length>25};
  });
 }
 function verify({auth,taskId,taskVersion,policyVersion,asOf,proof}){
  return access(auth,false,async ctx=>{
   const sales=await ctx.canReadSales();
   const {asOf:verifiedAt,version}=await observation(ctx);
   const task=await getDueTask(ctx,sales,taskId);
   const age=Date.parse(verifiedAt)-Date.parse(asOf);
   if(version!==policyVersion||task.version!==taskVersion||!Number.isFinite(age)||age<0||age>=windowMs||
      new Date(asOf).toISOString()!==asOf||typeof proof!=='string'||!/^[a-f0-9]{64}$/.test(proof))stale();
   const prior=item(ctx,version,task,asOf);
   if(!timingSafeEqual(Buffer.from(prior.proof,'hex'),Buffer.from(proof,'hex')))stale();
   const refreshed=item(ctx,version,task,verifiedAt);
   if(prior.basis!==refreshed.basis)stale();
   return {verifiedAt,policyVersion,item:refreshed};
  });
 }
 return Object.freeze({policy,savePolicy,list,verify});
}
