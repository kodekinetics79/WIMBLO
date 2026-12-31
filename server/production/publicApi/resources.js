// The /api/v1 endpoints, as data: what each is called, what a key needs for it, what it accepts and what it does.
// The router and the OpenAPI document are both built from this list, so the document cannot drift from the server.
// Writes go through the same services the screens use, so roles, packs, audit and duplicate rules are theirs.
import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail} from '../../persistence/contract.js';
import {normalizeContact} from '../crmRepository.js';
import {creation as householdCreation,change as householdChange,addition,removal} from '../crmHouseholdRoutes.js';
import {cancel as membershipCancel,renew,enroll} from '../membershipRoutes.js';
import {actions as eventActions} from '../eventsService.js';
import {commands as volunteerCommands} from '../volunteerService.js';
import {pledgeSchema,pledgeUpdateSchema} from '../fundraisingRoutes.js';
import {GIFT_STATUSES,PLEDGE_STATUSES} from '../fundraisingRules.js';

const uuid=z.string().uuid().transform(value=>value.toLowerCase());
const line=max=>z.string().trim().min(1).max(max).regex(/^[^<>\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]*$/u);
const date=z.iso.date().refine(value=>!value.startsWith('0000'));
const version=z.number().int().min(1).max(2147483646);
const reason=z.string().trim().min(10).max(1000);
const limit=z.string().regex(/^(?:[1-9]\d?|100)$/).transform(Number).optional();
const page={limit,cursor:z.string().min(1).max(1500).optional()};
const listed=z.object(page).strict();
const changedSince={updatedAfter:z.iso.datetime().optional()};
const none=z.object({}).strict();

const email=z.string().trim().max(254).regex(/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/);
const phone=z.string().trim().max(40).regex(/^\+?[\d ().-]{6,}$/);
const contact={type:z.enum(['email','phone','address','website']),value:line(500),isPrimary:z.boolean().optional()};
const personFields={firstName:line(120),middleName:line(120).nullable(),lastName:line(160),preferredName:line(160).nullable(),birthDate:date.nullable(),deceased:z.boolean()};
const newPerson=z.object({firstName:line(120),lastName:line(160),displayName:line(200).optional(),middleName:line(120).optional(),
 preferredName:line(160).optional(),birthDate:date.optional(),email:email.optional(),phone:phone.optional()}).strict();
const personChange=z.object({expectedVersion:version,reason,displayName:line(200).optional(),changes:z.object(personFields).partial().strict()}).strict();
const newOrganisation=z.object({displayName:line(200),legalName:line(240).optional(),domain:line(253).optional(),industry:line(120).optional(),
 employeeCount:z.number().int().min(0).max(100000000).optional()}).strict();
const organisationChange=z.object({expectedVersion:version,reason,displayName:line(200).optional(),
 changes:z.object({legalName:line(240),domain:line(253).nullable(),industry:line(120).nullable()}).partial().strict()}).strict();
const newContact=z.object(contact).strict();
const contactChange=z.object({action:z.enum(['correct','make_primary','retire','restore']),expectedVersion:version,reason,value:line(500).optional()}).strict();

const taken={email:'email',phone:'phone number',address:'address',website:'website'};
const conflict=message=>persistenceFail(C.CONFLICT,message,{refusal:message});
const iso=value=>value===null||value===undefined?null:new Date(value).toISOString();
const without=(value,...keys)=>Object.fromEntries(Object.entries(value).filter(([key])=>!keys.includes(key)));
// An email or phone on a record is how that person signs in (the donor portal) or is reached to sign in. A key may give
// one to a record it is creating, never to a record that already exists: otherwise it could take that record over.
const SIGN_IN=['email','phone'];
const staffOnly=()=>conflict('An email or phone number can be used to sign in, so it can only be added or changed on an existing record by someone signed in to Wimblo.');
// Internal notes, the reasons staff give, and which member of staff did what stay inside the workspace.
const INTERNAL=/IdentityId$|^(notes|reason|statusReason|voidReason|requestSha256|importSourceSha256|importIdempotencyKey)$/;
const outside=value=>Array.isArray(value)?value.map(outside)
 :value&&typeof value==='object'&&!(value instanceof Date)?Object.fromEntries(Object.entries(value).filter(([key])=>!INTERNAL.test(key)).map(([key,item])=>[key,outside(item)])):value;
