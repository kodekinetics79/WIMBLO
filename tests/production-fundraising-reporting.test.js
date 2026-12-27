import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createCrmReportingService,validateReportDefinition} from '../server/production/crmReportingService.js';
import {createFundraisingSummary,fiscalYearLabel} from '../server/production/fundraisingSummary.js';
import {fiscalYear as legacyFiscalYear} from '../src/lib.js';

const tenantId=randomUUID(),actorIdentityId=randomUUID();
const poolFor=(respond,calls)=>({withTenantSession:async(tenant,fn)=>{assert.equal(tenant,tenantId);return fn({query:async(sql,values)=>{calls.push({sql,values});return respond(sql,values);}});}});
// Groups and totals must come from one read-only snapshot, so the summary may only open that kind of transaction.
const snapshotPool=(respond,calls)=>({withTransaction:async(tenant,fn,options)=>{assert.deepEqual(options,{readOnlySnapshot:true});return poolFor(respond,calls).withTenantSession(tenant,fn);}});
const only=allowedCodes=>({authorize:async({code})=>({allowed:allowedCodes.includes(code)})});
const allow=()=>({authorize:async()=>({allowed:true})});
const giftsReport={dataset:'gifts',columns:['giftDate','amountCents','status']};
const reporting=({codes=['core','fundraising'],rows=[],calls=[],respond}={})=>({calls,service:createCrmReportingService({tenantPool:poolFor(respond??(()=>({rows,rowCount:rows.length})),calls),moduleService:only(codes)})});

test('gifts and pledges are registered datasets with exactly the planned fields',()=>{
 const gifts=['giftType','paymentMethod','giftKind','status','currency','externalRef','amountCents','giftDate','acknowledgedOn','partyId','campaignId','pledgeId','createdAt'];
 const pledges=['name','status','frequency','amountCents','installments','currency','startDate','partyId','campaignId','designationId','createdAt'];
 assert.equal(validateReportDefinition({dataset:'gifts',columns:gifts}).columns.length,gifts.length);
 assert.equal(validateReportDefinition({dataset:'pledges',columns:pledges}).columns.length,pledges.length);
 for(const bad of ['notes','statusReason','recordedByIdentityId','idempotencyKey','requestSha256','tenantId','version'])assert.throws(()=>validateReportDefinition({dataset:'gifts',columns:[bad]}),/field/i);
 for(const bad of ['notes','createdByIdentityId','tenantId'])assert.throws(()=>validateReportDefinition({dataset:'pledges',columns:[bad]}),/field/i);
});

test('gift reports run against fundraising_gifts with tenant_id=$1 as the first predicate and primary-key default order',async()=>{
 const {service,calls}=reporting({rows:[{gift_id:randomUUID(),gift_date:'2026-03-01',amount_cents:'12500',status:'posted'}]});
 const result=await service.executeReport({tenantId,actorRole:'viewer',definition:{...giftsReport,filters:[{field:'status',operator:'eq',value:'posted'}]}});
 assert.match(calls[0].sql,/FROM fundraising_gifts WHERE tenant_id=\$1 AND status=\$2 ORDER BY gift_id LIMIT \$3/);
 assert.deepEqual(calls[0].values,[tenantId,'posted',1001]);
 assert.equal(result.rows[0].amountCents,12500);
 assert.equal(result.rows[0].giftDate,'2026-03-01');
 const pledges=reporting();
 await pledges.service.executeReport({tenantId,actorRole:'viewer',definition:{dataset:'pledges',columns:['name','amountCents']}});
 assert.match(pledges.calls[0].sql,/FROM fundraising_pledges WHERE tenant_id=\$1 ORDER BY pledge_id LIMIT \$2/);
});

test('plain date columns are selected as ISO text so the process time zone cannot shift them',async()=>{
 const {service,calls}=reporting();
 await service.executeReport({tenantId,actorRole:'viewer',definition:{dataset:'gifts',columns:['giftDate','acknowledgedOn','createdAt'],sort:{field:'giftDate',direction:'desc'}}});
 assert.match(calls[0].sql,/to_char\(gift_date,'YYYY-MM-DD'\) AS gift_date/);
 assert.match(calls[0].sql,/to_char\(acknowledged_on,'YYYY-MM-DD'\) AS acknowledged_on/);
 assert.match(calls[0].sql,/created_at AS created_at/);
 assert.match(calls[0].sql,/ORDER BY fundraising_gifts\.gift_date DESC, gift_id/);
});

