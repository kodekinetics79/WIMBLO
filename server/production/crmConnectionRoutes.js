import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';

const empty=z.object({}).strict();
const change=z.object({action:z.string(),expectedVersion:z.number().int().nonnegative()}).strict();
const page=z.object({
 limit:z.string().regex(/^[1-9]\d{0,2}$/).transform(Number).pipe(z.number().max(100)).optional(),
 cursor:z.string().min(1).max(128).optional()
}).strict();
function parse(schema,input){
 const result=schema.safeParse(input);
 if(!result.success)persistenceFail(C.INVALID,'Invalid connection request.');
 return result.data;
}

export function installCrmConnectionRoutes(app,{connectionService,requireTenantSession,requireCsrf,requireRecentAuthentication,machineRateLimit}){
 const owner='/api/crm/connection';
 function context(req){
  parse(empty,req.query);
  const auditSession=req.productionSession;
  return {tenantId:auditSession.tenantId,actorIdentityId:auditSession.identityId,auditSession};
 }
 app.get(owner,requireTenantSession,requireRecentAuthentication,async(req,res)=>{
  res.json(await connectionService.getConnection(context(req)));
 });
 app.post(owner,requireTenantSession,requireCsrf,requireRecentAuthentication,async(req,res)=>{
  if(!req.is('application/json'))persistenceFail(C.INVALID,'Expected a JSON connection request.');
  res.setHeader('Cache-Control','no-store');
  res.json(await connectionService.changeConnection({...context(req),...parse(change,req.body)}));
 });
 app.get('/api/v1/relationships',machineRateLimit,async(req,res)=>{
  res.setHeader('Cache-Control','no-store');
  const match=/^Bearer ([A-Za-z0-9._-]{1,200})$/i.exec(req.get('Authorization')??'');
  if(req.headers.cookie!==undefined||!match||req.headersDistinct?.authorization?.length>1){
   return res.status(401).json({code:'INVALID_CREDENTIAL',error:'A valid connection credential is required.'});
  }
  res.json(await connectionService.listRelationships({credential:match[1],...parse(page,req.query)}));
 });
}
