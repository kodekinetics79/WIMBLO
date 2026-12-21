import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {paymentGuards} from './paymentRoutes.js';

const id=z.string().uuid().transform(value=>value.toLowerCase());
const version=z.number().int().min(1).max(2147483646);
const kind=z.enum(['gift','dues']);
const choice=z.object({
 kind,page:z.string().regex(/^[1-9]\d{0,6}$/).transform(Number).optional().default(1)
}).strict();
const command=z.object({
 requestId:id,expectedVersion:z.number().int().min(0).max(2147483646),kind,sourceId:id,
 termVersion:version.nullable(),sourceVersion:version,linked:z.boolean()
}).strict().refine(row=>(row.kind==='dues')===(row.termVersion!==null));
function parse(schema,input){
 const result=schema.safeParse(input);
 if(!result.success)persistenceFail(C.INVALID,'Check the source and its version.');
 return result.data;
}
export function installPaymentSourceRoutes(app,{service,...guards}){
 const {read,write}=paymentGuards(guards);
 const item='/api/payments/settlements/:settlementId';
 const context=req=>({auth:req.productionSession,settlementId:parse(id,req.params.settlementId)});
 app.get(item+'/source',...read,async(req,res)=>{
  if(Object.keys(req.query).length)persistenceFail(C.INVALID,'Unexpected source parameters.');
  res.json(await service.get(context(req)));
 });
 app.get(item+'/candidates',...read,async(req,res)=>{
  res.json(await service.candidates({...context(req),...parse(choice,req.query)}));
 });
 app.post(item+'/source',...write,async(req,res)=>{
  res.json(await service.record({...context(req),body:parse(command,req.body)}));
 });
}