test('dataset module map gates reports: fundraising datasets need fundraising, sales datasets need sales',async()=>{
 const asked=[];
 const service=createCrmReportingService({tenantPool:poolFor(()=>({rows:[]}),[]),moduleService:{authorize:async({code,action})=>{asked.push([code,action]);return {allowed:true};}}});
 await service.executeReport({tenantId,actorRole:'viewer',definition:giftsReport});
 assert.deepEqual(asked,[['core','read'],['fundraising','read']]);
 asked.length=0;await service.executeReport({tenantId,actorRole:'viewer',definition:{dataset:'leads',columns:['status']}});
 assert.deepEqual(asked,[['core','read'],['sales','read']]);
 asked.length=0;await service.executeReport({tenantId,actorRole:'viewer',definition:{dataset:'parties',columns:['status']}});
 assert.deepEqual(asked,[['core','read']]);
 asked.length=0;await service.exportReport({tenantId,actorRole:'owner',definition:{dataset:'pledges',columns:['name']}});
 assert.deepEqual(asked,[['core','export'],['fundraising','export']]);
});

test('a disabled fundraising pack refuses execute, dashboard, save and export of fundraising datasets without querying',async()=>{
 const {service,calls}=reporting({codes:['core','sales']});
 await assert.rejects(()=>service.executeReport({tenantId,actorRole:'owner',definition:giftsReport}),/capability/i);
 await assert.rejects(()=>service.executeReport({tenantId,actorRole:'owner',definition:{dataset:'pledges',columns:['name']}}),/capability/i);
 await assert.rejects(()=>service.dashboard({tenantId,actorRole:'owner',dataset:'gifts',from:'2026-01-01',to:'2026-01-31'}),/capability/i);
 await assert.rejects(()=>service.saveReport({tenantId,actorRole:'owner',actorIdentityId,name:'Gifts',definition:giftsReport}),/capability/i);
 await assert.rejects(()=>service.exportReport({tenantId,actorRole:'owner',definition:giftsReport}),/capability/i);
 assert.equal(calls.length,0);
 const sales=await service.executeReport({tenantId,actorRole:'viewer',definition:{dataset:'leads',columns:['status']}});
 assert.equal(sales.dataset,'leads');
});

test('a saved fundraising report cannot be updated when the pack is not writable',async()=>{
 const reportId=randomUUID(),calls=[];
 const service=createCrmReportingService({tenantPool:poolFor(sql=>sql.includes('report:current')?{rows:[{report_id:reportId,dataset:'gifts',version:1,state:'active'}]}:{rows:[]},calls),moduleService:only(['core'])});
 await assert.rejects(()=>service.updateReport({tenantId,actorRole:'owner',actorIdentityId,reportId,expectedVersion:1,name:'x',definition:giftsReport}),/capability/i);
 assert.equal(calls.some(call=>call.sql.includes('report:update')),false);
});

test('listReports hides fundraising reports unless the pack is readable, independently of sales',async()=>{
 const asked=[],calls=[];
 const make=allowed=>createCrmReportingService({tenantPool:poolFor(()=>({rows:[]}),calls),moduleService:{authorize:async({code,action})=>{asked.push([code,action]);return {allowed:allowed.includes(code)};}}});
 await make(['core','sales','grants','events','volunteer']).listReports({tenantId,actorRole:'viewer'});
 assert.deepEqual(calls.at(-1).values[2],['gifts','pledges','volunteer_hours','payment_records','settlements','offline_payments','marketing_campaigns','memberships','membership_dues','service_cases']);
 await make(['core','fundraising','grants','events','volunteer']).listReports({tenantId,actorRole:'viewer'});
 assert.deepEqual(calls.at(-1).values[2],['leads','opportunities','volunteer_hours','payment_records','settlements','offline_payments','marketing_campaigns','memberships','membership_dues','service_cases']);
 await make(['core']).listReports({tenantId,actorRole:'viewer'});
 assert.deepEqual(calls.at(-1).values[2],['leads','opportunities','gifts','pledges','grants','grant_milestones','events','event_registrations','volunteer_signups','volunteer_hours','payment_records','settlements','offline_payments','marketing_campaigns','memberships','membership_dues','service_cases']);
 await make(['core','sales','fundraising','grants','events','volunteer']).listReports({tenantId,actorRole:'viewer'});
 assert.deepEqual(calls.at(-1).values[2],['volunteer_hours','payment_records','settlements','offline_payments','marketing_campaigns','memberships','membership_dues','service_cases']);
 assert.deepEqual(asked.slice(0,3),[['core','read'],['sales','read'],['fundraising','read']]);
 assert.match(calls.at(-1).sql,/tenant_id=\$1 AND state='active' AND dataset<>ALL\(\$3::text\[\]\)/);
});

