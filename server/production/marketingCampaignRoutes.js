import {z} from 'zod';
import {id,version,detail,review,name,parse,marketingGuards} from './marketingRoutePolicy.js';

const command=z.object({requestId:id,expectedVersion:version}).strict();
const edit=command.extend({name,audienceId:id,audienceVersion:version,templateId:id,templateVersion:version});
const draft=edit.extend({expectedVersion:z.literal(0)});
const approval=command.extend({sourceDigest:z.string().regex(/^[0-9a-f]{64}$/),eligibleCount:z.number().int().min(1).max(2147483647)});

export function installMarketingCampaignRoutes(app,{service,...guards}){
 const {read,write}=marketingGuards(guards);
 const base='/api/marketing/campaigns',item=base+'/:campaignId';
 const context=req=>({auth:req.productionSession,campaignId:parse(id,req.params.campaignId)});
 app.get(base,...read,async(req,res)=>res.json(await service.list({auth:req.productionSession,...parse(detail,req.query)})));
 app.get(item,...read,async(req,res)=>res.json(await service.get({...context(req),...parse(review,req.query)})));
 app.post(base,...write,async(req,res)=>res.json(await service.save({auth:req.productionSession,body:parse(draft,req.body)})));
 app.post(item,...write,async(req,res)=>res.json(await service.save({...context(req),body:parse(edit,req.body)})));
 app.post(item+'/approve',...write,async(req,res)=>res.json(await service.approve({...context(req),body:parse(approval,req.body)})));
}
