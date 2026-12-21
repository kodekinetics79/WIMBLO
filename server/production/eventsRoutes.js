import express from 'express';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';

function noQuery(req,res,next){
 if(Object.keys(req.query).length)persistenceFail(C.INVALID,'Unexpected event query.');
 next();
}
export function installEventsRoutes(app,{service,requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule}){
 const router=express.Router();
 const read=[requireTenantSession,requireModule('events','read'),noQuery];
 const write=[requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule('events','write'),noQuery];
 router.get('/',...read,async(req,res)=>res.json(await service.list({auth:req.productionSession})));
 router.get('/:eventId',...read,async(req,res)=>res.json(await service.get({auth:req.productionSession,eventId:req.params.eventId})));
 const change=action=>async(req,res)=>{
  const {eventId,registrationId}=req.params;
  const result=await service.mutate({auth:req.productionSession,action,eventId,registrationId,body:req.body});
  const created=!result.replayed&&(action==='create'||action==='register');
  res.status(created?201:200).json(result);
 };
 const registrations='/:eventId/registrations';
 router.post('/',...write,change('create'));
 router.post(registrations,...write,change('register'));
 router.post(registrations+'/:registrationId/cancel',...write,change('cancel'));
 router.post(registrations+'/:registrationId/check-in',...write,change('check-in'));
 router.post('/:eventId/close',...write,change('close'));
 app.use('/api/events',router);
}
