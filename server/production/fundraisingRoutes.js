import express from 'express';
import {z} from 'zod';
import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
import {roleCheck} from './recentSignIn.js';
import {
  ACKNOWLEDGEMENT_CHANNELS,CAMPAIGN_STATUSES,CAMPAIGN_TYPES,DESIGNATION_STATUSES,GIFT_KINDS,GIFT_STATUSES,GIFT_TYPES,MAX_ALLOCATIONS,MAX_MONEY_CENTS,PAYMENT_METHODS,PLEDGE_FREQUENCIES,PLEDGE_STATUSES
} from './fundraisingRules.js';

const READ_ROLES=['owner','admin','staff','viewer'];
const WRITE_ROLES=['owner','admin','staff'];
const ADMIN_ROLES=['owner','admin'];

const uuid=z.string().uuid();
const realDate=value=>{const [year,month,day]=value.split('-').map(Number),check=new Date(Date.UTC(year,month-1,day));return check.getUTCFullYear()===year&&check.getUTCMonth()===month-1&&check.getUTCDate()===day;};
const date=z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(realDate);
const version=z.number().int().min(1);
const cents=z.number().int().min(1).max(MAX_MONEY_CENTS);
const note=max=>z.string().trim().min(1).max(max).nullable().optional();
const reason=z.string().trim().min(1).max(2000);
const allocation=z.object({designationId:uuid,amountCents:cents}).strict();
const allocations=z.array(allocation).min(1).max(MAX_ALLOCATIONS);

const settingsSchema=z.object({
  baseCurrency:z.string().trim().length(3),fiscalYearStartMonth:z.number().int().min(1).max(12),acknowledgementTaskEnabled:z.boolean(),expectedVersion:z.number().int().min(0).optional()
}).strict();
const campaignSchema=z.object({
  campaignId:uuid.optional(),name:z.string().trim().min(1).max(250),campaignType:z.enum(CAMPAIGN_TYPES),goalCents:z.number().int().min(0).max(MAX_MONEY_CENTS).optional(),
  currency:z.string().trim().length(3).optional(),startDate:date.nullable().optional(),endDate:date.nullable().optional(),status:z.enum(CAMPAIGN_STATUSES).optional(),description:note(8000)
}).strict();
const campaignUpdateSchema=z.object({
  expectedVersion:version,name:z.string().trim().min(1).max(250).optional(),campaignType:z.enum(CAMPAIGN_TYPES).optional(),goalCents:z.number().int().min(0).max(MAX_MONEY_CENTS).optional(),
  startDate:date.nullable().optional(),endDate:date.nullable().optional(),status:z.enum(CAMPAIGN_STATUSES).optional(),description:note(8000)
}).strict();
const designationSchema=z.object({
  designationId:uuid.optional(),name:z.string().trim().min(1).max(250),department:note(200),parentDesignationId:uuid.nullable().optional(),accountCode:note(100),
  description:note(8000),status:z.enum(DESIGNATION_STATUSES).optional()
}).strict();
const designationUpdateSchema=z.object({
  expectedVersion:version,name:z.string().trim().min(1).max(250).optional(),department:note(200),parentDesignationId:uuid.nullable().optional(),accountCode:note(100),
  description:note(8000),status:z.enum(DESIGNATION_STATUSES).optional()
}).strict();
const giftSchema=z.object({
  partyId:uuid,giftDate:date,amountCents:cents,currency:z.string().trim().length(3),giftType:z.enum(GIFT_TYPES),paymentMethod:z.enum(PAYMENT_METHODS),giftKind:z.enum(GIFT_KINDS).optional(),
  campaignId:uuid.nullable().optional(),pledgeId:uuid.nullable().optional(),externalRef:note(200),notes:note(8000),allocations
}).strict();
const correctionSchema=z.object({
  expectedVersion:version,reason,partyId:uuid.optional(),giftDate:date.optional(),amountCents:cents.optional(),giftType:z.enum(GIFT_TYPES).optional(),
  paymentMethod:z.enum(PAYMENT_METHODS).optional(),giftKind:z.enum(GIFT_KINDS).optional(),campaignId:uuid.nullable().optional(),pledgeId:uuid.nullable().optional(),
  externalRef:note(200),notes:note(8000),allocations:allocations.optional()
}).strict();
const voidSchema=z.object({expectedVersion:version,reason}).strict();
const refundSchema=z.object({expectedVersion:version,reason,refundDate:date,requestId:uuid.optional(),amountCents:cents.optional(),allocations:allocations.optional()}).strict();
const acknowledgementSchema=z.object({expectedVersion:version,acknowledgedOn:date,channel:z.enum(ACKNOWLEDGEMENT_CHANNELS),notes:note(2000)}).strict();
const fiscalAssignmentSchema=z.object({expectedVersion:version,fiscalStartYear:z.number().int().min(1900).max(9998),reason:reason}).strict();
export const pledgeSchema=z.object({
  pledgeId:uuid.optional(),partyId:uuid,name:z.string().trim().min(1).max(250),amountCents:cents,currency:z.string().trim().length(3).optional(),startDate:date,
  installments:z.number().int().min(1).max(120),frequency:z.enum(PLEDGE_FREQUENCIES),designationId:uuid.nullable().optional(),campaignId:uuid.nullable().optional(),
  status:z.enum(PLEDGE_STATUSES).optional(),notes:note(4000)
}).strict();
const historicalPledgeSchema=z.object({
  partyId:uuid,name:z.string().trim().min(1).max(250),amountCents:cents,currency:z.string().trim().length(3).optional(),startDate:date,
  installments:z.number().int().min(1).max(120),frequency:z.enum(PLEDGE_FREQUENCIES),designationId:uuid.nullable().optional(),campaignId:uuid.nullable().optional(),
  status:z.literal('active').optional(),notes:note(4000),externalRef:z.string().trim().min(1).max(200),importSourceSha256:z.string().regex(/^[a-fA-F0-9]{64}$/)
}).strict();
export const pledgeUpdateSchema=z.object({
  expectedVersion:version,name:z.string().trim().min(1).max(250).optional(),amountCents:cents.optional(),startDate:date.optional(),installments:z.number().int().min(1).max(120).optional(),
  frequency:z.enum(PLEDGE_FREQUENCIES).optional(),designationId:uuid.nullable().optional(),campaignId:uuid.nullable().optional(),status:z.enum(PLEDGE_STATUSES).optional(),notes:note(4000),reason:reason.optional()
}).strict();

