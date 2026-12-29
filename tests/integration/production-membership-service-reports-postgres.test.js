import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createCrmReportingService,requireDataset} from '../../server/production/crmReportingService.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';
import {SIGN_IN_AGAIN_MESSAGE} from '../../shared/signInAgain.js';

// The membership, dues and service case report datasets against the module screens' own APIs, over HTTPS and PostgreSQL.
// The answer to an old sign-in: it is not the answer to a missing role.
const signInAgain={error:SIGN_IN_AGAIN_MESSAGE,code:'SIGN_IN_AGAIN'};
const root=fileURLToPath(new URL('../../',import.meta.url));
async function login(t,origin,{email,password,secret}){
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const client=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,extraHTTPHeaders:{Origin:origin},maxRedirects:0});
 t.after(()=>client.dispose());
 const {challengeToken}=await (await client.post('/api/auth/login',{data:{email,password}})).json();
 const verified=await client.post('/api/auth/mfa/verify',{data:{challengeToken,code:totp(secret)}});
 assert.equal(verified.status(),200);
 const {csrfToken}=await verified.json();
 const send=(url,data,method=data?'POST':'GET')=>client.fetch(url,{method,data,headers:{'X-CSRF-Token':csrfToken},timeout:60_000});
 return async(url,data,expected=200,method)=>{
  const response=await send(url,data,method),text=await response.text();
  assert.equal(response.status(),expected,url+' '+text);
  return response.headers()['content-type']?.startsWith('text/csv')?text:JSON.parse(text);
 };
}

const DATASETS={
 memberships:['planName','status','partyId','startsOn','endsOn','cancelledOn'],
 membership_dues:['enrollmentId','status','amountText','amountMinor','currency','currencyScale','assessedAt'],
 service_cases:['queueName','status','openedAt','lastChangedAt','closedAt','reopenedCount','dueAt','escalated']
};
const DATE_FIELD={memberships:'startsOn',membership_dues:'assessedAt',service_cases:'openedAt'};
const MARKER='Zq7MARKER';
const key=()=>({requestId:randomUUID()});
const definition=(dataset,extra={})=>({dataset,columns:DATASETS[dataset],...extra});
const plain=value=>JSON.parse(JSON.stringify(value));
const sorted=rows=>rows.map(row=>JSON.stringify(row,Object.keys(row).sort())).sort();
const same=(actual,expected,message)=>assert.deepEqual(sorted(actual),sorted(expected),message);
const today=new Date().toISOString().slice(0,10);
const day=n=>new Date(Date.parse(today+'T00:00:00Z')+n*86_400_000).toISOString().slice(0,10);

