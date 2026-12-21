import {createHmac,randomBytes,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {PERSISTENCE_CODES,assertTenantId,persistenceFail} from '../persistence/contract.js';
import {createControlRepository} from './controlRepository.js';
import {createCrmRepository} from './crmRepository.js';
import {createModuleService} from './moduleService.js';

// Operator-run tenant provisioning. Everything happens on ONE admin-pool session inside ONE transaction. The existing
// module service, CRM repository and control repository are reused through session-bound views of that transaction, so
// their SQL and invariants (module lifecycle lock + event row, default-pipeline validation, invitation digest, audit)
// are not duplicated here.

export const APPROVED_REGIONS=Object.freeze(['us-east-1','us-east-2','us-west-1','us-west-2','ca-central-1','ca-west-1']);
export const PROVISIONING_ACTION='tenant.provisioned';
export const DEFAULT_INVITATION_TTL_MS=7*24*60*60*1000;
export const DEFAULT_PIPELINE=Object.freeze({
 name:'Sales pipeline',
 stages:Object.freeze([
  {name:'Prospect',kind:'open',probability:10},{name:'Qualified',kind:'open',probability:25},{name:'Proposal',kind:'open',probability:50},
  {name:'Negotiation',kind:'open',probability:75},{name:'Won',kind:'won',probability:100},{name:'Lost',kind:'lost',probability:0}
 ])
});

const validTimezone=value=>{try{new Intl.DateTimeFormat('en',{timeZone:value});return true;}catch{return false;}};
const uuid=z.string().uuid();
const inputSchema=z.strictObject({
 tenantName:z.string().trim().min(1).max(200),
 slug:z.string().trim().regex(/^[a-z0-9](?:[a-z0-9-]{1,61})[a-z0-9]$/,'must be 3-63 lower-case letters, digits or hyphens, not starting or ending with a hyphen'),
 ownerEmail:z.string().trim().toLowerCase().max(320).regex(/^[^\s@]+@[^\s@]+$/,'must be an email address'),
 databaseRegion:z.enum(APPROVED_REGIONS),
 storageRegion:z.enum(APPROVED_REGIONS),
 displayTimezone:z.string().trim().min(1).max(64).refine(validTimezone,'must be an IANA time zone').optional(),
 defaultCurrency:z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/,'must be a three-letter currency code').optional(),
 idempotencyKey:z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/,'must be 8-128 safe characters').refine(value=>!value.startsWith('slug:'),'must not start with slug:').optional()
});
const actorSchema=z.strictObject({identityId:uuid.nullable().optional(),label:z.string().trim().min(1).max(120).optional()}).nullable().optional();

const invalid=message=>persistenceFail(PERSISTENCE_CODES.INVALID,message);
const conflict=message=>persistenceFail(PERSISTENCE_CODES.CONFLICT,message);
function parse(schema,value,label){
 const result=schema.safeParse(value);
 if(result.success)return result.data;
 // Field paths and rule text only: never echo submitted values.
 invalid(`Tenant provisioning ${label} is invalid: ${result.error.issues.map(issue=>`${issue.path.join('.')||'input'} ${issue.message}`).join('; ')}`);
}

export const deriveInvitationSecret=sessionSecret=>createHmac('sha256',sessionSecret).update('wimblo/invitation-signing/v1').digest('base64url');

// Same token format the identity service issues and verifies: base64url(claims).hmac. Only its sha256 digest is stored.
function mintOwnerToken({secret,invitationId,tenantId,email,expiresAt}){
 const claims={invitationId,tenantId,email,role:'owner',expiresAt,nonce:randomBytes(32).toString('base64url')};
 const payload=Buffer.from(JSON.stringify(claims),'utf8').toString('base64url');
 return `${payload}.${createHmac('sha256',Buffer.from(secret,'utf8')).update(payload,'utf8').digest('base64url')}`;
}

// The shared transaction stays owned by this service: nested BEGIN/COMMIT/ROLLBACK from reused repositories are no-ops.
const TRANSACTION_CONTROL=new Set(['BEGIN','COMMIT','ROLLBACK']);
const boundSession=session=>({query:(sql,values)=>TRANSACTION_CONTROL.has(sql)?Promise.resolve({rows:[],rowCount:0}):session.query(sql,values)});

function replayResult(row){
 const details=row.details??{};
 return {
  created:false,tenantId:row.tenant_id,slug:details.slug,name:row.name,idempotencyKey:details.idempotencyKey,modules:details.modules??['core'],
  defaultPipelineId:details.defaultPipelineId??null,
  owner:{mode:details.ownerMode??null,identityId:details.ownerIdentityId??null,membershipId:details.ownerMembershipId??null,invitationId:details.invitationId??null},
  ownerInvitation:null
 };
}

