import express from 'express';
import {z} from 'zod';
import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
import {MAX_MONEY_CENTS} from './fundraisingRules.js';

const READ=['owner','admin','staff','viewer'],WRITE=['owner','admin','staff'];
const uuid=z.string().uuid(),version=z.number().int().min(1),money=z.number().int().min(0).max(MAX_MONEY_CENTS),currency=z.string().regex(/^[A-Z]{3}$/),date=z.string().regex(/^\d{4}-\d{2}-\d{2}$/),text=max=>z.string().trim().min(1).max(max),reason=text(2000);
const plan=z.object({name:text(160),description:text(4000).nullable().optional(),feeCents:money,currency,termUnit:z.enum(['month','year']),termCount:z.number().int().min(1).max(120),graceDays:z.number().int().min(0).max(365).optional(),autoRenewAllowed:z.boolean().optional(),benefits:z.array(z.object({name:text(120),description:text(1000).nullable().optional()}).strict()).max(100).optional()}).strict();
const planUpdate=plan.extend({expectedVersion:version,status:z.enum(['active','inactive']).optional()}).strict();
const termCreate=z.object({partyId:uuid,planId:uuid,planVersion:version,startsOn:date,endsOn:date,graceDays:z.number().int().min(0).max(365).optional(),source:z.enum(['staff','import','renewal','reinstatement']).optional(),reason:reason.optional(),status:z.enum(['scheduled','current']).optional()}).strict();
const termTransition=z.object({expectedVersion:version,status:z.enum(['scheduled','current','grace','lapsed','cancelled','suspended']),effectiveOn:date,reason}).strict();
const offer=z.object({partyId:uuid,planId:uuid,planVersion:version,priorTermId:uuid.optional(),offeredStartsOn:date,offeredEndsOn:date}).strict();
const offerResponse=z.object({expectedVersion:version,status:z.enum(['accepted','declined','expired'])}).strict();
const payment=z.object({offerId:uuid.optional(),termId:uuid.optional(),paymentReference:text(200),amountCents:money,currency}).strict().refine(v=>v.offerId||v.termId);
const reconcile=z.object({expectedVersion:version,status:z.enum(['applied','rejected']),reason}).strict();
const page=z.object({partyId:uuid.optional(),status:z.enum(['scheduled','current','grace','lapsed','cancelled','suspended']).optional()}).strict();
const noQuery=z.object({}).strict();
const parse=(schema,value,label='request')=>{const result=schema.safeParse(value);if(!result.success)persistenceFail(PERSISTENCE_CODES.INVALID,`${label} is invalid.`);return result.data;};
const id=(value,label)=>parse(uuid,value,label);
const context=req=>({tenantId:req.productionSession.tenantId,actorIdentityId:req.productionSession.identityId,actorRole:req.productionSession.membership.role});
export function installMembershipRoutes(app,{membershipService,requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule}={}){
 if(!app||typeof app.use!=='function')throw new TypeError('Membership routes require an Express app.');
 for(const [key,value] of Object.entries({membershipService,requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule}))if(!value)throw new TypeError(`Membership routes require ${key}.`);
 const role=(roles,label)=>(req,res,next)=>{if(!roles.includes(req.productionSession?.membership?.role))return persistenceFail(PERSISTENCE_CODES.ISOLATION,`An authorized membership ${label} role is required.`);next();};
 const read=[requireTenantSession,requireModule('membership','read'),role(READ,'read')],write=roles=>[requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule('membership','write'),role(roles,'write')];
 const staff=write(WRITE),admin=write(['owner','admin']),router=express.Router(),service=membershipService;
 router.get('/plans',...read,async(req,res)=>{parse(noQuery,req.query,'Query');res.json({plans:await service.listPlans(context(req))});});
 router.post('/plans',...admin,async(req,res)=>res.status(201).json({plan:await service.createPlan({...parse(plan,req.body),...context(req)})}));
 router.patch('/plans/:id',...admin,async(req,res)=>res.json({plan:await service.updatePlan({...parse(planUpdate,req.body),planId:id(req.params.id,'Plan ID'),...context(req)})}));
 router.get('/terms',...read,async(req,res)=>res.json({terms:await service.listTerms({...parse(page,req.query,'Query'),...context(req)})}));
 router.post('/terms',...staff,async(req,res)=>res.status(201).json({term:await service.enroll({...parse(termCreate,req.body),...context(req)})}));
 router.get('/terms/:id',...read,async(req,res)=>{parse(noQuery,req.query,'Query');res.json({term:await service.getTerm({termId:id(req.params.id,'Term ID'),...context(req)})});});
 router.post('/terms/:id/transition',...staff,async(req,res)=>res.json({term:await service.transitionTerm({...parse(termTransition,req.body),termId:id(req.params.id,'Term ID'),...context(req)})}));
 router.post('/offers',...staff,async(req,res)=>res.status(201).json({offer:await service.createRenewalOffer({...parse(offer,req.body),...context(req)})}));
 router.post('/offers/:id/respond',...admin,async(req,res)=>res.json({offer:await service.respondRenewal({...parse(offerResponse,req.body),offerId:id(req.params.id,'Offer ID'),...context(req)})}));
 router.post('/payment-links',...staff,async(req,res)=>res.status(201).json({paymentLink:await service.linkPayment({...parse(payment,req.body),...context(req)})}));
 router.post('/payment-links/:id/reconcile',...admin,async(req,res)=>res.json({paymentLink:await service.reconcilePayment({...parse(reconcile,req.body),linkId:id(req.params.id,'Payment link ID'),...context(req)})}));
 app.use('/api/membership',router);return router;
}
