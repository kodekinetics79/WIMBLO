import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {PERSISTENCE_CODES} from '../server/persistence/contract.js';
import {createCrmReportingService,DATASET_MODULE,REPORT_DATASETS,validateReportDefinition} from '../server/production/crmReportingService.js';
import {createGrantsSummary} from '../server/production/grantsSummary.js';

const tenantId=randomUUID();
const poolFor=(respond,calls)=>({withTenantSession:async(tenant,fn)=>{assert.equal(tenant,tenantId);return fn({query:async(sql,values)=>{calls.push({sql,values});return respond(sql,values);}});}});
const only=allowedCodes=>({authorize:async({code})=>({allowed:allowedCodes.includes(code)})});
const reporting=({codes=['core','grants'],rows=[],calls=[],respond}={})=>({calls,service:createCrmReportingService({tenantPool:poolFor(respond??(()=>({rows,rowCount:rows.length})),calls),moduleService:only(codes)})});
const milestonesReport={dataset:'grant_milestones',columns:['name','kind','status','dueDate']};
const grantsReport={dataset:'grants',columns:['name','stage','requestedCents','applicationDeadline']};

// ---- dataset registration ----

test('grants and grant_milestones are registered with exactly the planned fields',()=>{
 const grants=['name','stage','currency','externalRef','requestedCents','awardedCents','applicationDeadline','submittedOn','decisionDate','awardPeriodStart','awardPeriodEnd','funderPartyId','createdAt'];
 const milestones=['name','kind','status','dueDate','completedOn','grantId','ownerIdentityId','createdAt'];
 assert.equal(validateReportDefinition({dataset:'grants',columns:grants}).columns.length,grants.length);
 assert.equal(validateReportDefinition({dataset:'grant_milestones',columns:milestones}).columns.length,milestones.length);
 for(const bad of ['notes','createdByIdentityId','version','tenantId','grantId','updatedAt'])assert.throws(()=>validateReportDefinition({dataset:'grants',columns:[bad]}),/field/i,bad);
 for(const bad of ['completionReference','completion_reference','notes','completionSha256','completionDocumentId','adminOnly','admin_only','reminderDaysBefore','completedByIdentityId','tenantId'])assert.throws(()=>validateReportDefinition({dataset:'grant_milestones',columns:[bad]}),/field/i,bad);
});

test('each grants dataset declares exactly the planned field types and owning module',()=>{
 for(const [dataset,expected] of [['grants',[['name','text'],['stage','text'],['currency','text'],['externalRef','text'],['requestedCents','integer'],['awardedCents','integer'],['applicationDeadline','date'],['submittedOn','date'],['decisionDate','date'],['awardPeriodStart','date'],['awardPeriodEnd','date'],['funderPartyId','id'],['createdAt','date']]],
  ['grant_milestones',[['name','text'],['kind','text'],['status','text'],['dueDate','date'],['completedOn','date'],['grantId','id'],['ownerIdentityId','id'],['createdAt','date']]]]){
  const fields=Object.entries(REPORT_DATASETS[dataset].fields).map(([name,field])=>[name,field.type]);
  assert.deepEqual(fields,expected,dataset);
 }
 assert.deepEqual({...DATASET_MODULE},{leads:'sales',opportunities:'sales',gifts:'fundraising',pledges:'fundraising',grants:'grants',grant_milestones:'grants',events:'events',event_registrations:'events',volunteer_signups:'volunteer',volunteer_hours:'volunteer',payment_records:'payments',settlements:'payments',offline_payments:'payments',marketing_campaigns:'marketing',memberships:'membership',membership_dues:'membership',service_cases:'service'});
});

