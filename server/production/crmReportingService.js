import {salesScale} from '../../shared/salesMoney.js';
import {hasManagerGrant,requireCurrentGrant} from './crmManagerGrants.js';
import {randomUUID} from 'node:crypto';
import {dueTasksDefinition} from '../../shared/dueTasksReport.js';
import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
import {createSensitiveAuditService} from './sensitiveAuditService.js';
import {CAPABILITY_CATALOG} from './moduleService.js';
import {ENGAGEMENT_DATASETS} from './reportDatasets/engagement.js';
import {PAYMENT_MARKETING_DATASETS} from './reportDatasets/paymentsMarketing.js';
import {MEMBERSHIP_SERVICE_DATASETS} from './reportDatasets/membershipService.js';
import {refuseStaleSignIn} from './recentSignIn.js';
import {inGroup,requireUnmerged} from './partyGroup.js';

const READ_ROLES=new Set(['owner','admin','staff','viewer']);
const WRITE_ROLES=new Set(['owner','admin','staff']);
const EXPORT_ROLES=new Set(['owner','admin']);
// Only export roles may pull a dataset out in bulk. Everyone else gets an on-screen preview, so executeReport cannot stand in for an export that skips the role check.
const VIEW_ROW_CAP=100;
// plainDate marks true SQL date columns; every other 'date' field is a timestamptz compared as a UTC day. An 'id' field is a uuid (eq/neq only).
// A dataset flagged datePlain has a SQL date as its range/dashboard column, so those windows use plain ::date comparisons.
const field=(column,type,plainDate=false)=>Object.freeze({column,type,plainDate});
// Money stays on the record it was recorded on, so filtering by a person covers every record merged into them.
const donorField=column=>Object.freeze({column,type:'id',plainDate:false,person:true});
// Resolve units before filtering, sorting and limiting. Only fixed server
// identifiers and validated ISO codes enter these expressions. PostgreSQL
// numeric multiplication preserves trailing zeros even for large integers.
const currencyList=digits=>Intl.supportedValuesOf('currency')
 .filter(code=>/^[A-Z]{3}$/.test(code)&&salesScale(code)===digits)
 .map(code=>"'"+code+"'").join(',')||'NULL';
const centsCondition=`currency_scale IS NULL AND currency IN (${currencyList(2)})`;
const salesSource=(raw,exact)=>spec=>{
 const fields=Object.values(spec.fields).map(field=>field.column).filter(column=>column!==raw&&column!==exact);
 return `(SELECT tenant_id,${spec.id},${fields.join(',')},
   CASE WHEN ${centsCondition} THEN ${raw} END AS ${raw},
   CASE WHEN ${centsCondition} THEN currency||' '||(${raw}*0.01)::text
    WHEN currency_scale=0 AND currency IN (${currencyList(0)}) THEN currency||' '||${raw}::text
    WHEN currency_scale=3 AND currency IN (${currencyList(3)}) THEN currency||' '||(${raw}*0.001)::text
   END AS ${exact}
   FROM ${spec.table} WHERE tenant_id=$1) AS ${spec.table}`;
};

// Who may do what with a dataset is declared on the dataset itself, and requireDataset is the only reader of it.
//  readRoles/exportRoles: who sees rows on screen and who pulls them out in bulk.
//  recentAuth: every use needs a recent sign-in. savable/schedulable: whether a definition or a result may be kept.
//  module: the pack that owns the table (null for core). requiresEnabled (optional): a paused module refuses every
//  use, as that module's own screen does, instead of staying readable. source: the FROM clause every query of the dataset reads,
//  a fixed server string (or a function of the spec) that keeps tenant_id and the dataset's date column.
const ROLES=Object.freeze([...READ_ROLES]);
const roleList=(value,within)=>Array.isArray(value)&&value.every(role=>within.includes(role));
const flag=value=>typeof value==='boolean';
const name=value=>typeof value==='string'&&value.length>0;
const FIELD_TYPES=['text','integer','date','id'];
const validFields=fields=>Boolean(fields)&&Object.keys(fields).length>0&&Object.values(fields).every(spec=>name(spec?.column)&&FIELD_TYPES.includes(spec.type));
const DECLARATIONS={table:name,id:name,date:name,fields:validFields,
 readRoles:value=>roleList(value,ROLES)&&value.length>0,exportRoles:(value,spec)=>roleList(value,spec.readRoles),recentAuth:flag,savable:flag,
 // A stored schedule result is a lasting copy that is prepared with nobody signed in.
 schedulable:(value,spec)=>flag(value)&&!(value&&spec.recentAuth),
 requiresEnabled:value=>value===undefined||flag(value),datePlain:value=>value===undefined||flag(value),
 adminOnlyColumn:value=>value===undefined||name(value),
 // Columns, such as a test-only marker, that every result and file carries.
 fixedColumns:(value,spec)=>value===undefined||(Array.isArray(value)&&new Set(value).size===value.length&&value.every(field=>Object.hasOwn(spec.fields,field))),
 // CSV header words by field; a column without one is headed by its key.
 csvHeaders:(value,spec)=>value===undefined||Object.entries(value).every(([field,words])=>Object.hasOwn(spec.fields,field)&&typeof words==='string'&&words.trim().length>0),
 module:value=>value===null||CAPABILITY_CATALOG.some(pack=>pack.code===value),source:value=>name(value)||typeof value==='function'};
