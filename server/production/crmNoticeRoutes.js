import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {roleCheck} from './recentSignIn.js';

const empty=z.object({}).strict();
const history=z.object({cursor:z.string().uuid().optional()}).strict();
const retry=z.object({expectedVersion:z.number().int().min(1).max(2147483647)}).strict();
const invalid=()=>persistenceFail(C.INVALID,'Invalid notice request.');

export function installCrmNoticeRoutes(app,{noticeService,requireTenantSession,requireCsrf,requireRecentAuthentication}={}){
 const guards=[requireTenantSession,requireRecentAuthentication];
 // A write checks CSRF before the sign-in age, so a forged request learns nothing from the answer.
 const writes=[requireTenantSession,requireCsrf,requireRecentAuthentication];
 if([...guards,requireCsrf].some(fn=>typeof fn!=='function')||
    ['list','dispatch','retry'].some(name=>typeof noticeService?.[name]!=='function')){
  throw new TypeError('Notice routes require a service, tenant, recent authentication and CSRF guards.');
 }
 const owner=roleCheck((req,res,next)=>{
  res.set('Cache-Control','private, no-store');
  if(req.productionSession?.membership?.role!=='owner')persistenceFail(C.ISOLATION,'Only owners can manage notices.');
  if(req.method!=='GET'&&req.method!=='HEAD'&&Object.keys(req.query).length)invalid();
  next();
 });
 const path='/api/crm/connection/notices';
 app.get(path,...guards,owner,async(req,res)=>{
  const parsed=history.safeParse(req.query);
  if(!parsed.success)invalid();
  res.json(await noticeService.list(req.productionSession,parsed.data));
 });
 app.post(path+'/dispatch',...writes,owner,async(req,res)=>{
  if(!empty.safeParse(req.body).success)invalid();
  res.json(await noticeService.dispatch(req.productionSession));
 });
 app.post(path+'/:eventId/retry',...writes,owner,async(req,res)=>{
  const parsed=retry.safeParse(req.body),{eventId}=req.params;
  if(!z.string().uuid().safeParse(eventId).success||!parsed.success)invalid();
  res.json(await noticeService.retry(req.productionSession,eventId,parsed.data));
 });
}
