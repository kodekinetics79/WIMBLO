import {randomUUID} from 'node:crypto';
import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
import {createSensitiveAuditService} from './sensitiveAuditService.js';

const implementation={
 available:(evidence)=>Object.freeze({status:'available',...evidence}),
 unavailable:(operatorAction)=>Object.freeze({status:'unavailable',operatorAction,migrations:Object.freeze([]),routes:Object.freeze([]),tables:Object.freeze([]),ui:Object.freeze([]),e2e:null})
};
const entry=(code,name,dependencies=[],evidence=implementation.unavailable('Operator implementation and acceptance review are required before this capability can be offered.'))=>{
 const status=evidence.status;
 return Object.freeze({code,name,version:1,dependencies:Object.freeze(dependencies),implementationStatus:status,implementation:Object.freeze({
  ...evidence,
  ...(Array.isArray(evidence.migrations)?{migrations:Object.freeze([...evidence.migrations])}:{}),
  ...(Array.isArray(evidence.routes)?{routes:Object.freeze([...evidence.routes])}:{}),
  ...(Array.isArray(evidence.tables)?{tables:Object.freeze([...evidence.tables])}:{}),
  ...(Array.isArray(evidence.ui)?{ui:Object.freeze([...evidence.ui])}:{})
 })});
};
export const CAPABILITY_CATALOG=Object.freeze([
 entry('core','CRM Core',[],implementation.available({
  migrations:['1-22'],routes:['/api/crm/*','/api/auth/*','/api/modules/*'],tables:['parties','people','organizations','contact_points','relationships','crm_*'],
  ui:['src/production/CrmWorkspace.jsx','src/production/RelationshipWorkspace.jsx'],e2e:'tests/e2e/product.spec.mjs'
 })),
 entry('sales','Sales',['core'],implementation.available({
  migrations:['14'],routes:['/api/crm/pipelines','/api/crm/leads','/api/crm/opportunities'],tables:['pipelines','pipeline_stages','leads','opportunities','opportunity_stage_events'],
  ui:['src/production/PipelineBoard.jsx'],e2e:'tests/e2e/product.spec.mjs'
 })),
 entry('marketing','Marketing',['core']),
 entry('service','Service',['core'],implementation.available({
  migrations:['34'],routes:['/api/service/*'],tables:['service_queues','service_sla_policies','service_cases','service_case_assignments','service_case_notes','service_case_sla_events','service_case_events'],
  ui:['src/production/ServiceWorkspace.jsx'],e2e:'tests/e2e/product.spec.mjs'
 })),entry('events','Events',['core']),entry('membership','Membership',['core'],implementation.available({
  migrations:['33'],routes:['/api/membership/*'],tables:['membership_plans','membership_plan_versions','membership_terms','membership_status_events','membership_renewal_offers','membership_payment_links','membership_events'],
  ui:['src/production/MembershipWorkspace.jsx'],e2e:'tests/e2e/product.spec.mjs'
 })),
 entry('fundraising','Fundraising',['core'],implementation.available({
  migrations:['17','22','24','25','26','27','28'],routes:['/api/fundraising/*'],tables:['fundraising_settings','fundraising_campaigns','fundraising_designations','fundraising_gifts','fundraising_pledges','fundraising_receipts','fundraising_events'],
  ui:['src/production/FundraisingWorkspace.jsx'],e2e:'tests/e2e/product.spec.mjs'
 })),
 entry('grants','Grants',['core'],implementation.available({
  migrations:['23','28'],routes:['/api/grants/*'],tables:['grant_applications','grant_documents','grant_milestones','grant_gift_links','grant_events'],
  ui:['src/production/GrantsWorkspace.jsx'],e2e:'tests/e2e/product.spec.mjs'
 })),
 entry('volunteer','Volunteer',['core']),entry('payments','Payments',['core']),entry('intelligence','Intelligence',['core'])
]);
const ACTIONS=new Set(['read','export','write','job','admin']);
const reason=value=>{const out=typeof value==='string'?value.trim():'';if(out.length<3||out.length>500)persistenceFail(PERSISTENCE_CODES.INVALID,'A reason between 3 and 500 characters is required.');return out;};

