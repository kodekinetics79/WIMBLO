import {z} from 'zod';
import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
import {readRecognition,listRecognition,writeRecognition} from './fundraisingRecognition.js';

const denied=()=>persistenceFail(PERSISTENCE_CODES.ISOLATION,'Recognition requires a current fundraising writer.');
const uuid=z.string().uuid().transform(id=>id.toLowerCase());
const natural=z.string().regex(/^(0|[1-9]\d{0,5})$/).transform(Number);
const list=z.object({partyId:uuid,limit:natural.pipe(z.number().min(1).max(25)).optional(),
 offset:natural.pipe(z.number().max(100000)).optional()}).strict();
const common={requestId:uuid,expectedGiftVersion:z.number().int().min(1).max(2147483647),expectedRevision:z.number().int().min(0).max(99)};
const mutation=z.discriminatedUnion('action',[
 z.object({...common,action:z.literal('grant'),partyId:uuid,kind:z.enum(['soft_credit','in_honor','in_memory'])}).strict(),
 z.object({...common,action:z.literal('withdraw'),recognitionId:uuid,
  reason:z.string().trim().min(1).max(500).regex(/^[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$/u)}).strict()
]);
function parse(schema,value){
 const parsed=schema.safeParse(value);
 if(!parsed.success)persistenceFail(PERSISTENCE_CODES.INVALID,'Check the recognition request and version numbers.');
 return parsed.data;
}

export function installRecognitionRoutes(app,{tenantPool,moduleService,auditService,clock=()=>new Date(),
 requireTenantSession,requireCsrf,requireRecentAuthentication}){
 const gift='/api/fundraising/gifts/:giftId/recognition';
 function actor(req){
  const auth=req.productionSession;
  if(!['owner','admin','staff'].includes(auth?.membership?.role))denied();
  return auth;
 }
 // Even reads disclose a private association. Recheck both write permissions
 // after serializing with membership, module lifecycle and concurrent requests.
 function run(auth,fn){
  const {tenantId,identityId}=auth;
  return tenantPool.withTransaction(tenantId,async db=>{
   for(const namespace of ['membership','module','recognition']){
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('wimblo:' || $2::text || ':' || $1::text,0))",[tenantId,namespace]);
   }
   await auditService.assertActor(db,tenantId,identityId,auth);
   const {rows:[current]}=await db.query(
    "SELECT public.wimblo_crm_customization_role($2::uuid) AS role FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key='fundraising' AND state='enabled' FOR SHARE",
    [tenantId,identityId]);
   if(current?.role!==auth.membership.role)denied();
   for(const code of ['core','fundraising']){
    if(!(await moduleService.authorize({tenantId,code,action:'write'},db))?.allowed)denied();
   }
   return fn(db);
  });
 }
 app.get(gift,requireTenantSession,requireRecentAuthentication,async(req,res)=>{
  const auth=actor(req),giftId=parse(uuid,req.params.giftId);
  parse(z.object({}).strict(),req.query);
  res.json(await run(auth,db=>readRecognition(db,{tenantId:auth.tenantId,giftId})));
 });
 app.get('/api/fundraising/recognition',requireTenantSession,requireRecentAuthentication,async(req,res)=>{
  const auth=actor(req),args=parse(list,req.query);
  res.json(await run(auth,db=>listRecognition(db,{tenantId:auth.tenantId,limit:10,offset:0,...args})));
 });
 app.post(gift,requireTenantSession,requireCsrf,requireRecentAuthentication,async(req,res)=>{
  const auth=actor(req),giftId=parse(uuid,req.params.giftId),input=parse(mutation,req.body);
  parse(z.object({}).strict(),req.query);
  const result=await run(auth,db=>writeRecognition(db,{tenantId:auth.tenantId,identityId:auth.identityId,giftId,input,stamp:new Date(clock()).toISOString()}));
  res.status(result.replayed?200:201).json(result);
 });
}