// Takes one group of specs per dataset file, so a key declared twice stops start-up instead of replacing the first.
export function defineReportDatasets(...groups){
 const datasets={};
 for(const [key,spec] of groups.flatMap(Object.entries)){
  const invalid=declaration=>new TypeError(`Report dataset ${key} has a missing or invalid ${declaration} declaration.`);
  if(Object.hasOwn(datasets,key))throw new TypeError(`Report dataset ${key} is declared twice.`);
  for(const [declaration,valid] of Object.entries(DECLARATIONS))if(!valid(spec[declaration],spec))throw invalid(declaration);
  // A misspelled declaration would otherwise be dropped without a word.
  for(const declaration of Object.keys(spec))if(!Object.hasOwn(DECLARATIONS,declaration))throw new TypeError(`Report dataset ${key} has an unknown ${declaration} declaration.`);
  const source=typeof spec.source==='function'?spec.source(spec):spec.source;
  if(!name(source))throw invalid('source');
  // Copies, so nothing that still holds the declared objects can widen a dataset later.
  const fields=Object.fromEntries(Object.entries(spec.fields).map(([field,{column,type,plainDate=false,person}])=>[field,Object.freeze({column,type,plainDate,...(person?{person}:{})})]));
  datasets[key]=Object.freeze({...spec,source,readRoles:Object.freeze([...spec.readRoles]),exportRoles:Object.freeze([...spec.exportRoles]),fixedColumns:Object.freeze([...spec.fixedColumns??[]]),fields:Object.freeze(fields)});
 }
 return Object.freeze(datasets);
}
const open=(source,module=null)=>({source,module,readRoles:ROLES,exportRoles:['owner','admin'],recentAuth:false,savable:true,schedulable:true});
// A new dataset file exports specs in this shape: import it above and name it in the groups after this one.
export const REPORT_DATASETS=defineReportDatasets({
 parties:{table:'parties',id:'party_id',date:'created_at',...open('parties'),fields:{displayName:field('display_name','text'),status:field('status','text'),createdAt:field('created_at','date')}},
 leads:{table:'leads',id:'lead_id',date:'created_at',...open(salesSource('expected_value_cents','expected_value_text'),'sales'),fields:{source:field('source','text'),status:field('status','text'),expectedValueCents:field('expected_value_cents','integer'),expectedValueText:field('expected_value_text','text'),currency:field('currency','text'),probability:field('probability','integer'),expectedCloseDate:field('expected_close_date','date',true),createdAt:field('created_at','date')}},
 opportunities:{table:'opportunities',id:'opportunity_id',date:'created_at',...open(salesSource('amount_cents','amount_text'),'sales'),fields:{name:field('name','text'),status:field('status','text'),amountCents:field('amount_cents','integer'),amountText:field('amount_text','text'),currency:field('currency','text'),probability:field('probability','integer'),expectedCloseDate:field('expected_close_date','date',true),createdAt:field('created_at','date')}},
 tasks:{table:'crm_tasks',id:'task_id',date:'created_at',...open('crm_tasks'),fields:{title:field('title','text'),status:field('status','text'),dueAt:field('due_at','date'),completedAt:field('completed_at','date'),createdAt:field('created_at','date')}},
 activities:{table:'crm_activities',id:'activity_id',date:'occurred_at',...open('crm_activities'),fields:{activityType:field('activity_type','text'),summary:field('summary','text'),occurredAt:field('occurred_at','date'),createdAt:field('created_at','date')}},
 gifts:{table:'fundraising_gifts',id:'gift_id',date:'gift_date',datePlain:true,...open('fundraising_gifts','fundraising'),fields:{giftType:field('gift_type','text'),paymentMethod:field('payment_method','text'),giftKind:field('gift_kind','text'),status:field('status','text'),currency:field('currency','text'),externalRef:field('external_ref','text'),amountCents:field('amount_cents','integer'),giftDate:field('gift_date','date',true),acknowledgedOn:field('acknowledged_on','date',true),partyId:donorField('party_id'),campaignId:field('campaign_id','id'),pledgeId:field('pledge_id','id'),createdAt:field('created_at','date')}},
 pledges:{table:'fundraising_pledges',id:'pledge_id',date:'start_date',datePlain:true,...open('fundraising_pledges','fundraising'),fields:{name:field('name','text'),status:field('status','text'),frequency:field('frequency','text'),amountCents:field('amount_cents','integer'),installments:field('installments','integer'),currency:field('currency','text'),startDate:field('start_date','date',true),partyId:donorField('party_id'),campaignId:field('campaign_id','id'),designationId:field('designation_id','id'),createdAt:field('created_at','date')}},
 grants:{table:'grant_applications',id:'grant_id',date:'application_deadline',datePlain:true,...open('grant_applications','grants'),fields:{name:field('name','text'),stage:field('stage','text'),currency:field('currency','text'),externalRef:field('external_ref','text'),requestedCents:field('requested_cents','integer'),awardedCents:field('awarded_cents','integer'),applicationDeadline:field('application_deadline','date',true),submittedOn:field('submitted_on','date',true),decisionDate:field('decision_date','date',true),awardPeriodStart:field('award_period_start','date',true),awardPeriodEnd:field('award_period_end','date',true),funderPartyId:donorField('funder_party_id'),createdAt:field('created_at','date')}},
 grant_milestones:{table:'grant_milestones',id:'milestone_id',date:'due_date',datePlain:true,adminOnlyColumn:'admin_only',...open('grant_milestones','grants'),fields:{name:field('name','text'),kind:field('kind','text'),status:field('status','text'),dueDate:field('due_date','date',true),completedOn:field('completed_on','date',true),grantId:field('grant_id','id'),ownerIdentityId:field('owner_identity_id','id'),createdAt:field('created_at','date')}}
},ENGAGEMENT_DATASETS,PAYMENT_MARKETING_DATASETS,MEMBERSHIP_SERVICE_DATASETS);
export const DATASET_MODULE=Object.freeze(Object.fromEntries(Object.entries(REPORT_DATASETS).flatMap(([key,{module}])=>module?[[key,module]]:[])));
const OPERATORS=new Set(['eq','neq','contains','gte','lte']);
// int4 columns. The other integer fields are bigint, where any safe integer fits.
const INT4_COLUMNS=new Set(['probability','installments']);
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fail=message=>persistenceFail(PERSISTENCE_CODES.INVALID,message);
const exactKeys=(object,allowed)=>{for(const key of Object.keys(object))if(!allowed.has(key))fail('Report definition contains an unknown key.');};
const knownKey=(fields,key)=>typeof key==='string'&&Object.hasOwn(fields,key);
// The longest period any report covers, checked here and by the cross-module reports.
export const REPORT_RANGE_MESSAGE='Report date range exceeds 366 days.';
export const reportRangeTooLong=(from,to)=>Date.parse(`${to}T00:00:00Z`)-Date.parse(`${from}T00:00:00Z`)>366*86_400_000;
const isoDate=value=>{
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value)||value.startsWith('0000-'))return false;
 const date=new Date(value);
 return !Number.isNaN(date.getTime())&&date.toISOString().slice(0,10)===value;
};