export function createModuleService({tenantPool,catalog=CAPABILITY_CATALOG,auditService=null,clock=()=>new Date()}={}){
 if(!tenantPool||typeof tenantPool.withTenantSession!=='function'||typeof tenantPool.withTransaction!=='function')persistenceFail(PERSISTENCE_CODES.INVALID,'A tenant PostgreSQL pool is required.');
 const codes=new Set();for(const item of catalog){if(!item||!item.code||codes.has(item.code))persistenceFail(PERSISTENCE_CODES.INVALID,'Capability catalog contains a duplicate or invalid code.');codes.add(item.code);if(!Number.isInteger(item.version)||item.version<1||!Array.isArray(item.dependencies))persistenceFail(PERSISTENCE_CODES.INVALID,`Capability ${item.code} has an invalid contract.`);}
 for(const item of catalog)for(const dependency of item.dependencies)if(!codes.has(dependency))persistenceFail(PERSISTENCE_CODES.INVALID,`Capability ${item.code} has unknown dependency ${dependency}.`);
 const audit=auditService;
 const byCode=new Map(catalog.map(item=>[item.code,Object.freeze({...item,dependencies:Object.freeze([...item.dependencies]),implementation:item.implementation??implementation.unavailable('Implementation evidence is missing.'),implementationStatus:item.implementationStatus??item.implementation?.status??'unavailable'})]));
 const known=code=>{const item=byCode.get(code);if(!item)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,`Unknown capability pack: ${code}.`);return item;};
 const at=()=>new Date(clock()).toISOString();
 const map=row=>row?{tenantId:row.tenant_id,code:row.module_key,state:row.state,config:row.config??{},version:Number(row.version),enabledAt:row.enabled_at,updatedAt:row.updated_at}:null;
 // Explicit tenant predicate: row-level security is the second line of defence, not the only one.
 // snapshot() lets the last row per code decide authorization, so an unscoped read must never be possible.
 const readRowsFrom=(session,tenantId)=>session.query('/*module:list*/ SELECT tenant_id,module_key,state,config,version,enabled_at,updated_at FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 ORDER BY module_key',[tenantId]).then(result=>result.rows.map(map));
 const readRows=tenantId=>tenantPool.withTenantSession(tenantId,session=>readRowsFrom(session,tenantId));
 const lockLifecycle=(session,tenantId)=>session.query("/*module:lifecycle-lock*/ SELECT pg_advisory_xact_lock(hashtextextended('wimblo:module:' || $1::text,0))",[tenantId]);
 const snapshot=rows=>{const saved=new Map(rows.map(row=>[row.code,row]));return [...byCode.values()].map(item=>{const admitted=item.implementationStatus==='available';return {...item,...(saved.get(item.code)??{code:item.code,state:'disabled',config:{},version:0,enabledAt:null,updatedAt:null}),capabilities:admitted?capabilities(saved.get(item.code)?.state??'disabled'):[],unavailableReason:admitted?null:item.implementation?.operatorAction??'Capability implementation is unavailable.'};});};
 async function list(tenantId){return snapshot(await readRows(tenantId)).map(item=>({...item,tenantId:item.tenantId??tenantId}));}
 const capabilities=state=>state==='enabled'?['read','export','write','job','admin']:['suspended','retiring'].includes(state)?['read','export']:[];
 async function current(session,tenantId,code){const {rows}=await session.query('/*module:get*/ SELECT tenant_id,module_key,state,config,version,enabled_at,updated_at FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key=$2 FOR UPDATE',[tenantId,code]);return map(rows[0]);}
 async function write(session,{tenantId,code,state,config={},eventType,actorIdentityId=null,details={}}){const time=at();if(audit&&actorIdentityId)await audit.recordInTransaction(session,{tenantId,actorIdentityId:actorIdentityId,action:`access.module.${eventType}`,targetType:'module',targetId:code,details});const {rows}=await session.query(`/*module:upsert*/ INSERT INTO wimblo_platform.tenant_modules(tenant_id,module_key,state,config,enabled_at,updated_at) VALUES($1,$2,$3,$4::jsonb,CASE WHEN $3='enabled' THEN $5::timestamptz END,$5::timestamptz) ON CONFLICT(tenant_id,module_key) DO UPDATE SET state=excluded.state,config=excluded.config,version=wimblo_platform.tenant_modules.version+1,enabled_at=CASE WHEN excluded.state='enabled' THEN COALESCE(wimblo_platform.tenant_modules.enabled_at,excluded.enabled_at) ELSE wimblo_platform.tenant_modules.enabled_at END,updated_at=excluded.updated_at RETURNING tenant_id,module_key,state,config,version,enabled_at,updated_at`,[tenantId,code,state,JSON.stringify(config),time]);await session.query('/*module:event*/ INSERT INTO wimblo_platform.module_events(tenant_id,event_id,module_key,event_type,actor_identity_id,details,at) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7::timestamptz)',[tenantId,randomUUID(),code,eventType,actorIdentityId,JSON.stringify(details),time]);return map(rows[0]);}
 const checkVersion=(row,expected)=>{const actual=row?.version??0;if(!Number.isSafeInteger(expected)||expected!==actual)persistenceFail(PERSISTENCE_CODES.CONFLICT,`Capability version conflict; expected ${expected}, current ${actual}.`);};

 async function enable({tenantId,code,expectedVersion,reason:why,actorIdentityId=null,auditSession=null}){const item=known(code),whyText=reason(why);try{if(item.implementationStatus!=='available')persistenceFail(PERSISTENCE_CODES.CONFLICT,`Capability admission is incomplete for ${code}: ${item.implementation?.operatorAction??'implementation evidence is unavailable'}`);if(typeof item.admission==='function')await item.admission({tenantId,code});}catch(error){await tenantPool.withTransaction(tenantId,async session=>{await lockLifecycle(session,tenantId);const row=await current(session,tenantId,code);checkVersion(row,expectedVersion);await write(session,{tenantId,code,state:'disabled',eventType:'enable_failed',actorIdentityId,details:{reason:error.message,requestedReason:whyText,implementationStatus:item.implementationStatus}});});throw error;}return tenantPool.withTransaction(tenantId,async session=>{if(audit&&actorIdentityId)await audit.assertActor(session,tenantId,actorIdentityId,auditSession);await lockLifecycle(session,tenantId);const rows=snapshot(await readRowsFrom(session,tenantId)),missing=item.dependencies.filter(dep=>rows.find(row=>row.code===dep)?.state!=='enabled');if(missing.length)persistenceFail(PERSISTENCE_CODES.CONFLICT,`Capability dependency is not enabled: ${missing.join(', ')}.`);const row=await current(session,tenantId,code);checkVersion(row,expectedVersion);if(row?.state==='enabled')return {...row,implementationStatus:item.implementationStatus,implementation:item.implementation};return {...await write(session,{tenantId,code,state:'enabled',eventType:'enabled',actorIdentityId,details:{reason:whyText,catalogVersion:item.version,implementationStatus:item.implementationStatus}}),implementationStatus:item.implementationStatus,implementation:item.implementation};});}
 async function transition({tenantId,code,expectedVersion,reason:why,actorIdentityId=null,auditSession=null,to,eventType,allowed}){known(code);const whyText=reason(why);return tenantPool.withTransaction(tenantId,async session=>{if(audit&&actorIdentityId)await audit.assertActor(session,tenantId,actorIdentityId,auditSession);await lockLifecycle(session,tenantId);const rows=snapshot(await readRowsFrom(session,tenantId)),dependants=rows.filter(item=>item.state==='enabled'&&item.dependencies.includes(code)).map(item=>item.code);if(dependants.length)persistenceFail(PERSISTENCE_CODES.CONFLICT,`Capability has enabled dependents: ${dependants.join(', ')}.`);const row=await current(session,tenantId,code);checkVersion(row,expectedVersion);if(!row||!allowed.includes(row.state))persistenceFail(PERSISTENCE_CODES.CONFLICT,`Capability cannot move to ${to} from ${row?.state??'absent'}.`);return write(session,{tenantId,code,state:to,config:row.config,eventType,actorIdentityId,details:{reason:whyText}});});}
 const suspend=input=>transition({...input,to:'suspended',eventType:'suspended',allowed:['enabled']});
 async function beginRetirement(input){if(input.dependencyReview!==true)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Dependency review is required before retirement.');if(input.exportReview!==true)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Export and retention review is required before retirement.');return transition({...input,to:'retiring',eventType:'retirement_started',allowed:['enabled','suspended']});}
 const disable=input=>transition({...input,to:'disabled',eventType:'disabled',allowed:['retiring']});
 async function authorize({tenantId,code,action}){known(code);if(!ACTIONS.has(action))persistenceFail(PERSISTENCE_CODES.INVALID,'Unknown capability action.');const row=(await list(tenantId)).find(item=>item.code===code);return {allowed:row.capabilities.includes(action),state:row.state,code,action,version:row.version};}
 return Object.freeze({list,enable,suspend,beginRetirement,disable,authorize});
}

export function requireModule(code,action){
 return async(req,res,next)=>{try{const service=req.moduleService||req.app?.locals?.moduleService,result=await service.authorize({tenantId:req.tenantId||req.productionSession?.tenantId,code,action});if(!result.allowed)return res.status(403).json({error:'Capability is unavailable for this action.',code:'MODULE_UNAVAILABLE',module:code,state:result.state});req.moduleAuthorization=result;next();}catch(error){next(error);}};
}
