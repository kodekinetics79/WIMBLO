import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createCrmReportingService} from '../server/production/crmReportingService.js';

const allow=()=>({authorize:async()=>({allowed:true})});
const poolFor=(handler,calls=[])=>({withTenantSession:async(tenant,fn)=>fn({query:async(sql,values)=>{calls.push({sql:String(sql),values});return handler(String(sql),values);}})});
const dbRow=(tenantId,overrides={})=>({tenant_id:tenantId,report_id:randomUUID(),name:'Pipeline',dataset:'parties',definition:{dataset:'parties',columns:['displayName']},state:'active',version:1,created_at:'2026-11-01T00:00:00.000Z',updated_at:'2026-11-02T00:00:00.000Z',...overrides});
const SHAPE=['createdAt','dataset','definition','name','reportId','updatedAt','version'];
const definition={dataset:'parties',columns:['displayName']};

test('saveReport and updateReport return camelCase reports and never tenant_id or state',async()=>{
 const tenantId=randomUUID(),reportId=randomUUID(),calls=[];
 const service=createCrmReportingService({tenantPool:poolFor(sql=>sql.includes('report:current')?{rows:[{report_id:reportId,dataset:'parties',version:1,state:'active'}]}:{rows:[dbRow(tenantId,{report_id:reportId})]},calls),moduleService:allow()});
 const saved=await service.saveReport({tenantId,actorRole:'staff',actorIdentityId:randomUUID(),name:'Pipeline',definition});
 assert.deepEqual(Object.keys(saved).sort(),SHAPE);
 assert.equal(saved.reportId,reportId);assert.deepEqual(saved.definition,definition);assert.equal(saved.version,1);
 const updated=await service.updateReport({tenantId,reportId,expectedVersion:1,actorRole:'staff',actorIdentityId:randomUUID(),name:'Pipeline',definition});
 assert.deepEqual(Object.keys(updated).sort(),SHAPE);
 assert.equal(JSON.stringify([saved,updated]).includes(tenantId),false);
});