const number=z.string().regex(/^\d{1,9}$/).transform(Number);
const pageQuery={limit:number.pipe(z.number().int().min(1).max(100)).optional(),offset:number.optional()};
const giftsQuery=z.object({
  partyId:uuid.optional(),campaignId:uuid.optional(),status:z.enum(GIFT_STATUSES).optional(),from:date.optional(),to:date.optional(),limit:pageQuery.limit,cursor:z.string().min(1).max(1000).optional()
}).strict();
const campaignsQuery=z.object({status:z.enum(CAMPAIGN_STATUSES).optional(),...pageQuery}).strict();
const designationsQuery=z.object({status:z.enum(DESIGNATION_STATUSES).optional(),...pageQuery}).strict();
const pledgesQuery=z.object({partyId:uuid.optional(),status:z.enum(PLEDGE_STATUSES).optional(),asOf:date.optional(),...pageQuery}).strict();
const asOfQuery=z.object({asOf:date.optional()}).strict();
const summaryQuery=z.object({
  groupBy:z.enum(['campaign','designation','fiscal_year','month']),from:date.optional(),to:date.optional(),includeFees:z.enum(['true','false']).transform(value=>value==='true').optional()
}).strict();

const retentionQuery=z.object({
  basis:z.enum(['calendar','fiscal']).optional(),year:z.string().regex(/^\d{4}$/).transform(Number).optional(),limit:pageQuery.limit,offset:pageQuery.offset
}).strict();

// 'none' asks for every gift; leaving it out keeps the start date of the last export.
const accountingQuery=z.object({fromDate:z.union([z.literal('none'),date]).optional()}).strict();
const accountingSchema=z.object({cashAccountCode:z.string().trim().min(1).max(100),fromDate:date.nullable().optional()}).strict();