const actor=auth=>({tenantId:auth.tenantId,actorIdentityId:auth.identityId,actorRole:auth.membership.role,auditSession:auth});

async function allowed({moduleService},tenantId,codes,action){
 for(const code of codes)if(!(await moduleService.authorize({tenantId,code,action}))?.allowed)persistenceFail(C.ISOLATION,'That part of the workspace is not available.');
}
// Another record's name is never given away to someone who only tried its address.
// A retired email or phone is still its record's (the database keeps the value unique), so it counts as taken too.
async function contactFree(db,tenantId,type,value,partyId){
 if(type!=='email'&&type!=='phone')return;
 const {rows:[found]}=await db.query(`/*api:contact-duplicate*/ SELECT 1 FROM contact_points WHERE tenant_id=$1 AND type=$2 AND normalized_value=$3
  AND party_id IS DISTINCT FROM $4 LIMIT 1`,[tenantId,type,normalizeContact(type,value),partyId]);
 if(found)conflict(`That ${taken[type]} is already on another record.`);
}

const PARTY=`SELECT p.party_id,p.party_type,p.display_name,p.status,p.version,p.created_at,p.updated_at,
 pe.first_name,pe.middle_name,pe.last_name,pe.preferred_name,pe.birth_date::text AS birth_date,pe.is_deceased,
 o.legal_name,o.domain,o.industry,o.employee_count
 FROM parties p LEFT JOIN people pe ON pe.tenant_id=p.tenant_id AND pe.party_id=p.party_id
 LEFT JOIN organizations o ON o.tenant_id=p.tenant_id AND o.party_id=p.party_id
 WHERE p.tenant_id=$1 AND p.party_type=$2 AND p.import_retired_at IS NULL`;
const party=row=>({id:row.party_id,displayName:row.display_name,status:row.status,version:Number(row.version),createdAt:iso(row.created_at),updatedAt:iso(row.updated_at),
 ...(row.party_type==='person'?{firstName:row.first_name,middleName:row.middle_name,lastName:row.last_name,preferredName:row.preferred_name,birthDate:row.birth_date,deceased:row.is_deceased===true}
  :{legalName:row.legal_name,domain:row.domain,industry:row.industry,employeeCount:row.employee_count===null?null:Number(row.employee_count)})});

async function readParty(ctx,type,id){
 const {services,auth}=ctx;
 await allowed(services,auth.tenantId,['core'],'read');
 return services.tenantPool.withTransaction(auth.tenantId,async db=>{
  const {rows:[row]}=await db.query(`/*api:party*/ ${PARTY} AND p.party_id=$3`,[auth.tenantId,type,id]);
  if(!row)persistenceFail(C.NOT_FOUND,'Not found.');
  const {rows}=await db.query(`/*api:contacts*/ SELECT contact_id,type,display_value,status,is_primary,version FROM contact_points
   WHERE tenant_id=$1 AND party_id=$2 AND import_retired_at IS NULL ORDER BY type,is_primary DESC,contact_id LIMIT 100`,[auth.tenantId,id]);
  return {...party(row),...(row.status==='merged'?{merged:true}:{}),
   contacts:rows.map(c=>({id:c.contact_id,type:c.type,value:c.display_value,status:c.status,primary:c.is_primary,version:Number(c.version)}))};
 },{readOnlySnapshot:true});
}
async function listParties(ctx,type){
 const {services,auth,query,after,take}=ctx;
 await allowed(services,auth.tenantId,['core'],'read');
 return services.tenantPool.withTransaction(auth.tenantId,async db=>{
  const {rows}=await db.query(`/*api:parties*/ ${PARTY} AND p.status<>'merged' AND ($3::uuid IS NULL OR p.party_id>$3) AND ($4::timestamptz IS NULL OR p.updated_at>$4)
   ORDER BY p.party_id LIMIT $5`,[auth.tenantId,type,after,query.updatedAfter??null,take+1]);
  return {items:rows.slice(0,take).map(party),next:rows.length>take?rows[take-1].party_id:null};
 },{readOnlySnapshot:true});
}