/**
 * @param {object} args
 * @param {{withAdminSession:(fn:(session:{query:Function})=>Promise<any>)=>Promise<any>}} args.adminPool
 * @param {object} args.input  strict: tenantName, slug, ownerEmail, databaseRegion, storageRegion, displayTimezone?, defaultCurrency?, idempotencyKey?
 * @param {()=>Date|number|string} [args.clock]
 * @param {{identityId?:string|null,label?:string}|null} [args.actor]  operator; identityId is required when the owner must be invited
 * @param {()=>string} [args.idFactory]
 * @param {string|null} [args.invitationSecret]  signing secret of the identity service; required only when the owner must be invited
 * @param {number} [args.invitationTtlMs]
 * @returns {Promise<{created:boolean,tenantId:string,slug:string,name:string,idempotencyKey:string,modules:string[],defaultPipelineId:string|null,
 *   owner:{mode:'invitation'|'existing_identity'|null,identityId:string|null,membershipId:string|null,invitationId:string|null},
 *   ownerInvitation:{invitationId:string,token:string,expiresAt:string}|null}>}
 */
export async function provisionTenant({adminPool,input,clock=()=>new Date(),actor=null,idFactory=randomUUID,invitationSecret=null,invitationTtlMs=DEFAULT_INVITATION_TTL_MS}={}){
 if(!adminPool||typeof adminPool.withAdminSession!=='function')invalid('An administrative PostgreSQL pool is required.');
 if(typeof clock!=='function'||typeof idFactory!=='function')invalid('Clock and id factory must be functions.');
 const data=parse(inputSchema,input,'input'),operator=parse(actorSchema,actor,'actor')??{};
 if(invitationSecret!==null&&invitationSecret!==undefined&&(typeof invitationSecret!=='string'||Buffer.byteLength(invitationSecret,'utf8')<32))invalid('Tenant provisioning invitation signing secret must contain at least 32 bytes.');
 if(!Number.isSafeInteger(invitationTtlMs)||invitationTtlMs<60_000)invalid('Invitation lifetime must be at least one minute.');

 const explicitKey=data.idempotencyKey??null,effectiveKey=explicitKey??`slug:${data.slug}`;
 const actorIdentityId=operator.identityId??null,label=operator.label??'operator';
 const startedAt=new Date(clock());
 if(Number.isNaN(startedAt.getTime()))invalid('Clock returned an invalid time.');
 const at=startedAt.toISOString();

 return adminPool.withAdminSession(async session=>{
  await session.query('BEGIN');
  try{
   const result=await provisionWithin({session,data,explicitKey,effectiveKey,actorIdentityId,label,at,clock,idFactory,invitationSecret,invitationTtlMs});
   await session.query('COMMIT');
   return result;
  }catch(error){await session.query('ROLLBACK').catch(()=>{});throw error;}
 });
}

