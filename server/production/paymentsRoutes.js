import express from 'express';
import {z} from 'zod';
import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
export function installPaymentsRoutes(app,{paymentsService,requireTenantSession,requireCsrf,requireRecentAuthentication}={}){
 const router=express.Router();
 const body=z.object({idempotencyKey:z.string().min(1).max(200),targetType:z.enum(['fundraising_gift','event_ticket','event_sponsorship','event_auction_award','grant_award','membership_term']),targetId:z.string().uuid(),amountCents:z.number().int().positive(),currency:z.string().regex(/^[A-Z]{3}$/)}).strict();
 const ctx=req=>({tenantId:req.productionSession.tenantId,actorRole:req.productionSession.membership.role,actorIdentityId:req.productionSession.identityId});
 router.get('/status',requireTenantSession,async(req,res)=>res.json({provider:await paymentsService.getConnection({...ctx(req),actorRole:'viewer'})}));
 router.post('/intents',requireTenantSession,requireCsrf,requireRecentAuthentication,async(req,res)=>{const parsed=body.safeParse(req.body);if(!parsed.success)persistenceFail(PERSISTENCE_CODES.INVALID,'Payment intent body is invalid.');const result=await paymentsService.createIntent({...parsed.data,...ctx(req)});res.status(201).json(result);});
 app.use('/api/payments',router);return router;
}
