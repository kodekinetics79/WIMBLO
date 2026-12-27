import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {id,version} from './marketingRoutePolicy.js';
import {roleCheck} from './recentSignIn.js';

const reason=z.string().refine(value=>value.isWellFormed()).regex(/^[^<>\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]*$/u).trim().min(3).max(500);
const current=version.or(z.literal(0));
const decision=z.object({requestId:id,expectedVersion:current,contactVersion:version,partyVersion:version,action:z.enum(['grant','withdraw']),reason}).strict();
const hold=z.object({requestId:id,expectedVersion:current,held:z.boolean(),reason}).strict();

function parse(schema,input){
 const result=schema.safeParse(input);
 if(!result.success)persistenceFail(C.INVALID,'Check the contact permission and try again.');
 return result.data;
}
const staff=roleCheck((req,res,next)=>{
 if(!['owner','admin','staff'].includes(req.productionSession?.membership?.role))persistenceFail(C.ISOLATION,'Contact permissions are unavailable.');
 next();
});
function noQuery(req,res,next){
 if(Object.keys(req.query).length)persistenceFail(C.INVALID,'Unexpected contact permission parameters.');
 next();
}

export function installContactPermissionRoutes(app,{service,requireTenantSession,requireCsrf,requireRecentAuthentication}){
 const read=[requireTenantSession,staff,noQuery],write=[requireTenantSession,requireCsrf,requireRecentAuthentication,staff,noQuery];
 app.get('/api/crm/parties/:partyId/contact-permissions',...read,async(req,res)=>res.json(await service.read({
  auth:req.productionSession,partyId:parse(id,req.params.partyId)
 })));
 app.post('/api/crm/contacts/:contactId/permission',...write,async(req,res)=>res.json(await service.decide({
  auth:req.productionSession,contactId:parse(id,req.params.contactId),body:parse(decision,req.body)
 })));
 app.post('/api/crm/parties/:partyId/contact-hold',...write,async(req,res)=>res.json(await service.setHold({
  auth:req.productionSession,partyId:parse(id,req.params.partyId),body:parse(hold,req.body)
 })));
}