const parse=(schema,value,label='Request body')=>{
  const result=schema.safeParse(value);
  if(!result.success)persistenceFail(PERSISTENCE_CODES.INVALID,`${label} is invalid.`);
  return result.data;
};
const definedOnly=object=>Object.fromEntries(Object.entries(object).filter(([,value])=>value!==undefined));
const idempotencyKeyOf=req=>{
  const key=(req.get('Idempotency-Key')??'').trim();
  if(!key||key.length>200||/[\u0000-\u001f\u007f]/.test(key))persistenceFail(PERSISTENCE_CODES.INVALID,'An Idempotency-Key header of 1 to 200 printable characters is required.');
  // Online giving records its gifts under this prefix, so a caller may not.
  if(key.startsWith('online:'))persistenceFail(PERSISTENCE_CODES.INVALID,'This Idempotency-Key is reserved.');
  return key;
};
const context=req=>({tenantId:req.productionSession.tenantId,actorRole:req.productionSession.membership.role,actorIdentityId:req.productionSession.identityId});

const requireFunctions=(deps,names,label)=>{for(const name of names)if(typeof deps[name]!=='function')throw new TypeError(`${label} require ${name}.`);};

// The chains every fundraising route (and the receipts installer) uses. Read: session, module read, any member role.
// Write: session, CSRF, recent authentication, module write, then the role list. Order matters: a disabled pack never reveals role detail.
export function fundraisingGuards(deps={}){
  requireFunctions(deps,['requireTenantSession','requireCsrf','requireRecentAuthentication','requireModule'],'Fundraising guards');
  const {requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule}=deps;
  const roleGate=(roles,label)=>roleCheck((req,res,next)=>{
    if(!roles.includes(req.productionSession?.membership?.role))return persistenceFail(PERSISTENCE_CODES.ISOLATION,`An authorized fundraising ${label} role is required.`);
    next();
  });
  const read=[requireTenantSession,requireModule('fundraising','read'),roleGate(READ_ROLES,'read')];
  const write=(roles=WRITE_ROLES)=>{
    if(!Array.isArray(roles)||!roles.length||roles.some(role=>!READ_ROLES.includes(role)))throw new TypeError('Fundraising write guards require a list of known roles.');
    return [requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule('fundraising','write'),roleGate(roles,'write')];
  };
  // Same chain as a write, but it asks for the export capability, which a suspended pack keeps.
  const exporting=roles=>{
    if(!Array.isArray(roles)||!roles.length||roles.some(role=>!READ_ROLES.includes(role)))throw new TypeError('Fundraising export guards require a list of known roles.');
    return [requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule('fundraising','export'),roleGate(roles,'export')];
  };
  return Object.freeze({read,write,export:exporting,context});
}

