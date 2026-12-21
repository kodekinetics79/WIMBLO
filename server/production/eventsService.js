import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail as fail} from '../persistence/contract.js';

const id=z.string().uuid().transform(value=>value.toLowerCase());
const label=(max,min=1)=>z.string().trim().min(min).max(max).regex(/^[^\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+$/u);
const instant=z.iso.datetime().refine(value=>!value.startsWith('0000')&&/T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value))
 .transform(value=>new Date(value).toISOString());
const capacity=z.number().int().min(1).max(10000);
const update=z.object({requestId:id,expectedVersion:z.number().int().positive().max(2147483646)}).strict();
const actions={
 create:z.object({requestId:id,name:label(160),location:label(200),startsAt:instant,endsAt:instant,capacity,
  ticketTypes:z.array(z.object({name:label(80),capacity}).strict()).min(1).max(10)}).strict().refine(draft=>
  draft.startsAt<draft.endsAt&&draft.ticketTypes.every(ticket=>ticket.capacity<=draft.capacity)&&
  new Set(draft.ticketTypes.map(ticket=>ticket.name.normalize('NFKC').toLowerCase())).size===draft.ticketTypes.length),
 register:z.object({requestId:id,partyId:id,ticketTypeId:id}).strict(),
 cancel:update.extend({reason:label(500,3)}),
 'check-in':update,close:update
};
function parse(schema,input){
 const result=schema.safeParse(input);
 if(!result.success)fail(C.INVALID,'Event details are invalid.');
 return result.data;
}
function authorize(auth,action){
 const role=auth?.membership?.role;
 if(!auth?.identityId||!auth.tenantId||auth.tenant?.status!=='active'||auth.membership?.status!=='active'||
   !['owner','admin','staff','viewer'].includes(role)||(action!=='read'&&role==='viewer')||(action==='close'&&role==='staff'))
  fail(C.ISOLATION,'This event action is unavailable.');
}
export function createEventsService({repository}){
 return Object.freeze({
  list({auth}){authorize(auth,'read');return repository.list({auth});},
  get({auth,eventId}){authorize(auth,'read');return repository.get({auth,eventId:parse(id,eventId)});},
  mutate({auth,action,eventId,registrationId,body}){
   if(!Object.hasOwn(actions,action))fail(C.INVALID,'Unknown event action.');
   authorize(auth,action);
   const input={auth,action,body:parse(actions[action],body)};
   if(action!=='create')input.eventId=parse(id,eventId);
   if(action==='check-in'||action==='cancel')input.registrationId=parse(id,registrationId);
   return repository.mutate(input);
  }
 });
}