test('plain date fields are flagged plain so they are read as ISO text, never shifted by a time zone',async()=>{
 const {service,calls}=reporting();
 await service.executeReport({tenantId,actorRole:'owner',definition:{dataset:'grants',columns:['applicationDeadline','submittedOn','decisionDate','awardPeriodStart','awardPeriodEnd','createdAt'],sort:{field:'applicationDeadline',direction:'asc'}}});
 for(const column of ['application_deadline','submitted_on','decision_date','award_period_start','award_period_end'])assert.match(calls[0].sql,new RegExp(`to_char\\(${column},'YYYY-MM-DD'\\) AS ${column}`),column);
 assert.match(calls[0].sql,/created_at AS created_at/);
 assert.match(calls[0].sql,/FROM grant_applications WHERE tenant_id=\$1 ORDER BY grant_applications\.application_deadline ASC, grant_id LIMIT \$2/);
 await service.executeReport({tenantId,actorRole:'owner',definition:{dataset:'grant_milestones',columns:['dueDate','completedOn']}});
 assert.match(calls[1].sql,/to_char\(due_date,'YYYY-MM-DD'\) AS due_date/);assert.match(calls[1].sql,/to_char\(completed_on,'YYYY-MM-DD'\) AS completed_on/);
});

test('date ranges and plain-date filters on the new datasets compare plain dates, last day inclusive',async()=>{
 const {service,calls}=reporting();
 await service.executeReport({tenantId,actorRole:'owner',definition:{...grantsReport,dateRange:{from:'2026-01-01',to:'2026-03-31'},filters:[{field:'decisionDate',operator:'gte',value:'2026-02-01'}]}});
 assert.match(calls[0].sql,/application_deadline>=\$3::date AND application_deadline<=\$4::date/);
 assert.match(calls[0].sql,/decision_date>=\$2::date/);
 assert.deepEqual(calls[0].values.slice(0,4),[tenantId,'2026-02-01','2026-01-01','2026-03-31']);
 await service.executeReport({tenantId,actorRole:'owner',definition:{...milestonesReport,dateRange:{from:'2026-01-01',to:'2026-01-31'}}});
 assert.match(calls[1].sql,/due_date>=\$2::date AND due_date<=\$3::date/);
});

test('id and integer fields filter exactly; money columns come back as numbers',async()=>{
 const funder=randomUUID(),{service,calls}=reporting({rows:[{_id:randomUUID(),name:'G',requested_cents:'250000',awarded_cents:null}]});
 const result=await service.executeReport({tenantId,actorRole:'viewer',definition:{dataset:'grants',columns:['name','requestedCents','awardedCents'],filters:[{field:'funderPartyId',operator:'eq',value:funder},{field:'requestedCents',operator:'gte',value:1000}]}});
 assert.match(calls[0].sql,/funder_party_id=ANY\(\(SELECT public\.wimblo_crm_party_group\(\$2::uuid\)\)::uuid\[\]\) AND requested_cents>=\$3/);
 assert.deepEqual(result.rows,[{name:'G',requestedCents:250000,awardedCents:null}]);
 assert.throws(()=>validateReportDefinition({dataset:'grants',columns:['name'],filters:[{field:'funderPartyId',operator:'contains',value:'x'}]}),/filter/i);
});

// ---- module gating ----

test('the new datasets need the grants pack: authorization asks core then grants, for read, export and dashboard',async()=>{
 const asked=[],service=createCrmReportingService({tenantPool:poolFor(()=>({rows:[{total:0}]}),[]),moduleService:{authorize:async({code,action})=>{asked.push([code,action]);return {allowed:true};}}});
 await service.executeReport({tenantId,actorRole:'viewer',definition:grantsReport});
 assert.deepEqual(asked,[['core','read'],['grants','read']]);
 asked.length=0;await service.exportReport({tenantId,actorRole:'owner',definition:milestonesReport});
 assert.deepEqual(asked,[['core','export'],['grants','export']]);
 asked.length=0;await service.dashboard({tenantId,actorRole:'viewer',dataset:'grants',from:'2026-01-01',to:'2026-01-31'});
 assert.deepEqual(asked,[['core','read'],['grants','read']]);
});