// A create that carries an ID already used by the same kind of record returns that record: a retry is safe.
async function existing(ctx,type,id){
 try{return await readParty(ctx,type,id);}
 catch(error){if(error.code===C.NOT_FOUND)return null;throw error;}
}
async function createPerson(ctx){
 const {services,auth,body,requestId}=ctx;
 await allowed(services,auth.tenantId,['core'],'write');
 const before=await existing(ctx,'person',requestId);
 if(before)return before;
 const displayName=body.displayName??`${body.preferredName??body.firstName} ${body.lastName}`;
 await services.tenantPool.withTransaction(auth.tenantId,async db=>{
  for(const type of ['email','phone'])if(body[type])await contactFree(db,auth.tenantId,type,body[type],requestId);
  const {rows:[same]}=await db.query(`/*api:person-duplicate*/ SELECT 1 FROM parties p JOIN people pe ON pe.tenant_id=p.tenant_id AND pe.party_id=p.party_id
   WHERE p.tenant_id=$1 AND p.status<>'merged' AND p.import_retired_at IS NULL AND lower(btrim(p.display_name))=lower($2)
    AND lower(btrim(pe.first_name))=lower($3) AND lower(btrim(pe.last_name))=lower($4) LIMIT 1`,[auth.tenantId,displayName,body.firstName,body.lastName]);
  // Two people can share a name, so a matching email or phone being given tells them apart.
  if(same&&!body.email&&!body.phone)conflict('A person with this name is already saved. Send their email or phone, or update that record.');
  await services.crmRepository.createPersonIn(db,{...actor(auth),partyId:requestId,displayName,firstName:body.firstName,lastName:body.lastName});
  for(const type of ['email','phone'])if(body[type])await services.crmRepository.createContactIn(db,{...actor(auth),partyId:requestId,type,value:body[type],isPrimary:true});
  const extra={middleName:body.middleName,preferredName:body.preferredName,birthDate:body.birthDate};
  if(Object.values(extra).some(value=>value!==undefined))await db.query(
   '/*api:person-extra*/ UPDATE people SET middle_name=$3,preferred_name=$4,birth_date=$5 WHERE tenant_id=$1 AND party_id=$2',
   [auth.tenantId,requestId,extra.middleName??null,extra.preferredName??null,extra.birthDate??null]);
 });
 return readParty(ctx,'person',requestId);
}
async function createOrganisation(ctx){
 const {services,auth,body,requestId}=ctx;
 const before=await existing(ctx,'organization',requestId);
 if(before)return before;
 await allowed(services,auth.tenantId,['core'],'write');
 await services.tenantPool.withTransaction(auth.tenantId,async db=>{
  const {rows:[same]}=await db.query(`/*api:organisation-duplicate*/ SELECT 1 FROM parties WHERE tenant_id=$1 AND party_type='organization' AND status<>'merged'
   AND import_retired_at IS NULL AND lower(btrim(display_name))=lower($2) LIMIT 1`,[auth.tenantId,body.displayName]);
  if(same)conflict('An organisation with this name is already saved.');
 },{readOnlySnapshot:true});
 await services.crmService.createOrganization({...actor(auth),...body,legalName:body.legalName??body.displayName,partyId:requestId});
 return readParty(ctx,'organization',requestId);
}
async function updateParty(ctx,type){
 const {services,auth,body,params}=ctx;
 await readParty(ctx,type,params.id);
 await services.crmService.updateDetails({...actor(auth),partyId:params.id,...body});
 return readParty(ctx,type,params.id);
}
async function addContact(ctx,type){
 const {services,auth,body,params,requestId}=ctx;
 const record=await readParty(ctx,type,params.id);
 if(record.contacts.some(item=>item.id===requestId))return record;
 if(SIGN_IN.includes(body.type))staffOnly();
 await allowed(services,auth.tenantId,['core'],'write');
 await services.tenantPool.withTransaction(auth.tenantId,async db=>{
  await contactFree(db,auth.tenantId,body.type,body.value,params.id);
  await services.crmRepository.createContactIn(db,{...actor(auth),partyId:params.id,contactId:requestId,...body});
 });
 return readParty(ctx,type,params.id);
}
async function changeContact(ctx,type){
 const {services,auth,body,params}=ctx;
 const record=await readParty(ctx,type,params.id);
 const contact=record.contacts.find(item=>item.id===params.contactId);
 if(!contact)persistenceFail(C.NOT_FOUND,'Not found.');
 if(SIGN_IN.includes(contact.type)&&body.action!=='retire')staffOnly();
 await services.crmService.updateContact({...actor(auth),contactId:params.contactId,...body});
 return readParty(ctx,type,params.id);
}

