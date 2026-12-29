import {z} from 'zod';
import {id,version,detail,review,name,parse,marketingGuards} from './marketingRoutePolicy.js';

// CRM tag and list names can include comparisons such as "Donors > 500".
const label=z.string().refine(value=>value.isWellFormed())
 .regex(/^[^,\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]+$/u)
 .trim().min(1).max(80).refine(text=>!/<[\/!?A-Za-z][^>]*>/u.test(text)).nullable();
const command=z.object({requestId:id,expectedVersion:version}).strict();
const minimumCents=z.number().int().min(1).max(100_000_000_000);
const giving=z.discriminatedUnion('rule',[
 z.object({rule:z.literal('gave'),since:z.iso.date().nullable(),minimumCents}).strict(),
 z.object({rule:z.literal('lapsed'),since:z.iso.date(),minimumCents}).strict()
]).nullable().optional();
const audience={name,partyType:z.enum(['all','person','organization']),tag:label,list:label,giving};
const body=z.string().refine(value=>value.isWellFormed()).transform(text=>text.replaceAll('\r\n','\n')).pipe(z.string()
 .regex(/^[^\x00-\x09\x0b-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]+$/u)
 .trim().min(1).max(10000).refine(text=>!/<[\/!?A-Za-z][^>]*>/u.test(text)));
const template={name,subject:name,body};

export function installMarketingDefinitionRoutes(app,{service,...guards}){
 const {read,write}=marketingGuards(guards);
 const audiences='/api/marketing/audiences',templates='/api/marketing/templates';
 for(const [base,key,fields,list,save] of [
  [audiences,'audienceId',audience,service.audiences,service.saveAudience],
  [templates,'templateId',template,service.templates,service.saveTemplate]
 ]){
  const edit=command.extend(fields);
  const create=edit.extend({expectedVersion:z.literal(0)});
  app.get(base,...read,async(req,res)=>res.json(await list({auth:req.productionSession,...parse(detail,req.query)})));
  app.post(base,...write,async(req,res)=>res.json(await save({auth:req.productionSession,body:parse(create,req.body)})));
  app.post(base+'/:'+key,...write,async(req,res)=>res.json(await save({
   auth:req.productionSession,[key]:parse(id,req.params[key]),body:parse(edit,req.body)
  })));
 }
 app.get(audiences+'/:audienceId/preview',...read,async(req,res)=>res.json(await service.preview({
  auth:req.productionSession,audienceId:parse(id,req.params.audienceId),...parse(review,req.query)
 })));
 app.get(audiences+'/:audienceId/excluded',...read,async(req,res)=>res.json(await service.excluded({
  auth:req.productionSession,audienceId:parse(id,req.params.audienceId),...parse(review,req.query)
 })));
 app.post(templates+'/:templateId/approve',...write,async(req,res)=>res.json(await service.approve({
  auth:req.productionSession,templateId:parse(id,req.params.templateId),body:parse(command,req.body)
 })));
}
