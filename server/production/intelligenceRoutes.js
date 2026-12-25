import express from 'express';
export function installIntelligenceRoutes(app,{intelligenceService,requireTenantSession}={}){
 const router=express.Router(),ctx=req=>({tenantId:req.productionSession.tenantId,actorRole:req.productionSession.membership.role,actorIdentityId:req.productionSession.identityId});
 router.get('/priorities',requireTenantSession,async(req,res)=>res.json(await intelligenceService.priorities(ctx(req))));
 router.get('/policy',requireTenantSession,async(req,res)=>res.json(await intelligenceService.policy(ctx(req))));
 app.use('/api/intelligence',router);return router;
}
