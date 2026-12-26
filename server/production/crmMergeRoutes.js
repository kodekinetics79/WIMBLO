import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {roleCheck} from './recentSignIn.js';

const uuid=z.string().uuid(),empty=z.object({}).strict();
const pair=z.object({sourcePartyId:uuid,targetPartyId:uuid,sourceVersion:z.number().int().positive(),targetVersion:z.number().int().positive()}).strict();
const commit=z.object({reviewedToken:z.string().min(1).max(6000),reason:z.string().trim().refine(value=>value.length<=1000&&[...value].length>=10)}).strict();
const page=z.object({limit:z.coerce.number().int().min(1).max(50).default(25),offset:z.coerce.number().int().min(0).max(1000).default(0)}).strict();
const parse=(schema,value)=>{const result=schema.safeParse(value);if(!result.success)persistenceFail(C.INVALID,'Merge request is invalid.');return result.data;};

export function installCrmMergeRoutes(app,{mergeService,requireTenantSession,requireCsrf,requireRecentAuthentication}={}){
 if(!mergeService||['preview','commit','duplicates','lineage','earlier'].some(name=>typeof mergeService[name]!=='function'))throw new TypeError('Merge service is required.');
 for(const guard of [requireTenantSession,requireCsrf,requireRecentAuthentication])if(typeof guard!=='function')throw new TypeError('Merge routes require session, CSRF and recent-authentication guards.');
 const context=req=>({tenantId:req.productionSession.tenantId,actorIdentityId:req.productionSession.identityId,actorRole:req.productionSession.membership.role,auditSession:req.productionSession});
 const role=write=>roleCheck((req,res,next)=>{if(!(write?['owner','admin']:['owner','admin','staff','viewer']).includes(req.productionSession?.membership?.role))return persistenceFail(C.ISOLATION,'This role cannot perform this merge operation.');next();});
 const read=[requireTenantSession,role(false)],write=[requireTenantSession,requireCsrf,requireRecentAuthentication,role(true)];
 app.get('/api/crm/parties/:partyId/duplicates',...read,async(req,res)=>{
  const {partyId}=parse(z.object({partyId:uuid}).strict(),req.params);
  res.json(await mergeService.duplicates({...parse(page,req.query),partyId,...context(req)}));
 });
 app.get('/api/crm/parties/:partyId/merge',...read,async(req,res)=>{
  parse(empty,req.query);const {partyId}=parse(z.object({partyId:uuid}).strict(),req.params);
  res.json(await mergeService.lineage({partyId,...context(req)}));
 });
 app.get('/api/crm/parties/:partyId/earlier',...read,async(req,res)=>{
  parse(empty,req.query);const {partyId}=parse(z.object({partyId:uuid}).strict(),req.params);
  res.json(await mergeService.earlier({partyId,...context(req)}));
 });
 app.post('/api/crm/merges/preview',...write,async(req,res)=>{
  parse(empty,req.query);res.json(await mergeService.preview({...parse(pair,req.body),...context(req)}));
 });
 app.post('/api/crm/merges',...write,async(req,res)=>{
  parse(empty,req.query);
  if(req.rawHeaders.filter((value,index)=>index%2===0&&value.toLowerCase()==='idempotency-key').length!==1)persistenceFail(C.INVALID,'Exactly one idempotency key is required.');
  const idempotencyKey=parse(z.string().trim().min(1).max(200),req.get('Idempotency-Key'));
  res.json(await mergeService.commit({...parse(commit,req.body),idempotencyKey,...context(req)}));
 });
}
