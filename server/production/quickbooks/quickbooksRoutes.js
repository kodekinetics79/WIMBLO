// /api/fundraising/quickbooks. Reads need the fundraising read capability; everything that changes something asks for
// the export capability, recent authentication and an owner or admin, like the accounting export.
import express from 'express';
import {z} from 'zod';
import {PERSISTENCE_CODES,persistenceFail} from '../../persistence/contract.js';
import {fundraisingGuards} from '../fundraisingRoutes.js';

const uuid=z.string().uuid();
const date=z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value=>!Number.isNaN(Date.parse(value))&&new Date(value).toISOString().startsWith(value));
const accountId=z.string().regex(/^[0-9]{1,30}$/);
const none=z.object({}).strict();
const completeSchema=z.object({code:z.string().min(1).max(1000),state:z.string().min(1).max(200),realmId:accountId}).strict();
const mappingsSchema=z.object({depositAccountId:accountId,fromDate:date.nullable(),
 fundAccounts:z.array(z.object({designationId:uuid,accountId:accountId.nullable()}).strict()).max(1000)}).strict();
const syncSchema=z.object({previewHash:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
const manualSchema=z.object({anyway:z.literal(true).optional()}).strict();
const entrySchema=z.object({batchId:uuid,entryNumber:z.coerce.number().int().positive()}).strict();
const parse=(schema,value)=>{const result=schema.safeParse(value??{});if(!result.success)persistenceFail(PERSISTENCE_CODES.INVALID,'Request is invalid.');return result.data;};

export function installQuickBooksRoutes(app,{service,requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule}){
 const guards=fundraisingGuards({requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule});
 const read=guards.read,change=guards.export(['owner','admin']),router=express.Router();
 const context=req=>({...guards.context(req),actorName:req.productionSession.identity?.displayName});
 const answer=(res,quickbooks)=>res.set('Cache-Control','no-store').json({quickbooks});
 router.get('/',...read,async(req,res)=>{parse(none,req.query);answer(res,await service.status(context(req)));});
 router.get('/accounts',...read,async(req,res)=>{parse(none,req.query);answer(res,await service.accounts(context(req)));});
 router.post('/connect',...change,async(req,res)=>{parse(none,req.body);answer(res,await service.connect(context(req)));});
 router.post('/complete',...change,async(req,res)=>answer(res,await service.complete({...parse(completeSchema,req.body),...context(req)})));
 router.post('/disconnect',...change,async(req,res)=>{parse(none,req.body);answer(res,await service.disconnect(context(req)));});
 router.put('/mappings',...change,async(req,res)=>answer(res,await service.saveMappings({...parse(mappingsSchema,req.body),...context(req)})));
 router.post('/sync',...change,async(req,res)=>answer(res,await service.sync({...parse(syncSchema,req.body),...context(req)})));
 router.post('/send',...change,async(req,res)=>{parse(none,req.body);answer(res,await service.send(context(req)));});
 router.post('/retry',...change,async(req,res)=>{parse(none,req.body);answer(res,await service.retry(context(req)));});
 router.post('/entries/:batchId/:entryNumber/manual',...change,async(req,res)=>answer(res,await service.markManual({...parse(manualSchema,req.body),...parse(entrySchema,req.params),...context(req)})));
 app.use('/api/fundraising/quickbooks',router);
}
