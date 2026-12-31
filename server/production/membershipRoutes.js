import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {roleCheck} from './recentSignIn.js';
import {ATTENTION_VIEWS} from './membershipRepository.js';

const id=z.string().uuid().transform(value=>value.toLowerCase());
const version=z.number().int().min(1).max(2147483646);
const singleLine=z.string().refine(s=>s.isWellFormed())
 .regex(/^[^\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]*$/u).trim();
const reason=singleLine.max(500).refine(value=>[...value].length>=3);
const date=z.iso.date().refine(s=>!s.startsWith('0000-'));
const page=z.string().regex(/^[1-9]\d{0,6}$/).transform(Number).optional().default(1);
const paging=z.object({page}).strict();
const directory=paging.extend({q:singleLine.max(200).optional().default('')});
const plan=z.object({requestId:id,expectedVersion:version,name:singleLine.min(1).max(120),description:singleLine.max(500),active:z.boolean(),
 graceDays:z.number().int().min(0).max(90)}).strict();
const createPlan=plan.extend({expectedVersion:z.literal(0),active:z.literal(true)});
const attention=paging.extend({view:z.enum(ATTENTION_VIEWS)});
const followUp=z.object({expectedVersion:version}).strict();
export const cancel=z.object({requestId:id,expectedVersion:version,reason}).strict();
export const renew=cancel.extend({planVersion:version,partyVersion:version,endsOn:date});
export const enroll=renew.omit({expectedVersion:true}).extend({planId:id,partyId:id,startsOn:date}).refine(row=>row.startsOn<=row.endsOn);

function parse(schema,input){
 const result=schema.safeParse(input);
 if(!result.success)persistenceFail(C.INVALID,'Check the membership details and dates.');
 return result.data;
}

function roles(...allowed){
 return roleCheck((req,res,next)=>{
  if(!allowed.includes(req.productionSession?.membership?.role))persistenceFail(C.ISOLATION,'Program membership access is unavailable.');
  next();
 });
}
function noQuery(req,res,next){
 if(Object.keys(req.query).length)persistenceFail(C.INVALID,'Unexpected membership parameters.');
 next();
}

export function membershipGuards({requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule}){
 const staff=roles('owner','admin','staff');
 const read=[requireTenantSession,requireRecentAuthentication,staff,requireModule('membership','read')];
 const write=[requireTenantSession,requireCsrf,requireRecentAuthentication,staff,requireModule('membership','write'),noQuery];
 return {read,write,manage:[...write,roles('owner','admin')]};
}

export function installMembershipRoutes(app,{service,...guards}){
 const {read,write,manage}=membershipGuards(guards);
 const plans='/api/membership/plans',terms='/api/membership/enrollments',item=terms+'/:enrollmentId';
 const context=req=>({auth:req.productionSession,enrollmentId:parse(id,req.params.enrollmentId)});
 app.get(plans,...read,async(req,res)=>res.json(await service.plans({auth:req.productionSession,...parse(paging,req.query)})));
 app.post(plans,...manage,async(req,res)=>res.json(await service.savePlan({auth:req.productionSession,body:parse(createPlan,req.body)})));
 app.post(plans+'/:planId',...manage,async(req,res)=>res.json(await service.savePlan({
  auth:req.productionSession,planId:parse(id,req.params.planId),body:parse(plan,req.body)
 })));
 app.get('/api/membership/attention',...read,async(req,res)=>res.json(await service.attention({auth:req.productionSession,...parse(attention,req.query)})));
 app.post(item+'/follow-up',...write,async(req,res)=>res.json(await service.followUp({...context(req),body:parse(followUp,req.body)})));
 app.get(terms,...read,async(req,res)=>res.json(await service.list({auth:req.productionSession,...parse(directory,req.query)})));
 app.get(item,...read,async(req,res)=>res.json(await service.get({...context(req),...parse(paging,req.query)})));
 app.post(terms,...write,async(req,res)=>res.json(await service.mutate({auth:req.productionSession,action:'enroll',body:parse(enroll,req.body)})));
 for(const [action,schema] of [['renew',renew],['cancel',cancel]]){
  app.post(item+'/'+action,...write,async(req,res)=>res.json(await service.mutate({...context(req),action,body:parse(schema,req.body)})));
 }
}