const offset=after=>Number.isSafeInteger(after)&&after>0?after:0;
const sliced=(items,after,take)=>({items:items.slice(offset(after),offset(after)+take),next:items.length>offset(after)+take?offset(after)+take:null});
const paged=(result,key,number)=>({items:result[key],next:result.hasMore?number+1:null});

async function listHouseholds({services,auth,after,take}){
 await allowed(services,auth.tenantId,['core'],'read');
 return services.tenantPool.withTransaction(auth.tenantId,async db=>{
  const {rows}=await db.query(`/*api:households*/ SELECT household_id,name,salutation,version FROM crm_households
   WHERE tenant_id=$1 AND ($2::uuid IS NULL OR household_id>$2) ORDER BY household_id LIMIT $3`,[auth.tenantId,after,take+1]);
  return {items:rows.slice(0,take).map(r=>({id:r.household_id,name:r.name,salutation:r.salutation,version:r.version})),next:rows.length>take?rows[take-1].household_id:null};
 },{readOnlySnapshot:true});
}
async function listGifts({services,auth,query,after,take}){
 const result=await services.fundraisingService.listGifts({...actor(auth),...without(query,'limit','cursor'),limit:take,...(after?{cursor:after}:{})});
 return {items:outside(result.gifts),next:result.nextCursor};
}
async function listPledges({services,auth,query,after,take}){
 const pledges=await services.fundraisingService.listPledges({...actor(auth),...without(query,'limit','cursor'),limit:take,offset:offset(after)});
 return {items:outside(pledges),next:pledges.length===take?offset(after)+take:null};
}
// Event pages also carry what the public typed into online registration and the staff history; neither is sent out.
const eventOnly=async(ctx,eventId)=>without(await ctx.services.eventsService.get({auth:ctx.auth,eventId}),'online','publicPage','history');
const eventWrite=(ctx,action,extra={})=>ctx.services.eventsService.mutate({auth:ctx.auth,action,eventId:ctx.params.id,registrationId:ctx.params.registrationId,body:{...ctx.body,requestId:ctx.requestId},...extra});
const volunteerWrite=(ctx,action)=>ctx.services.volunteerService.mutate({auth:ctx.auth,action,opportunityId:ctx.params.id,shiftId:ctx.params.shiftId,signupId:ctx.params.signupId,body:{...ctx.body,requestId:ctx.requestId}});
// The membership service trusts its caller to have checked the whole command, dates against each other included.
const membershipSchemas={enroll,renew,cancel:membershipCancel};
function membershipWrite(ctx,action){
 const checked=membershipSchemas[action].safeParse({...ctx.body,requestId:ctx.requestId});
 if(!checked.success)persistenceFail(C.INVALID,'Check the membership details and dates.');
 return ctx.services.membershipService.mutate({auth:ctx.auth,action,enrollmentId:ctx.params.id,body:checked.data});
}

