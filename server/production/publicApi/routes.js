// /api/v1 and the settings screen's routes for keys and webhooks.
// A key is the only way in to /api/v1: a browser cookie is refused, so another website cannot borrow a signed-in member.
import {createHmac,timingSafeEqual} from 'node:crypto';
import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail,recordChecksum} from '../../persistence/contract.js';
import {runWithAuditSession} from '../auditContext.js';
import {ENDPOINTS} from './resources.js';
import {openApiDocument} from './openapi.js';
import {SCOPES,WEBHOOK_EVENTS} from './scopes.js';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const answer=(res,status,code,error,extra={})=>res.status(status).json({error,code,...extra});

export function createCursors(secret){
 const sign=body=>createHmac('sha256',secret).update(body).digest('base64url');
 const scope=value=>recordChecksum(value).slice(0,32);
 return {
  encode(where,position){const body=Buffer.from(JSON.stringify({s:scope(where),p:position})).toString('base64url');return `${body}.${sign(body)}`;},
  decode(where,value){
   if(value===undefined)return null;
   const [body,signature,extra]=value.split('.'),expected=body?Buffer.from(sign(body)):null,given=Buffer.from(signature??'');
   if(extra!==undefined||!expected||given.length!==expected.length||!timingSafeEqual(given,expected))persistenceFail(C.INVALID,'The cursor is not valid.');
   const parsed=JSON.parse(Buffer.from(body,'base64url').toString('utf8'));
   if(parsed.s!==scope(where))persistenceFail(C.INVALID,'The cursor belongs to a different list.');
   return parsed.p;
  }
 };
}

// Changing something includes reading it back, so a write scope also reads.
export const allows=(scopes,needed)=>scopes.includes(needed)||(needed.endsWith('.read')&&scopes.includes(needed.replace(/\.read$/,'.write')));

export function installPublicApiRoutes(app,{keys,services,functionControls,cursorSecret,addressLimit,keyLimit,onLogFailure=()=>{}}){
 const cursors=createCursors(cursorSecret);
 let document;
 app.get('/api/v1/openapi.json',addressLimit,(req,res)=>res.json(document??=openApiDocument()));

 for(const endpoint of ENDPOINTS){
  const verb=endpoint.method.toLowerCase();
  app[verb](endpoint.path,addressLimit,async(req,res,next)=>{
   const match=/^Bearer ([A-Za-z0-9._-]{1,400})$/i.exec(req.get('Authorization')??'');
   const found=req.headers.cookie===undefined&&match&&!(req.headersDistinct?.authorization?.length>1)?await keys.authenticate(match[1]):null;
   if(!found)return answer(res,401,'INVALID_CREDENTIAL','A valid API key is required.');
   req.apiKey=found;
   const {auth,keyId,scopes}=found;
   // The route pattern, never the address that was asked for: record IDs stay out of the log.
   res.once('finish',()=>{keys.record({tenantId:auth.tenantId,keyId,method:endpoint.method,route:endpoint.path,status:res.statusCode}).catch(error=>onLogFailure(req,res,error));});
   keyLimit(req,res,async refused=>{
    if(refused)return next(refused);
    try{
     const modes=await functionControls.modes(auth.tenantId);
     for(const key of ['core.connections',endpoint.functionKey]){
      const mode=modes[key]??'on';
      if(mode==='on'||(mode==='read_only'&&endpoint.method==='GET'))continue;
      return mode==='read_only'?answer(res,403,'FUNCTION_READ_ONLY','This is read-only for your workspace, so nothing can be changed.')
       :answer(res,403,'FUNCTION_OFF','This has been turned off for your workspace.');
     }
     if(!allows(scopes,endpoint.scope))return answer(res,403,'INSUFFICIENT_SCOPE','This key does not have the permission this needs.',{scope:endpoint.scope});

     const entitled=await services.moduleService.authorize({tenantId:auth.tenantId,code:endpoint.module,action:endpoint.method==='GET'?'read':'write'});
     if(!entitled?.allowed)return answer(res,403,'MODULE_UNAVAILABLE','That part of the workspace is not available.');

     const params={};
     for(const [name,value] of Object.entries(req.params)){
      if(!UUID.test(value))return answer(res,404,'NOT_FOUND','Not found.');
      params[name]=value.toLowerCase();
     }
     const query=endpoint.query.safeParse(req.query);
     if(!query.success)return invalid(res,query.error,'query');
     let body=null,requestId=null;
     if(endpoint.body){
      if(!req.is('application/json'))return answer(res,400,'INVALID_INPUT','Send the body as application/json.');
      const parsed=endpoint.body.safeParse(req.body);
      if(!parsed.success)return invalid(res,parsed.error,'body');
      body=parsed.data;
     }
     if(endpoint.idempotent){
      const given=req.get('Idempotency-Key')??'';
      if(!UUID.test(given))return answer(res,400,'IDEMPOTENCY_KEY_REQUIRED','Send an Idempotency-Key header holding a new UUID.');
      requestId=given.toLowerCase();
     }
     const {cursor,limit,...filters}=query.data,where={path:endpoint.path,params,filters,tenantId:auth.tenantId};
     const take=limit??50,after=endpoint.list?cursors.decode(where,cursor):null;
     const result=await runWithAuditSession(auth,()=>endpoint.run({services,auth,params,query:query.data,body,requestId,take,after}));
     res.status(endpoint.status).json(endpoint.list
      ?{data:result.items,nextCursor:result.next===null||result.next===undefined?null:cursors.encode(where,result.next)}
      :{data:result});
    }catch(error){next(error);}
   });
  });
 }
}
// Names of the fields at fault only; what was sent is never echoed.
function invalid(res,error,where){
 const fields=[...new Set(error.issues.map(issue=>issue.code==='unrecognized_keys'?issue.keys.map(key=>[...issue.path,key].join('.')).join(', '):issue.path.join('.')||where))].slice(0,20);
 return answer(res,400,'INVALID_INPUT','The request is not valid.',{fields});
}

