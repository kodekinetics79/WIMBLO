import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {roleCheck} from './recentSignIn.js';

const id=z.string().uuid().transform(s=>s.toLowerCase());
const version=z.number().int().min(1).max(2147483646);
const revision=z.string().regex(/^[1-9]\d{0,9}$/).transform(Number).pipe(version);
const empty=z.object({}).strict();
const decision=z.object({requestId:id,expectedVersion:version.or(z.literal(0)),enabled:z.boolean()}).strict();
const pages=empty.extend({page:z.string().regex(/^[1-9]\d{0,6}$/).transform(Number).optional().default(1)});
const evidence=empty.extend({
 taskVersion:revision,policyVersion:revision,proof:z.string().regex(/^[a-f0-9]{64}$/),
 asOf:z.iso.datetime({precision:3}).refine(s=>!s.startsWith('0000-')&&Number.isFinite(Date.parse(s))&&new Date(s).toISOString()===s)
});
function parse(schema,input){
 const result=schema.safeParse(input);
 if(!result.success)persistenceFail(C.INVALID,'Check the policy or refresh the task list.');
 return result.data;
}
const roles=allowed=>roleCheck((req,res,next)=>{
 if(!allowed.includes(req.productionSession?.membership?.role))persistenceFail(C.ISOLATION,'Intelligence is unavailable.');
 next();
});
export function installIntelligenceRoutes(app,{service,requireModule,requireTenantSession,requireCsrf,requireRecentAuthentication}){
 const read=[requireTenantSession,requireRecentAuthentication,roles(['owner','admin','staff']),requireModule('intelligence','read')];
 const write=[requireTenantSession,requireCsrf,requireRecentAuthentication,roles(['owner','admin']),requireModule('intelligence','write')];
 const policy='/api/intelligence/policy',list='/api/intelligence/priorities';
 app.get(policy,...read,async(req,res)=>{
  parse(empty,req.query);
  res.json(await service.policy({auth:req.productionSession}));
 });
 app.post(policy,...write,async(req,res)=>{
  parse(empty,req.query);
  res.json(await service.savePolicy({auth:req.productionSession,body:parse(decision,req.body)}));
 });
 app.get(list,...read,async(req,res)=>res.json(await service.list({auth:req.productionSession,...parse(pages,req.query)})));
 app.get(list+'/:taskId',...read,async(req,res)=>res.json(await service.verify({
  auth:req.productionSession,taskId:parse(id,req.params.taskId),...parse(evidence,req.query)
 })));
}