export function validateReportDefinition(input,datasets=REPORT_DATASETS){
 if(!input||typeof input!=='object'||Array.isArray(input))fail('Report definition is required.');
 exactKeys(input,new Set(['dataset','columns','filters','sort','dateRange']));
 if(!knownKey(datasets,input.dataset))fail('Report dataset is invalid.');
 const spec=datasets[input.dataset];
 if(!Array.isArray(input.columns)||input.columns.length<1||input.columns.length>20||new Set(input.columns).size!==input.columns.length)fail('Report columns are invalid.');
 for(const field of input.columns)if(!knownKey(spec.fields,field))fail('Report field is invalid.');
 const filters=input.filters??[];if(!Array.isArray(filters)||filters.length>10)fail('Report filter limit was exceeded.');
 const normalizedFilters=filters.map(filter=>{
  if(!filter||typeof filter!=='object'||Array.isArray(filter))fail('Report filter is invalid.');
  exactKeys(filter,new Set(['field','operator','value']));
  if(!knownKey(spec.fields,filter.field)||!OPERATORS.has(filter.operator))fail('Report filter is invalid.');
  const fieldSpec=spec.fields[filter.field];
  const valid=fieldSpec.type==='text'
   ? ['eq','neq','contains'].includes(filter.operator)&&typeof filter.value==='string'
   : fieldSpec.type==='id'
    ? ['eq','neq'].includes(filter.operator)&&typeof filter.value==='string'&&UUID.test(filter.value)
    : fieldSpec.type==='integer'
    ? ['eq','neq','gte','lte'].includes(filter.operator)&&Number.isSafeInteger(filter.value)&&(!INT4_COLUMNS.has(fieldSpec.column)||(filter.value>=-2147483648&&filter.value<=2147483647))
    : ['eq','neq','gte','lte'].includes(filter.operator)&&isoDate(filter.value);
  if(!valid)fail('Report filter type or operator is invalid.');
  if(typeof filter.value==='string'&&filter.value.length>500)fail('Report filter is too long.');
  return {field:filter.field,operator:filter.operator,value:filter.value};
 });
 let sort=null;if(input.sort!==undefined){if(!input.sort||typeof input.sort!=='object'||Array.isArray(input.sort))fail('Report sort is invalid.');exactKeys(input.sort,new Set(['field','direction']));if(!knownKey(spec.fields,input.sort.field)||!['asc','desc'].includes(input.sort.direction))fail('Report sort is invalid.');sort={field:input.sort.field,direction:input.sort.direction};}
 let dateRange=null;if(input.dateRange!==undefined){const range=input.dateRange;if(!range||typeof range!=='object'||Array.isArray(range))fail('Report date range is invalid.');exactKeys(range,new Set(['from','to']));if(!isoDate(range.from)||!isoDate(range.to))fail('Report date range is invalid.');if(range.to<range.from||reportRangeTooLong(range.from,range.to))fail(REPORT_RANGE_MESSAGE);dateRange={from:range.from,to:range.to};}
 // A dataset's fixed columns go into every result and file, whether or not the caller asked for them.
 const fixed=spec.fixedColumns.filter(field=>!input.columns.includes(field));
 return {dataset:input.dataset,columns:[...fixed,...input.columns],filters:normalizedFilters,...(sort?{sort}:{}),...(dateRange?{dateRange}:{})};
}

