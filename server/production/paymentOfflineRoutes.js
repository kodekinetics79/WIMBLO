import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {paymentGuards} from './paymentRoutes.js';
import {paymentCommands,paymentId,termVersion} from './paymentOffline.js';

const page=z.string().regex(/^[1-9]\d{0,6}$/).transform(Number).optional().default(1);
const directory=z.discriminatedUnion('kind',[
 z.object({kind:z.literal('dues'),sourceId:paymentId,
  termVersion:z.string().regex(/^[1-9]\d{0,8}$/).transform(Number).pipe(termVersion),page}).strict(),
 z.object({kind:z.literal('registration'),eventId:paymentId,registrationId:paymentId,page}).strict()
]);
const paging=z.object({page}).strict();
function parse(schema,input){
 const result=schema.safeParse(input);
 if(!result.success)persistenceFail(C.INVALID,'Check the payment details.');
 return result.data;
}
export function installPaymentOfflineRoutes(app,{service,...guards}){
 const {read,write}=paymentGuards(guards);
 const path='/api/payments/offline',item=path+'/:paymentId';
 const context=req=>({auth:req.productionSession,paymentId:parse(paymentId,req.params.paymentId)});
 app.get(path,...read,async(req,res)=>{
  res.json(await service.list({auth:req.productionSession,...parse(directory,req.query)}));
 });
 app.get(item,...read,async(req,res)=>res.json(await service.history({...context(req),...parse(paging,req.query)})));
 app.post(path,...write,async(req,res)=>res.json(await service.record({auth:req.productionSession,body:parse(paymentCommands.record,req.body)})));
 for(const [action,name] of [['correct','correct'],['return','returnMoney'],['void','voidPayment']]){
  app.post(item+'/'+action,...write,async(req,res)=>res.json(await service[name]({...context(req),body:parse(paymentCommands[name],req.body)})));
 }
}
