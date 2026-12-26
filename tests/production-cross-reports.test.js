import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {REPORT_DATASETS} from '../server/production/crmReportingService.js';
import {CROSS_REPORTS,createCrmCrossReports,parseCrossReport} from '../server/production/crmCrossReports.js';
import {installCrmCrossReportRoutes} from '../server/production/crmCrossReportRoutes.js';

// The four fixed reports: who may open them, what they accept, what they lock and what leaves in a file.
const tenantId=randomUUID(),identityId=randomUUID(),now=new Date('2026-06-15T12:00:00Z');
const caller=(actorRole,minutes=0)=>({tenantId,actorRole,actorIdentityId:identityId,
 auditSession:{tenantId,identityId,recentAuthenticatedAt:new Date(now-minutes*60_000),membership:{role:actorRole}}});
const range={from:'2026-01-01',to:'2026-06-15'};
const eventId=randomUUID();
const body=key=>key==='event_then_giving'?{...range,eventId,withinDays:30}:{...range};
const WHO={members_giving:['owner','admin','staff'],event_then_giving:['owner','admin','staff','viewer'],
 volunteers_giving:['owner','admin','staff'],dues_settled:['owner','admin'],tickets_paid:['owner','admin']};

function harness({states={},rows=[],events=[]}={}){
 const sql=[],audits=[],asked=[],transactions=[];
 const session={query:async(text,values)=>{sql.push({text,values});return {rows:text.startsWith('/*cross:report*/')?rows:text.startsWith('/*cross:events*/')?events:[]};}};
 const tenantPool={withTransaction:async(_,work,options)=>{transactions.push(options);return work(session);},withTenantSession:async(_,work)=>work(session)};
 const moduleService={authorize:async({code,action})=>{asked.push(`${code}:${action}`);const state=states[code]??'enabled';
  return {state,allowed:state==='enabled'||(['suspended','retiring'].includes(state)&&['read','export'].includes(action))};}};
 const auditService={run:async input=>{const result=await input.write(session);
  audits.push({...input,details:typeof input.details==='function'?input.details(result):input.details});return {result};}};
 const service=createCrmCrossReports({tenantPool,moduleService,auditService,clock:()=>now});
 return {service,sql,audits,asked,transactions};
}
const refused={code:'PERSISTENCE_TENANT_ISOLATION'};

test('each report names its sources as dataset keys, and no role list of its own',()=>{
 assert.deepEqual(Object.fromEntries(Object.entries(CROSS_REPORTS).map(([key,report])=>[key,report.sources])),{
  members_giving:['memberships','gifts'],event_then_giving:['event_registrations','gifts'],
  volunteers_giving:['volunteer_hours','gifts'],dues_settled:['membership_dues','settlements','offline_payments'],
  tickets_paid:['event_registrations','offline_payments']});
 for(const report of Object.values(CROSS_REPORTS))for(const source of report.sources)assert.ok(REPORT_DATASETS[source],source);
 const code=readFileSync(new URL('../server/production/crmCrossReports.js',import.meta.url),'utf8');
 assert.doesNotMatch(code,/'(owner|admin|staff|viewer)'\s*,/);
});

test('every role against every report: list, run and export',async()=>{
 for(const role of ['owner','admin','staff','viewer','outsider']){
  const {service}=harness(),{reports}=await service.list(caller(role));
  assert.deepEqual(reports.map(report=>report.key),Object.keys(WHO).filter(key=>WHO[key].includes(role)),role);
  for(const report of reports)assert.equal(report.canExport,['owner','admin'].includes(role),`${role} ${report.key}`);
  for(const key of Object.keys(WHO)){
   const input={...caller(role),key,body:body(key)};
   if(WHO[key].includes(role))assert.deepEqual((await service.run(input)).rows,[],`${role} runs ${key}`);
   else await assert.rejects(()=>service.run(input),refused,`${role} runs ${key}`);
   if(['owner','admin'].includes(role))assert.equal((await service.exportCsv(input)).rowCount,0);
   else await assert.rejects(()=>service.exportCsv(input),refused,`${role} exports ${key}`);
  }
 }
});

test('one closed source refuses the whole report without naming it, and leaves it out of the list',async()=>{
 for(const [module,closed] of [['membership',['members_giving','dues_settled']],['fundraising',['members_giving','event_then_giving','volunteers_giving']],
   ['events',['event_then_giving','tickets_paid']],['volunteer',['volunteers_giving']],['payments',['dues_settled','tickets_paid']],['core',Object.keys(WHO)]]){
  const {service,sql}=harness({states:{[module]:'disabled'}});
  const {reports}=await service.list(caller('owner'));
  assert.deepEqual(reports.map(report=>report.key),Object.keys(WHO).filter(key=>!closed.includes(key)),module);
  for(const key of closed)for(const act of ['run','exportCsv'])await assert.rejects(()=>service[act]({...caller('owner'),key,body:body(key)}),error=>{
   assert.equal(error.code,refused.code);
   assert.doesNotMatch(error.message,/member|fundrais|event|volunteer|payment|gift|core/i);
   return true;
  },`${module} ${key} ${act}`);
  assert.equal(sql.filter(query=>query.text.startsWith('/*cross:report*/')).length,0);
 }
});

