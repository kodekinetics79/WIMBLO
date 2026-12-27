import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {roleCheck} from './recentSignIn.js';

const id=z.string().uuid().transform(value=>value.toLowerCase());
const version=z.number().int().min(1).max(2147483646);
const line=z.string().refine(s=>s.isWellFormed())
 .regex(/^[^\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]*$/u).trim();
const reason=line.max(500).refine(s=>[...s].length>=3);
const paging=z.object({page:z.string().regex(/^[1-9]\d{0,6}$/).transform(Number).optional().default(1)}).strict();
const directory=paging.extend({
 q:line.max(200).optional().default(''),queueId:id.optional(),
 attention:z.enum(['overdue','escalated']).optional(),
 status:z.enum(['open','waiting','closed','unresolved']).optional(),owner:z.enum(['mine','unassigned']).optional()
});
const queue=z.object({requestId:id,expectedVersion:version,name:line.min(1).max(120),description:line.max(500),active:z.boolean(),
 targetHours:z.number().int().min(1).max(8760).nullable().optional()}).strict();
const addQueue=queue.extend({expectedVersion:z.literal(0),active:z.literal(true)});
const destination={queueId:id,queueVersion:version};
const create=z.object({requestId:id,partyId:id,partyVersion:version,...destination,subject:line.min(1).max(160),reason}).strict();
const change=z.object({requestId:id,expectedVersion:version,reason}).strict();
const deadline=z.iso.datetime({precision:3}).refine(value=>!value.startsWith('0000-')&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value);
const actions={
 deadline:change.extend({dueAt:deadline.nullable()}),escalate:change,'resolve-escalation':change,
 assign:change.extend({ownerIdentityId:id.nullable()}),move:change.extend(destination),
 wait:change,resume:change,close:change,reopen:change
};

function parse(schema,input){
 const result=schema.safeParse(input);
 if(!result.success)persistenceFail(C.INVALID,'Check the queue or case details.');
 return result.data;
}
function roles(...allowed){
 return roleCheck((req,res,next)=>{
  if(!allowed.includes(req.productionSession?.membership?.role))persistenceFail(C.ISOLATION,'Service requires current staff access.');
  next();
 });
}
function noQuery(req,res,next){
 if(Object.keys(req.query).length)persistenceFail(C.INVALID,'Unexpected case parameters.');
 next();
}
export function serviceGuards({requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule}){
 const staff=roles('owner','admin','staff');
 const read=[requireTenantSession,requireRecentAuthentication,staff,requireModule('service','read')];
 const write=[requireTenantSession,requireCsrf,requireRecentAuthentication,staff,requireModule('service','write'),noQuery];
 return {read,write,manage:[...write,roles('owner','admin')]};
}

export function installServiceRoutes(app,{service,...guards}){
 const {read,write,manage}=serviceGuards(guards);
 const queues='/api/service/queues',cases='/api/service/cases',item=cases+'/:caseId';
 const context=req=>({auth:req.productionSession,caseId:parse(id,req.params.caseId)});
 app.get('/api/service/overview',...read,noQuery,async(req,res)=>res.json(await service.overview({auth:req.productionSession})));
 app.get(queues,...read,async(req,res)=>res.json(await service.queues({auth:req.productionSession,...parse(paging,req.query)})));
 app.post(queues,...manage,async(req,res)=>res.json(await service.saveQueue({auth:req.productionSession,body:parse(addQueue,req.body)})));
 app.post(queues+'/:queueId',...manage,async(req,res)=>res.json(await service.saveQueue({
  auth:req.productionSession,queueId:parse(id,req.params.queueId),body:parse(queue,req.body)
 })));
 app.get(cases,...read,async(req,res)=>res.json(await service.list({auth:req.productionSession,...parse(directory,req.query)})));
 app.get(item,...read,async(req,res)=>res.json(await service.get({...context(req),...parse(paging,req.query)})));
 app.post(cases,...write,async(req,res)=>res.json(await service.mutate({auth:req.productionSession,action:'create',body:parse(create,req.body)})));
 for(const [action,schema] of Object.entries(actions)){
  app.post(item+'/'+action,...write,async(req,res)=>res.json(await service.mutate({...context(req),action,body:parse(schema,req.body)})));
 }
}
