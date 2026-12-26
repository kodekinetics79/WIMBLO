import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {roleCheck} from './recentSignIn.js';

const id=z.string().uuid().transform(value=>value.toLowerCase());
const version=z.number().int().min(1).max(2147483646);
const reason=z.string().trim().min(3).max(500).regex(/^[^\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+$/u);
const grant=z.object({requestId:id,identityId:id,partyId:id,expectedVersion:version.or(z.literal(0)),assigned:z.boolean(),reason}).strict();
const scope=z.object({assignmentVersion:z.string().regex(/^[1-9]\d{0,9}$/).transform(Number).pipe(version)}).strict();
const signup=z.object({requestId:id,assignmentVersion:version}).strict();
const cancel=signup.extend({expectedVersion:version,reason});

function parse(schema,value){
 const result=schema.safeParse(value);
 if(!result.success)persistenceFail(C.INVALID,'Check the volunteer access or shift details.');
 return result.data;
}

// A personal reservation carries no CRM party ID. The server resolves it
// from the signed-in member and the current assignment to this opportunity.
export function installVolunteerSelfRoutes(app,{service,requireTenantSession,requireCsrf,requireRecentAuthentication}){
 const read=[requireTenantSession,requireRecentAuthentication];
 const write=[requireTenantSession,requireCsrf,requireRecentAuthentication];
 const allow=(...roles)=>roleCheck((req,res,next)=>{
  if(!roles.includes(req.productionSession?.membership?.role))persistenceFail(C.ISOLATION,'Volunteer access is unavailable.');
  next();
 });
 const noQuery=(req,res,next)=>{
  if(Object.keys(req.query).length)persistenceFail(C.INVALID,'Unexpected volunteer access query.');
  next();
 };
 const admin=allow('owner','admin'),personal=allow('helper');
 const manage='/api/volunteer/opportunities/:opportunityId/access';
 const base='/api/volunteer-self/opportunities',item=base+'/:opportunityId',shift=item+'/shifts/:shiftId';
 const context=req=>({auth:req.productionSession,opportunityId:parse(id,req.params.opportunityId)});
 app.get(manage,...read,admin,noQuery,async(req,res)=>res.json(await service.helpers(context(req))));
 app.post(manage,...write,admin,noQuery,async(req,res)=>res.json(await service.assign({...context(req),body:parse(grant,req.body)})));
 app.get(base,...read,personal,noQuery,async(req,res)=>res.json(await service.list({auth:req.productionSession})));
 app.get(item,...read,personal,async(req,res)=>res.json(await service.get({...context(req),...parse(scope,req.query)})));
 app.post(shift+'/signup',...write,personal,noQuery,async(req,res)=>res.json(await service.mutate({
  ...context(req),action:'signup',shiftId:parse(id,req.params.shiftId),body:parse(signup,req.body)
 })));
 app.post(shift+'/signups/:signupId/cancel',...write,personal,noQuery,async(req,res)=>res.json(await service.mutate({
  ...context(req),action:'cancel',shiftId:parse(id,req.params.shiftId),signupId:parse(id,req.params.signupId),body:parse(cancel,req.body)
 })));
}
