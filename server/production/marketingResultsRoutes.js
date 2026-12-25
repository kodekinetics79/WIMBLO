import {z} from 'zod';
import {id,version,parse,marketingGuards} from './marketingRoutePolicy.js';

const query=z.object({
 version:z.string().regex(/^[1-9]\d{0,9}$/).transform(Number).pipe(version),
 days:z.string().regex(/^[1-9]\d?$/).transform(Number).pipe(z.number().max(90)).optional().default(30)
}).strict();

export function installMarketingResultsRoutes(app,{service,...guards}){
 const {read}=marketingGuards(guards);
 app.get('/api/marketing/campaigns/:campaignId/results',...read,async(req,res)=>res.json(await service.results({
  auth:req.productionSession,campaignId:parse(id,req.params.campaignId),...parse(query,req.query)
 })));
}
