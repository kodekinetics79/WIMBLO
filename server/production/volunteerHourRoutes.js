import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {readPage} from './volunteerPages.js';
import {roleCheck} from './recentSignIn.js';

const id=z.string().uuid().transform(value=>value.toLowerCase());
const version=z.number().int().min(1).max(2147483646);
const minute=z.iso.datetime().refine(value=>!value.startsWith('0000')&&/T\d\d:\d\d(?::00(?:\.0{1,3})?)?Z$/.test(value))
 .transform(value=>new Date(value).toISOString());
const decision=z.object({requestId:id,shiftId:id,signupVersion:version,expectedVersion:version}).strict();
const correction=decision.extend({reason:z.string().trim().min(3).max(500).regex(/^[^\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+$/u)});
const commands={
 submit:decision.extend({expectedVersion:version.or(z.literal(0)),startsAt:minute,endsAt:minute})
  .refine(record=>record.startsAt<record.endsAt),
 approve:decision,reject:correction,reverse:correction
};

function parse(schema,value){
 const result=schema.safeParse(value);
 if(!result.success)persistenceFail(C.INVALID,'Check the service record and enter whole minutes in UTC.');
 return result.data;
}

export function installVolunteerHourRoutes(app,{service,requireTenantSession,requireCsrf,requireRecentAuthentication}){
 const base='/api/volunteer/opportunities/:opportunityId/hours';
 const allow=(...roles)=>roleCheck((req,res,next)=>{
  if(!roles.includes(req.productionSession?.membership?.role))persistenceFail(C.ISOLATION,'Volunteer hours are unavailable.');
  // Only the paged read takes parameters; anything else is refused here too.
  if(req.method==='GET')readPage(req.query,['signupId']);
  else if(Object.keys(req.query).length)persistenceFail(C.INVALID,'Unexpected query for volunteer hours.');
  next();
 });
 const recorder=allow('owner','admin','staff'),reviewer=allow('owner','admin');
 const context=req=>({auth:req.productionSession,opportunityId:parse(id,req.params.opportunityId)});
 app.get(base,requireTenantSession,recorder,async(req,res)=>res.json(await service.list({...context(req),query:{...req.query}})));
 for(const [action,schema] of Object.entries(commands)){
  app.post(base+'/:signupId/'+action,requireTenantSession,requireCsrf,requireRecentAuthentication,
   action==='submit'?recorder:reviewer,async(req,res)=>{
    res.json(await service.mutate({...context(req),signupId:parse(id,req.params.signupId),action,body:parse(schema,req.body)}));
   });
 }
}
