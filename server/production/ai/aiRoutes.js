import {z} from 'zod';
import {PERSISTENCE_CODES,persistenceFail} from '../../persistence/contract.js';
import {roleCheck} from '../recentSignIn.js';

const uuid=z.string().uuid();
const SCHEMAS={
 // The service checks the limit when turning on; turning off ignores it.
 settings:z.strictObject({enabled:z.boolean(),monthlyLimit:z.unknown().optional(),expectedVersion:z.number().int().min(0),noticeVersion:z.number().int().positive().optional()}),
 draft:z.strictObject({partyId:uuid,kind:z.enum(['thank_you','email']),purpose:z.string().max(500).optional()}),
 party:z.strictObject({partyId:uuid}),
 question:z.strictObject({question:z.string().max(500)})
};
const parse=(schema,body)=>{const result=schema.safeParse(body);if(!result.success)persistenceFail(PERSISTENCE_CODES.INVALID,'Check the request and try again.');return result.data;};
const context=req=>({tenantId:req.productionSession.tenantId,actorRole:req.productionSession.membership.role,actorIdentityId:req.productionSession.identityId,auditSession:req.productionSession});

export function installAiRoutes(app,{service,requireTenantSession,requireCsrf,requireRecentAuthentication,limit=(req,res,next)=>next(),log=()=>{}}){
 const owner=roleCheck((req,res,next)=>req.productionSession?.membership?.role==='owner'?next():persistenceFail(PERSISTENCE_CODES.ISOLATION,'Only the workspace owner can change AI help.'));
 // AI failures carry their own plain message; every other error goes to the shared handler.
 const handle=work=>async(req,res,next)=>{
  res.set('Cache-Control','private, no-store');
  try{res.json(await work(req));}
  catch(error){
   if(!error.ai)return next(error);
   // Never the provider's text or the request: only what is needed to look it up.
   if(error.provider)log({level:'warn',event:'ai.provider_failed',code:error.code,status:error.provider.status,providerRequestId:error.provider.requestId});
   res.status(error.status).json({error:error.message,code:error.code});
  }
 };
 app.get('/api/ai/status',requireTenantSession,handle(req=>service.status(context(req))));
 app.get('/api/ai/usage',requireTenantSession,handle(req=>service.usage(context(req))));
 app.put('/api/ai/settings',requireTenantSession,requireCsrf,requireRecentAuthentication,owner,handle(req=>service.saveSettings({...parse(SCHEMAS.settings,req.body),...context(req)})));
 const post=(path,schema,method)=>app.post(`/api/ai/${path}`,requireTenantSession,requireCsrf,limit,handle(req=>service[method]({...parse(schema,req.body),...context(req)})));
 post('draft',SCHEMAS.draft,'draft');
 post('summary',SCHEMAS.party,'summarise');
 post('next-steps',SCHEMAS.party,'nextSteps');
 post('find',SCHEMAS.question,'find');
 post('help',SCHEMAS.question,'help');
}