const functions={people:'core.records',organisations:'core.records',households:'core.households',plans:'membership.plans',memberships:'membership.memberships',
 events:'events.events',registrations:'events.registrations',checkin:'events.checkin',volunteers:'volunteer.opportunities',pledges:'fundraising.pledges',gifts:'fundraising.gifts'};
// The same module entitlement the screen's own routes demand.
const modules={people:'core',organisations:'core',households:'core',plans:'membership',memberships:'membership',
 events:'events',registrations:'events',checkin:'events',volunteers:'volunteer',pledges:'fundraising',gifts:'fundraising'};
const endpoint=(method,path,scope,area,summary,options)=>Object.freeze({method,path:`/api/v1${path}`,scope,functionKey:functions[area],module:modules[area],area,summary,
 query:none,body:null,idempotent:false,status:200,...options});
// The request ID travels in the Idempotency-Key header, so it is left out of the body.
// Rules that compare two fields stay with the service, which checks the whole command again.
const body=schema=>z.object(Object.fromEntries(Object.entries(schema.shape).filter(([key])=>key!=='requestId'))).strict();

const partyEndpoints=(path,type,scope,area,one,create,createSchema,changeSchema)=>[
 endpoint('GET',path,`${scope}.read`,area,`List ${area}`,{query:z.object({...page,...changedSince}).strict(),list:true,run:ctx=>listParties(ctx,type)}),
 endpoint('GET',`${path}/:id`,`${scope}.read`,area,`Read ${one} with contact details`,{run:ctx=>readParty(ctx,type,ctx.params.id)}),
 endpoint('POST',path,`${scope}.write`,area,`Add ${one}`,{body:createSchema,idempotent:true,status:201,run:create}),
 endpoint('PATCH',`${path}/:id`,`${scope}.write`,area,`Correct ${one}`,{body:changeSchema,run:ctx=>updateParty(ctx,type)}),
 endpoint('POST',`${path}/:id/contacts`,`${scope}.write`,area,'Add a contact detail (on an existing record: address or website only)',{body:newContact,idempotent:true,status:201,run:ctx=>addContact(ctx,type)}),
 endpoint('PATCH',`${path}/:id/contacts/:contactId`,`${scope}.write`,area,'Correct, retire or restore a contact detail (an email or phone can only be retired)',{body:contactChange,run:ctx=>changeContact(ctx,type)})
];

