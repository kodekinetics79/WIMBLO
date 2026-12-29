import express from 'express';
import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';

function noQuery(req,res,next){
 if(Object.keys(req.query).length)persistenceFail(C.INVALID,'Unexpected event query.');
 next();
}
const credits=z.object({page:z.string().regex(/^[1-9]\d{0,6}$/).transform(Number).optional()}).strict();
export function installEventsRoutes(app,{service,creditService=null,requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule}){
 const router=express.Router();
 const read=[requireTenantSession,requireModule('events','read'),noQuery];
 const write=[requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule('events','write'),noQuery];
 router.get('/',...read,async(req,res)=>res.json(await service.list({auth:req.productionSession})));
 router.get('/:eventId',...read,async(req,res)=>res.json(await service.get({auth:req.productionSession,eventId:req.params.eventId})));
 const change=action=>async(req,res)=>{
  const {eventId,registrationId,onlineId}=req.params;
  const result=await service.mutate({auth:req.productionSession,action,eventId,registrationId,onlineId,body:req.body});
  const created=!result.replayed&&(action==='create'||action==='register');
  res.status(created?201:200).json(result);
 };
 const registrations='/:eventId/registrations';
 router.post('/',...write,change('create'));
 router.post(registrations,...write,change('register'));
 router.post(registrations+'/:registrationId/cancel',...write,change('cancel'));
 router.post(registrations+'/:registrationId/check-in',...write,change('check-in'));
 router.post('/:eventId/close',...write,change('close'));
 router.post('/:eventId/public-page',...write,change('public-page'));
 router.post('/:eventId/online/:onlineId/add',...write,change('add-online'));
 router.post('/:eventId/online/:onlineId/release',...write,change('release-online'));
 router.get('/:eventId/payment-status',...read,async(req,res)=>res.json(await service.paymentStatus({auth:req.productionSession,eventId:req.params.eventId})));
 if(creditService){
  const item=registrations+'/:registrationId/credits';
  const target=req=>({auth:req.productionSession,eventId:req.params.eventId,registrationId:req.params.registrationId});
  router.get(item,requireTenantSession,requireModule('events','read'),async(req,res)=>{
   const query=credits.safeParse(req.query);
   if(!query.success)persistenceFail(C.INVALID,'Unexpected event query.');
   res.json(await creditService.list({...target(req),...query.data}));
  });
  router.post(item,...write,async(req,res)=>res.json(await creditService.add({...target(req),body:req.body})));
  router.post(item+'/:version/reverse',...write,async(req,res)=>{
   // Digits only, so that 1.0 or 1e0 is not read as version 1.
   if(!/^[1-9]\d{0,6}$/.test(req.params.version))persistenceFail(C.INVALID,'Unknown credit version.');
   res.json(await creditService.reverse({...target(req),version:Number(req.params.version),body:req.body}));
  });
 }
 app.use('/api/events',router);
}