async function provisionWithin({session,data,explicitKey,effectiveKey,actorIdentityId,label,at,clock,idFactory,invitationSecret,invitationTtlMs}){
 // Serialize concurrent provisioning of the same slug (and key). Slug first, always, so two callers cannot deadlock.
 await session.query("/*tenant-provision:lock*/ SELECT pg_advisory_xact_lock(hashtextextended($1::text,0))",[`wimblo:tenant-provision:slug:${data.slug}`]);
 if(explicitKey)await session.query("/*tenant-provision:lock*/ SELECT pg_advisory_xact_lock(hashtextextended($1::text,0))",[`wimblo:tenant-provision:key:${explicitKey}`]);

 // Deliberately cross-tenant: it only reads provisioning audit rows to find an earlier run of this slug or key.
 const {rows:existing}=await session.query(
  `/*tenant-provision:lookup*/ SELECT a.tenant_id,t.name,a.details FROM wimblo_platform.control_audit a JOIN tenants t ON t.tenant_id=a.tenant_id
   WHERE a.action='${PROVISIONING_ACTION}' AND (a.details->>'slug'=$1 OR a.details->>'idempotencyKey'=$2)`,[data.slug,effectiveKey]);
 const bySlug=existing.find(row=>row.details?.slug===data.slug),byKey=existing.find(row=>row.details?.idempotencyKey===effectiveKey);
 if(bySlug&&(!explicitKey||bySlug.details.idempotencyKey===explicitKey))return replayResult(bySlug);
 if(bySlug)conflict('Tenant slug is already provisioned under a different idempotency key.');
 if(byKey)conflict('Idempotency key was already used to provision a different tenant slug.');

 const tenantId=assertTenantId(idFactory());
 const control=createControlRepository({pool:{withAdminSession:fn=>fn(boundSession(session))},clock});
 const onlyThisTenant=id=>{if(assertTenantId(id)!==tenantId)persistenceFail(PERSISTENCE_CODES.ISOLATION,'Tenant provisioning may only write the tenant it is creating.');};
 const tenantPool={
  withTenantSession:async(id,fn)=>{onlyThisTenant(id);return fn(boundSession(session));},
  withTransaction:async(id,fn)=>{onlyThisTenant(id);return fn(boundSession(session));}
 };

 await session.query(
  `INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region,status,created_at) VALUES($1,$2,'north-america',$3,$4,'active',$5::timestamptz)`,
  [tenantId,data.tenantName,data.databaseRegion,data.storageRegion,at]);

 // Owner: reuse an existing global identity, otherwise invite. No password is ever written here.
 const {rows:[identity]}=await session.query(
  '/*tenant-provision:owner-identity*/ SELECT identity_id,status FROM wimblo_platform.global_identities WHERE normalized_email=$1 FOR SHARE',[data.ownerEmail]);
 if(identity&&identity.status!=='active')conflict('The owner identity for that email is not active.');
 if(actorIdentityId){
  const {rows:[operatorRow]}=await session.query("/*tenant-provision:actor*/ SELECT identity_id FROM wimblo_platform.global_identities WHERE identity_id=$1 AND status='active'",[actorIdentityId]);
  if(!operatorRow)invalid('The operator identity was not found or is not active.');
 }
 if(!identity&&!actorIdentityId)invalid('Inviting a new owner requires an existing active operator identity.');

 let owner,ownerInvitation=null;
 if(identity){
  const membership=await control.createMembership({membershipId:idFactory(),tenantId,identityId:identity.identity_id,role:'owner',status:'active',actorIdentityId});
  owner={mode:'existing_identity',identityId:identity.identity_id,membershipId:membership.membershipId,invitationId:null};
 }else{
  // Match ownerAcceptance after normalization. Existing identities and replays never enter this branch.
  if(!z.string().max(320).email().safeParse(data.ownerEmail).success)invalid('ownerEmail must be a valid email address for first-owner setup.');
  if(!invitationSecret)invalid('Inviting a new owner requires the invitation signing secret.');
  const invitationId=idFactory(),expiresAt=new Date(new Date(at).getTime()+invitationTtlMs).toISOString();
  const token=mintOwnerToken({secret:invitationSecret,invitationId,tenantId,email:data.ownerEmail,expiresAt});
  const invitation=await control.createInvitation({invitationId,tenantId,token,email:data.ownerEmail,role:'owner',createdBy:actorIdentityId,expiresAt});
  owner={mode:'invitation',identityId:null,membershipId:null,invitationId:invitation.invitationId};
  ownerInvitation={invitationId:invitation.invitationId,token,expiresAt:invitation.expiresAt};
 }

 // Core module through the real module service: lifecycle lock, upsert and module_events row, expected version 0.
 const modules=createModuleService({tenantPool,clock});
 await modules.enable({tenantId,code:'core',expectedVersion:0,reason:'Tenant provisioning',actorIdentityId});
 const settings={...(data.displayTimezone?{displayTimezone:data.displayTimezone}:{}),...(data.defaultCurrency?{defaultCurrency:data.defaultCurrency}:{})};
 if(Object.keys(settings).length)await session.query(
  '/*tenant-provision:module-settings*/ UPDATE wimblo_platform.tenant_modules SET config=config||$3::jsonb WHERE tenant_id=$1 AND module_key=$2',[tenantId,'core',JSON.stringify(settings)]);

 const pipeline=await createCrmRepository({tenantPool,clock}).ensureDefaultPipeline({
  tenantId,pipelineId:idFactory(),name:DEFAULT_PIPELINE.name,stages:DEFAULT_PIPELINE.stages.map((stage,index)=>({...stage,stageId:idFactory(),position:index+1}))});

 const details={
  slug:data.slug,idempotencyKey:effectiveKey,name:data.tenantName,modules:['core'],operator:label,ownerMode:owner.mode,ownerIdentityId:owner.identityId,
  ownerMembershipId:owner.membershipId,invitationId:owner.invitationId,defaultPipelineId:pipeline.pipelineId,settings,
  regions:{database:data.databaseRegion,storage:data.storageRegion}
 };
 await control.appendAudit({tenantId,identityId:owner.identityId,actorIdentityId,action:PROVISIONING_ACTION,targetType:'tenant',targetId:tenantId,details,at});

 return {created:true,tenantId,slug:data.slug,name:data.tenantName,idempotencyKey:effectiveKey,modules:['core'],defaultPipelineId:pipeline.pipelineId,owner,ownerInvitation};
}
