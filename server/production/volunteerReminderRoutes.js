import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {readPage} from './volunteerPages.js';
import {roleCheck} from './recentSignIn.js';

const id=z.string().uuid().transform(value=>value.toLowerCase());
const version=z.number().int().min(0).max(2147483646);
const action=z.object({requestId:id,expectedVersion:version,enabled:z.boolean()}).strict();
const rule=action.extend({leadMinutes:z.number().int().min(1).max(10080)});
const preference=action.extend({assignmentVersion:version.min(1)});

function parse(schema,input){
 const value=schema.safeParse(input);
 if(!value.success)persistenceFail(C.INVALID,'Check the shift reminder details.');
 return value.data;
}

export function installVolunteerReminderRoutes(app,{service,selfService,requireTenantSession,requireCsrf,requireRecentAuthentication}){
 const staff='/api/volunteer/opportunities/:opportunityId';
 const self='/api/volunteer-self/opportunities/:opportunityId';
 function scope(...roles){
  return roleCheck((req,res,next)=>{
   if(!roles.includes(req.productionSession?.membership?.role))persistenceFail(C.ISOLATION,'Shift reminders are unavailable.');
   if(req.method==='GET')readPage(req.query,['shiftId']);
   else if(Object.keys(req.query).length)persistenceFail(C.INVALID,'Unexpected reminder parameters.');
   next();
  });
 }
 const coordinator=scope('owner','admin','staff');
 const write=[requireTenantSession,requireCsrf,requireRecentAuthentication];
 const context=req=>({auth:req.productionSession,opportunityId:parse(id,req.params.opportunityId)});
 app.get(staff+'/reminders',requireTenantSession,requireRecentAuthentication,coordinator,async(req,res)=>{
  res.json(await service.list({...context(req),query:req.query}));
 });
 app.post(staff+'/shifts/:shiftId/reminders',...write,coordinator,async(req,res)=>{
  res.json(await service.configure({...context(req),shiftId:parse(id,req.params.shiftId),body:parse(rule,req.body)}));
 });
 app.post(self+'/reminders',...write,scope('helper'),async(req,res)=>{
  res.json(await selfService.preference({...context(req),body:parse(preference,req.body)}));
 });
}
