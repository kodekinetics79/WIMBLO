import express from 'express';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';

function noQuery(req,res,next){
 if(Object.keys(req.query).length)persistenceFail(C.INVALID,'Unexpected volunteer query.');
 next();
}

export function installVolunteerRoutes(app,{service,requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule}){
 const router=express.Router();
 const paged=[requireTenantSession,requireModule('volunteer','read')];
 const read=[...paged,noQuery];
 const write=[requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule('volunteer','write'),noQuery];
 const context=req=>({auth:req.productionSession,...req.params,query:req.query});
 router.get('/',...paged,async(req,res)=>res.json(await service.list(context(req))));
 router.get('/:opportunityId',...read,async(req,res)=>res.json(await service.get({
  auth:req.productionSession,opportunityId:req.params.opportunityId
 })));
 router.get('/:opportunityId/shifts',...paged,async(req,res)=>res.json(await service.shifts(context(req))));
 router.get('/:opportunityId/shifts/:shiftId/signups',...paged,async(req,res)=>res.json(await service.signups(context(req))));
 router.get('/:opportunityId/history',...paged,async(req,res)=>res.json(await service.activity(context(req))));
 const change=action=>async(req,res)=>{
  const {opportunityId,shiftId,signupId}=req.params;
  const result=await service.mutate({auth:req.productionSession,action,opportunityId,shiftId,signupId,body:req.body});
  const created=!result.replayed&&['create','shift','signup'].includes(action);
  res.status(created?201:200).json(result);
 };
 const signups='/:opportunityId/shifts/:shiftId/signups';
 router.post('/',...write,change('create'));
 router.post('/:opportunityId/shifts',...write,change('shift'));
 router.post(signups,...write,change('signup'));
 router.post(signups+'/:signupId/cancel',...write,change('cancel'));
 router.post('/:opportunityId/close',...write,change('close'));
 app.use('/api/volunteer/opportunities',router);
}
