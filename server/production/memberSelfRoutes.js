import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {roleCheck} from './recentSignIn.js';

const id=z.string().uuid().transform(value=>value.toLowerCase());
const version=z.number().int().min(1).max(2147483646);
const initial=version.or(z.literal(0));
const command=z.object({requestId:id,expectedTermVersion:version}).strict();
const reason=z.string().refine(value=>value.isWellFormed())
 .regex(/^[^\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]*$/u).trim().max(500).refine(value=>[...value].length>=3);
const grant=command.extend({identityId:id,assigned:z.boolean(),expectedVersion:initial,reason});
const renewal=command.extend({assignmentVersion:version,expectedRequestVersion:initial,requested:z.boolean()});

function parse(schema,value){
 const result=schema.safeParse(value);
 if(!result.success)persistenceFail(C.INVALID,'Check the member access or renewal details.');
 return result.data;
}

export function installMemberSelfRoutes(app,{service,requireTenantSession,requireCsrf,requireRecentAuthentication}){
 const read=[requireTenantSession,requireRecentAuthentication];
 const write=[requireTenantSession,requireCsrf,requireRecentAuthentication];
 function allow(...roles){
  return roleCheck((req,res,next)=>{
   if(!roles.includes(req.productionSession?.membership?.role))persistenceFail(C.ISOLATION,'Member access is unavailable.');
   if(Object.keys(req.query).length)persistenceFail(C.INVALID,'Unexpected member parameters.');
   next();
  });
 }
 const admin=allow('owner','admin'),staff=allow('owner','admin','staff'),privateMember=allow('helper');
 const item='/api/membership/enrollments/:enrollmentId',access=item+'/access';
 const base='/api/member-self/enrollments';
 const context=req=>({auth:req.productionSession,enrollmentId:parse(id,req.params.enrollmentId)});
 app.get(access,...read,admin,async(req,res)=>res.json(await service.helpers(context(req))));
 app.post(access,...write,admin,async(req,res)=>res.json(await service.assign({...context(req),body:parse(grant,req.body)})));
 app.get(item+'/renewal-request',...read,staff,async(req,res)=>res.json(await service.pending(context(req))));
 app.get(base,...read,privateMember,async(req,res)=>res.json(await service.list({auth:req.productionSession})));
 app.post(base+'/:enrollmentId/renewal-request',...write,privateMember,async(req,res)=>res.json(await service.request({
  ...context(req),body:parse(renewal,req.body)
 })));
}