test('a paused module stays readable and says so; volunteer hours follow their own dataset rule',async()=>{
 const {service}=harness({states:{events:'suspended'}});
 const result=await service.run({...caller('staff'),key:'event_then_giving',body:body('event_then_giving')});
 assert.deepEqual(result.sourceStates,{core:'enabled',events:'suspended',fundraising:'enabled'});
 assert.equal((await service.list(caller('staff'))).reports.find(report=>report.key==='event_then_giving').sourceStates.events,'suspended');
 const paused=harness({states:{volunteer:'suspended'}}).service;
 await assert.rejects(()=>paused.run({...caller('owner'),key:'volunteers_giving',body:{...range}}),refused);
});

test('an old sign-in is refused for reports on records that need a recent one, and the list says so',async()=>{
 const {service}=harness(),{reports}=await service.list(caller('owner',60));
 assert.deepEqual(reports.map(report=>[report.key,report.signInNeeded]),
  [['members_giving',true],['event_then_giving',false],['volunteers_giving',false],['dues_settled',true],['tickets_paid',true]]);
 await assert.rejects(()=>service.run({...caller('owner',60),key:'members_giving',body:{...range}}),refused);
 await service.run({...caller('owner',60),key:'volunteers_giving',body:{...range}});
});

// A run reads one snapshot and takes no lock, so saving goes on while it runs. An export writes an audit row, so it
// keeps the write transaction and holds the module rows.
test('a run reads a read-only snapshot and locks nothing',async()=>{
 const {service,sql,transactions}=harness();
 await service.run({...caller('owner'),key:'dues_settled',body:{...range}});
 assert.deepEqual(transactions,[{readOnlySnapshot:true}]);
 assert.equal(sql.filter(query=>/FOR (SHARE|UPDATE)/.test(query.text)).length,0);
 assert.ok(sql.at(-1).text.startsWith('/*cross:report*/'));
});

test('an export locks the module rows in module-key order before anything is read',async()=>{
 const {service,sql}=harness();
 await service.exportCsv({...caller('owner'),key:'dues_settled',body:{...range}});
 assert.match(sql[0].text,/WHERE tenant_id=\$1 AND module_key=ANY\(\$2::text\[\]\) ORDER BY module_key FOR SHARE/);assert.equal(sql[0].values[0],tenantId);
 assert.deepEqual(sql[0].values[1],['core','membership','payments']);
 assert.ok(sql.at(-1).text.startsWith('/*cross:report*/'));
});

test('nested loops and compiling are both switched off for the report query',async()=>{
 const {service,sql}=harness();
 await service.run({...caller('owner'),key:'members_giving',body:{...range}});
 const before=sql.slice(0,-1).map(query=>query.text).join('\n');
 assert.match(before,/SET LOCAL enable_nestloop=off/);assert.match(before,/SET LOCAL jit=off/);
});

test('a period longer than 366 days is refused for a run and an export by the rule the other reports use',async()=>{
 const long={from:'2025-01-01',to:'2026-01-03'},longest={from:'2025-01-01',to:'2026-01-02'};
 for(const key of Object.keys(WHO)){
  const {service,sql}=harness(),input={...caller('owner'),key,body:{...body(key),...long}};
  for(const act of ['run','exportCsv'])await assert.rejects(()=>service[act](input),{code:'PERSISTENCE_INVALID',message:'Report date range exceeds 366 days.'},`${act} ${key}`);
  assert.equal(sql.length,0);
  assert.deepEqual(parseCrossReport(key,{...body(key),...longest}).to,longest.to);
 }
});

// Every table read carries the tenant condition. The counts are exact, so taking any one of them out fails here.
test('every table a report or the event list reads is limited to the tenant',async()=>{
 const count=text=>text.split('tenant_id=$1').length-1;
 assert.deepEqual(Object.fromEntries(Object.entries(CROSS_REPORTS).map(([key,report])=>[key,count(report.sql(REPORT_DATASETS))])),
  {members_giving:5,event_then_giving:10,volunteers_giving:5,dues_settled:15,tickets_paid:11});
 const {service,sql}=harness();
 await service.list(caller('owner'));
 assert.equal(count(sql.find(query=>query.text.startsWith('/*cross:events*/')).text),1);
});

