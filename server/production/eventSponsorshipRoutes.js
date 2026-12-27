import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {isSalesCurrency} from '../../shared/salesMoney.js';
import {roleCheck} from './recentSignIn.js';

const id=z.string().uuid().transform(value=>value.toLowerCase());
const version=z.number().int().positive().max(2147483647);
const empty=z.object({}).strict();
const label=(min=1,max=160)=>z.string().trim().min(min).max(max).regex(/^[^\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+$/u);
const page=z.object({offset:z.string().regex(/^(0|[1-9]\d{0,8})$/).transform(Number).optional()}).strict();
const change={requestId:id,expectedVersion:version};
const gift={...change,giftId:id,giftVersion:version};
const schemas={
 create:z.object({requestId:id,partyId:id,title:label(),amountCents:z.number().int().positive().max(1e12),
  currency:z.string().regex(/^[A-Z]{3}$/).refine(code=>isSalesCurrency(code)),
  benefits:z.array(label()).min(1).max(20).refine(items=>new Set(items.map(item=>item.normalize('NFC').toLowerCase())).size===items.length)
 }).strict(),
 benefit:z.object({...change,index:z.number().int().min(0).max(19),completed:z.boolean()}).strict(),
 link:z.object(gift).strict(),
 unlink:z.object({...gift,reason:label(3,500)}).strict()
};
function parse(schema,input){
 const result=schema.safeParse(input);
 if(!result.success)persistenceFail(C.INVALID,'Check the sponsorship details and amounts.');
 return result.data;
}
export function installEventSponsorshipRoutes(app,{service,requireTenantSession,requireCsrf,requireRecentAuthentication}){
 const allow=(...roles)=>roleCheck((req,res,next)=>{
  if(!roles.includes(req.productionSession?.membership?.role))persistenceFail(C.ISOLATION,'Sponsorships are unavailable.');
  next();
 });
 const admin=allow('owner','admin'),staff=allow('owner','admin','staff');
 const base='/api/events/:eventId/sponsorships',item=base+'/:sponsorshipId';
 const context=req=>({auth:req.productionSession,eventId:parse(id,req.params.eventId)});
 const target=req=>({...context(req),sponsorshipId:parse(id,req.params.sponsorshipId)});
 app.get(base,requireTenantSession,staff,async(req,res)=>{
  parse(empty,req.query);
  res.json(await service.list(context(req)));
 });
 app.get(item+'/eligible-gifts',requireTenantSession,admin,async(req,res)=>{
  const {offset=0}=parse(page,req.query);
  res.json(await service.eligible({...target(req),offset}));
 });
 for(const [path,action,role] of [[base,'create',admin],[item+'/benefits','benefit',staff],[item+'/links','link',admin],[item+'/unlink','unlink',admin]]){
  app.post(path,requireTenantSession,requireCsrf,requireRecentAuthentication,role,async(req,res)=>{
   parse(empty,req.query);
   const ids=action==='create'?context(req):target(req);
   res.json(await service.mutate({...ids,action,body:parse(schemas[action],req.body)}));
  });
 }
}