test('a disabled grants pack refuses execute, dashboard, save and export of grants datasets without querying',async()=>{
 const {service,calls}=reporting({codes:['core','fundraising']});
 for(const definition of [grantsReport,milestonesReport]){
  await assert.rejects(()=>service.executeReport({tenantId,actorRole:'owner',definition}),/capability/i);
  await assert.rejects(()=>service.exportReport({tenantId,actorRole:'owner',definition}),/capability/i);
  await assert.rejects(()=>service.saveReport({tenantId,actorRole:'owner',name:'x',definition}),/capability/i);
  await assert.rejects(()=>service.dashboard({tenantId,actorRole:'owner',dataset:definition.dataset,from:'2026-01-01',to:'2026-01-31'}),/capability/i);
 }
 assert.equal(calls.length,0);
 await service.executeReport({tenantId,actorRole:'owner',definition:{dataset:'gifts',columns:['status']}});
 assert.equal(calls.length,1);
});

test('saved reports of the grants datasets are hidden from the list while the grants pack is unreadable',async()=>{
 const withGrants=reporting({codes:['core','sales','fundraising','grants','events','volunteer'],rows:[]}),without=reporting({codes:['core','sales','fundraising','events','volunteer'],rows:[]});
 await withGrants.service.listReports({tenantId,actorRole:'viewer'});await without.service.listReports({tenantId,actorRole:'viewer'});
 assert.deepEqual(withGrants.calls[0].values[2],['volunteer_hours','payment_records','settlements','offline_payments','marketing_campaigns','memberships','membership_dues','service_cases']);
 assert.deepEqual([...without.calls[0].values[2]].sort(),['grant_milestones','grants','marketing_campaigns','membership_dues','memberships','offline_payments','payment_records','service_cases','settlements','volunteer_hours']);
});

// ---- role row filter ----

const NOT_ADMIN_ONLY=/ AND NOT admin_only ORDER BY/;
test('non-admin roles never see admin-only milestones in execute; owner and admin do',async()=>{
 for(const [role,filtered] of [['viewer',true],['staff',true],['admin',false],['owner',false]]){
  const {service,calls}=reporting();
  await service.executeReport({tenantId,actorRole:role,definition:milestonesReport});
  assert.equal(NOT_ADMIN_ONLY.test(calls[0].sql),filtered,role);
  assert.match(calls[0].sql,/WHERE tenant_id=\$1 /,'tenant_id=$1 stays the first predicate');
  assert.equal(calls[0].values[0],tenantId);
 }
});

test('the admin-only filter is appended after every user filter and date range so it cannot be bypassed',async()=>{
 const {service,calls}=reporting();
 await service.executeReport({tenantId,actorRole:'staff',definition:{...milestonesReport,filters:[{field:'status',operator:'neq',value:'x'},{field:'name',operator:'contains',value:'or 1=1'}],dateRange:{from:'2026-01-01',to:'2026-02-01'}}});
 const where=calls[0].sql.match(/WHERE (.*) ORDER BY/)[1];
 assert.match(where,/^tenant_id=\$1 AND /);assert.match(where,/AND NOT admin_only$/);
 assert.equal((where.match(/NOT admin_only/g)||[]).length,1);
});

test('non-admin exports are impossible, admin exports include admin-only rows and no filter',async()=>{
 const {service,calls}=reporting();
 await assert.rejects(()=>service.exportReport({tenantId,actorRole:'staff',definition:milestonesReport}),/export role/i);
 await assert.rejects(()=>service.exportReport({tenantId,actorRole:'viewer',definition:milestonesReport}),/export role/i);
 assert.equal(calls.length,0);
 await service.exportReport({tenantId,actorRole:'admin',definition:milestonesReport});
 assert.doesNotMatch(calls[0].sql,/admin_only/);
});

