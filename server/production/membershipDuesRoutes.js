import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {isSalesCurrency} from '../../shared/salesMoney.js';
import {membershipGuards} from './membershipRoutes.js';
import {roleCheck} from './recentSignIn.js';

const id=z.string().uuid().transform(v=>v.toLowerCase());
const version=z.number().int().min(1).max(2147483646);
const revision=z.string().regex(/^[1-9]\d{0,9}$/).transform(Number).pipe(version);
const paging=z.object({page:z.string().regex(/^[1-9]\d{0,6}$/).transform(Number).optional().default(1)}).strict();
const reason=z.string().refine(s=>s.isWellFormed())
 .regex(/^[^\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]*$/u)
 .trim().max(500).refine(value=>[...value].length>=3);
const command=z.object({
 requestId:id,expectedTermVersion:version,expectedVersion:version.or(z.literal(0)),action:z.enum(['assess','void']),
 amountMinor:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),currency:z.string().regex(/^[A-Z]{3}$/),
 currencyScale:z.union([z.literal(0),z.literal(2),z.literal(3)]),reason,
 dueOn:z.iso.date().refine(s=>!s.startsWith('0000-')).optional()
}).strict().refine(row=>isSalesCurrency(row.currency,row.currencyScale)&&(row.action==='assess'||row.dueOn===undefined));

function parse(schema,value){
 const result=schema.safeParse(value);
 if(!result.success)persistenceFail(C.INVALID,'Check the term, currency and dues amount.');
 return result.data;
}
export function installMembershipDuesRoutes(app,{service,...guards}){
 const {read,manage}=membershipGuards(guards);
 const dues='/api/membership/enrollments/:enrollmentId/dues',entry=dues+'/:termVersion';
 const admin=roleCheck((req,res,next)=>{
  if(!['owner','admin'].includes(req.productionSession.membership.role))persistenceFail(C.ISOLATION,'Dues require administrator access.');
  next();
 });
 const context=req=>({auth:req.productionSession,enrollmentId:parse(id,req.params.enrollmentId)});
 app.get(dues,...read,admin,async(req,res)=>res.json(await service.list({...context(req),...parse(paging,req.query)})));
 app.get(entry,...read,admin,async(req,res)=>res.json(await service.history({
  ...context(req),termVersion:parse(revision,req.params.termVersion),...parse(paging,req.query)
 })));
 app.post(entry,...manage,async(req,res)=>res.json(await service.record({
  ...context(req),termVersion:parse(revision,req.params.termVersion),body:parse(command,req.body)
 })));
}
