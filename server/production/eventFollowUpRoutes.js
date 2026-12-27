import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {roleCheck} from './recentSignIn.js';

const id=z.string().uuid().transform(value=>value.toLowerCase());
const empty=z.object({}).strict();
const assignment=z.object({
 requestId:id,ownerIdentityId:id,expectedVersion:z.number().int().positive().max(2147483647),
 title:z.string().trim().min(1).max(200).regex(/^[^\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+$/u),
 dueAt:z.iso.datetime().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/)
  .refine(value=>!value.startsWith('0000-')).transform(value=>new Date(value).toISOString())
}).strict();

function parse(schema,input){
 const result=schema.safeParse(input);
 if(!result.success)persistenceFail(C.INVALID,'Check the follow-up details and UTC deadline.');
 return result.data;
}

export function installEventFollowUpRoutes(app,{service,requireTenantSession,requireCsrf,requireRecentAuthentication}){
 const access=roleCheck((req,res,next)=>{
  if(!['owner','admin','staff'].includes(req.productionSession?.membership?.role))
   persistenceFail(C.ISOLATION,'Event follow-ups are unavailable.');
  parse(empty,req.query);
  next();
 });
 const context=req=>({auth:req.productionSession,eventId:parse(id,req.params.eventId)});
 app.get('/api/events/:eventId/follow-ups',requireTenantSession,access,async(req,res)=>{
  res.json(await service.list(context(req)));
 });
 app.post('/api/events/:eventId/registrations/:registrationId/follow-up',
  requireTenantSession,requireCsrf,requireRecentAuthentication,access,async(req,res)=>{
   res.json(await service.assign({...context(req),registrationId:parse(id,req.params.registrationId),body:parse(assignment,req.body)}));
  });
}