test('the dashboard count of milestones excludes admin-only rows for non-admins only',async()=>{
 for(const [role,filtered] of [['viewer',true],['staff',true],['admin',false],['owner',false]]){
  const {service,calls}=reporting({rows:[{total:3}]});
  const result=await service.dashboard({tenantId,actorRole:role,dataset:'grant_milestones',from:'2026-01-01',to:'2026-01-31'});
  assert.equal(result.total,3);
  assert.equal(/ AND NOT admin_only$/.test(calls[0].sql),filtered,role);
  assert.match(calls[0].sql,/FROM grant_milestones WHERE tenant_id=\$1 AND due_date>=\$2::date AND due_date<=\$3::date/);
 }
 const {service,calls}=reporting({rows:[{total:1}]});
 await service.dashboard({tenantId,actorRole:'viewer',dataset:'grants',from:'2026-01-01',to:'2026-01-31'});
 assert.doesNotMatch(calls[0].sql,/admin_only/);
});

test('datasets without the flag compile exactly as before, whatever the role',async()=>{
 const all=['core','sales','fundraising','grants'];
 for(const role of ['viewer','staff','admin']){
  const {service,calls}=reporting({codes:all});
  await service.executeReport({tenantId,actorRole:role,definition:{dataset:'gifts',columns:['status']}});
  await service.executeReport({tenantId,actorRole:role,definition:grantsReport});
  assert.doesNotMatch(calls[0].sql,/admin_only/);assert.doesNotMatch(calls[1].sql,/admin_only/);
 }
 const {service,calls}=reporting({codes:all});
 await service.executeReport({tenantId,actorRole:'staff',definition:{dataset:'parties',columns:['displayName']}});
 assert.match(calls[0].sql,/FROM parties WHERE tenant_id=\$1 ORDER BY party_id LIMIT \$2/);
});

test('the report row cap is unchanged: non-admin roles preview 100 rows',async()=>{
 const rows=Array.from({length:150},(_,index)=>({_id:randomUUID(),name:`m${index}`}));
 const {service}=reporting({rows});
 const viewer=await service.executeReport({tenantId,actorRole:'viewer',definition:{dataset:'grant_milestones',columns:['name']}});
 assert.equal(viewer.rows.length,100);assert.equal(viewer.truncated,true);
});

// ---- dashboard summary ----

const allow={authorize:async()=>({allowed:true})};
const STAGES=['prospect','preparing','submitted','awarded','declined','closed'];
function summaryFixture({pipeline=[],decisions=[],milestones=[{open:'0',overdue:'0',due_next30:'0',completed_last30:'0'}],upcoming=[],moduleService=allow,clock=()=>new Date('2026-06-15T12:00:00Z')}={}){
 const calls=[];
 const pool=poolFor(sql=>{
  if(sql.includes('/*grants:summary:pipeline*/'))return {rows:pipeline};
  if(sql.includes('/*grants:summary:decisions*/'))return {rows:decisions};
  if(sql.includes('/*grants:summary:milestones*/'))return {rows:milestones};
  if(sql.includes('/*grants:summary:upcoming*/'))return {rows:upcoming};
  throw new Error(`unexpected statement ${sql}`);
 },calls);
 return {calls,service:createGrantsSummary({tenantPool:pool,moduleService,clock})};
}
const upcomingRow=(over={})=>({milestone_id:randomUUID(),grant_id:randomUUID(),grant_name:'Community fund',funder_party_id:randomUUID(),name:'Report',kind:'report',due_date:'2026-06-20',owner_identity_id:randomUUID(),status:'open',reminder_days_before:7,admin_only:false,version:'3',created_at:'2026-01-01T00:00:00.000Z',updated_at:'2026-02-01T00:00:00.000Z',overdue:false,...over});

