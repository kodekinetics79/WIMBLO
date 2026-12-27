import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail,PersistenceError} from '../persistence/contract.js';
import {roleCheck} from './recentSignIn.js';

const id=z.string().uuid().transform(value=>value.toLowerCase());
const version=z.number().int().min(1).max(2147483646);
const assignment=z.object({requestId:id,identityId:id,expectedVersion:z.number().int().min(0).max(2147483646),
 assigned:z.boolean(),reason:z.string().trim().min(3).max(500).regex(/^[^\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+$/u)}).strict();
const scan=z.object({requestId:id,expectedVersion:version,assignmentVersion:version}).strict();
const roster=z.object({assignmentVersion:z.string().regex(/^[1-9]\d{0,9}$/).transform(Number).pipe(version)}).strict();
const empty=z.object({}).strict();
function parse(schema,input){
 const result=schema.safeParse(input);
 if(!result.success)persistenceFail(C.INVALID,'Invalid event access details.');
 return result.data;
}
const denied=()=>new PersistenceError(C.ISOLATION,'This workspace is unavailable.');
// Keep isolated helpers out of every ordinary module, including new routes.
// Sign-in, MFA, tenant switching and sign-out keep their own identity guards.
export function ordinaryTenantSession(session){
 return (req,res,next)=>session(req,res,error=>{
  if(error)return next(error);
  if(req.productionSession?.membership?.role==='helper')return next(denied());
  next();
 });
}

export function installEventHelperRoutes(app,{service,requireTenantSession,requireCsrf,requireRecentAuthentication}){
 const role=(...roles)=>roleCheck((req,res,next)=>roles.includes(req.productionSession?.membership?.role)?next():next(denied()));
 const admin=role('owner','admin'),helper=role('helper');
 const read=[requireTenantSession,requireRecentAuthentication],write=[requireTenantSession,requireCsrf,requireRecentAuthentication];
 const noQuery=(req,res,next)=>{parse(empty,req.query);next();};
 const manage='/api/events/:eventId/helpers',base='/api/event-checkin/events';
 const event=req=>({auth:req.productionSession,eventId:parse(id,req.params.eventId)});
 app.get(manage,...read,admin,noQuery,async(req,res)=>res.json(await service.helpers(event(req))));
 app.post(manage,...write,admin,noQuery,async(req,res)=>res.json(await service.assign({...event(req),body:parse(assignment,req.body)})));
 app.get(base,...read,helper,noQuery,async(req,res)=>res.json(await service.list({auth:req.productionSession})));
 app.get(base+'/:eventId',...read,helper,async(req,res)=>res.json(await service.roster({...event(req),...parse(roster,req.query)})));
 app.post(base+'/:eventId/registrations/:registrationId/check-in',...write,helper,noQuery,async(req,res)=>
  res.json(await service.checkIn({...event(req),registrationId:parse(id,req.params.registrationId),body:parse(scan,req.body)})));
}
