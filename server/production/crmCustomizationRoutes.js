import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';

const empty=z.object({}).strict();
const id=z.object({partyId:z.string().uuid()}).strict();
const field=z.object({label:z.string(),fieldType:z.enum(['text','number','date','boolean'])}).strict();
const labels=z.array(z.string()).max(50);
const edit=z.object({
 expectedVersion:z.number().int().nonnegative(),tags:labels,lists:labels,
 fieldValues:z.record(z.string().uuid(),z.union([z.string(),z.boolean(),z.number()]))
}).strict();
function parse(schema,value){
 const result=schema.safeParse(value);
 if(!result.success)persistenceFail(C.INVALID,'Invalid profile request.');
 return result.data;
}

export function installCrmCustomizationRoutes(app,{customizationService,requireTenantSession,requireCsrf,requireRecentAuthentication}){
 const fields='/api/crm/fields',profile='/api/crm/parties/:partyId/profile';
 const context=req=>{
  parse(empty,req.query);
  const session=req.productionSession;
  return {tenantId:session.tenantId,actorIdentityId:session.identityId,actorRole:session.membership.role,auditSession:session};
 };
 const writes=[requireTenantSession,requireCsrf,requireRecentAuthentication];
 app.get(fields,requireTenantSession,async(req,res)=>res.json(await customizationService.listFields(context(req))));
 app.post(fields,...writes,async(req,res)=>{
  res.status(201).json(await customizationService.createField({...context(req),...parse(field,req.body)}));
 });
 app.get(profile,requireTenantSession,async(req,res)=>{
  res.json(await customizationService.getProfile({...context(req),...parse(id,req.params)}));
 });
 app.put(profile,...writes,async(req,res)=>{
  res.json(await customizationService.saveProfile({...context(req),...parse(id,req.params),...parse(edit,req.body)}));
 });
}