test('id fields accept only uuid values with eq or neq and compile to a typed bind',async()=>{
 const partyId=randomUUID(),{service,calls}=reporting();
 await service.executeReport({tenantId,actorRole:'viewer',definition:{dataset:'gifts',columns:['status'],filters:[{field:'partyId',operator:'eq',value:partyId},{field:'campaignId',operator:'neq',value:partyId.toUpperCase()}]}});
 assert.match(calls[0].sql,/party_id=ANY\(\(SELECT public\.wimblo_crm_party_group\(\$2::uuid\)\)::uuid\[\]\) AND campaign_id<>\$3::uuid/);
 assert.equal(calls[0].values[1],partyId);
 for(const [operator,value] of [['contains',partyId],['gte',partyId],['lte',partyId],['eq','not-a-uuid'],['eq',"' OR 1=1 --"],['eq',''],['eq',123],['eq',null],['eq',[partyId]],['eq',`${partyId} `],['eq','00000000-0000-0000-0000-00000000000']])
  assert.throws(()=>validateReportDefinition({dataset:'gifts',columns:['status'],filters:[{field:'pledgeId',operator,value}]}),/filter/i,`${operator} ${String(value)}`);
});

test('gift date range and dashboard use plain ::date comparisons, never a time zone conversion',async()=>{
 const {service,calls}=reporting({respond:()=>({rows:[{total:4}]})});
 await service.executeReport({tenantId,actorRole:'viewer',definition:{...giftsReport,dateRange:{from:'2026-03-01',to:'2026-03-31'}}});
 assert.match(calls[0].sql,/tenant_id=\$1 AND gift_date>=\$2::date AND gift_date<=\$3::date ORDER BY/);
 assert.doesNotMatch(calls[0].sql,/AT TIME ZONE|INTERVAL/);
 assert.deepEqual(calls[0].values.slice(0,3),[tenantId,'2026-03-01','2026-03-31']);
 const dash=await service.dashboard({tenantId,actorRole:'viewer',dataset:'gifts',from:'2026-03-01',to:'2026-03-31'});
 assert.equal(dash.total,4);
 assert.match(calls[1].sql,/WHERE tenant_id=\$1 AND gift_date>=\$2::date AND gift_date<=\$3::date/);
 assert.doesNotMatch(calls[1].sql,/AT TIME ZONE/);
 await service.dashboard({tenantId,actorRole:'viewer',dataset:'pledges',from:'2026-03-01',to:'2026-03-31'});
 assert.match(calls[2].sql,/FROM fundraising_pledges WHERE tenant_id=\$1 AND start_date>=\$2::date AND start_date<=\$3::date/);
});

test('non-plain datasets keep the explicit UTC day boundaries and timestamp filters on gifts stay UTC',async()=>{
 const {service,calls}=reporting({codes:['core','fundraising']});
 await service.executeReport({tenantId,actorRole:'viewer',definition:{dataset:'parties',columns:['displayName'],dateRange:{from:'2026-01-01',to:'2026-01-31'}}});
 assert.match(calls[0].sql,/created_at>=\(\(\$2::date\)::timestamp AT TIME ZONE 'UTC'\) AND created_at<\(\(\(\$3::date\)\+1\)::timestamp AT TIME ZONE 'UTC'\)/);
 await service.executeReport({tenantId,actorRole:'viewer',definition:{dataset:'gifts',columns:['status'],filters:[{field:'createdAt',operator:'eq',value:'2026-02-02'},{field:'giftDate',operator:'gte',value:'2026-02-03'},{field:'acknowledgedOn',operator:'lte',value:'2026-02-04'}]}});
 const sql=calls[1].sql;
 assert.match(sql,/created_at>=\(\(\$2::date\)::timestamp AT TIME ZONE 'UTC'\) AND created_at<\(\(\(\$2::date\)\+1\)::timestamp AT TIME ZONE 'UTC'\)/);
 assert.match(sql,/gift_date>=\$3::date/);
 assert.match(sql,/acknowledged_on<\(\$4::date \+ INTERVAL '1 day'\)/);
});

