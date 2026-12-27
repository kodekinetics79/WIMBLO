import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {roleCheck} from './recentSignIn.js';

const id=z.string().uuid().transform(value=>value.toLowerCase());
const query=z.object({kind:z.enum(['gift','dues','registration']),ids:z.string().max(8000)}).strict();
// A dues record is an enrollment and its term; a registration record is an event and the registration; a gift is just its ID.
function records({kind,ids}){
 return ids.split(',').map(text=>{
  const [record,part,...rest]=text.split(':'),parsed=id.safeParse(record);
  const second=kind==='registration'?id.safeParse(part):null;
  const exact=second?second.success:kind==='dues'?/^[1-9]\d{0,8}$/.test(part??''):part===undefined;
  return parsed.success&&exact&&!rest.length?{id:parsed.data,part:second?second.data:part??null}:null;
 });
}

export function installPaymentStatusRoutes(app,{service,requireTenantSession,requireModule}){
 const module={dues:requireModule('membership','read'),gift:requireModule('fundraising','read'),registration:requireModule('events','read')};
 const asked=(req,res,next)=>{
  const parsed=query.safeParse(req.query),list=parsed.success?records(parsed.data):[];
  if(!parsed.success||list.length>100||list.some(row=>!row))persistenceFail(C.INVALID,'Check the records to look up.');
  res.locals.asked={kind:parsed.data.kind,asked:list};
  next();
 };
 // Dues are visible to owners and administrators only.
 const role=roleCheck((req,res,next)=>{
  const allowed=res.locals?.asked?.kind==='dues'?['owner','admin']:['owner','admin','staff','viewer'];
  if(!allowed.includes(req.productionSession?.membership?.role))persistenceFail(C.ISOLATION,'Payment status is unavailable.');
  next();
 });
 app.get('/api/payment-status',requireTenantSession,asked,role,
  (req,res,next)=>module[res.locals.asked.kind](req,res,next),
  async(req,res)=>res.json(await service.read({auth:req.productionSession,...res.locals.asked})));
}