// Report and dashboard day boundaries are UTC days, independent of the DB session TimeZone.
const utcDayStart=index=>`(($${index}::date)::timestamp AT TIME ZONE 'UTC')`;
const utcDayEnd=index=>`((($${index}::date)+1)::timestamp AT TIME ZONE 'UTC')`;
const escapeLike=value=>value.replace(/[\\%_]/g,'\\$&');
// The dataset's own date column: a SQL date compares as plain dates (last day inclusive); a timestamptz compares as UTC days.
const rangeExpression=(spec,from,to)=>spec.datePlain?`${spec.date}>=$${from}::date AND ${spec.date}<=$${to}::date`:`${spec.date}>=${utcDayStart(from)} AND ${spec.date}<${utcDayEnd(to)}`;
function dateExpression(fieldSpec,operator,index){
 const column=fieldSpec.column;
 if(fieldSpec.plainDate)return operator==='eq'?`${column}>=$${index}::date AND ${column}<($${index}::date + INTERVAL '1 day')`:operator==='neq'?`(${column}<$${index}::date OR ${column}>=($${index}::date + INTERVAL '1 day'))`:operator==='gte'?`${column}>=$${index}::date`:`${column}<($${index}::date + INTERVAL '1 day')`;
 return operator==='eq'?`${column}>=${utcDayStart(index)} AND ${column}<${utcDayEnd(index)}`:operator==='neq'?`(${column}<${utcDayStart(index)} OR ${column}>=${utcDayEnd(index)})`:operator==='gte'?`${column}>=${utcDayStart(index)}`:`${column}<${utcDayEnd(index)}`;
}

// A dataset with adminOnlyColumn hides rows flagged admin-only from every role except owner and admin. The predicate is appended last, after tenant_id=$1 and every user filter.
const hidesAdminOnly=(spec,actorRole)=>Boolean(spec.adminOnlyColumn)&&!EXPORT_ROLES.has(actorRole);
export const isWorkDataset=dataset=>dataset==='tasks'||dataset==='activities';

// Work can belong to a party or to Sales. Apply visibility before counting,
// sorting or limiting. Recheck the tenant's lifecycle in the query snapshot.
async function workFilter(moduleService,session,tenantId,dataset,action,delegated=false){
 if(!isWorkDataset(dataset))return '';
 const table=REPORT_DATASETS[dataset].table;
 const sales=!delegated&&(await moduleService.authorize({tenantId,code:'sales',action},session))?.allowed===true;
 const commercial=sales?` OR (s.subject_type IN ('lead','opportunity') AND EXISTS (
    SELECT 1 FROM wimblo_platform.tenant_modules m WHERE m.tenant_id=s.tenant_id
    AND m.module_key='sales' AND m.state IN ('enabled','suspended','retiring')))`:'';
 return `EXISTS (SELECT 1 FROM crm_subjects s WHERE s.tenant_id=${table}.tenant_id
   AND s.subject_id=${table}.subject_id AND (s.subject_type='party'${commercial}))`;
}

