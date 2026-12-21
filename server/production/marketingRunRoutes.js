import {z} from 'zod';
import {id,version,parse,marketingGuards} from './marketingRoutePolicy.js';

const query=z.object({version:z.string().regex(/^[1-9]\d{0,9}$/).transform(Number).pipe(version)}).strict();
const run=z.object({requestId:id,expectedVersion:version,sourceDigest:z.string().regex(/^[0-9a-f]{64}$/)}).strict();

export function installMarketingRunRoutes(app,{service,...guards}){
 const {read,write}=marketingGuards(guards);
 const path='/api/marketing/campaigns/:campaignId/test-run';
 const context=req=>({auth:req.productionSession,campaignId:parse(id,req.params.campaignId)});
 app.get(path,...read,async(req,res)=>res.json(await service.status({...context(req),...parse(query,req.query)})));
 app.post(path,...write,async(req,res)=>res.json(await service.simulate({...context(req),body:parse(run,req.body)})));
}
