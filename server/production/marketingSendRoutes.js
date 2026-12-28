import {z} from 'zod';
import {id,version,review,parse,marketingGuards} from './marketingRoutePolicy.js';

const plain=max=>z.string().refine(value=>value.isWellFormed())
 .regex(/^[^\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]*$/u).trim().min(1).max(max);
const start=z.object({
 requestId:id,expectedVersion:version,sourceDigest:z.string().regex(/^[0-9a-f]{64}$/),
 // The name becomes part of the From header.
 senderName:plain(100).refine(value=>!/[<>"\\]/.test(value)),postalAddress:plain(300),
 replyTo:z.string().trim().max(320).email()
}).strict();
const next=z.object({sendId:id}).strict();

export function installMarketingSendRoutes(app,{service,...guards}){
 const {read,write}=marketingGuards(guards);
 const path='/api/marketing/campaigns/:campaignId/send';
 const context=req=>({auth:req.productionSession,campaignId:parse(id,req.params.campaignId)});
 app.get(path,...read,async(req,res)=>res.json(await service.status({...context(req),...parse(review,req.query)})));
 app.post(path,...write,async(req,res)=>res.json(await service.start({...context(req),body:parse(start,req.body)})));
 app.post(path+'/continue',...write,async(req,res)=>res.json(await service.next({...context(req),body:parse(next,req.body)})));
}