export const ENDPOINTS=Object.freeze([
 ...partyEndpoints('/people','person','people','people','a person',createPerson,newPerson,personChange),
 ...partyEndpoints('/organisations','organization','organisations','organisations','an organisation',createOrganisation,newOrganisation,organisationChange),

 endpoint('GET','/households','households.read','households','List households',{query:listed,list:true,run:listHouseholds}),
 endpoint('GET','/households/:id','households.read','households','Read a household and its members',{run:ctx=>ctx.services.householdService.get({auth:ctx.auth,householdId:ctx.params.id})}),
 endpoint('POST','/households','households.write','households','Create a household around one person',{body:householdCreation.omit({householdId:true}).extend({partyId:uuid}),idempotent:true,status:201,
  run:ctx=>{const {partyId,...rest}=ctx.body;return ctx.services.householdService.create({auth:ctx.auth,partyId,body:{...rest,householdId:ctx.requestId}});}}),
 endpoint('PATCH','/households/:id','households.write','households','Rename a household',{body:householdChange,run:ctx=>ctx.services.householdService.update({auth:ctx.auth,householdId:ctx.params.id,body:ctx.body})}),
 endpoint('POST','/households/:id/members','households.write','households','Add a person to a household',{body:addition,run:ctx=>ctx.services.householdService.add({auth:ctx.auth,householdId:ctx.params.id,body:ctx.body})}),
 endpoint('POST','/households/:id/members/:partyId/end','households.write','households','Take a person out of a household',{body:removal,run:ctx=>ctx.services.householdService.remove({auth:ctx.auth,householdId:ctx.params.id,partyId:ctx.params.partyId,body:ctx.body})}),

 endpoint('GET','/membership-plans','memberships.read','plans','List membership plans',{query:listed,list:true,
  run:async ctx=>{const number=ctx.after??1;return paged(outside(await ctx.services.membershipService.plans({auth:ctx.auth,page:number})),'plans',number);}}),
 endpoint('GET','/memberships','memberships.read','memberships','List memberships (25 to a page)',{query:z.object({cursor:page.cursor}).strict(),list:true,
  run:async ctx=>{const number=ctx.after??1;return paged(outside(await ctx.services.membershipService.list({auth:ctx.auth,q:'',page:number})),'enrollments',number);}}),
 endpoint('GET','/memberships/:id','memberships.read','memberships','Read a membership and its history',{run:async ctx=>outside(await ctx.services.membershipService.get({auth:ctx.auth,enrollmentId:ctx.params.id,page:1}))}),
 endpoint('POST','/memberships','memberships.write','memberships','Start a membership',{body:body(enroll),idempotent:true,status:201,run:ctx=>membershipWrite({...ctx,params:{}},'enroll')}),
 endpoint('POST','/memberships/:id/renew','memberships.write','memberships','Renew a membership',{body:body(renew),idempotent:true,run:ctx=>membershipWrite(ctx,'renew')}),
 endpoint('POST','/memberships/:id/cancel','memberships.write','memberships','Cancel a membership',{body:body(membershipCancel),idempotent:true,run:ctx=>membershipWrite(ctx,'cancel')}),

 endpoint('GET','/events','events.read','events','List events',{query:listed,list:true,run:async ctx=>sliced((await ctx.services.eventsService.list({auth:ctx.auth})).events,ctx.after,ctx.take)}),
 endpoint('GET','/events/:id','events.read','events','Read an event, its ticket types and registrations',{run:ctx=>eventOnly(ctx,ctx.params.id)}),
 endpoint('POST','/events','events.write','events','Create an event',{body:body(eventActions.create),idempotent:true,status:201,run:ctx=>eventWrite(ctx,'create')}),
 endpoint('POST','/events/:id/close','events.write','events','Close an event',{body:body(eventActions.close),idempotent:true,run:ctx=>eventWrite(ctx,'close')}),
 endpoint('POST','/events/:id/registrations','events.write','registrations','Register a person',{body:body(eventActions.register),idempotent:true,status:201,run:ctx=>eventWrite(ctx,'register')}),
 endpoint('POST','/events/:id/registrations/:registrationId/cancel','events.write','registrations','Cancel a registration',{body:body(eventActions.cancel),idempotent:true,run:ctx=>eventWrite(ctx,'cancel')}),
 endpoint('POST','/events/:id/registrations/:registrationId/check-in','events.write','checkin','Check a person in',{body:body(eventActions['check-in']),idempotent:true,run:ctx=>eventWrite(ctx,'check-in')}),

 endpoint('GET','/volunteer-opportunities','volunteers.read','volunteers','List volunteer opportunities',{query:listed,list:true,
  run:async ctx=>nativePage(await ctx.services.volunteerService.list({auth:ctx.auth,query:nativeQuery(ctx)}))}),
 endpoint('GET','/volunteer-opportunities/:id','volunteers.read','volunteers','Read a volunteer opportunity',{run:ctx=>ctx.services.volunteerService.get({auth:ctx.auth,opportunityId:ctx.params.id})}),
 endpoint('POST','/volunteer-opportunities','volunteers.write','volunteers','Create a volunteer opportunity',{body:body(volunteerCommands.create),idempotent:true,status:201,run:ctx=>volunteerWrite(ctx,'create')}),
 endpoint('POST','/volunteer-opportunities/:id/close','volunteers.write','volunteers','Close a volunteer opportunity',{body:body(volunteerCommands.close),idempotent:true,run:ctx=>volunteerWrite(ctx,'close')}),
 endpoint('GET','/volunteer-opportunities/:id/shifts','volunteers.read','volunteers','List shifts',{query:listed,list:true,
  run:async ctx=>nativePage(await ctx.services.volunteerService.shifts({auth:ctx.auth,opportunityId:ctx.params.id,query:nativeQuery(ctx)}))}),
 endpoint('POST','/volunteer-opportunities/:id/shifts','volunteers.write','volunteers','Add a shift',{body:body(volunteerCommands.shift),idempotent:true,status:201,run:ctx=>volunteerWrite(ctx,'shift')}),
 endpoint('GET','/volunteer-opportunities/:id/shifts/:shiftId/signups','volunteers.read','volunteers','List who signed up for a shift',{query:listed,list:true,
  run:async ctx=>nativePage(await ctx.services.volunteerService.signups({auth:ctx.auth,opportunityId:ctx.params.id,shiftId:ctx.params.shiftId,query:nativeQuery(ctx)}))}),
 endpoint('POST','/volunteer-opportunities/:id/shifts/:shiftId/signups','volunteers.write','volunteers','Sign a person up',{body:body(volunteerCommands.signup),idempotent:true,status:201,run:ctx=>volunteerWrite(ctx,'signup')}),
 endpoint('POST','/volunteer-opportunities/:id/shifts/:shiftId/signups/:signupId/cancel','volunteers.write','volunteers','Cancel a sign-up',{body:body(volunteerCommands.cancel),idempotent:true,run:ctx=>volunteerWrite(ctx,'cancel')}),

 endpoint('GET','/pledges','pledges.read','pledges','List pledges',{query:z.object({...page,partyId:uuid.optional(),status:z.enum(PLEDGE_STATUSES).optional()}).strict(),list:true,run:listPledges}),
 endpoint('GET','/pledges/:id','pledges.read','pledges','Read a pledge',{run:async ctx=>outside({pledge:await ctx.services.fundraisingService.getPledge({...actor(ctx.auth),pledgeId:ctx.params.id})})}),
 endpoint('POST','/pledges','pledges.write','pledges','Record a pledge (a promise, not money received)',{body:pledgeSchema.omit({pledgeId:true}),idempotent:true,status:201,
  run:async ctx=>outside({pledge:await existingPledge(ctx)??await ctx.services.fundraisingService.createPledge({...ctx.body,pledgeId:ctx.requestId,...actor(ctx.auth)})})}),
 endpoint('PATCH','/pledges/:id','pledges.write','pledges','Change a pledge',{body:pledgeUpdateSchema,run:async ctx=>outside({pledge:await ctx.services.fundraisingService.updatePledge({...ctx.body,pledgeId:ctx.params.id,...actor(ctx.auth)})})}),

 endpoint('GET','/gifts','gifts.read','gifts','List gifts (read only)',{query:z.object({...page,partyId:uuid.optional(),status:z.enum(GIFT_STATUSES).optional(),from:date.optional(),to:date.optional()}).strict(),list:true,run:listGifts}),
 endpoint('GET','/gifts/:id','gifts.read','gifts','Read a gift (read only)',{run:async ctx=>{
  // Only the gift itself. Its history, receipt copies and adjustments are staff records and are not sent out.
  const {gift}=await ctx.services.fundraisingService.getGift({...actor(ctx.auth),giftId:ctx.params.id});
  return outside({gift});
 }})
]);

// The volunteer lists keep their own cursor; ours carries it.
function nativeQuery({after,take}){return {limit:String(take),...(after?{cursor:after}:{})};}
function nativePage(result){
 const {nextCursor,...rest}=result,key=Object.keys(rest).find(name=>Array.isArray(rest[name]));
 return {items:rest[key],next:nextCursor??null};
}
async function existingPledge(ctx){
 try{return await ctx.services.fundraisingService.getPledge({...actor(ctx.auth),pledgeId:ctx.requestId});}
 catch(error){if(error.code===C.NOT_FOUND)return null;throw error;}
}
