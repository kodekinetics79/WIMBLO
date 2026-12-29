// Owners and administrators switch the three fixed automation rules on or off and say who gets the tasks.
export function installAutomationRoutes(app,{service,requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule}){
 const admin=(req,res,next)=>['owner','admin'].includes(req.productionSession.membership?.role)?next()
  :res.status(403).json({error:'Only an owner or administrator can manage automation.',code:'ROLE_REQUIRED'});
 app.get('/api/automation',requireTenantSession,admin,requireModule('core','read'),async(req,res)=>res.json(await service.settings(req.productionSession)));
 app.put('/api/automation/:rule',requireTenantSession,requireCsrf,admin,requireRecentAuthentication,requireModule('core','write'),
  async(req,res)=>res.json(await service.saveRule(req.productionSession,req.params.rule,req.body)));
}