test('the summary has the contract shape: per-currency pipeline with every stage, decisions, milestone counts and upcoming items',async()=>{
 const row=upcomingRow(),late=upcomingRow({due_date:'2026-06-01',overdue:true});
 const {service}=summaryFixture({
  pipeline:[{currency:'EUR',stage:'prospect',count:'1',requested_cents:'500'},{currency:'USD',stage:'awarded',count:'2',requested_cents:'900000'},{currency:'USD',stage:'submitted',count:'1',requested_cents:'100000'}],
  decisions:[{currency:'USD',awarded_count:'2',awarded_cents:'700000',declined_count:'1'}],
  milestones:[{open:'5',overdue:'1',due_next30:'3',completed_last30:'4'}],upcoming:[late,row]
 });
 const result=await service.summary({tenantId,actorRole:'viewer',asOf:'2026-06-15'});
 assert.deepEqual(Object.keys(result),['asOf','pipeline','decisionsLast365','milestones','upcoming']);
 assert.equal(result.asOf,'2026-06-15');
 assert.deepEqual(result.pipeline.map(item=>item.currency),['EUR','USD']);
 for(const item of result.pipeline){assert.deepEqual(Object.keys(item.stages),STAGES);assert.deepEqual(Object.keys(item).sort(),['currency','stages']);}
 assert.deepEqual(result.pipeline[0].stages.prospect,{count:1,requestedCents:500});
 assert.deepEqual(result.pipeline[0].stages.closed,{count:0,requestedCents:0});
 assert.deepEqual(result.pipeline[1].stages.awarded,{count:2,requestedCents:900000});
 assert.deepEqual(result.decisionsLast365,[{currency:'USD',awardedCount:2,awardedCents:700000,declinedCount:1}]);
 assert.deepEqual(result.milestones,{open:5,overdue:1,dueNext30:3,completedLast30:4});
 assert.equal(result.upcoming.length,2);
 assert.deepEqual(result.upcoming[1],{milestoneId:row.milestone_id,grantId:row.grant_id,name:'Report',kind:'report',dueDate:'2026-06-20',ownerIdentityId:row.owner_identity_id,status:'open',reminderDaysBefore:7,adminOnly:false,completion:null,version:3,createdAt:row.created_at,updatedAt:row.updated_at,grantName:'Community fund',funderPartyId:row.funder_party_id,overdue:false});
 assert.equal(result.upcoming[0].overdue,true);
 assert.ok(!('total' in result)&&result.pipeline.every(item=>!('totalCents' in item)),'there is no cross-currency total');
});

test('the as-of day defaults to today from the clock, is validated, and is bound as a date parameter',async()=>{
 const {service,calls}=summaryFixture();
 assert.equal((await service.summary({tenantId,actorRole:'viewer'})).asOf,'2026-06-15');
 assert.ok(calls.some(call=>call.values.includes('2026-06-15')));
 for(const asOf of ['2026-02-30','today','06/15/2026',20260615])await assert.rejects(()=>service.summary({tenantId,actorRole:'viewer',asOf}),error=>error.code===PERSISTENCE_CODES.INVALID,String(asOf));
});

