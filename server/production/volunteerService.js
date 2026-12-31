import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../persistence/contract.js';

const id=z.string().uuid().transform(value=>value.toLowerCase());
const label=(max,min=1)=>z.string().trim().min(min).max(max).regex(/^[^\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+$/u);
const description=z.string().transform(value=>value.replaceAll('\r\n','\n').trim())
 .pipe(z.string().min(1).max(1000).regex(/^[^\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+$/u));
const instant=z.iso.datetime().refine(value=>!value.startsWith('0000')&&/T\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value))
 .transform(value=>new Date(value).toISOString());
const update=z.object({requestId:id,expectedVersion:z.number().int().min(1).max(2147483646)}).strict();
export const commands={
 create:z.object({requestId:id,name:label(160),description,location:label(200)}).strict(),
 shift:z.object({requestId:id,name:label(120),startsAt:instant,endsAt:instant,capacity:z.number().int().min(1).max(10000)})
  .strict().refine(value=>value.startsAt<value.endsAt),
 signup:z.object({requestId:id,partyId:id}).strict(),
 cancel:update.extend({reason:label(500,3)}),
 close:update
};

function parse(schema,input){
 const result=schema.safeParse(input);
 if(!result.success)persistenceFail(C.INVALID,'Check the volunteer details and shift times.');
 return result.data;
}
function authorize(auth,action){
 const role=auth?.membership?.role;
 if(!auth?.identityId||!auth.tenantId||auth.tenant?.status!=='active'||auth.membership?.status!=='active'||
    !['owner','admin','staff','viewer'].includes(role)||(role==='viewer'&&action!=='read')||
    (action==='close'&&role==='staff'))persistenceFail(C.ISOLATION,'This volunteer action is unavailable.');
}

export function createVolunteerService({repository}){
 const read=(name,auth,ids={},query)=>{
  authorize(auth,'read');
  return repository[name]({auth,...Object.fromEntries(Object.entries(ids).map(([key,value])=>[key,parse(id,value)])),
   ...(query?{query}:{})});
 };
 return Object.freeze({
  list({auth,query}){return read('list',auth,{},query);},
  get({auth,opportunityId}){return read('get',auth,{opportunityId});},
  shifts({auth,opportunityId,query}){return read('shifts',auth,{opportunityId},query);},
  signups({auth,opportunityId,shiftId,query}){return read('signups',auth,{opportunityId,shiftId},query);},
  activity({auth,opportunityId,query}){return read('activity',auth,{opportunityId},query);},
  mutate({auth,action,opportunityId,shiftId,signupId,body}){
   if(!Object.hasOwn(commands,action))persistenceFail(C.INVALID,'Unknown volunteer action.');
   authorize(auth,action);
   const input={auth,action,body:parse(commands[action],body)};
   if(action!=='create')input.opportunityId=parse(id,opportunityId);
   if(action==='signup'||action==='cancel')input.shiftId=parse(id,shiftId);
   if(action==='cancel')input.signupId=parse(id,signupId);
   return repository.mutate(input);
  }
 });
}