test('listReports is a bounded, ordered, active-only read for every read role',async()=>{
 const tenantId=randomUUID(),calls=[],rows=Array.from({length:3},(_,i)=>dbRow(tenantId,{name:`R${i}`}));
 const service=createCrmReportingService({tenantPool:poolFor(()=>({rows}),calls),moduleService:allow()});
 for(const actorRole of ['owner','admin','staff','viewer'])await service.listReports({tenantId,actorRole,actorIdentityId:randomUUID()});
 const {sql,values}=calls[0];
 assert.match(sql,/\/\*report:list\*\//);assert.match(sql,/FROM crm_saved_reports/);assert.match(sql,/tenant_id=\$1/);
 assert.match(sql,/state='active'/);assert.match(sql,/ORDER BY updated_at DESC, report_id/);assert.match(sql,/LIMIT \$2/);
 assert.doesNotMatch(sql,/SELECT tenant_id|SELECT \*/);
 assert.equal(values[0],tenantId);assert.equal(values[1],51);
 const result=await service.listReports({tenantId,actorRole:'viewer',limit:2});
 assert.equal(calls.at(-1).values[1],3);assert.equal(result.reports.length,2);assert.equal(result.hasMore,true);
 assert.deepEqual(Object.keys(result.reports[0]).sort(),SHAPE);assert.equal(JSON.stringify(result).includes(tenantId),false);
});

test('listReports refuses unknown roles, out-of-range limits and missing core capability before querying',async()=>{
 const tenantId=randomUUID(),calls=[];
 const service=createCrmReportingService({tenantPool:poolFor(()=>({rows:[]}),calls),moduleService:{authorize:async({code})=>({allowed:code!=='core'})}});
 await assert.rejects(()=>service.listReports({tenantId,actorRole:'guest'}),/role/i);
 await assert.rejects(()=>service.listReports({tenantId,actorRole:'viewer'}),/capability/i);
 const open=createCrmReportingService({tenantPool:poolFor(()=>({rows:[]}),calls),moduleService:allow()});
 for(const limit of [0,-1,101,1.5,'10'])await assert.rejects(()=>open.listReports({tenantId,actorRole:'viewer',limit}),/limit/i);
 assert.equal(calls.length,0);
 await open.listReports({tenantId,actorRole:'viewer',limit:100});assert.equal(calls[0].values[1],101);
});

test('listReports hides sales and fundraising dataset definitions when their capability is unavailable',async()=>{
 const tenantId=randomUUID(),calls=[],asked=[];
 const service=createCrmReportingService({tenantPool:poolFor(()=>({rows:[]}),calls),moduleService:{authorize:async({code,action})=>{asked.push([code,action]);return {allowed:code==='core'};}}});
 await service.listReports({tenantId,actorRole:'viewer'});
 assert.deepEqual(asked,[['core','read'],['sales','read'],['fundraising','read'],['grants','read'],['events','read'],['volunteer','read']]);
 assert.match(calls[0].sql,/dataset<>ALL\(\$3::text\[\]\)/);assert.deepEqual(calls[0].values[2],['leads','opportunities','gifts','pledges','grants','grant_milestones','events','event_registrations','volunteer_signups','volunteer_hours','payment_records','settlements','offline_payments','marketing_campaigns','memberships','membership_dues','service_cases']);
 const withSales=createCrmReportingService({tenantPool:poolFor(()=>({rows:[]}),calls),moduleService:allow()});
 await withSales.listReports({tenantId,actorRole:'viewer'});assert.deepEqual(calls.at(-1).values[2],['volunteer_hours','payment_records','settlements','offline_payments','marketing_campaigns','memberships','membership_dues','service_cases'],'viewers never see volunteer hours');
});

test('export and its capability check are owner/admin only while execute stays read-role',async()=>{
 const tenantId=randomUUID(),calls=[],service=createCrmReportingService({tenantPool:poolFor(()=>({rows:[]}),calls),moduleService:allow()});
 for(const actorRole of ['staff','viewer','guest'])await assert.rejects(()=>service.exportReport({tenantId,actorRole,definition}),/export role/i);
 assert.equal(calls.length,0);
 for(const actorRole of ['owner','admin'])assert.match((await service.exportReport({tenantId,actorRole,definition})).csv,/displayName/);
 await service.executeReport({tenantId,actorRole:'staff',definition});await service.executeReport({tenantId,actorRole:'viewer',definition});
 assert.equal(calls.length,4);
});

test('report day boundaries are explicit UTC days for timestamptz columns, never the session timezone',async()=>{
 const tenantId=randomUUID(),calls=[],service=createCrmReportingService({tenantPool:poolFor(()=>({rows:[]}),calls),moduleService:allow()});
 await service.executeReport({tenantId,actorRole:'viewer',definition:{dataset:'tasks',columns:['title'],filters:[{field:'dueAt',operator:'eq',value:'2026-03-01'},{field:'completedAt',operator:'neq',value:'2026-03-02'},{field:'createdAt',operator:'gte',value:'2026-03-03'},{field:'createdAt',operator:'lte',value:'2026-03-04'}],dateRange:{from:'2026-01-01',to:'2026-01-31'}}});
 const sql=calls[0].sql;
 assert.match(sql,/due_at>=\(\(\$2::date\)::timestamp AT TIME ZONE 'UTC'\) AND due_at<\(\(\(\$2::date\)\+1\)::timestamp AT TIME ZONE 'UTC'\)/);
 assert.match(sql,/created_at>=\(\(\$6::date\)::timestamp AT TIME ZONE 'UTC'\) AND created_at<\(\(\(\$7::date\)\+1\)::timestamp AT TIME ZONE 'UTC'\)/);
 assert.doesNotMatch(sql,/INTERVAL/);assert.doesNotMatch(sql,/(created_at|due_at|completed_at)(>=|<)\(?\$\d+::date/);
});

test('plain date columns keep date-to-date comparison and are not shifted through a timezone',async()=>{
 const tenantId=randomUUID(),calls=[],service=createCrmReportingService({tenantPool:poolFor(()=>({rows:[]}),calls),moduleService:allow()});
 await service.executeReport({tenantId,actorRole:'viewer',definition:{dataset:'opportunities',columns:['name'],filters:[{field:'expectedCloseDate',operator:'gte',value:'2026-03-01'}]}});
 assert.match(calls[0].sql,/expected_close_date>=\$2::date/);assert.doesNotMatch(calls[0].sql,/AT TIME ZONE/);
});

test('dashboard counts a UTC day window',async()=>{
 const tenantId=randomUUID(),calls=[],service=createCrmReportingService({tenantPool:poolFor(()=>({rows:[{total:3}]}),calls),moduleService:allow()});
 const result=await service.dashboard({tenantId,actorRole:'viewer',dataset:'parties',from:'2026-01-01',to:'2026-01-02'});
 assert.equal(result.total,3);
 assert.match(calls[0].sql,/created_at>=\(\(\$2::date\)::timestamp AT TIME ZONE 'UTC'\) AND created_at<\(\(\(\$3::date\)\+1\)::timestamp AT TIME ZONE 'UTC'\)/);
 assert.doesNotMatch(calls[0].sql,/INTERVAL/);
});

test('contains escapes LIKE wildcards and the escape character so user text is literal',async()=>{
 const tenantId=randomUUID(),calls=[],service=createCrmReportingService({tenantPool:poolFor(()=>({rows:[]}),calls),moduleService:allow()});
 await service.executeReport({tenantId,actorRole:'viewer',definition:{dataset:'parties',columns:['displayName'],filters:[{field:'displayName',operator:'contains',value:'50%_off\\x'},{field:'status',operator:'eq',value:'50%_off'}]}});
 const {sql,values}=calls[0];
 assert.match(sql,/display_name ILIKE '%' \|\| \$2 \|\| '%' ESCAPE '\\'/);
 assert.equal(values[1],'50\\%\\_off\\\\x');
 assert.equal(values[2],'50%_off');
});