function compile(definition,{datasets,limit=1001,actorRole,visibility}={}){
 const def=validateReportDefinition(definition,datasets),spec=datasets[def.dataset],values=[],where=[];
 values.push(null);where.push('tenant_id=$1');
 if(isWorkDataset(def.dataset)){
  if(!visibility)fail('Work report scope is required.');
  where.push(visibility);
 }
 for(const filter of def.filters){
  const fieldSpec=spec.fields[filter.field],column=fieldSpec.column,index=values.push(filter.operator==='contains'?escapeLike(filter.value):filter.value);
  where.push(fieldSpec.type==='date'?dateExpression(fieldSpec,filter.operator,index):fieldSpec.person?`${filter.operator==='eq'?'':'NOT '}${inGroup(column,index)}`:fieldSpec.type==='id'?`${column}${filter.operator==='eq'?'=':'<>'}$${index}::uuid`:filter.operator==='eq'?`${column}=$${index}`:filter.operator==='neq'?`${column}<>$${index}`:filter.operator==='contains'?`${column} ILIKE '%' || $${index} || '%' ESCAPE '\\'`:filter.operator==='gte'?`${column}>=$${index}`:`${column}<=$${index}`);
 }
 if(def.dateRange){const from=values.push(def.dateRange.from),to=values.push(def.dateRange.to);where.push(rangeExpression(spec,from,to));}
 // Plain date columns are read as ISO text so the Node process time zone can never shift a calendar date.
 const selected=[`${spec.id} AS _id`,...def.columns.map(name=>{const {column,type,plainDate}=spec.fields[name];return type==='date'&&plainDate?`to_char(${column},'YYYY-MM-DD') AS ${column}`:`${column} AS ${column}`;})];
 const sortField=def.sort&&spec.fields[def.sort.field],sortColumn=sortField&&(sortField.type==='date'&&sortField.plainDate?`${spec.table}.${sortField.column}`:sortField.column);
 const order=def.sort?`${sortColumn} ${def.sort.direction.toUpperCase()}, ${spec.id}`:`${spec.id}`;
 if(hidesAdminOnly(spec,actorRole))where.push(`NOT ${spec.adminOnlyColumn}`);
 const bound=values.push(limit);
 return {definition:def,sql:`SELECT ${selected.join(',')} FROM ${spec.source} WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT $${bound}`,values};
}

const mapReport=row=>({reportId:row.report_id,name:row.name,dataset:row.dataset,definition:row.definition,version:Number(row.version),createdAt:row.created_at,updatedAt:row.updated_at});
const mapRow=(spec,row)=>{const out={};for(const [name,{column,type}] of Object.entries(spec.fields))if(Object.hasOwn(row,column)){const value=row[column];out[name]=type==='integer'&&value!==null?Number(value):value;}return out;};

// The one gate on a dataset. Every path that reads, keeps or hands out its rows or saved definitions asks here:
// execute, save, update, list, dashboard, export, and a schedule's create, run and result.
const ACTIONS={read:{module:'read'},write:{module:'write',needs:'savable'},export:{module:'export'},
 schedule:{module:'write',needs:'schedulable'},job:{module:'job',needs:'schedulable'},result:{module:'read',needs:'schedulable'}};
// The window of sessionService.isRecent, which the route guard uses. A test keeps the two together.
export const RECENT_AUTH_MS=15*60_000;
const signedInRecently=({auditSession:session,actorIdentityId,tenantId},clock)=>Boolean(session?.recentAuthenticatedAt)&&
 session.identityId===actorIdentityId&&session.tenantId===tenantId&&
 new Date(clock()).getTime()-new Date(session.recentAuthenticatedAt).getTime()<=RECENT_AUTH_MS;
export function roleAllows(input,dataset,action,datasets=REPORT_DATASETS){
 const spec=datasets[dataset],{actorRole}=input;
 // Delegated staff export: hasManagerGrant limits it to people, tasks and activities.
 const delegated=action==='export'&&actorRole==='staff'&&spec.readRoles.includes(actorRole)&&hasManagerGrant(input.auditSession,'export',dataset);
 const roles=action==='export'?spec.exportRoles:spec.readRoles;
 return delegated||(roles.includes(actorRole)&&(action!=='write'||WRITE_ROLES.has(actorRole)));
}
export async function requireDataset(input,dataset,action,{datasets=REPORT_DATASETS,allows,clock=()=>new Date()}={}){
 if(!knownKey(ACTIONS,action)||!knownKey(datasets,dataset))fail('Report dataset is invalid.');
 const spec=datasets[dataset],rule=ACTIONS[action];
 if(!roleAllows(input,dataset,action,datasets))persistenceFail(PERSISTENCE_CODES.ISOLATION,'An authorized reporting role is required.');
 if(rule.needs&&!spec[rule.needs])fail(rule.needs==='savable'?'This report cannot be saved.':'This report cannot be scheduled.');
 if(spec.recentAuth&&!signedInRecently(input,clock))refuseStaleSignIn();
 for(const code of ['core',...(spec.module?[spec.module]:[])])if(!await allows(code,spec.requiresEnabled?'write':rule.module))persistenceFail(PERSISTENCE_CODES.ISOLATION,'Reporting capability is unavailable.');
 return spec;
}

