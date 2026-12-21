import {z} from 'zod';
import {id,version,detail,parse,marketingGuards} from './marketingRoutePolicy.js';

const line=z.string().refine(value=>value.isWellFormed()).trim().regex(/^[^\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]*$/u);
const directory=detail.extend({q:line.max(320).optional().default('')});
const decision=z.object({
 requestId:id,expectedVersion:version.or(z.literal(0)),contactVersion:version,partyVersion:version,
 action:z.enum(['grant','withdraw','suppress','release']),reason:line.min(3).max(500)
}).strict();

export function installMarketingRoutes(app,{service,...guards}){
 const {read,write}=marketingGuards(guards);
 const contacts='/api/marketing/contacts',item=contacts+'/:contactId';
 app.get(contacts,...read,async(req,res)=>res.json(await service.list({auth:req.productionSession,...parse(directory,req.query)})));
 app.get(item,...read,async(req,res)=>res.json(await service.get({
  auth:req.productionSession,contactId:parse(id,req.params.contactId),...parse(detail,req.query)
 })));
 app.post(item+'/decisions',...write,async(req,res)=>res.json(await service.decide({
  auth:req.productionSession,contactId:parse(id,req.params.contactId),body:parse(decision,req.body)
 })));
}
