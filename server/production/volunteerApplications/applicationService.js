// Volunteer applications between the routes and the records. The public side has no signed-in person.
import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../../persistence/contract.js';

const controls=/^[^\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]*$/u;
const line=(min,max)=>z.string().refine(value=>value.isWellFormed()).regex(controls).trim()
 .refine(value=>[...value].length>=min&&[...value].length<=max);
const uuid=z.string().uuid().transform(value=>value.toLowerCase());
const slugShape=z.string().min(8).max(80).regex(/^[a-z0-9]+(-[a-z0-9]+)*$/);
const phone=z.string().trim().max(40).regex(/^$|^\+?[\d(][\d ().-]{5,38}$/).refine(value=>!value||value.replace(/\D/g,'').length>=6)
 .optional().transform(value=>value||null);
const message=z.string().max(2000).refine(value=>value.isWellFormed()).transform(value=>value.replaceAll('\r\n','\n').trim())
 .refine(value=>[...value].length<=1000&&value.split('\n').every(part=>controls.test(part))).optional().transform(value=>value||null);
const applicant=z.object({firstName:line(1,80),lastName:line(1,100),
 email:line(3,254).refine(value=>/^[^\s@]+@[^\s@]+$/.test(value)).transform(value=>value.toLowerCase()),
 phone,message,consent:z.literal(true)}).strict();
const offset=z.string().regex(/^\d{1,6}$/).transform(Number).optional();
const commands={
 list:z.object({offset,approvedOffset:offset}).strict(),
 page:z.object({status:z.enum(['open','closed']),expectedVersion:z.number().int().min(0).max(2147483646),
  dailyLimit:z.number().int().min(1).max(10000).optional(),newAddress:z.literal(true).optional()}).strict(),
 approve:z.union([z.object({partyId:uuid}).strict(),z.object({createRecord:z.literal(true)}).strict()]),
 decline:z.object({}).strict()
};
commands.removeDetails=commands.decline;
const FIELDS={firstName:'Enter your first name.',lastName:'Enter your last name.',email:'Enter an email address such as name@example.org.',
 phone:'Enter a phone number using digits, spaces and + ( ) - only, or leave it empty.',message:'Keep your message to 1000 characters.',
 consent:'Tick the box to agree before sending.'};

function parse(schema,value,words){
 const result=schema.safeParse(value);
 if(!result.success)persistenceFail(C.INVALID,words);
 return result.data;
}
// Contact details from the public are not yet CRM records, so only the people who decide on them may see them.
function authorize(auth,roles){
 if(!auth?.identityId||!auth.tenantId||auth.tenant?.status!=='active'||auth.membership?.status!=='active'||!roles.includes(auth.membership?.role))
  persistenceFail(C.ISOLATION,'Volunteer applications are unavailable.');
}
const STAFF=['owner','admin','staff'];
const closed=()=>persistenceFail(C.NOT_FOUND,'Volunteer applications are not open.');

export function createVolunteerApplicationService({repository,open=async()=>true}){
 const find=async slug=>{
  if(!slugShape.safeParse(slug).success)return null;
  const page=await repository.publicPage(slug);
  return page&&await open(page.tenantId)?page:null;
 };
 return Object.freeze({
  publicPage:find,
  // The answer never says whether the address was already known, so nothing of the stored result leaves here.
  async apply(slug,body){
   const page=await find(slug);
   if(!page)closed();
   const result=applicant.safeParse(body);
   if(!result.success){
    const field=result.error.issues[0]?.path[0];
    persistenceFail(C.INVALID,FIELDS[field]??'Check your details, then try again.',FIELDS[field]?{field}:undefined);
   }
   const {consent,...details}=result.data;
   await repository.submit({tenantId:page.tenantId,slug,...details});
   return {received:true};
  },
  list({auth,query}){
   authorize(auth,STAFF);
   return repository.list({auth,...parse(commands.list,query??{},'Unexpected volunteer query.')});
  },
  setPage({auth,body}){
   authorize(auth,['owner','admin']);
   return repository.setPage({auth,...parse(commands.page,body,'Check the page setting and try again.')});
  },
  approve({auth,applicationId,body}){
   authorize(auth,STAFF);
   return repository.approve({auth,applicationId:parse(uuid,applicationId,'Choose an application.'),
    ...parse(commands.approve,body,'Choose a record, or create a new one.')});
  },
  decline({auth,applicationId,body}){
   authorize(auth,STAFF);
   parse(commands.decline,body??{},'Check the request.');
   return repository.decline({auth,applicationId:parse(uuid,applicationId,'Choose an application.')});
  },
  removeDetails({auth,applicationId,body}){
   authorize(auth,['owner','admin']);
   parse(commands.removeDetails,body??{},'Check the request.');
   return repository.removeDetails({auth,applicationId:parse(uuid,applicationId,'Choose an application.')});
  }
 });
}