export const formulaSafeText=value=>{const text=String(value??'');return /^[\s]*[=+\-@]/.test(text)||/^[\t\r\n]/.test(text)?`'${text}`:text;};
const quote=value=>{const text=String(value??'');return /[",\r\n]/.test(text)?`"${text.replaceAll('"','""')}"`:text;};
export function csvFromRows(rows,columns,{maxRows=10000,maxBytes=10*1024*1024,headers={}}={}){
 if(!Array.isArray(rows)||rows.length>maxRows)fail('CSV export row limit was exceeded.');
 const lines=[columns.map(column=>quote(headers[column]??column)).join(',')];
 // A timestamp is written as UTC; String(date) would use the server's time zone.
 const cell=value=>typeof value==='number'?value:formulaSafeText(value instanceof Date?value.toISOString():value);
 for(const row of rows)lines.push(columns.map(column=>quote(cell(row[column]))).join(','));
 const csv=`${lines.join('\r\n')}\r\n`;if(Buffer.byteLength(csv,'utf8')>maxBytes)fail('CSV export byte limit was exceeded.');return {csv,rowCount:rows.length};
}

export function createCrmReportingService({tenantPool,moduleService,auditService=null,clock=()=>new Date(),datasets=REPORT_DATASETS}={}){
 if(!tenantPool||typeof tenantPool.withTenantSession!=='function'||!moduleService||typeof moduleService.authorize!=='function')fail('Reporting dependencies are required.');
 const exportPool=typeof tenantPool.withTransaction==='function'?tenantPool:null;
 const audit=auditService??(exportPool?createSensitiveAuditService({tenantPool:exportPool,clock}):null);
 const moduleAllows=(tenantId,session)=>async(code,action)=>(await moduleService.authorize({tenantId,code,action},session))?.allowed;
 const gate=(input,dataset,action,session)=>requireDataset(input,dataset,action,{datasets,clock,allows:moduleAllows(input.tenantId,session)});
 const parseDefinition=input=>validateReportDefinition(input.definition,datasets);
 // alongside runs in the same tenant session as the report, with the rows found and the scope they were read under.
 async function executeReport(input,alongside){const definition=parseDefinition(input),spec=await gate(input,definition.dataset,'read');
  const {rows}=await tenantPool.withTenantSession(input.tenantId,async session=>{
   const visibility=await workFilter(moduleService,session,input.tenantId,definition.dataset,'read');
   const compiled=compile(definition,{datasets,actorRole:input.actorRole,visibility});
   compiled.values[0]=input.tenantId;
   const result=await session.query(compiled.sql,compiled.values);
   if(alongside)await alongside(session,result.rows,visibility);
   return result;
  });
  const cap=spec.exportRoles.includes(input.actorRole)?1000:VIEW_ROW_CAP,truncated=rows.length>cap;return {dataset:definition.dataset,rows:rows.slice(0,cap).map(row=>mapRow(spec,row)),truncated};}
 // Due tasks name the record they are about. A name is read under the same visibility test as its task, so it never
 // reaches a caller who could not read the task. A lead or opportunity task is about that record's person or
 // organization, and a merged record is named for the one that survived.
 async function dueTasks({through,...input}){
  let found=[],records=new Map();
  const report=await executeReport({...input,definition:dueTasksDefinition(through)},async(session,rows,visibility)=>{
   found=rows.map(row=>row._id);
   const {rows:named}=await session.query(`SELECT crm_tasks.task_id,shown.party_id,shown.display_name
     FROM crm_tasks
     JOIN crm_subjects subject ON subject.tenant_id=crm_tasks.tenant_id AND subject.subject_id=crm_tasks.subject_id
     LEFT JOIN leads lead ON lead.tenant_id=subject.tenant_id AND lead.lead_id=subject.lead_id
     LEFT JOIN opportunities opportunity ON opportunity.tenant_id=subject.tenant_id AND opportunity.opportunity_id=subject.opportunity_id
     JOIN parties recorded ON recorded.tenant_id=subject.tenant_id AND recorded.party_id=COALESCE(subject.party_id,lead.party_id,opportunity.party_id)
     JOIN parties shown ON shown.tenant_id=recorded.tenant_id AND shown.party_id=CASE WHEN recorded.status='merged'
       THEN (public.wimblo_crm_party_group(recorded.party_id))[1] ELSE recorded.party_id END
     WHERE crm_tasks.tenant_id=$1 AND crm_tasks.task_id=ANY($2::uuid[]) AND ${visibility}`,[input.tenantId,found]);
   records=new Map(named.map(row=>[row.task_id,{id:row.party_id,name:row.display_name}]));
  });
  return {...report,rows:report.rows.map((row,index)=>({...row,record:records.get(found[index])}))};
 }
 // A report may keep naming a record that was merged away. A person filter that adds one is refused with the current record.
 async function refuseEarlierRecords(tenantId,definition,kept=[]){
  const added=definition.filters.filter(filter=>datasets[definition.dataset].fields[filter.field].person&&!kept.includes(filter.value));
  if(added.length)await tenantPool.withTenantSession(tenantId,async session=>{
   for(const filter of added)await requireUnmerged(session,tenantId,filter.value);
  });
 }
 async function saveReport(input){const definition=parseDefinition(input);await gate(input,definition.dataset,'write');await refuseEarlierRecords(input.tenantId,definition);const reportId=input.reportId??randomUUID(),name=String(input.name??'').trim();if(!name||name.length>200)fail('Report name is invalid.');const now=new Date(clock()).toISOString();const {rows:[row]}=await tenantPool.withTenantSession(input.tenantId,session=>session.query(`/*report:insert*/ INSERT INTO crm_saved_reports(tenant_id,report_id,name,kind,dataset,definition,owner_identity_id,created_at,updated_at) VALUES($1,$2,$3,'report',$4,$5::jsonb,$6,$7,$7) RETURNING tenant_id,report_id,name,dataset,definition,state,version,created_at,updated_at`,[input.tenantId,reportId,name,definition.dataset,JSON.stringify(definition),input.actorIdentityId,now]));return mapReport(row);}
 async function updateReport(input){
  const definition=parseDefinition(input);if(!UUID.test(input.reportId)||!Number.isSafeInteger(input.expectedVersion)||input.expectedVersion<1)fail('Report update identity is invalid.');
  const current=await tenantPool.withTenantSession(input.tenantId,async session=>(await session.query(`/*report:current*/ SELECT report_id,dataset,definition,version,state FROM crm_saved_reports WHERE tenant_id=$1 AND report_id=$2 AND state='active'`,[input.tenantId,input.reportId])).rows[0]);
  if(!current)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Saved report was not found.');
  // A role that may not read this report is told what it would hear for one that does not exist.
  if(knownKey(datasets,current.dataset)&&!roleAllows(input,current.dataset,'read',datasets))persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Saved report was not found.');
  await gate(input,current.dataset,'write');if(definition.dataset!==current.dataset)await gate(input,definition.dataset,'write');
  await refuseEarlierRecords(input.tenantId,definition,(current.definition?.filters??[]).map(filter=>filter.value));
  const name=String(input.name??'').trim();if(!name||name.length>200)fail('Report name is invalid.');const now=new Date(clock()).toISOString();
  const {rows:[row]}=await tenantPool.withTenantSession(input.tenantId,session=>session.query(`/*report:update*/ UPDATE crm_saved_reports SET name=$3,dataset=$4,definition=$5::jsonb,version=version+1,updated_at=$6 WHERE tenant_id=$1 AND report_id=$2 AND version=$7 AND dataset=$8 AND state='active' RETURNING tenant_id,report_id,name,dataset,definition,state,version,created_at,updated_at`,[input.tenantId,input.reportId,name,definition.dataset,JSON.stringify(definition),now,input.expectedVersion,current.dataset]));
  if(!row)persistenceFail(PERSISTENCE_CODES.CONFLICT,'Saved report version conflict.');return mapReport(row);
 }
 async function listReports(input){
  if(!READ_ROLES.has(input.actorRole))persistenceFail(PERSISTENCE_CODES.ISOLATION,'An authorized reporting role is required.');
  const limit=input.limit===undefined?50:input.limit;if(!Number.isSafeInteger(limit)||limit<1||limit>100)fail('Report list limit is invalid.');
  const core=await moduleService.authorize({tenantId:input.tenantId,code:'core',action:'read'});if(!core?.allowed)persistenceFail(PERSISTENCE_CODES.ISOLATION,'Reporting capability is unavailable.');
  // Saved names and definitions on a dataset closed to this reader, by role, module or sign-in age, are left out.
  const answers=new Map([['core:read',true]]),ask=moduleAllows(input.tenantId);
  const allows=async(code,action)=>{const key=`${code}:${action}`;if(!answers.has(key))answers.set(key,await ask(code,action));return answers.get(key);};
  const hidden=[];
  for(const dataset of Object.keys(datasets)){
   try{await requireDataset(input,dataset,'read',{datasets,clock,allows});}
   catch(error){if(error.code!==PERSISTENCE_CODES.ISOLATION)throw error;hidden.push(dataset);}
  }
  const {before}=input;
  if(before!==undefined&&(typeof before!=='string'||!UUID.test(before)))fail('Invalid saved report cursor.');
  const visible="tenant_id=$1 AND state='active' AND dataset<>ALL($3::text[]) AND kind='report'";
  const select=`SELECT report_id,name,dataset,definition,version,created_at,updated_at FROM crm_saved_reports WHERE ${visible}`;
  const order='ORDER BY updated_at DESC, report_id LIMIT $2';
  // Keep the cursor and page in a single snapshot. The left join distinguishes
  // an exhausted page from an absent or no-longer-visible report.
  const sql=before?`/*report:list*/ WITH anchor AS (
    SELECT updated_at AS stamp,report_id AS boundary FROM crm_saved_reports WHERE ${visible} AND report_id=$4
   ) SELECT page.* FROM anchor LEFT JOIN LATERAL (
    ${select} AND (updated_at<stamp OR (updated_at=stamp AND report_id>boundary)) ${order}
   ) page ON true ORDER BY page.updated_at DESC,page.report_id`:`/*report:list*/ ${select} ${order}`;
  const args=[input.tenantId,limit+1,hidden];
  if(before)args.push(before);
  const {rows}=await tenantPool.withTenantSession(input.tenantId,session=>session.query(sql,args));
  if(before&&!rows.length)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Saved report not found.');
  if(before&&rows[0].report_id===null)return {reports:[],hasMore:false};
  return {reports:rows.slice(0,limit).map(mapReport),hasMore:rows.length>limit};
 }
 async function dashboard(input){const dataset=input.dataset??'opportunities';if(!knownKey(datasets,dataset))fail('Dashboard dataset is invalid.');validateReportDefinition({dataset,columns:[Object.keys(datasets[dataset].fields)[0]],dateRange:{from:input.from,to:input.to}},datasets);const spec=await gate(input,dataset,'read');
  const {rows:[row]}=await tenantPool.withTenantSession(input.tenantId,async session=>{
   const visibility=await workFilter(moduleService,session,input.tenantId,dataset,'read');
   return session.query(`SELECT COUNT(*)::int AS total FROM ${spec.source} WHERE tenant_id=$1 AND ${rangeExpression(spec,2,3)}${visibility?' AND '+visibility:''}${hidesAdminOnly(spec,input.actorRole)?` AND NOT ${spec.adminOnlyColumn}`:''}`,[input.tenantId,input.from,input.to]);
  });
  return {dataset,total:Number(row?.total??0)};}
 async function exportReport(input){
  const {actorRole,actorIdentityId,tenantId,auditSession}=input;
  const delegated=actorRole==='staff';
  const refuse=()=>persistenceFail(PERSISTENCE_CODES.ISOLATION,'An authorized export role is required.');
  if(auditSession?.membership?.role&&auditSession.membership.role!==actorRole)refuse();
  if(delegated){
   if(!hasManagerGrant(auditSession,'export',input.definition?.dataset)||actorIdentityId!==auditSession.identityId||
      tenantId!==auditSession.tenantId||!audit?.assertActor||!exportPool)refuse();
  }else if(!EXPORT_ROLES.has(actorRole))refuse();
  const definition=parseDefinition(input);
  if(!delegated)await gate(input,definition.dataset,'export');
  const generate=async session=>{
   if(delegated){
    await audit.assertActor(session,tenantId,actorIdentityId,auditSession);
    await requireCurrentGrant(session,auditSession,'export');
    await gate(input,definition.dataset,'export',session);
   }
   const visibility=await workFilter(moduleService,session,tenantId,definition.dataset,'export',delegated);
   const compiled=compile(definition,{datasets,limit:10001,actorRole:input.actorRole,visibility});compiled.values[0]=input.tenantId;
   const {rows}=await session.query(compiled.sql,compiled.values);
   if(rows.length>10000)fail('CSV export row limit was exceeded.');
   const spec=datasets[definition.dataset];
   return {...csvFromRows(rows.map(row=>mapRow(spec,row)),definition.columns,{headers:spec.csvHeaders}),filename:`wimblo-${definition.dataset}.csv`};
  };
  if(audit){
   const {result}=await audit.run({tenantId:input.tenantId,actorIdentityId:input.actorIdentityId,action:'export.report.generated',targetType:'report_dataset',targetId:definition.dataset,details:{dataset:definition.dataset,columns:definition.columns},auditSession:input.auditSession,write:generate});
   return result;
  }
  return tenantPool.withTenantSession(input.tenantId,generate);
 }
 return Object.freeze({executeReport,dueTasks,saveReport,updateReport,listReports,dashboard,exportReport});
}