test('every summary statement is tenant scoped on every table and a marked constant',async()=>{
 const {service,calls}=summaryFixture();
 await service.summary({tenantId,actorRole:'viewer',asOf:'2026-06-15'});
 assert.equal(calls.length,4);
 for(const {sql,values} of calls){
  assert.equal(values[0],tenantId);
  assert.match(sql,/^\/\*grants:summary:\w+\*\//);
  const tables=sql.match(/\b(?:FROM|JOIN)\s+(grant_applications|grant_milestones)\b/g)||[];
  assert.ok(tables.length>=1);
  assert.ok((sql.match(/tenant_id=\$1/g)||[]).length>=tables.length,sql);
 }
});

test('admin-only milestones are excluded from the milestone figures unless the caller is owner or admin',async()=>{
 for(const [role,includeAdmin] of [['viewer',false],['staff',false],['admin',true],['owner',true]]){
  const {service,calls}=summaryFixture();
  await service.summary({tenantId,actorRole:role,asOf:'2026-06-15'});
  const milestoneCalls=calls.filter(call=>/grant_milestones/.test(call.sql));
  assert.equal(milestoneCalls.length,2);
  for(const call of milestoneCalls){assert.match(call.sql,/\$\d+::boolean OR NOT (?:m\.)?admin_only/);assert.ok(call.values.includes(includeAdmin),`${role} ${call.sql}`);}
  const pipelineCalls=calls.filter(call=>!/grant_milestones/.test(call.sql));
  for(const call of pipelineCalls)assert.doesNotMatch(call.sql,/admin_only/);
 }
});

test('upcoming lists ten open milestones, those needing attention first, then by due date',async()=>{
 const {service,calls}=summaryFixture();
 await service.summary({tenantId,actorRole:'viewer',asOf:'2026-06-15'});
 const upcoming=calls.find(call=>call.sql.includes('/*grants:summary:upcoming*/'));
 assert.match(upcoming.sql,/m\.status='open'/);assert.match(upcoming.sql,/ORDER BY \(m\.due_date-COALESCE\(m\.reminder_days_before,0\)<=\$2::date\) DESC, m\.due_date, m\.milestone_id LIMIT 10/);
});

test('sums and counts must be exact safe integers; anything else is refused rather than rounded',async()=>{
 for(const bad of ['9007199254740993','12.5','-1','abc',null,undefined,'']){
  const {service}=summaryFixture({pipeline:[{currency:'USD',stage:'awarded',count:'1',requested_cents:bad}]});
  await assert.rejects(()=>service.summary({tenantId,actorRole:'viewer',asOf:'2026-06-15'}),error=>error.code===PERSISTENCE_CODES.VERIFICATION,String(bad));
 }
 const decisions=summaryFixture({decisions:[{currency:'USD',awarded_count:'1',awarded_cents:'9007199254740993',declined_count:'0'}]});
 await assert.rejects(()=>decisions.service.summary({tenantId,actorRole:'viewer',asOf:'2026-06-15'}),error=>error.code===PERSISTENCE_CODES.VERIFICATION);
 const counts=summaryFixture({milestones:[{open:'x',overdue:'0',due_next30:'0',completed_last30:'0'}]});
 await assert.rejects(()=>counts.service.summary({tenantId,actorRole:'viewer',asOf:'2026-06-15'}),error=>error.code===PERSISTENCE_CODES.VERIFICATION);
 const unknownStage=summaryFixture({pipeline:[{currency:'USD',stage:'mystery',count:'1',requested_cents:'1'}]});
 await assert.rejects(()=>unknownStage.service.summary({tenantId,actorRole:'viewer',asOf:'2026-06-15'}),error=>error.code===PERSISTENCE_CODES.VERIFICATION);
});

test('the summary authorizes grants then core for read, before any query, and for viewers and up only',async()=>{
 const asked=[],service=summaryFixture({moduleService:{authorize:async({code,action})=>{asked.push([code,action]);return {allowed:true};}}});
 await service.service.summary({tenantId,actorRole:'viewer',asOf:'2026-06-15'});
 assert.deepEqual(asked,[['grants','read'],['core','read']]);
 for(const code of ['grants','core']){
  const denied=summaryFixture({moduleService:{authorize:async input=>({allowed:input.code!==code})}});
  await assert.rejects(()=>denied.service.summary({tenantId,actorRole:'viewer',asOf:'2026-06-15'}),error=>error.code===PERSISTENCE_CODES.ISOLATION,code);
  assert.equal(denied.calls.length,0);
 }
 for(const role of ['helper',undefined,'']){
  const fixture=summaryFixture();
  await assert.rejects(()=>fixture.service.summary({tenantId,actorRole:role,asOf:'2026-06-15'}),error=>error.code===PERSISTENCE_CODES.ISOLATION);
  assert.equal(fixture.calls.length,0);
 }
});

test('the summary refuses to be built without its dependencies',()=>{
 assert.throws(()=>createGrantsSummary({moduleService:allow}),/dependencies/i);
 assert.throws(()=>createGrantsSummary({tenantPool:{withTenantSession(){}}}),/dependencies/i);
 assert.throws(()=>createGrantsSummary(),/dependencies/i);
});