test('contains on gift text fields escapes LIKE wildcards and keeps the ESCAPE clause',async()=>{
 const {service,calls}=reporting();
 await service.executeReport({tenantId,actorRole:'viewer',definition:{dataset:'gifts',columns:['externalRef'],filters:[{field:'externalRef',operator:'contains',value:'50%_off\\x'}]}});
 assert.match(calls[0].sql,/external_ref ILIKE '%' \|\| \$2 \|\| '%' ESCAPE '\\'/);
 assert.equal(calls[0].values[1],'50\\%\\_off\\\\x');
 assert.throws(()=>validateReportDefinition({dataset:'gifts',columns:['amountCents'],filters:[{field:'amountCents',operator:'contains',value:'1'}]}),/filter/i);
 assert.throws(()=>validateReportDefinition({dataset:'gifts',columns:['amountCents'],filters:[{field:'amountCents',operator:'gte',value:'100'}]}),/filter/i);
});

test('sorting is limited to declared dataset fields compiled from the fixed column map',async()=>{
 const {service,calls}=reporting();
 for(const field of ['notes','gift_date','tenant_id','amount_cents; DROP TABLE x','constructor','__proto__'])
  assert.throws(()=>validateReportDefinition({dataset:'gifts',columns:['status'],sort:{field,direction:'asc'}}),/sort/i,field);
 assert.throws(()=>validateReportDefinition({dataset:'gifts',columns:['status'],sort:{field:'status',direction:'sideways'}}),/sort/i);
 await service.executeReport({tenantId,actorRole:'viewer',definition:{dataset:'gifts',columns:['status'],sort:{field:'amountCents',direction:'desc'}}});
 assert.match(calls[0].sql,/ORDER BY amount_cents DESC, gift_id LIMIT/);
});

test('report row caps and export role rules still apply to fundraising datasets',async()=>{
 const rows=Array.from({length:120},(_,i)=>({gift_id:randomUUID(),status:'posted',amount_cents:String(i)}));
 const {service}=reporting({rows});
 assert.equal((await service.executeReport({tenantId,actorRole:'viewer',definition:giftsReport})).rows.length,100);
 await assert.rejects(()=>service.exportReport({tenantId,actorRole:'staff',definition:giftsReport}),/export role/i);
 const exported=await service.exportReport({tenantId,actorRole:'admin',definition:{dataset:'gifts',columns:['status','amountCents']}});
 assert.match(exported.csv,/^status,amountCents/);assert.equal(exported.filename,'wimblo-gifts.csv');
});

// ---- Giving summary ----

const SETTINGS={base_currency:'USD',fiscal_year_start_month:7};
function summaryFixture({codes=['core','fundraising'],settings=SETTINGS,groups=[],totals,calls=[]}={}){
 const respond=sql=>{
  if(sql.includes('/*fundraising:settings*/'))return {rows:settings?[settings]:[]};
  if(sql.includes('/*fundraising:summary*/'))return {rows:groups};
  if(sql.includes('/*fundraising:totals*/'))return {rows:[totals??{gift_count:'0',donor_count:'0',cash_cents:'0',noncash_cents:'0'}]};
  throw new Error(`unexpected sql ${sql}`);
 };
 return {calls,summary:createFundraisingSummary({tenantPool:snapshotPool(respond,calls),moduleService:only(codes),clock:()=>new Date('2026-12-11T00:00:00Z')})};
}
const group=(key,label,n)=>({key,label,gift_count:String(n),donor_count:String(n-1),cash_cents:String(n*1000),noncash_cents:String(n*10)});
const sqlOf=(calls,tag)=>calls.find(call=>call.sql.includes(`/*fundraising:${tag}*/`));

