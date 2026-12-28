import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail as fail} from '../persistence/contract.js';
import {salesScale} from '../../shared/salesMoney.js';

const id=z.string().uuid().transform(value=>value.toLowerCase());
const label=(max,min=1)=>z.string().trim().min(min).max(max).regex(/^[^\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+$/u);
const instant=z.iso.datetime().refine(value=>!value.startsWith('0000')&&/T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value))
 .transform(value=>new Date(value).toISOString());
const capacity=z.number().int().min(1).max(10000);
// Price is whole minor units with its currency and that currency's own scale. A free ticket is 0,null,null, or the
// old shape that names none of the three.
const ticket=z.object({name:label(80),capacity,priceMinor:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
 currency:z.string().nullable().optional(),currencyScale:z.number().int().nullable().optional()}).strict()
 .refine(({priceMinor,currency,currencyScale})=>priceMinor===undefined?currency===undefined&&currencyScale===undefined:
  priceMinor===0?currency===null&&currencyScale===null:currencyScale!=null&&salesScale(currency)===currencyScale);
const oneCurrency=tickets=>new Set(tickets.filter(t=>t.priceMinor>0).map(t=>t.currency)).size<=1;
const update=z.object({requestId:id,expectedVersion:z.number().int().positive().max(2147483646)}).strict();
const actions={
 create:z.object({requestId:id,name:label(160),location:label(200),startsAt:instant,endsAt:instant,capacity,
  ticketTypes:z.array(ticket).min(1).max(10).refine(oneCurrency)}).strict().refine(draft=>
  draft.startsAt<draft.endsAt&&draft.ticketTypes.every(ticket=>ticket.capacity<=draft.capacity)&&
  new Set(draft.ticketTypes.map(ticket=>ticket.name.normalize('NFKC').toLowerCase())).size===draft.ticketTypes.length),
 register:z.object({requestId:id,partyId:id,ticketTypeId:id}).strict(),
 cancel:update.extend({reason:label(500,3)}),
 'public-page':z.object({requestId:id,status:z.enum(['open','closed']),dailyLimit:z.number().int().min(1).max(10000).optional()}).strict(),
 'add-online':z.object({requestId:id,partyId:id}).strict(),
 'release-online':z.object({requestId:id}).strict(),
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
   !['owner','admin','staff','viewer'].includes(role)||(action!=='read'&&role==='viewer')||(['close','public-page'].includes(action)&&role==='staff'))
  fail(C.ISOLATION,'This event action is unavailable.');
}
// The provider is asked before the change is made, never inside its transaction. Without a connector there are no payments.
export function createEventsService({repository,connector=null}){
 async function asked(work){
  try{return await work();}
  catch{fail(C.UNAVAILABLE,'The payment provider did not answer. Try again.');}
 }
 async function ready(input){
  const account=await repository.paymentAccount(input);
  if(account&&await asked(()=>connector.accountStatus({account}))!=='finished')
   fail(C.CONFLICT,'Finish setting up Stripe before you take payments.');
 }
 // An unpaid place is given up only once its payment page can take no money.
 async function closePayment(input){
  const open=await repository.openPayment(input);
  if(open&&await asked(()=>connector.expireRegistrationSession(open))==='complete')
   fail(C.CONFLICT,'They have already paid. Refresh the event in a moment.');
 }
 const before=input=>input.action==='public-page'&&input.body.status==='open'?ready:input.action==='release-online'?closePayment:null;
 return Object.freeze({
  list({auth}){authorize(auth,'read');return repository.list({auth});},
  get({auth,eventId}){authorize(auth,'read');return repository.get({auth,eventId:parse(id,eventId)});},
  paymentStatus({auth,eventId}){authorize(auth,'read');return repository.paymentStatus({auth,eventId:parse(id,eventId)});},
  mutate({auth,action,eventId,registrationId,onlineId,body}){
   if(!Object.hasOwn(actions,action))fail(C.INVALID,'Unknown event action.');
   authorize(auth,action);
   const input={auth,action,body:parse(actions[action],body)};
   if(action!=='create')input.eventId=parse(id,eventId);
   if(action==='check-in'||action==='cancel')input.registrationId=parse(id,registrationId);
   if(action==='add-online'||action==='release-online')input.onlineId=parse(id,onlineId);
   const check=connector&&before(input);
   return check?check(input).then(()=>repository.mutate(input)):repository.mutate(input);
  }
 });
}
