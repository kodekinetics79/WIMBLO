import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {isSalesCurrency} from '../../shared/salesMoney.js';
import {paymentGuards} from './paymentRoutes.js';

const id=z.string().uuid().transform(value=>value.toLowerCase());
const version=z.number().int().min(1).max(2147483646);
const paging=z.object({page:z.string().regex(/^[1-9]\d{0,6}$/).transform(Number).optional().default(1)}).strict();
const amount=z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const intake=z.object({
 requestId:id,currency:z.string().regex(/^[A-Z]{3}$/),currencyScale:z.union([z.literal(0),z.literal(2),z.literal(3)]),
 grossMinor:amount.positive(),feeMinor:amount,refundMinor:amount,lossMinor:amount,netMinor:amount
}).strict().refine(row=>isSalesCurrency(row.currency,row.currencyScale))
 .refine(row=>[row.grossMinor,row.feeMinor,row.refundMinor,row.lossMinor,row.netMinor].every(Number.isSafeInteger)&&
  BigInt(row.grossMinor)===BigInt(row.feeMinor)+BigInt(row.refundMinor)+BigInt(row.lossMinor)+BigInt(row.netMinor));
const unmatch=z.object({requestId:id,expectedVersion:version}).strict();
const post=unmatch.extend({intentVersion:version});
const match=post.extend({intentId:id});
function parse(schema,input){
 const result=schema.safeParse(input);
 if(!result.success)persistenceFail(C.INVALID,'Check the simulated settlement and amounts.');
 return result.data;
}

export function installPaymentSettlementRoutes(app,{service,...guards}){
 const {read,write}=paymentGuards(guards);
 const path='/api/payments/settlements',item=path+'/:settlementId';
 const context=req=>({auth:req.productionSession,settlementId:parse(id,req.params.settlementId)});
 app.get(path,...read,async(req,res)=>res.json(await service.list({auth:req.productionSession,...parse(paging,req.query)})));
 app.get(item,...read,async(req,res)=>res.json(await service.get({...context(req),...parse(paging,req.query)})));
 app.post(path,...write,async(req,res)=>res.json(await service.mutate({auth:req.productionSession,action:'create',body:parse(intake,req.body)})));
 for(const [action,schema] of Object.entries({match,unmatch,post})){
  app.post(item+'/'+action,...write,async(req,res)=>res.json(await service.mutate({...context(req),action,body:parse(schema,req.body)})));
 }
}