test('summary returns the contract shape with cash and in-kind separated and integer totals',async()=>{
 const campaign=randomUUID();
 const {summary}=summaryFixture({groups:[group(campaign,'Annual Fund',3),group('none','No campaign',2)],totals:{gift_count:'5',donor_count:'4',cash_cents:'5000',noncash_cents:'50'}});
 const result=await summary.summarize({tenantId,actorRole:'viewer',groupBy:'campaign',from:'2026-01-01',to:'2026-12-31',includeFees:false});
 assert.deepEqual(result,{
  groupBy:'campaign',from:'2026-01-01',to:'2026-12-31',currency:'USD',
  rows:[{key:campaign,label:'Annual Fund',giftCount:3,donorCount:2,cashCents:3000,noncashCents:30,totalCents:3030},{key:'none',label:'No campaign',giftCount:2,donorCount:1,cashCents:2000,noncashCents:20,totalCents:2020}],
  totals:{giftCount:5,donorCount:4,cashCents:5000,noncashCents:50,totalCents:5050},
  basis:result.basis
 });
 assert.equal(typeof result.basis,'string');assert.ok(result.basis.length>0);
});

test('summary SQL is fixed, parameterised, posted-only and tenant-bound on every joined table',async()=>{
 for(const groupBy of ['campaign','designation','fiscal_year','month']){
  const {summary,calls}=summaryFixture();
  await summary.summarize({tenantId,actorRole:'staff',groupBy,from:'2026-01-01',to:'2026-06-30'});
  const main=sqlOf(calls,'summary'),totals=sqlOf(calls,'totals'),settings=sqlOf(calls,'settings');
  assert.match(settings.sql,/FROM fundraising_settings WHERE tenant_id=\$1/);
  assert.deepEqual(settings.values,[tenantId]);
  for(const call of [main,totals]){
   assert.match(call.sql,/g\.tenant_id=\$1/,groupBy);
   assert.match(call.sql,/g\.status='posted'/);
   assert.match(call.sql,/g\.currency=\$2/);
   assert.match(call.sql,/\(\$3::boolean OR g\.gift_type<>'fee_payment'\)/);
   assert.match(call.sql,/\(\$4::date IS NULL OR g\.gift_date>=\$4::date\)/);
   assert.match(call.sql,/\(\$5::date IS NULL OR g\.gift_date<=\$5::date\)/);
   assert.match(call.sql,/::text AS cash_cents/);
   assert.doesNotMatch(call.sql,/AT TIME ZONE|now\(\)|current_date|CURRENT_DATE/i);
   assert.deepEqual(call.values.slice(0,5),[tenantId,'USD',false,'2026-01-01','2026-06-30']);
   assert.doesNotMatch(call.sql,/2026-01-01|USD/);
  }
  const joined=[...main.sql.matchAll(/(?:LEFT )?JOIN (\w+) (\w+) ON ([^\n]*?)(?= (?:LEFT |INNER )?JOIN | WHERE )/g)];
  for(const [,table,alias,condition] of joined)assert.match(condition,new RegExp(`${alias}\\.tenant_id=\\$1`),`${groupBy} join ${table}`);
  if(groupBy==='designation'){
   assert.match(main.sql,/FROM fundraising_gifts g JOIN fundraising_gift_allocations a ON/);
   assert.match(main.sql,/a\.tenant_id=\$1/);assert.match(main.sql,/d\.tenant_id=\$1/);
   assert.equal(joined.length,2);
  }
  if(groupBy==='campaign')assert.equal(joined.length,1);
  if(groupBy==='month')assert.match(main.sql,/to_char\(g\.gift_date,'YYYY-MM'\)/);
  if(groupBy==='fiscal_year')assert.match(main.sql,/\$6::int/);
 }
});

test('summary with no dates binds nulls, and fee payments are included only when requested',async()=>{
 const none=summaryFixture();
 await none.summary.summarize({tenantId,actorRole:'viewer',groupBy:'month'});
 assert.deepEqual(sqlOf(none.calls,'summary').values.slice(0,5),[tenantId,'USD',false,null,null]);
 const fees=summaryFixture();
 const result=await fees.summary.summarize({tenantId,actorRole:'viewer',groupBy:'month',includeFees:true});
 assert.equal(sqlOf(fees.calls,'summary').values[2],true);assert.equal(sqlOf(fees.calls,'totals').values[2],true);
 assert.equal(result.from,null);assert.equal(result.to,null);
 assert.match(result.basis,/fee/i);
 const without=await none.summary.summarize({tenantId,actorRole:'viewer',groupBy:'month'});
 assert.notEqual(without.basis,result.basis);
});

