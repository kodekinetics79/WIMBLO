// Volunteer applications, qualification types, a person's qualifications and each opportunity's requirements.
// Every record is added, never changed: the newest version is the current one. Whether someone may hold a place
// is decided only by the database function wimblo_crm_volunteer_qualified.
import express from 'express';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {PERSISTENCE_CODES as C,persistenceFail,recordChecksum} from '../persistence/contract.js';
import {currentName,requireUnmerged} from './partyGroup.js';
import {createVolunteerTransaction} from './volunteerRepository.js';
import {cursorScope,decodeCursor,pageOf,readPage} from './volunteerPages.js';

const denied=()=>persistenceFail(C.ISOLATION,'This volunteer action is unavailable.');
const missing=()=>persistenceFail(C.NOT_FOUND,'The person, qualification or application was not found.');
const conflict=message=>persistenceFail(C.CONFLICT,message);
const stale=()=>conflict('This record changed. Reload before trying again.');

const id=z.string().uuid().transform(value=>value.toLowerCase());
const line=(max,min=1)=>z.string().trim().min(min).max(max).regex(/^[^\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+$/u);
const day=z.iso.date().refine(value=>!value.startsWith('0000'));
const version=z.number().int().min(1).max(2147483646);
const request=fields=>z.object({requestId:id,...fields}).strict();
const dates=fields=>request({...fields,validFrom:day,expiresOn:day.nullable()})
 .refine(value=>value.expiresOn===null||value.expiresOn>=value.validFrom);
const commands={
 submit:request({partyId:id}),
 approve:request({expectedVersion:version}),
 decline:request({expectedVersion:version,reason:line(500,3)}),
 createType:request({name:line(160)}),
 updateType:request({expectedVersion:version,name:line(160),active:z.boolean()}),
 verify:dates({typeId:id}),
 renew:dates({expectedVersion:version}),
 revoke:request({expectedVersion:version,reason:line(500,3)}),
 setRequirement:request({expectedVersion:z.number().int().min(0).max(2147483646),required:z.boolean()})
};
const STAFF=['owner','admin','staff'],ADMINS=['owner','admin'];

function parse(schema,input){
 const result=schema.safeParse(input);
 if(!result.success)persistenceFail(C.INVALID,'Check the dates, names and reasons entered.');
 return result.data;
}
function authorize(auth,roles){
 if(!auth?.identityId||!auth.tenantId||auth.tenant?.status!=='active'||auth.membership?.status!=='active'||
    !roles.includes(auth.membership.role))denied();
}

// Rows are only added, so a lost insert means another writer got there first.
async function add(db,sql,args){
 if((await db.query(sql,args)).rowCount!==1)stale();
}

async function requireActivePerson(db,tenantId,partyId){
 await requireUnmerged(db,tenantId,partyId);
 const {rows:[person]}=await db.query(`/*vq:person*/ SELECT (p.party_type='person' AND p.status='active' AND p.import_retired_at IS NULL
   AND NOT person.is_deceased) AS eligible FROM parties p LEFT JOIN people person ON person.tenant_id=p.tenant_id AND person.party_id=p.party_id
  WHERE p.tenant_id=$1 AND p.party_id=$2 FOR SHARE OF p`,[tenantId,partyId]);
 if(!person)missing();
 if(!person.eligible)conflict('Choose an active person.');
}

async function latestType(db,tenantId,typeId){
 const {rows:[type]}=await db.query(`/*vq:type*/ SELECT version,active,name FROM volunteer_qualification_types
  WHERE tenant_id=$1 AND type_id=$2 ORDER BY version DESC LIMIT 1`,[tenantId,typeId]);
 if(!type)missing();
 return type;
}

const insertQualification=(db,tenantId,row)=>add(db,`/*vq:add-qualification*/ INSERT INTO volunteer_qualifications
 (tenant_id,qualification_id,version,type_id,type_version,party_id,action,valid_from,expires_on,reason,request_id,request_sha256,actor_identity_id)
 VALUES ($1,$2,$3,$4,$5,$6,$7,$8::date,$9::date,$10,$11,$12,$13)`,[tenantId,row.id,row.version,row.typeId,row.typeVersion,row.partyId,
 row.action,row.validFrom,row.expiresOn,row.reason??null,row.requestId,row.hash,row.actor]);

async function currentQualification(db,tenantId,qualificationId,expectedVersion){
 const {rows:[latest]}=await db.query(`/*vq:latest*/ SELECT version,type_id,type_version,party_id,action,valid_from::text AS valid_from,
  expires_on::text AS expires_on FROM volunteer_qualifications WHERE tenant_id=$1 AND qualification_id=$2 ORDER BY version DESC LIMIT 1`,
 [tenantId,qualificationId]);
 if(!latest)missing();
 if(latest.version!==expectedVersion)stale();
 return latest;
}

async function decide(ctx,action){
 const {db,tenantId,ids:{applicationId},body,hash,actor}=ctx;
 const {rows:[latest]}=await db.query(`/*vq:application*/ SELECT version,action,party_id FROM volunteer_applications
  WHERE tenant_id=$1 AND application_id=$2 ORDER BY version DESC LIMIT 1`,[tenantId,applicationId]);
 if(!latest)missing();
 if(latest.version!==body.expectedVersion||latest.action!=='submit')stale();
 await add(db,`/*vq:add-application*/ INSERT INTO volunteer_applications
  (tenant_id,application_id,version,party_id,action,reason,request_id,request_sha256,actor_identity_id)
  VALUES ($1,$2,2,$3,$4,$5,$6,$7,$8)`,[tenantId,applicationId,latest.party_id,action,body.reason??null,body.requestId,hash,actor]);
 await ctx.audit('application.'+action,'volunteer_application',applicationId);
 return {id:applicationId,version:2};
}

// name: [who may run it, table holding its receipt, that table's id column, result field, work]
const writes={
 submit:[STAFF,'volunteer_applications','application_id','applicationId',async ctx=>{
  const {db,tenantId,body,hash,actor}=ctx,applicationId=randomUUID();
  await requireActivePerson(db,tenantId,body.partyId);
  const {rows:pending}=await db.query(`/*vq:pending*/ SELECT 1 FROM volunteer_applications a WHERE a.tenant_id=$1 AND a.version=1
   AND a.party_id=ANY(public.wimblo_crm_party_group($2)) AND NOT EXISTS(SELECT 1 FROM volunteer_applications d
    WHERE d.tenant_id=a.tenant_id AND d.application_id=a.application_id AND d.version=2)`,[tenantId,body.partyId]);
  if(pending.length)conflict('This person already has an application waiting for a decision.');
  await add(db,`/*vq:add-application*/ INSERT INTO volunteer_applications
   (tenant_id,application_id,version,party_id,action,request_id,request_sha256,actor_identity_id)
   VALUES ($1,$2,1,$3,'submit',$4,$5,$6)`,[tenantId,applicationId,body.partyId,body.requestId,hash,actor]);
  await ctx.audit('application.submit','volunteer_application',applicationId);
  return {id:applicationId,version:1};
 }],
 approve:[STAFF,'volunteer_applications','application_id','applicationId',ctx=>decide(ctx,'approve')],
 decline:[STAFF,'volunteer_applications','application_id','applicationId',ctx=>decide(ctx,'decline')],
 createType:[ADMINS,'volunteer_qualification_types','type_id','typeId',async ctx=>{
  const {db,tenantId,body,hash,actor}=ctx,typeId=randomUUID();
  await add(db,`/*vq:add-type*/ INSERT INTO volunteer_qualification_types
   (tenant_id,type_id,version,name,active,request_id,request_sha256,actor_identity_id) VALUES ($1,$2,1,$3,true,$4,$5,$6)`,
  [tenantId,typeId,body.name,body.requestId,hash,actor]);
  await ctx.audit('qualification_type.create','volunteer_qualification_type',typeId);
  return {id:typeId,version:1};
 }],
 updateType:[ADMINS,'volunteer_qualification_types','type_id','typeId',async ctx=>{
  const {db,tenantId,ids:{typeId},body,hash,actor}=ctx;
  const type=await latestType(db,tenantId,typeId);
  if(type.version!==body.expectedVersion)stale();
  if(!body.active){
   const {rows}=await db.query(`/*vq:type-required*/ SELECT 1 FROM (SELECT DISTINCT ON (opportunity_id) required FROM volunteer_requirements
     WHERE tenant_id=$1 AND type_id=$2 ORDER BY opportunity_id,version DESC) need WHERE need.required LIMIT 1`,[tenantId,typeId]);
   if(rows.length)conflict('Remove this requirement from every opportunity first.');
  }
  await add(db,`/*vq:add-type*/ INSERT INTO volunteer_qualification_types
   (tenant_id,type_id,version,name,active,request_id,request_sha256,actor_identity_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
  [tenantId,typeId,type.version+1,body.name,body.active,body.requestId,hash,actor]);
  await ctx.audit('qualification_type.update','volunteer_qualification_type',typeId,{active:body.active});
  return {id:typeId,version:type.version+1};
 }],
 verify:[STAFF,'volunteer_qualifications','qualification_id','qualificationId',async ctx=>{
  const {db,tenantId,ids:{partyId},body,hash,actor}=ctx,qualificationId=randomUUID();
  await requireActivePerson(db,tenantId,partyId);
  const type=await latestType(db,tenantId,body.typeId);
  if(!type.active)conflict('This qualification type is no longer used.');
  const {rows:held}=await db.query(`/*vq:held*/ SELECT 1 FROM volunteer_qualifications
   WHERE tenant_id=$1 AND type_id=$2 AND party_id=ANY(public.wimblo_crm_party_group($3)) LIMIT 1`,[tenantId,body.typeId,partyId]);
  if(held.length)conflict('This person already has this qualification. Renew it instead.');
  await insertQualification(db,tenantId,{...body,id:qualificationId,version:1,typeVersion:type.version,partyId,action:'verify',hash,actor});
  await ctx.audit('qualification.verify','volunteer_qualification',qualificationId,{typeId:body.typeId,partyId});
  return {id:qualificationId,version:1};
 }],
 renew:[STAFF,'volunteer_qualifications','qualification_id','qualificationId',async ctx=>{
  const {db,tenantId,ids:{qualificationId},body,hash,actor}=ctx;
  const latest=await currentQualification(db,tenantId,qualificationId,body.expectedVersion);
  const type=await latestType(db,tenantId,latest.type_id);
  if(!type.active)conflict('This qualification type is no longer used.');
  // Only the latest version counts, so a renewal that starts later but leaves no gap keeps the earlier start.
  const {rows:[{early}]}=await db.query(`/*vq:early*/ SELECT $1::date>public.wimblo_crm_workspace_today() AND $1::date<=$2::date+1
    AND $3::date<$1::date AS early WHERE $4::uuid IS NOT NULL`,[body.validFrom,latest.expires_on,latest.valid_from,tenantId]);
  const validFrom=latest.action!=='revoke'&&early?latest.valid_from:body.validFrom;
  await insertQualification(db,tenantId,{...body,validFrom,id:qualificationId,version:latest.version+1,typeId:latest.type_id,
   typeVersion:type.version,partyId:latest.party_id,action:'renew',hash,actor});
  await ctx.audit('qualification.renew','volunteer_qualification',qualificationId,{typeId:latest.type_id,partyId:latest.party_id});
  return {id:qualificationId,version:latest.version+1};
 }],
 revoke:[STAFF,'volunteer_qualifications','qualification_id','qualificationId',async ctx=>{
  const {db,tenantId,ids:{qualificationId},body,hash,actor}=ctx;
  const latest=await currentQualification(db,tenantId,qualificationId,body.expectedVersion);
  if(latest.action==='revoke')stale();
  await insertQualification(db,tenantId,{id:qualificationId,version:latest.version+1,typeId:latest.type_id,typeVersion:latest.type_version,
   partyId:latest.party_id,action:'revoke',validFrom:latest.valid_from,expiresOn:latest.expires_on,reason:body.reason,
   requestId:body.requestId,hash,actor});
  await ctx.audit('qualification.revoke','volunteer_qualification',qualificationId,{typeId:latest.type_id,partyId:latest.party_id});
  return {id:qualificationId,version:latest.version+1};
 }],
 setRequirement:[ADMINS,'volunteer_requirements','opportunity_id','opportunityId',async ctx=>{
  const {db,tenantId,ids:{opportunityId,typeId},body,hash,actor}=ctx;
  const type=await latestType(db,tenantId,typeId);
  const {rows:[prior]}=await db.query(`/*vq:requirement*/ SELECT version FROM volunteer_requirements
   WHERE tenant_id=$1 AND opportunity_id=$2 AND type_id=$3 ORDER BY version DESC LIMIT 1`,[tenantId,opportunityId,typeId]);
  if((prior?.version??0)!==body.expectedVersion)stale();
  if(body.required&&!type.active)conflict('This qualification type is no longer used.');
  await add(db,`/*vq:add-requirement*/ INSERT INTO volunteer_requirements
   (tenant_id,opportunity_id,type_id,version,type_version,required,request_id,request_sha256,actor_identity_id)
   VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[tenantId,opportunityId,typeId,body.expectedVersion+1,type.version,body.required,body.requestId,hash,actor]);
  await ctx.audit('requirement.set','volunteer_opportunity',opportunityId,{typeId,required:body.required});
  return {id:opportunityId,version:body.expectedVersion+1};
 }]
};

// Dates compare as YYYY-MM-DD text. Today is the workspace's own date.
function standing(row,today){
 if(row.action==='revoke')return {state:'revoked',daysLeft:null};
 if(row.expires_on&&row.expires_on<today)return {state:'expired',daysLeft:null};
 if(row.valid_from>today)return {state:'upcoming',daysLeft:null};
 return {state:'valid',daysLeft:row.expires_on?Math.round((Date.parse(row.expires_on)-Date.parse(today))/86400000):null};
}

const DECISION={submit:'pending',approve:'approved',decline:'declined'};
const reads={
 async applications(db,tenantId,{query={}}){
  const {limit,cursor,filters}=readPage(query,['state']);
  const scope=cursorScope('applications',tenantId,null,null,filters);
  const [at,after]=decodeCursor(cursor,scope,['time','id'])??[null,null];
  const action=Object.keys(DECISION).find(key=>DECISION[key]===filters.state)??null;
  const {rows}=await db.query(`/*vq:applications*/ SELECT a.application_id,a.party_id,${currentName('a.party_id','display_name')},
    coalesce(d.action,'submit') AS action,coalesce(d.version,1) AS version,d.reason,a.at,d.at AS decided_at,
    to_char(a.at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS page_at
   FROM volunteer_applications a LEFT JOIN volunteer_applications d ON d.tenant_id=a.tenant_id AND d.application_id=a.application_id AND d.version=2
   WHERE a.tenant_id=$1 AND a.version=1 AND ($2::text IS NULL OR coalesce(d.action,'submit')=$2)
    AND ($3::timestamptz IS NULL OR (a.at<=$3 AND (a.at<$3 OR a.application_id>$4::uuid)))
   ORDER BY a.at DESC,a.application_id LIMIT $5`,[tenantId,action,at,after,limit+1]);
  return pageOf(rows,limit,scope,row=>[row.page_at,row.application_id],row=>({applicationId:row.application_id,partyId:row.party_id,
   displayName:row.display_name,state:DECISION[row.action],version:row.version,reason:row.reason??null,
   submittedAt:new Date(row.at).toISOString(),decidedAt:row.decided_at?new Date(row.decided_at).toISOString():null}));
 },
 // At most 100 types per workspace, so these lists are whole.
 async types(db,tenantId){
  const {rows}=await db.query(`/*vq:types*/ SELECT DISTINCT ON (type_id) type_id,version,name,active FROM volunteer_qualification_types
   WHERE tenant_id=$1 ORDER BY type_id,version DESC`,[tenantId]);
  return {items:rows.map(row=>({typeId:row.type_id,version:row.version,name:row.name,active:row.active}))
   .sort((a,b)=>a.name.localeCompare(b.name))};
 },
 async qualifications(db,tenantId,{partyId}){
  const {rows:[person]}=await db.query(`/*vq:person-name*/ SELECT ${currentName('p.party_id','display_name')} FROM parties p
   WHERE p.tenant_id=$1 AND p.party_id=$2 AND p.party_type='person' AND p.import_retired_at IS NULL`,[tenantId,partyId]);
  if(!person)missing();
  const {rows:[{today}]}=await db.query('/*vq:today*/ SELECT public.wimblo_crm_workspace_today()::text AS today WHERE $1::uuid IS NOT NULL',[tenantId]);
  const {rows}=await db.query(`/*vq:qualifications*/ SELECT q.*,t.name FROM (
    SELECT DISTINCT ON (qualification_id) qualification_id,type_id,version,action,valid_from::text AS valid_from,expires_on::text AS expires_on,reason
    FROM volunteer_qualifications WHERE tenant_id=$1 AND party_id=ANY(public.wimblo_crm_party_group($2))
    ORDER BY qualification_id,version DESC) q
   CROSS JOIN LATERAL (SELECT name FROM volunteer_qualification_types WHERE tenant_id=$1 AND type_id=q.type_id ORDER BY version DESC LIMIT 1) t
   ORDER BY t.name,q.qualification_id`,[tenantId,partyId]);
  return {partyId,displayName:person.display_name,items:rows.map(row=>({qualificationId:row.qualification_id,typeId:row.type_id,name:row.name,
   version:row.version,validFrom:row.valid_from,expiresOn:row.expires_on??null,reason:row.reason??null,...standing(row,today)}))};
 },
 // Every type in use or already required here, so the screen can show one list to tick.
 async requirements(db,tenantId,{opportunityId}){
  const {rows:found}=await db.query(`/*vq:opportunity*/ SELECT 1 FROM volunteer_opportunities WHERE tenant_id=$1 AND opportunity_id=$2`,
   [tenantId,opportunityId]);
  if(!found.length)missing();
  const {rows}=await db.query(`/*vq:requirements*/ SELECT t.type_id,t.name,coalesce(r.version,0) AS version,coalesce(r.required,false) AS required
   FROM (SELECT DISTINCT ON (type_id) type_id,name,active FROM volunteer_qualification_types WHERE tenant_id=$1 ORDER BY type_id,version DESC) t
   LEFT JOIN LATERAL (SELECT version,required FROM volunteer_requirements
     WHERE tenant_id=$1 AND opportunity_id=$2 AND type_id=t.type_id ORDER BY version DESC LIMIT 1) r ON true
   WHERE t.active OR r.required ORDER BY t.name,t.type_id`,[tenantId,opportunityId]);
  return {items:rows.map(row=>({typeId:row.type_id,name:row.name,version:row.version,required:row.required}))};
 }
};

export function createVolunteerQualificationService({tenantPool,moduleService,auditService}){
 const run=createVolunteerTransaction({tenantPool,moduleService,auditService});
 const read=name=>async({auth,query,...ids})=>{
  authorize(auth,STAFF);
  const parsed=Object.fromEntries(Object.entries(ids).map(([key,value])=>[key,parse(id,value)]));
  return run(auth,'read',(db,tenantId)=>reads[name](db,tenantId,{...parsed,query}));
 };
 const write=name=>async({auth,body:input,...targets})=>{
  const [roles,table,column,field,work]=writes[name];
  authorize(auth,roles);
  const body=parse(commands[name],input);
  const ids=Object.fromEntries(Object.entries(targets).filter(([,value])=>value!==undefined).map(([key,value])=>[key,parse(id,value)]));
  const hash=recordChecksum({action:name,ids,body});
  return run(auth,'write',async(db,tenantId,actor)=>{
   const {requestId}=body;
   const {rows:[prior]}=await db.query(`/*vq:request*/ SELECT actor_identity_id,request_sha256,${column} AS id,version
    FROM ${table} WHERE tenant_id=$1 AND request_id=$2`,[tenantId,requestId]);
   if(prior&&(prior.actor_identity_id!==actor||prior.request_sha256!==hash))conflict('The request ID has already been used.');
   if(ids.opportunityId){
    const {rows}=await db.query(`/*vq:opportunity*/ SELECT 1 FROM volunteer_opportunities WHERE tenant_id=$1 AND opportunity_id=$2`,
     [tenantId,ids.opportunityId]);
    if(!prior&&!rows.length)missing();
   }
   const audit=(action,targetType,targetId,details={})=>auditService.recordInTransaction(db,{
    tenantId,actorIdentityId:actor,auditSession:auth,transactionKey:requestId,action:'volunteer.'+action,targetType,targetId,details});
   const done=prior??await work({db,tenantId,actor,body,ids,hash,audit});
   return {requestId,[field]:done.id,...(ids.partyId?{partyId:ids.partyId}:{}),version:done.version,replayed:Boolean(prior)};
  });
 };
 return Object.freeze(Object.fromEntries([...Object.keys(reads).map(name=>[name,read(name)]),
  ...Object.keys(writes).map(name=>[name,write(name)])]));
}

function noQuery(req,res,next){
 if(Object.keys(req.query).length)persistenceFail(C.INVALID,'Unexpected volunteer query.');
 next();
}

export function installVolunteerQualificationRoutes(app,{service,requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule}){
 const router=express.Router();
 const paged=[requireTenantSession,requireModule('volunteer','read')];
 const read=[...paged,noQuery];
 const write=[requireTenantSession,requireCsrf,requireRecentAuthentication,requireModule('volunteer','write'),noQuery];
 const get=name=>async(req,res)=>res.json(await service[name]({auth:req.productionSession,...req.params,
  ...(name==='applications'?{query:req.query}:{})}));
 const change=(name,created)=>async(req,res)=>{
  const result=await service[name]({auth:req.productionSession,...req.params,body:req.body});
  res.status(created&&!result.replayed?201:200).json(result);
 };
 router.get('/applications',...paged,get('applications'));
 router.post('/applications',...write,change('submit',true));
 router.post('/applications/:applicationId/approve',...write,change('approve'));
 router.post('/applications/:applicationId/decline',...write,change('decline'));
 router.get('/qualification-types',...read,get('types'));
 router.post('/qualification-types',...write,change('createType',true));
 router.put('/qualification-types/:typeId',...write,change('updateType'));
 router.get('/people/:partyId/qualifications',...read,get('qualifications'));
 router.post('/people/:partyId/qualifications',...write,change('verify',true));
 router.post('/qualifications/:qualificationId/renew',...write,change('renew'));
 router.post('/qualifications/:qualificationId/revoke',...write,change('revoke'));
 router.get('/opportunities/:opportunityId/requirements',...read,get('requirements'));
 router.put('/opportunities/:opportunityId/requirements/:typeId',...write,change('setRequirement'));
 app.use('/api/volunteer',router);
}