test('Membership, dues and service case reports match the module screens',{timeout:600_000},async t=>{
 const {origin,accounts,tenantPool,database}=await createProductionHarness(root,cleanup=>t.after(cleanup),
  {includeMembership:true,includeService:true,includeStaff:true});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [owner,staff,viewer,other]=await Promise.all([a.owner,a.staff,a.viewer,b.owner].map(user=>login(t,origin,user)));
 const person=async name=>(await owner('/api/crm/people',{displayName:`${MARKER} ${name}`,firstName:MARKER,lastName:name,status:'active'},201)).party.partyId;
 const people={};
 for(const name of ['starts','tomorrow','ends','lapsed','cancelled','never','renewed','case'])people[name]=await person(name);
 const reason=MARKER+' reason';

 // Memberships: each status on its boundary day, two cancellations and one renewal under a renamed plan.
 const plans='/api/membership/plans',enrollments='/api/membership/enrollments';
 const planFields={name:'Garden program',description:MARKER+' plan description',active:true,graceDays:0};
 const {planId}=await owner(plans,{...key(),expectedVersion:0,...planFields});
 const enrollmentIds={};
 const enroll=async(who,from,to)=>enrollmentIds[who]=(await staff(enrollments,{...key(),partyId:people[who],partyVersion:1,planId,planVersion:1,
  startsOn:day(from),endsOn:day(to),reason})).enrollmentId;
 await enroll('starts',0,30);await enroll('tomorrow',1,30);await enroll('ends',-10,0);await enroll('lapsed',-10,-1);
 await enroll('cancelled',-5,5);await enroll('never',5,10);await enroll('renewed',-20,0);

 // Dues: scales 0, 2 and 3, a void, a void then a new assessment, and one assessment per term of the renewed enrollment.
 const dues=(who,term)=>`${enrollments}/${enrollmentIds[who]}/dues/${term}`;
 const due=(who,termVersion,enrollmentVersion,version,action,amountMinor,currency,currencyScale)=>owner(dues(who,termVersion),
  {...key(),expectedTermVersion:enrollmentVersion,expectedVersion:version,action,amountMinor,currency,currencyScale,reason});
 await due('starts',1,1,0,'assess',5000,'JPY',0);
 await due('tomorrow',1,1,0,'assess',Number.MAX_SAFE_INTEGER,'KWD',3);
 await due('ends',1,1,0,'assess',7,'KWD',3);
 await due('ends',1,1,1,'void',7,'KWD',3);
 await due('ends',1,1,2,'assess',8,'KWD',3);
 await due('lapsed',1,1,0,'assess',12305,'SAR',2);
 await due('cancelled',1,1,0,'assess',300,'SAR',2);
 await staff(`${enrollments}/${enrollmentIds.cancelled}/cancel`,{...key(),expectedVersion:1,reason});
 await staff(`${enrollments}/${enrollmentIds.never}/cancel`,{...key(),expectedVersion:1,reason});
 await owner(`${plans}/${planId}`,{...key(),expectedVersion:1,...planFields,name:'Orchard program'});
 await staff(`${enrollments}/${enrollmentIds.renewed}/renew`,{...key(),expectedVersion:1,planVersion:2,partyVersion:1,endsOn:day(20),reason});
 await due('renewed',1,2,0,'assess',100,'SAR',2);
 await due('renewed',1,2,1,'void',100,'SAR',2);
 await due('renewed',2,2,0,'assess',250,'SAR',2);

 // Service cases: open, waiting, moved and closed, reopened twice, reopened then closed, under a queue renamed later.
 const queues='/api/service/queues',cases='/api/service/cases';
 const queue=(name,expectedVersion=0)=>({...key(),expectedVersion,name,description:MARKER+' routing notes',active:true});
 const {queueId}=await owner(queues,queue('Intake desk'));
 const {queueId:nextQueue}=await owner(queues,queue('Resolution desk'));
 const open=async()=>(await staff(cases,{...key(),partyId:people.case,partyVersion:1,queueId,queueVersion:1,subject:MARKER+' subject',reason})).caseId;
 const change=(caseId,action,expectedVersion,extra={})=>staff(`${cases}/${caseId}/${action}`,{...key(),expectedVersion,reason,...extra});
 await open();
 await change(await open(),'wait',1);
 const moved=await open();
 await change(moved,'move',1,{queueId:nextQueue,queueVersion:1});
 await change(moved,'assign',2,{ownerIdentityId:a.staff.identityId});
 await change(moved,'close',3);
 for(const actions of [['close','reopen','close','reopen'],['close','reopen','close']]){
  const caseId=await open();
  for(const [index,action] of actions.entries())await change(caseId,action,index+1);
 }
 await owner(`${queues}/${queueId}`,queue('Front desk',1));

 // What the module screens say.
 const screenMemberships=(await owner(enrollments)).enrollments;
 const moduleMemberships=screenMemberships.map(row=>({planName:row.planName,status:row.status,partyId:row.partyId,
  startsOn:row.startsOn,endsOn:row.endsOn,cancelledOn:row.cancelledOn}));
 const moduleDues=[];
 for(const {enrollmentId} of screenMemberships){
  const {terms}=await owner(`${enrollments}/${enrollmentId}/dues`);
  for(const {termVersion,assessment} of terms){
   if(!assessment)continue;
   const {events}=await owner(`${enrollments}/${enrollmentId}/dues/${termVersion}`);
   const {status,amountMinor,currency,currencyScale}=assessment;
   // Written out from the digits, so the expectation shares no arithmetic with the report.
   const digits=String(amountMinor).padStart(currencyScale+1,'0');
   moduleDues.push({enrollmentId,status,amountMinor,currency,currencyScale,
    amountText:`${currency} ${currencyScale?digits.slice(0,-currencyScale)+'.'+digits.slice(-currencyScale):digits}`,
    assessedAt:events.find(event=>event.status==='assessed').at});
  }
 }
 const screenCases=(await staff(cases)).cases;
 const moduleCases=[];
 for(const row of screenCases){
  const {events}=await staff(`${cases}/${row.caseId}`);
  moduleCases.push({queueName:row.queueName,status:row.status,openedAt:events.at(-1).at,lastChangedAt:row.updatedAt,
   closedAt:row.status==='closed'?row.updatedAt:null,reopenedCount:events.filter(event=>event.action==='reopen').length,
   dueAt:row.dueAt,escalated:row.escalated?'yes':'no'});
 }
 const moduleRows={memberships:moduleMemberships,membership_dues:moduleDues,service_cases:moduleCases};

 // The bulk report routes allow 20 requests a minute per person, so the exhaustive and timed checks call the
 // same service directly, on the same application role, row security and statement timeout.
 const modules=createModuleService({tenantPool});
 const service=createCrmReportingService({tenantPool,moduleService:modules,auditService:{run:async({tenantId,write})=>({result:await tenantPool.withTransaction(tenantId,write)})}});
 const caller=(account,role,tenant)=>({tenantId:tenant,actorIdentityId:account.identityId,actorRole:role,
  auditSession:{tenantId:tenant,identityId:account.identityId,recentAuthenticatedAt:new Date(),membership:{role}}});
 const asOwner=()=>caller(a.owner,'owner',tenantId),asTheirs=()=>caller(b.owner,'owner',b.tenantId);
 const rowsFor=async(dataset,extra,who=asOwner())=>plain((await service.executeReport({...who,definition:definition(dataset,extra)})).rows);
 const totalFor=async(dataset,from,to,who=asOwner())=>(await service.dashboard({...who,dataset,from,to})).total;
 const exportFor=async(dataset,extra,who=asOwner())=>(await service.exportReport({...who,definition:definition(dataset,extra)})).csv;
 const dashboardUrl=dataset=>`/api/crm/dashboard?dataset=${dataset}&from=${day(-30)}&to=${day(30)}`;
 const execute=(api,dataset,expected)=>api('/api/crm/reports/execute',{definition:definition(dataset)},expected);
 const exported=(api,dataset,expected)=>api('/api/crm/exports',{definition:definition(dataset)},expected);

 await t.test('preview and dashboard equal the module screens, latest versions only',async()=>{
  for(const dataset of Object.keys(DATASETS))same((await execute(owner,dataset)).rows,moduleRows[dataset],dataset);
  const status=who=>moduleMemberships.find(row=>row.partyId===people[who]).status;
  assert.deepEqual(['starts','tomorrow','ends','lapsed','cancelled','never','renewed'].map(status),
   ['active','scheduled','active','lapsed','cancelled','cancelled','active']);
  const renewed=(await rowsFor('memberships',{filters:[{field:'partyId',operator:'eq',value:people.renewed}]}));
  assert.deepEqual(renewed,[{planName:'Orchard program',status:'active',partyId:people.renewed,startsOn:day(-20),endsOn:day(20),cancelledOn:null}]);
  assert.deepEqual(moduleDues.map(row=>`${row.amountText} ${row.status}`).sort(),['JPY 5000 assessed','KWD 0.008 assessed',
   'KWD 9007199254740.991 assessed','SAR 1.00 void','SAR 123.05 assessed','SAR 2.50 assessed','SAR 3.00 assessed']);
  assert.deepEqual(moduleCases.map(row=>`${row.queueName}:${row.status}:${row.reopenedCount}`).sort(),
   ['Front desk:closed:1','Front desk:open:0','Front desk:open:2','Front desk:waiting:0','Resolution desk:closed:0']);
  assert.equal(await totalFor('memberships',day(0),day(0)),1,'a membership that starts today');
  assert.equal(await totalFor('memberships',day(1),day(1)),1);
  assert.equal(await totalFor('memberships',day(-20),day(5)),moduleMemberships.length);
  assert.equal(await totalFor('membership_dues',day(0),day(1)),moduleDues.length);
  assert.equal(await totalFor('service_cases',day(0),day(1)),moduleCases.length);
  assert.equal(await totalFor('service_cases',day(-30),day(-1)),0);
  assert.equal((await owner(dashboardUrl('memberships'))).dashboard.total,moduleMemberships.length);
  const closed=await rowsFor('service_cases',{filters:[{field:'status',operator:'eq',value:'closed'}],sort:{field:'reopenedCount',direction:'desc'}});
  assert.deepEqual(closed.map(row=>row.reopenedCount),[1,0]);
  const admin=caller(a.owner,'admin',tenantId);
  for(const dataset of Object.keys(DATASETS)){
   same(await rowsFor(dataset,{},admin),moduleRows[dataset],'admin '+dataset);
   assert.equal((await exportFor(dataset,{},admin)).split('\r\n').length,moduleRows[dataset].length+2,dataset);
  }
 });

 await t.test('a currency scale beyond smallint filters instead of failing in PostgreSQL',async()=>{
  const where=(operator,value)=>({filters:[{field:'currencyScale',operator,value}]});
  assert.deepEqual(await rowsFor('membership_dues',where('eq',40000)),[]);
  assert.equal((await rowsFor('membership_dues',where('lte',40000))).length,moduleDues.length);
  assert.deepEqual((await rowsFor('membership_dues',where('eq',3))).map(row=>row.currencyScale),[3,3]);
 });

 await t.test('export, preview and dashboard carry no case text, person name or case identity',async()=>{
  for(const dataset of Object.keys(DATASETS)){
   const file=await exported(owner,dataset);
   assert.equal(file.split('\r\n')[0],DATASETS[dataset].join(','),dataset);
   for(const output of [file,JSON.stringify(await rowsFor(dataset)),JSON.stringify(await owner(dashboardUrl(dataset)))]){
    assert.ok(!output.includes(MARKER),dataset+' leaks typed text: '+output);
    assert.doesNotMatch(output,/@example\.test/,dataset);
   }
  }
  const casesText=JSON.stringify([await rowsFor('service_cases'),await exportFor('service_cases')]);
  for(const id of [...Object.values(people),...screenCases.map(row=>row.caseId),a.staff.identityId,a.owner.identityId,queueId,nextQueue]){
   assert.ok(!casesText.includes(id),id);
  }
  for(const column of ['subject','reason','partyId','ownerIdentityId','description','caseId']){
   await assert.rejects(()=>service.executeReport({...asOwner(),definition:{dataset:'service_cases',columns:[column]}}),{code:/./},column);
  }
  assert.match(await exportFor('membership_dues'),/KWD 9007199254740\.991,9007199254740991,KWD,3,/);
 });

 await t.test('each role gets what the module screen gives it, and nothing can be saved or scheduled',async()=>{
  for(const dataset of ['memberships','service_cases']){
   same((await execute(staff,dataset)).rows,moduleRows[dataset],dataset);
   assert.ok((await staff(dashboardUrl(dataset))).dashboard.total>0,dataset);
  }
  await execute(staff,'membership_dues',403);
  await staff(dashboardUrl('membership_dues'),undefined,403);
  for(const dataset of Object.keys(DATASETS)){
   await execute(viewer,dataset,403);
   await viewer(dashboardUrl(dataset),undefined,403);
   for(const api of [staff,viewer])await exported(api,dataset,403);
   await owner('/api/crm/reports',{name:'Kept',definition:definition(dataset)},400);
   await viewer('/api/crm/reports',{name:'Kept',definition:definition(dataset)},403);
   await assert.rejects(()=>requireDataset(asOwner(),dataset,'schedule',{allows:async()=>true}),{message:/cannot be scheduled/},dataset);
  }
  assert.deepEqual((await owner('/api/crm/reports')).reports,[]);
  await owner('/api/crm/report-schedules',{reportId:randomUUID(),reportVersion:1,dueAt:'2027-12-01T00:00:00.000Z'},404);
 });

 const url=localDatabaseUrl();url.pathname='/'+database;
 const admin=createPostgresPool({connectionString:url.toString(),max:1,statementTimeoutMs:120_000});
 t.after(()=>admin.end());

 await t.test('a stale sign-in is refused',async()=>{
  const sessions='wimblo_platform.opaque_sessions WHERE tenant_id=$1 AND identity_id=$2 AND revoked_at IS NULL';
  const {rows:[original]}=await admin.withAdminSession(db=>db.query(`SELECT recent_authenticated_at::text AS stamp FROM ${sessions}`,[tenantId,a.owner.identityId]));
  const set=stamp=>admin.withAdminSession(db=>db.query(`UPDATE wimblo_platform.opaque_sessions SET recent_authenticated_at=$3::timestamptz
   WHERE tenant_id=$1 AND identity_id=$2 AND revoked_at IS NULL`,[tenantId,a.owner.identityId,stamp]));
  await set(new Date(Date.now()-3_600_000).toISOString());
  try{
   for(const dataset of Object.keys(DATASETS)){
    for(const refused of [await execute(owner,dataset,403),await owner(dashboardUrl(dataset),undefined,403),await exported(owner,dataset,403)])
     assert.deepEqual(refused,signInAgain,dataset);
   }
  }finally{await set(original.stamp);}
  assert.equal((await execute(owner,'service_cases')).rows.length,moduleCases.length);
 });

 await t.test('another tenant sees none of it',async()=>{
  for(const dataset of Object.keys(DATASETS)){
   assert.deepEqual((await execute(other,dataset)).rows,[],dataset);
   assert.equal((await other(dashboardUrl(dataset))).dashboard.total,0,dataset);
   assert.equal(await exported(other,dataset),DATASETS[dataset].join(',')+'\r\n',dataset);
  }
  assert.deepEqual(await rowsFor('memberships',{filters:[{field:'partyId',operator:'eq',value:people.renewed}]},asTheirs()),[]);
  assert.deepEqual(await rowsFor('membership_dues',{filters:[{field:'enrollmentId',operator:'eq',value:enrollmentIds.renewed}]},asTheirs()),[]);
 });

 await t.test('a paused module or Core keeps the reports readable and a disabled module is refused',async()=>{
  const move=(method,code,expectedVersion,extra={})=>modules[method]({tenantId,code,expectedVersion,reason:'Local reporting check',actorIdentityId:a.owner.identityId,...extra});
  const readable=async label=>{
   for(const dataset of Object.keys(DATASETS)){
    same(await rowsFor(dataset),moduleRows[dataset],`${label} ${dataset}`);
    assert.equal((await exportFor(dataset)).split('\r\n').length,moduleRows[dataset].length+2,`${label} ${dataset}`);
   }
  };
  await move('suspend','membership',1);
  await move('suspend','service',1);
  await readable('paused module');
  await move('suspend','core',1);
  await readable('paused core');
  same((await execute(owner,'memberships')).rows,moduleMemberships,'paused core over HTTPS');
  // Over HTTPS the export is recorded by the real audit service.
  const audits=async()=>(await admin.withAdminSession(db=>db.query(`SELECT count(*)::int AS total FROM wimblo_platform.sensitive_audit
   WHERE tenant_id=$1 AND actor_identity_id=$2 AND action='export.report.generated' AND target_id='membership_dues'`,[tenantId,a.owner.identityId]))).rows[0].total;
  const before=await audits();
  assert.equal((await exported(owner,'membership_dues')).split('\r\n').length,moduleDues.length+2,'paused core dues export');
  assert.equal(await audits(),before+1);
  for(const code of ['membership','service']){
   await move('beginRetirement',code,2,{dependencyReview:true,exportReview:true});
   await move('disable',code,3);
  }
  for(const dataset of Object.keys(DATASETS)){
   await execute(owner,dataset,403);
   await assert.rejects(()=>service.exportReport({...asOwner(),definition:definition(dataset)}),{message:/unavailable/},dataset);
   await assert.rejects(()=>totalFor(dataset,day(0),day(0)),{message:/unavailable/},dataset);
  }
 });

 await t.test('50,000 rows per source over two years finish inside the statement timeout',async()=>{
  const theirs=b.tenantId;
  // Seeded directly as the database owner, with triggers and foreign keys off; table checks still apply.
  await admin.withAdminSession(async db=>{
   await db.query("SET session_replication_role='replica'");
   const at="now()-interval '730 days'+n*(interval '730 days'/50000)",id=(kind,n)=>`md5('${kind}'||(${n}))::uuid`;
   const on="current_date-730+(n*730/50000)";
   const insert=(table,columns,select,rows=50000)=>db.query(`INSERT INTO ${table}(tenant_id,${columns}) SELECT $1,${select} FROM generate_series(1,${rows}) n`,[theirs]);
   await insert('membership_plans','plan_id,version,name,description,active,actor_identity_id,request_id',
    `${id('plan','n')},1,'Plan '||n,'Seeded',true,${id('actor',1)},${id('planq','n')}`,100);
   for(const [version,action] of [[1,'enroll'],[2,'renew']])
    await insert('membership_terms','enrollment_id,version,action,plan_id,plan_version,party_id,party_version,starts_on,ends_on,reason,actor_identity_id,request_id,at',
     `${id('m','n')},${version},'${action}',${id('plan','(n-1)%100+1')},1,${id('p','n')},1,${on},${on}+${version*365},'Seeded',${id('actor',1)},${id('termq'+version,'n')},${at}`);
   for(const [version,status] of [[1,'assessed'],[2,'void'],[3,'assessed']])
    await insert('membership_dues','enrollment_id,term_version,version,enrollment_version,status,amount_minor,currency,currency_scale,reason,actor_identity_id,request_id,at,due_on',
     `${id('m','n')},1,${version},2,'${status}',1000+n,'SAR',2,'Seeded',${id('actor',1)},${id('dueq'+version,'n')},${at},${on}`);
   await insert('service_queues','queue_id,version,name,description,active,actor_identity_id,request_id',
    `${id('sq','n')},1,'Queue '||n,'Seeded',true,${id('actor',1)},${id('sqq','n')}`,100);
   for(const [version,action,status] of [[1,'create','open'],[2,'close','closed'],[3,'reopen','open']])
    await insert('service_cases','case_id,version,action,queue_id,queue_version,party_id,party_version,subject,status,reason,actor_identity_id,request_id,at',
     `${id('c','n')},${version},'${action}',${id('sq','(n-1)%100+1')},1,${id('p','n')},1,'Seeded',${`'${status}'`},'Seeded',${id('actor',1)},${id('caseq'+version,'n')},${at}`);
   for(const table of ['membership_plans','membership_terms','membership_dues','service_queues','service_cases'])await db.query('ANALYZE '+table);
  });
  const timed=async(label,work)=>{const start=performance.now(),result=await work();t.diagnostic(`${label}: ${Math.round(performance.now()-start)} ms`);return result;};
  for(const dataset of Object.keys(DATASETS)){
   const sort={field:DATE_FIELD[dataset],direction:'desc'};
   const preview=await timed(`${dataset} preview, sorted`,()=>service.executeReport({...asTheirs(),definition:definition(dataset,{sort})}));
   assert.equal(preview.rows.length,1000,dataset);assert.equal(preview.truncated,true);
   const total=await timed(`${dataset} dashboard, one year`,()=>totalFor(dataset,day(-365),day(0),asTheirs()));
   assert.ok(total>20_000&&total<30_000,`${dataset} ${total}`);
   // Export refuses more than 10,000 rows, so this asks for about eighty days of the two years.
   const file=await timed(`${dataset} export, sorted`,()=>service.exportReport({...asTheirs(),definition:definition(dataset,{sort,dateRange:{from:day(-80),to:day(0)}})}));
   assert.ok(file.rowCount>4000,`${dataset} ${file.rowCount}`);
  }
 });
});