test('designation grouping sums allocation amounts and counts distinct gifts and donors',async()=>{
 const {summary,calls}=summaryFixture({groups:[group(randomUUID(),'Scholarships',4)]});
 const result=await summary.summarize({tenantId,actorRole:'viewer',groupBy:'designation'});
 const sql=sqlOf(calls,'summary').sql;
 assert.match(sql,/COUNT\(DISTINCT g\.gift_id\)::text AS gift_count/);
 assert.match(sql,/COUNT\(DISTINCT COALESCE\(merged\.person_id,g\.party_id\)\)::text AS donor_count/);
 assert.match(sql,/SUM\(a\.amount_cents\) FILTER \(WHERE g\.gift_type<>'in_kind'\)/);
 assert.match(sql,/SUM\(a\.amount_cents\) FILTER \(WHERE g\.gift_type='in_kind'\)/);
 assert.equal(result.rows[0].label,'Scholarships');
 assert.match(sqlOf(calls,'totals').sql,/SUM\(g\.amount_cents\) FILTER/);
 assert.doesNotMatch(sqlOf(calls,'totals').sql,/fundraising_gift_allocations/);
});

test('fiscal-year grouping labels buckets with the tenant fiscal start month and orders them ascending',async()=>{
 const {summary,calls}=summaryFixture({settings:{base_currency:'USD',fiscal_year_start_month:7},groups:[{key:'2024',label:null,gift_count:'1',donor_count:'1',cash_cents:'100',noncash_cents:'0'},{key:'2025',label:null,gift_count:'2',donor_count:'1',cash_cents:'200',noncash_cents:'0'}]});
 const result=await summary.summarize({tenantId,actorRole:'viewer',groupBy:'fiscal_year'});
 assert.deepEqual(result.rows.map(row=>[row.key,row.label]),[['2024–2025','2024–2025'],['2025–2026','2025–2026']]);
 assert.equal(sqlOf(calls,'summary').values[5],7);
 assert.match(sqlOf(calls,'summary').sql,/ORDER BY key/);
 const calendar=summaryFixture({settings:{base_currency:'CAD',fiscal_year_start_month:1},groups:[{key:'2025',label:null,gift_count:'1',donor_count:'1',cash_cents:'100',noncash_cents:'0'}]});
 const cal=await calendar.summary.summarize({tenantId,actorRole:'viewer',groupBy:'fiscal_year'});
 assert.deepEqual(cal.rows.map(row=>[row.key,row.label]),[['2025','2025']]);assert.equal(cal.currency,'CAD');
 assert.equal(sqlOf(calendar.calls,'summary').values[5],1);
});

test('month grouping keys rows by YYYY-MM',async()=>{
 const {summary}=summaryFixture({groups:[{key:'2026-01',label:null,gift_count:'1',donor_count:'1',cash_cents:'100',noncash_cents:'0'}]});
 const result=await summary.summarize({tenantId,actorRole:'viewer',groupBy:'month'});
 assert.deepEqual(result.rows.map(row=>[row.key,row.label]),[['2026-01','2026-01']]);
});

test('a tenant without fundraising settings returns an empty summary and runs no aggregate',async()=>{
 const {summary,calls}=summaryFixture({settings:null});
 const result=await summary.summarize({tenantId,actorRole:'viewer',groupBy:'campaign'});
 assert.equal(result.currency,null);assert.deepEqual(result.rows,[]);
 assert.deepEqual(result.totals,{giftCount:0,donorCount:0,cashCents:0,noncashCents:0,totalCents:0});
 assert.equal(calls.length,1);
});

