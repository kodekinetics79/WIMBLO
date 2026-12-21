import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {scheduleRequest} from './crmReportScheduleService.js';

const empty=z.object({}).strict();
const list=z.object({limit:z.coerce.number().int().min(1).max(100).optional(),cursor:z.string().uuid().optional()}).strict();
const id=z.object({scheduleId:z.string().uuid()}).strict();
function parse(schema,value){
 const parsed=schema.safeParse(value);
 if(!parsed.success)persistenceFail(C.INVALID,'Invalid report schedule request.');
 return parsed.data;
}

export function installCrmReportScheduleRoutes(app,{scheduleService,requireTenantSession,requireCsrf,requireRecentAuthentication}){
 const path='/api/crm/report-schedules';
 const context=req=>({tenantId:req.productionSession.tenantId,actorIdentityId:req.productionSession.identityId,actorRole:req.productionSession.membership.role});
 const admin=(req,res,next)=>{
  if(!['owner','admin'].includes(req.productionSession?.membership?.role))persistenceFail(C.ISOLATION,'Administrator access is required.');
  next();
 };
 const read=[requireTenantSession,admin],write=[...read,requireCsrf,requireRecentAuthentication];
 app.get(path,...read,async(req,res)=>{
  res.json(await scheduleService.listSchedules({...parse(list,req.query),...context(req)}));
 });
 app.post(path,...write,async(req,res)=>{
  parse(empty,req.query);
  res.status(201).json(await scheduleService.createSchedule({...parse(scheduleRequest,req.body),...context(req)}));
 });
 app.post(path+'/:scheduleId/cancel',...write,async(req,res)=>{
  parse(empty,req.query);parse(empty,req.body);
  res.json(await scheduleService.cancelSchedule({...parse(id,req.params),...context(req)}));
 });
 app.post(path+'/:scheduleId/cancel-series',...write,async(req,res)=>{
  parse(empty,req.query);parse(empty,req.body);
  res.json(await scheduleService.cancelSeries({...parse(id,req.params),...context(req)}));
 });
 app.get(path+'/:scheduleId/result',...read,async(req,res)=>{
  parse(empty,req.query);
  res.json(await scheduleService.readResult({...parse(id,req.params),...context(req)}));
 });
}