const id=z.string().uuid().transform(value=>value.toLowerCase());
const events=z.array(z.enum(WEBHOOK_EVENTS)).min(1).max(WEBHOOK_EVENTS.length);
const address=z.string().trim().min(1).max(1000);
const newKey=z.object({keyId:id,name:z.string().trim().min(1).max(80),scopes:z.array(z.enum(SCOPES)).min(1).max(SCOPES.length),expiresInDays:z.number().int().min(1).max(730).nullable().optional()}).strict();
const newHook=z.object({webhookId:id,url:address,events}).strict();
const hookChange=z.object({action:z.enum(['enable','disable','rotate','test','remove','update']),expectedVersion:z.number().int().min(1),url:address.optional(),events:events.optional()}).strict();
const nothing=z.object({}).strict();

export function installApiManagementRoutes(app,{keys,webhooks,requireTenantSession,requireCsrf,requireRecentAuthentication}){
 const read=[requireTenantSession,requireRecentAuthentication],write=[requireTenantSession,requireCsrf,requireRecentAuthentication];
 const parse=(schema,input)=>{const result=schema.safeParse(input);if(!result.success)persistenceFail(C.INVALID,'The request is not valid.');return result.data;};
 const route=(method,path,guards,run,status=200)=>app[method](path,...guards,async(req,res)=>{
  parse(nothing,req.query);
  res.setHeader('Cache-Control','no-store');
  res.status(status).json(await run(req,req.productionSession));
 });
 route('get','/api/crm/api-keys',read,(req,auth)=>keys.list({auth}));
 route('post','/api/crm/api-keys',write,(req,auth)=>keys.create({auth,body:parse(newKey,req.body)}),201);
 route('post','/api/crm/api-keys/:keyId/revoke',write,(req,auth)=>{parse(nothing,req.body??{});return keys.revoke({auth,keyId:parse(id,req.params.keyId)});});
 route('get','/api/crm/webhooks',read,(req,auth)=>webhooks.list({auth}));
 route('post','/api/crm/webhooks',write,(req,auth)=>webhooks.create({auth,body:parse(newHook,req.body)}),201);
 route('post','/api/crm/webhooks/:webhookId',write,(req,auth)=>webhooks.change({auth,webhookId:parse(id,req.params.webhookId),body:parse(hookChange,req.body)}));
 route('get','/api/crm/webhooks/:webhookId/deliveries',read,(req,auth)=>webhooks.deliveries({auth,webhookId:parse(id,req.params.webhookId)}));
 route('post','/api/crm/webhooks/:webhookId/deliveries/:deliveryId/retry',write,(req,auth)=>{parse(nothing,req.body??{});return webhooks.retry({auth,webhookId:parse(id,req.params.webhookId),deliveryId:parse(id,req.params.deliveryId)});});
}