test('sums beyond safe integer range or malformed counts are refused, never rounded',async()=>{
 for(const bad of ['9007199254740992','99999999999999999999','-5','1.5','abc',null]){
  const {summary}=summaryFixture({groups:[{...group(randomUUID(),'X',1),cash_cents:bad}]});
  await assert.rejects(()=>summary.summarize({tenantId,actorRole:'viewer',groupBy:'campaign'}),/safe integer|cents/i,String(bad));
 }
 const total=summaryFixture({groups:[{...group(randomUUID(),'X',1),cash_cents:'9007199254740991',noncash_cents:'1'}]});
 await assert.rejects(()=>total.summary.summarize({tenantId,actorRole:'viewer',groupBy:'campaign'}),/safe integer|cents/i);
 const totals=summaryFixture({totals:{gift_count:'1',donor_count:'1',cash_cents:'9007199254740993',noncash_cents:'0'}});
 await assert.rejects(()=>totals.summary.summarize({tenantId,actorRole:'viewer',groupBy:'campaign'}),/safe integer|cents/i);
 const ok=summaryFixture({groups:[{...group(randomUUID(),'X',1),cash_cents:'9007199254740991',noncash_cents:'0'}]});
 assert.equal((await ok.summary.summarize({tenantId,actorRole:'viewer',groupBy:'campaign'})).rows[0].cashCents,9007199254740991);
});

test('summary input is validated before any query',async()=>{
 const {summary,calls}=summaryFixture();
 for(const input of [{groupBy:'party'},{groupBy:'campaign;DROP'},{groupBy:'campaign',from:'2026-13-01'},{groupBy:'campaign',from:'2026-02-30'},{groupBy:'campaign',to:'tomorrow'},{groupBy:'campaign',from:'2026-05-01',to:'2026-04-01'},{groupBy:'campaign',includeFees:'yes'},{groupBy:'campaign',includeFees:1}])
  await assert.rejects(()=>summary.summarize({tenantId,actorRole:'viewer',...input}),/summary|group|date|range|fee/i,JSON.stringify(input));
 assert.equal(calls.length,0);
 await summary.summarize({tenantId,actorRole:'viewer',groupBy:'campaign',from:'2024-02-29',to:'2024-02-29'});
 assert.ok(calls.length>0);
});

test('summary requires a reporting role and both fundraising and core read capability before any query',async()=>{
 const asked=[],calls=[];
 const summary=createFundraisingSummary({tenantPool:snapshotPool(()=>({rows:[]}),calls),moduleService:{authorize:async input=>{asked.push(input);return {allowed:true};}}});
 await summary.summarize({tenantId,actorRole:'viewer',groupBy:'campaign'});
 assert.deepEqual(asked.map(item=>[item.code,item.action,item.tenantId]).sort(),[['core','read',tenantId],['fundraising','read',tenantId]]);
 await assert.rejects(()=>summary.summarize({tenantId,actorRole:'guest',groupBy:'campaign'}),/role/i);
 await assert.rejects(()=>summary.summarize({tenantId,actorRole:undefined,groupBy:'campaign'}),/role/i);
 for(const missing of ['fundraising','core']){
  const denied=summaryFixture({codes:['core','fundraising'].filter(code=>code!==missing)});
  await assert.rejects(()=>denied.summary.summarize({tenantId,actorRole:'owner',groupBy:'campaign'}),/capability/i,missing);
  assert.equal(denied.calls.length,0);
 }
 assert.throws(()=>createFundraisingSummary({tenantPool:{},moduleService:allow()}),/dependencies/i);
 assert.throws(()=>createFundraisingSummary({tenantPool:poolFor(()=>({rows:[]}),[])}),/dependencies/i);
});

test('summary refuses an unbounded number of groups instead of silently truncating',async()=>{
 const groups=Array.from({length:1001},(_,i)=>group(randomUUID(),`C${i}`,2));
 const {summary,calls}=summaryFixture({groups});
 await assert.rejects(()=>summary.summarize({tenantId,actorRole:'viewer',groupBy:'campaign'}),/too many|narrow/i);
 assert.equal(sqlOf(calls,'summary').values.at(-1),1001);
});

test('fiscal year labels match the legacy src/lib.js fiscalYear for every month and start month',()=>{
 for(let startMonth=1;startMonth<=12;startMonth++)
  for(const year of [1999,2024,2025,2026,2099])
   for(let month=1;month<=12;month++)
    for(const day of ['01','15','28']){
     const date=`${year}-${String(month).padStart(2,'0')}-${day}`;
     assert.equal(fiscalYearLabel(date,startMonth),legacyFiscalYear(date,startMonth),`${date} start ${startMonth}`);
    }
 assert.equal(fiscalYearLabel('2026-03-01'),legacyFiscalYear('2026-03-01'));
 assert.equal(fiscalYearLabel('2025-07-01'),'2025–2026');
 assert.equal(fiscalYearLabel('2026-06-30',1),'2026');
});
