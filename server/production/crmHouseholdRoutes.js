import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';
import {id,version} from './marketingRoutePolicy.js';
import {roleCheck} from './recentSignIn.js';

const words=z.string().refine(value=>value.isWellFormed()).regex(/^[^<>\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]*$/u).trim().min(1).max(200);
export const creation=z.object({householdId:id,name:words,salutation:words}).strict();
export const change=z.object({name:words,salutation:words,expectedVersion:version}).strict();
export const addition=z.object({partyId:id,expectedVersion:version}).strict();
export const removal=z.object({expectedVersion:version}).strict();

function parse(schema,input){
 const result=schema.safeParse(input);
 if(!result.success)persistenceFail(C.INVALID,'Check the household and try again.');
 return result.data;
}
const allow=roles=>roleCheck((req,res,next)=>{
 if(!roles.includes(req.productionSession?.membership?.role))persistenceFail(C.ISOLATION,'Households are unavailable.');
 next();
});
function noQuery(req,res,next){
 if(Object.keys(req.query).length)persistenceFail(C.INVALID,'Unexpected household parameters.');
 next();
}

export function installHouseholdRoutes(app,{service,requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule}){
 const viewer=allow(['owner','admin','staff','viewer']);
 const write=[requireTenantSession,requireCsrf,requireRecentAuthentication,allow(['owner','admin','staff']),noQuery];
 const home=req=>({auth:req.productionSession,householdId:parse(id,req.params.householdId)});
 app.get('/api/crm/parties/:partyId/household',requireTenantSession,viewer,noQuery,async(req,res)=>res.json(await service.read({
  auth:req.productionSession,partyId:parse(id,req.params.partyId)
 })));
 app.post('/api/crm/parties/:partyId/household',...write,async(req,res)=>res.json(await service.create({
  auth:req.productionSession,partyId:parse(id,req.params.partyId),body:parse(creation,req.body)
 })));
 app.patch('/api/crm/households/:householdId',...write,async(req,res)=>res.json(await service.update({...home(req),body:parse(change,req.body)})));
 app.post('/api/crm/households/:householdId/members',...write,async(req,res)=>res.json(await service.add({...home(req),body:parse(addition,req.body)})));
 app.post('/api/crm/households/:householdId/members/:partyId/end',...write,async(req,res)=>res.json(await service.remove({
  ...home(req),partyId:parse(id,req.params.partyId),body:parse(removal,req.body)
 })));
 app.get('/api/fundraising/households/:householdId/giving',requireTenantSession,viewer,requireModule('fundraising','read'),noQuery,async(req,res)=>res.json(await service.giving(home(req))));
}