export function installFundraisingRoutes(app,{fundraisingService,requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule,receiptInstaller=null}={}){
  if(!app||typeof app.use!=='function')throw new TypeError('Fundraising routes require an Express app.');
  if(!fundraisingService||typeof fundraisingService!=='object')throw new TypeError('Fundraising routes require fundraisingService.');
  requireFunctions({requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule},['requireTenantSession','requireCsrf','requireRecentAuthentication','requireModule'],'Fundraising routes');
  const guards=fundraisingGuards({requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule});
  const {read}=guards,write=guards.write(WRITE_ROLES),admin=guards.write(ADMIN_ROLES),service=fundraisingService,router=express.Router();

  router.get('/settings',...read,async(req,res)=>res.json({settings:await service.getSettings(context(req))}));
  router.put('/settings',...admin,async(req,res)=>res.json({settings:await service.updateSettings({...parse(settingsSchema,req.body),...context(req)})}));

  router.get('/campaigns',...read,async(req,res)=>res.json({campaigns:await service.listCampaigns({...definedOnly(parse(campaignsQuery,req.query,'Query')),...context(req)})}));
  router.post('/campaigns',...write,async(req,res)=>res.status(201).json({campaign:await service.createCampaign({...parse(campaignSchema,req.body),...context(req)})}));
  router.patch('/campaigns/:id',...write,async(req,res)=>res.json({campaign:await service.updateCampaign({...parse(campaignUpdateSchema,req.body),campaignId:parse(uuid,req.params.id,'Campaign ID'),...context(req)})}));

  router.get('/designations',...read,async(req,res)=>res.json({designations:await service.listDesignations({...definedOnly(parse(designationsQuery,req.query,'Query')),...context(req)})}));
  router.post('/designations',...write,async(req,res)=>res.status(201).json({designation:await service.createDesignation({...parse(designationSchema,req.body),...context(req)})}));
  router.patch('/designations/:id',...write,async(req,res)=>res.json({designation:await service.updateDesignation({...parse(designationUpdateSchema,req.body),designationId:parse(uuid,req.params.id,'Designation ID'),...context(req)})}));

  router.get('/gifts',...read,async(req,res)=>res.json(await service.listGifts({...definedOnly(parse(giftsQuery,req.query,'Query')),...context(req)})));
  router.get('/gifts/:id',...read,async(req,res)=>res.json(await service.getGift({giftId:parse(uuid,req.params.id,'Gift ID'),...context(req)})));
  router.post('/gifts',...write,async(req,res)=>{
    const idempotencyKey=idempotencyKeyOf(req),result=await service.createGift({...parse(giftSchema,req.body),idempotencyKey,...context(req)});
    res.status(result.created?201:200).json({gift:result.gift});
  });
  const giftAction=(path,schema,method)=>router.post(`/gifts/:id/${path}`,...(path==='refund'?admin:write),async(req,res)=>
    res.json(await service[method]({...parse(schema,req.body),giftId:parse(uuid,req.params.id,'Gift ID'),...context(req)})));
  giftAction('corrections',correctionSchema,'correctGift');giftAction('void',voidSchema,'voidGift');giftAction('refund',refundSchema,'refundGift');giftAction('acknowledgement',acknowledgementSchema,'acknowledgeGift');
  router.post('/gifts/:id/fiscal-assignment',...admin,async(req,res)=>res.json(await service.assignGiftFiscalYear({...parse(fiscalAssignmentSchema,req.body),giftId:parse(uuid,req.params.id,'Gift ID'),...context(req)})));

  router.get('/pledges',...read,async(req,res)=>res.json({pledges:await service.listPledges({...definedOnly(parse(pledgesQuery,req.query,'Query')),...context(req)})}));
  router.post('/pledge-imports',...admin,async(req,res)=>{
   const result=await service.createHistoricalPledge({...parse(historicalPledgeSchema,req.body),...context(req)});
   res.status(result.replayed?200:201).json({pledge:result});
  });
  router.post('/pledges',...write,async(req,res)=>res.status(201).json({pledge:await service.createPledge({...parse(pledgeSchema,req.body),...context(req)})}));
  router.get('/pledges/:id',...read,async(req,res)=>res.json({pledge:await service.getPledge({...definedOnly(parse(asOfQuery,req.query,'Query')),pledgeId:parse(uuid,req.params.id,'Pledge ID'),...context(req)})}));
  router.patch('/pledges/:id',...write,async(req,res)=>res.json({pledge:await service.updatePledge({...parse(pledgeUpdateSchema,req.body),pledgeId:parse(uuid,req.params.id,'Pledge ID'),...context(req)})}));

  router.get('/parties/:partyId/summary',...read,async(req,res)=>res.json({summary:await service.getDonorSummary({...definedOnly(parse(asOfQuery,req.query,'Query')),partyId:parse(uuid,req.params.partyId,'Donor'),...context(req)})}));
  router.get('/summary',...read,async(req,res)=>{
    const query=parse(summaryQuery,req.query,'Query');
    res.json({summary:await service.givingSummary({groupBy:query.groupBy,from:query.from??null,to:query.to??null,includeFees:query.includeFees??false,...context(req)})});
  });

  router.get('/retention',...read,async(req,res)=>{
    const query=parse(retentionQuery,req.query,'Query');
    res.json({retention:await service.donorRetention({...definedOnly(query),basis:query.basis??'calendar',limit:query.limit??25,offset:query.offset??0,...context(req)})});
  });

  const exporting=guards.export(ADMIN_ROLES);
  router.get('/accounting-export',...read,async(req,res)=>{
    const {fromDate}=parse(accountingQuery,req.query,'Query');
    res.json({accountingExport:await service.accountingExportStatus({fromDate:fromDate==='none'?null:fromDate,...context(req)})});
  });
  router.post('/accounting-export',...exporting,async(req,res)=>res.status(201).json(
    await service.createAccountingExport({...parse(accountingSchema,req.body),actorName:req.productionSession.identity?.displayName,...context(req)})));
  router.post('/accounting-export/:batchId/download',...exporting,async(req,res)=>
    res.json(await service.downloadAccountingExport({batchId:parse(uuid,req.params.batchId,'Batch ID'),...context(req)})));

  // The coordinator plugs the receipt routes in here without editing this file; they share the same guard chains.
  if(typeof receiptInstaller==='function')receiptInstaller(router,{guards});
  app.use('/api/fundraising',router);
  return router;
}
