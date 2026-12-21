import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {serviceGuards} from './serviceRoutes.js';

const id=z.string().uuid().transform(value=>value.toLowerCase());
const task=z.object({
 requestId:id,ownerIdentityId:id,expectedVersion:z.number().int().positive().max(2147483646),
 title:z.string().refine(s=>s.isWellFormed()).regex(/^[^\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]*$/u).trim().min(1).max(120),
 dueAt:z.iso.datetime({precision:3}).refine(value=>!value.startsWith('0000-')&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value)
}).strict();
function parse(schema,input){
 const result=schema.safeParse(input);
 if(!result.success)persistenceFail(C.INVALID,'Check the case, task and UTC due date.');
 return result.data;
}

export function installServiceTaskRoutes(app,{service,...guards}){
 const {read,write}=serviceGuards(guards);
 const context=req=>({auth:req.productionSession,caseId:parse(id,req.params.caseId)});
 const path='/api/service/cases/:caseId/task';
 app.get(path,...read,async(req,res)=>{
  if(Object.keys(req.query).length)persistenceFail(C.INVALID,'Unexpected task parameters.');
  res.json(await service.get(context(req)));
 });
 app.post(path,...write,async(req,res)=>res.json(await service.assign({...context(req),body:parse(task,req.body)})));
}