test('the event list says when only the latest 500 are offered',async()=>{
 const events=count=>Array.from({length:count},(_,index)=>({event_id:randomUUID(),name:'Day '+index,starts_at:now}));
 for(const [stored,shown,cut] of [[500,500,false],[501,500,true]]){
  const listed=await harness({events:events(stored)}).service.list(caller('owner'));
  assert.equal(listed.events.length,shown);assert.equal(listed.eventsTruncated,cut);
 }
});

test('the audit row of an event export records the event and the number of days',async()=>{
 const {service,audits}=harness();
 await service.exportCsv({...caller('owner'),key:'event_then_giving',body:body('event_then_giving')});
 assert.deepEqual(audits[0].details,{report:'event_then_giving',...range,eventId,withinDays:30,rowCount:0});
});

test('gifts in kind have their own columns, apart from cash',()=>{
 for(const key of ['members_giving','event_then_giving','volunteers_giving'])
  assert.deepEqual(CROSS_REPORTS[key].columns.slice(-7),['giftCount','cashTotalText','cashTotalMinor','inKindText','inKindMinor','currency','currencyScale'],key);
});

test('the body is strict and each question takes only its own fields',()=>{
 const bad=[
  ['members_giving',{}],['members_giving',{from:'2026-01-01'}],['members_giving',{...range,extra:1}],['members_giving',{...range,tenantId}],
  ['members_giving',{from:'2026-02-01',to:'2026-01-31'}],['members_giving',{from:'2026-02-30',to:'2026-03-01'}],['members_giving',{from:'0000-01-01',to:'2026-03-01'}],
  ['members_giving',{...range,withinDays:30}],['members_giving',{...range,eventId}],['dues_settled',{...range,eventId}],
  ['event_then_giving',range],['event_then_giving',{...range,eventId}],['event_then_giving',{...range,withinDays:30}],
  ['event_then_giving',{...range,eventId:'1',withinDays:30}],['event_then_giving',{...range,eventId,withinDays:0}],
  ['event_then_giving',{...range,eventId,withinDays:367}],['event_then_giving',{...range,eventId,withinDays:1.5}],['event_then_giving',{...range,eventId,withinDays:'30'}]
 ];
 for(const [key,input] of bad)assert.throws(()=>parseCrossReport(key,input),{code:'PERSISTENCE_INVALID'},`${key} ${JSON.stringify(input)}`);
 assert.throws(()=>parseCrossReport('payroll',range),{code:'PERSISTENCE_NOT_FOUND'});
 assert.throws(()=>parseCrossReport('constructor',range),{code:'PERSISTENCE_NOT_FOUND'});
 for(const days of [1,366])assert.equal(parseCrossReport('event_then_giving',{...range,eventId,withinDays:days}).withinDays,days);
 assert.deepEqual(parseCrossReport('members_giving',{from:'2026-01-01',to:'2026-01-01'}),{from:'2026-01-01',to:'2026-01-01'});
});

const row={person_name:'=1+1',person_id:randomUUID(),enrollment_id:randomUUID(),term_version:'1',assessed_at:now,currency:'JPY',currency_scale:0,
 assessed_text:'JPY 500',assessed_minor:'500',net_settled_text:'JPY 500',net_settled_minor:'500',
 settlement_source:'Settlements entered by staff',record_type:'Test only',settlement_status:'Posted, test only, no money moved'};

test('an export neutralises formula names, says it is test only and is audited without names',async()=>{
 const {service,audits}=harness({rows:[row]});
 const file=await service.exportCsv({...caller('owner'),key:'dues_settled',body:{...range}});
 const [header,line]=file.csv.split('\r\n');
 assert.equal(header,'personName,personId,enrollmentId,termVersion,assessedAt,assessedText,assessedMinor,netSettledText,netSettledMinor,currency,currencyScale,settlementSource,recordType,settlementStatus');
 assert.ok(line.startsWith("'=1+1,"),line);
 assert.match(line,/Settlements entered by staff,Test only,"Posted, test only, no money moved"$/);
 assert.doesNotMatch(file.csv,/\bpaid\b/i);
 assert.equal(file.filename,'wimblo-dues_settled.csv');
 assert.deepEqual(audits.map(({action,targetType,targetId,details})=>({action,targetType,targetId,details})),
  [{action:'export.report.generated',targetType:'cross_report',targetId:'dues_settled',details:{report:'dues_settled',...range,rowCount:1}}]);
});

// Hand-recorded money is matched to the term, whatever version of the dues it was recorded against, and only what is
// still held counts. Settlements keep their own rule.
test('dues settled also lists money recorded by hand, said as such and never as a test',()=>{
 const sql=CROSS_REPORTS.dues_settled.sql(REPORT_DATASETS);
 assert.match(sql,/by_hand AS \(/);
 assert.match(sql,/offline_payments\.status='Received' GROUP BY 1,2,3,4 HAVING sum\(offline_payments\.net_minor\)>0/);
 assert.match(sql,/'Payments recorded by hand','Recorded by hand','Received, entered by staff' FROM by_hand/);
 assert.match(sql,/a\.dues_version IS NULL OR a\.dues_version=r\.version/);
});

test('an export of a payment recorded by hand keeps its exact amount and says nothing about a test',async()=>{
 const byHand={...row,person_name:'Ada',net_settled_text:'JPY 9007199254740991',net_settled_minor:'9007199254740991',
  settlement_source:'Payments recorded by hand',record_type:'Recorded by hand',settlement_status:'Received, entered by staff'};
 const {service}=harness({rows:[byHand]});
 const file=await service.exportCsv({...caller('owner'),key:'dues_settled',body:{...range}});
 const line=file.csv.split('\r\n')[1];
 assert.match(line,/JPY 9007199254740991,9007199254740991,JPY,0,Payments recorded by hand,Recorded by hand,"Received, entered by staff"$/);
 assert.doesNotMatch(line,/test/i);
});

test('a report too large for its file refuses rather than cuts, and the screen is capped by role',async()=>{
 const many=count=>Array.from({length:count},()=>row);
 await assert.rejects(()=>harness({rows:many(10001)}).service.exportCsv({...caller('owner'),key:'dues_settled',body:{...range}}),
  error=>error.code==='PERSISTENCE_INVALID'&&error.detail.tooLarge===true);
 for(const [role,cap] of [['owner',1000],['staff',100]]){
  const {service,sql}=harness({rows:many(cap+1)});
  const result=await service.run({...caller(role),key:'members_giving',body:{...range}});
  assert.equal(result.rows.length,cap);assert.equal(result.truncated,true);
  assert.equal(sql.at(-1).values.at(-1),cap+1);
 }
});

test('the routes check session, body and recent sign-in in turn, and answer a timeout with advice',async()=>{
 const registered={},app={get:(path,...chain)=>{registered['GET '+path]=chain;},post:(path,...chain)=>{registered['POST '+path]=chain;}};
 const guards={requireTenantSession:(req,res,next)=>next(),requireCsrf:(req,res,next)=>next(),
  requireRecentAuthentication:(req,res,next)=>{next(Object.assign(new Error('stale'),{status:403}));}};
 let failure;
 const service={list:async()=>({reports:[],events:[]}),run:async()=>{throw failure;},exportCsv:async()=>{throw failure;}};
 installCrmCrossReportRoutes(app,{...guards,service});
 assert.deepEqual(Object.keys(registered),['GET /api/crm/cross-reports','POST /api/crm/cross-reports/:key/run','POST /api/crm/cross-reports/:key/export']);
 const drive=async(route,key,input)=>{
  const res={code:200,headers:{},status(code){this.code=code;return this;},json(value){this.body=value;return this;},send(value){this.body=value;return this;},
   set(name,value){this.headers[name]=value;return this;},setHeader(name,value){this.headers[name]=value;}};
  const req={params:{key},body:input,productionSession:caller('owner').auditSession};
  for(const step of registered[route]){
   let passed=false,error;
   try{await step(req,res,failed=>{passed=true;error=failed;});}catch(thrown){error=thrown;}
   if(error)return {error,res};
   if(!passed)break;
  }
  return {res};
 };
 const run='POST /api/crm/cross-reports/:key/run',file='POST /api/crm/cross-reports/:key/export';
 assert.equal((await drive(run,'members_giving',{...range,extra:1})).error.code,'PERSISTENCE_INVALID');
 assert.equal((await drive(run,'members_giving',range)).error.message,'stale');
 assert.equal((await drive(file,'volunteers_giving',range)).error.message,'stale','a file always needs a recent sign-in');
 failure=Object.assign(new Error('slow'),{code:'PERSISTENCE_TIMEOUT',status:503});
 const slow=await drive(run,'volunteers_giving',range);
 assert.equal(slow.res.code,503);assert.match(slow.res.body.error,/Shorten the dates/);
 guards.requireRecentAuthentication=(req,res,next)=>next();
 installCrmCrossReportRoutes(app,{...guards,service});
 failure=Object.assign(new Error('large'),{code:'PERSISTENCE_INVALID',status:400,detail:{tooLarge:true}});
 const large=await drive(file,'volunteers_giving',range);
 assert.equal(large.res.code,422);assert.equal(large.res.body.code,'REPORT_TOO_LARGE');assert.match(large.res.body.error,/Shorten the dates/);
});
