import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createCrmReportingService} from '../../server/production/crmReportingService.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';

// The events and volunteers report datasets against the module screens' own APIs, over HTTPS and PostgreSQL.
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
 const call=async(url,data,expected=200,method)=>{
  const response=await send(url,data,method),text=await response.text();
  assert.equal(response.status(),expected,url+' '+text);
  return response.headers()['content-type']?.startsWith('text/csv')?text:JSON.parse(text);
 };
 return call;
}

const DATASETS={
 events:['name','startsAt','endsAt','status','capacity','confirmed','waitlisted','checkedIn','cancelled'],
 event_registrations:['eventId','eventName','eventStartsAt','ticketName','status','partyId','createdAt','checkedInAt'],
 volunteer_signups:['opportunityName','shiftName','shiftStartsAt','status','partyId','createdAt'],
 volunteer_hours:['opportunityName','shiftName','partyId','status','minutes','startsAt','decidedAt']
};
const key=()=>({requestId:randomUUID()});
const definition=(dataset,extra={})=>({dataset,columns:DATASETS[dataset],...extra});
const run=(api,dataset,extra,expected)=>api('/api/crm/reports/execute',{definition:definition(dataset,extra)},expected);
const count=async(api,dataset,from,to,expected=200)=>(await api(`/api/crm/dashboard?dataset=${dataset}&from=${from}&to=${to}`,undefined,expected)).dashboard?.total;
const exported=(api,dataset,extra,expected)=>api('/api/crm/exports',{definition:definition(dataset,extra)},expected);
const sorted=rows=>rows.map(row=>JSON.stringify(row,Object.keys(row).sort())).sort();
const same=(actual,expected,message)=>assert.deepEqual(sorted(actual),sorted(expected),message);
const days=sinceNow=>new Date(Date.now()+sinceNow*86_400_000).toISOString().slice(0,10);

test('Events and volunteers reports match the module screens',{timeout:600_000},async t=>{
 const {origin,accounts,tenantPool,database}=await createProductionHarness(root,cleanup=>t.after(cleanup),
  {includeEvents:true,includeVolunteer:true,includeStaff:true});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [owner,staff,viewer,other]=await Promise.all([a.owner,a.staff,a.viewer,b.owner].map(user=>login(t,origin,user)));
 const person=async(name,api=owner)=>(await api('/api/crm/people',{displayName:name+' Local',firstName:name,lastName:'Local',status:'active'},201)).party.partyId;
 const [ada,bea,cal,dia]=[await person('Ada'),await person('Bea'),await person('Cal'),await person('Dia')];

 // Events: a cancellation, a promotion from the waiting list, a check-in and a second registration by the same person.
 const newEvent=(name,startsAt,ticket,api=owner)=>api('/api/events',{...key(),name,location:'Hall',startsAt,endsAt:new Date(Date.parse(startsAt)+3_600_000).toISOString(),capacity:2,ticketTypes:[{name:ticket,capacity:2}]},201);
 const {eventId}=await newEvent('=SUM(1+1)','2027-03-01T23:30:00.000Z','+cmd');
 const {eventId:emptyEventId}=await newEvent('Quiet evening','2027-04-01T18:00:00.000Z','General');
 const eventPath='/api/events/'+eventId;
 const ticketTypeId=(await owner(eventPath)).ticketTypes[0].ticketTypeId;
 const register=async partyId=>(await owner(eventPath+'/registrations',{...key(),partyId,ticketTypeId},201)).registrationId;
 const adaRegistration=await register(ada),beaRegistration=await register(bea);
 await register(cal);
 await owner(`${eventPath}/registrations/${beaRegistration}/cancel`,{...key(),expectedVersion:1,reason:'Private schedule conflict'});
 await owner(`${eventPath}/registrations/${adaRegistration}/check-in`,{...key(),expectedVersion:1});
 await register(bea);

 // Volunteering: a cancelled and repeated signup, hours reversed and resubmitted, rejected, and still pending.
 const base='/api/volunteer/opportunities';
 const {opportunityId}=await owner(base,{...key(),name:'@evil drive',description:'Sort donations',location:'Local hall'},201);
 const path=base+'/'+opportunityId;
 const shiftStart='2025-07-01T22:00:00.000Z';
 const {shiftId}=await owner(path+'/shifts',{...key(),name:'-10 shift',capacity:3,startsAt:shiftStart,endsAt:'2025-07-02T01:00:00.000Z'},201);
 const signups=path+'/shifts/'+shiftId+'/signups';
 const signup=async partyId=>(await staff(signups,{...key(),partyId},201)).signupId;
 const adaSignup=await signup(ada),beaSignup=await signup(bea),calSignup=await signup(cal),diaSignup=await signup(dia);
 await staff(`${signups}/${calSignup}/cancel`,{...key(),expectedVersion:1,reason:'Private schedule change'});
 await signup(cal);
 const signupVersion=async signupId=>(await owner(signups)).items.find(row=>row.signupId===signupId).version;
 const hours=async(api,signupId,action,expectedVersion,extra,expected=200)=>api(`${path}/hours/${signupId}/${action}`,{...key(),shiftId,signupVersion:await signupVersion(signupId),expectedVersion,...extra},expected);
 const period=(from,to)=>({startsAt:`2025-07-01T${from}:00.000Z`,endsAt:`2025-07-01T${to}:00.000Z`});
 const reason={reason:'Private correction note'};
 await hours(staff,adaSignup,'submit',0,period('22:00','23:00'));
 await hours(owner,adaSignup,'approve',1);
 await hours(owner,adaSignup,'reverse',2,reason);
 await hours(staff,adaSignup,'submit',3,period('22:15','23:00'));
 await hours(owner,adaSignup,'approve',4);
 await hours(staff,beaSignup,'submit',0,period('22:00','22:30'));
 await hours(owner,beaSignup,'reject',1,reason);
 await hours(staff,diaSignup,'submit',0,period('22:00','22:20'));

 // What the module screens say.
 const eventList=(await owner('/api/events')).events,eventDetail=await owner(eventPath);
 const moduleEvents=await Promise.all(eventList.map(async event=>({name:event.name,startsAt:event.startsAt,endsAt:event.endsAt,status:event.status,
  capacity:event.capacity,confirmed:event.confirmedCount,waitlisted:event.waitlistedCount,checkedIn:event.checkedInCount,
  cancelled:(await owner('/api/events/'+event.eventId)).registrations.filter(row=>row.status==='cancelled').length})));
 const ticketName=new Map(eventDetail.ticketTypes.map(type=>[type.ticketTypeId,type.name]));
 const moduleRegistrations=eventDetail.registrations.map(row=>({eventId,eventName:eventDetail.event.name,eventStartsAt:eventDetail.event.startsAt,
  ticketName:ticketName.get(row.ticketTypeId),status:row.status,partyId:row.partyId,createdAt:row.createdAt,checkedInAt:row.checkedInAt??null}));
 const {opportunity}=await owner(path),shift=(await owner(path+'/shifts')).items[0],signupRows=(await owner(signups)).items;
 const moduleSignups=signupRows.map(row=>({opportunityName:opportunity.name,shiftName:shift.name,shiftStartsAt:shift.startsAt,
  status:row.status,partyId:row.partyId,createdAt:row.createdAt}));
 const moduleHours=await owner(path+'/hours');
 const hourRows=moduleHours.items.flatMap(({record,signup})=>record?[{...record,partyId:signup.partyId}]:[]).map(record=>({opportunityName:opportunity.name,shiftName:shift.name,
  partyId:record.partyId,status:record.status,minutes:record.minutes,
  startsAt:record.startsAt,decidedAt:record.status==='pending'?null:record.history.at(-1).at}));

 // The bulk report routes allow 20 requests a minute per person, so the exhaustive and timed checks call the
 // same service directly, on the same application role, row security and statement timeout.
 const modules=createModuleService({tenantPool});
 const service=createCrmReportingService({tenantPool,moduleService:modules,auditService:{run:async({tenantId,write})=>({result:await tenantPool.withTransaction(tenantId,write)})}});

 await t.test('preview and dashboard equal the module screens',async()=>{
  assert.equal(moduleRegistrations.length,4);
  assert.deepEqual(moduleRegistrations.map(row=>row.status).sort(),['cancelled','checked_in','confirmed','waitlisted']);
  same((await run(owner,'events')).rows,moduleEvents,'events');
  same((await run(owner,'event_registrations')).rows,moduleRegistrations,'registrations');
  same((await run(owner,'volunteer_signups')).rows,moduleSignups,'signups');
  same((await run(owner,'volunteer_hours')).rows,hourRows,'hours');
  // Three records for three signups: the reversed and replaced hours of one signup are not counted again.
  assert.deepEqual(hourRows.map(row=>`${row.status}:${row.minutes}`).sort(),['approved:45','pending:20','rejected:30']);
  const rows=(await run(owner,'volunteer_hours')).rows,total=status=>rows.filter(row=>row.status===status).reduce((sum,row)=>sum+row.minutes,0);
  assert.deepEqual([total('approved'),total('pending')],[moduleHours.approvedMinutes,moduleHours.pendingMinutes]);
  assert.equal(await count(owner,'events','2027-01-01','2027-12-31'),eventList.length);
  assert.equal(await count(owner,'events','2027-03-01','2027-03-01'),1,'the range is a UTC day');
  assert.equal(await count(owner,'events','2027-03-02','2027-03-02'),0);
  assert.equal(await count(owner,'event_registrations',days(-1),days(1)),moduleRegistrations.length);
  assert.equal(await count(owner,'volunteer_signups','2025-07-01','2025-07-01'),moduleSignups.length);
  assert.equal(await count(owner,'volunteer_hours','2025-07-01','2025-07-01'),hourRows.length);
  const busy=await run(owner,'events',{filters:[{field:'cancelled',operator:'gte',value:1}],sort:{field:'startsAt',direction:'desc'}});
  assert.deepEqual(busy.rows.map(row=>row.name),['=SUM(1+1)']);
  const mine=await run(owner,'event_registrations',{filters:[{field:'partyId',operator:'eq',value:bea},{field:'eventId',operator:'eq',value:eventId}]});
  assert.deepEqual(mine.rows.map(row=>row.status).sort(),['cancelled',moduleRegistrations.filter(row=>row.partyId===bea).at(-1).status].sort());
 });

 await t.test('export writes UTC dates, neutralises formulas and carries no private text',async()=>{
  const files={};
  for(const dataset of Object.keys(DATASETS)){
   files[dataset]=await exported(owner,dataset);
   assert.equal(files[dataset].split('\r\n')[0],DATASETS[dataset].join(','),dataset);
   assert.doesNotMatch(files[dataset],/Private|Ada Local|@example\.test/,dataset);
  }
  assert.match(files.events,/'=SUM\(1\+1\),2027-03-01T23:30:00\.000Z,2027-03-02T00:30:00\.000Z,open,2,/);
  assert.match(files.event_registrations,/'=SUM\(1\+1\),2027-03-01T23:30:00\.000Z,'\+cmd,/);
  assert.match(files.volunteer_signups,/'@evil drive,'-10 shift,2025-07-01T22:00:00\.000Z/);
  assert.match(files.volunteer_hours,/approved,45,2025-07-01T22:15:00\.000Z,\d{4}-\d\d-\d\dT[\d:.]+Z/);
 });

 await t.test('each role gets what the design gives it, and nothing can be saved or scheduled yet',async()=>{
  for(const api of [staff,viewer])for(const dataset of ['events','event_registrations','volunteer_signups']){
   assert.ok((await run(api,dataset)).rows.length>0,dataset);
  }
  assert.equal((await run(staff,'volunteer_hours')).rows.length,3);
  await run(viewer,'volunteer_hours',{},403);
  await count(viewer,'volunteer_hours','2025-07-01','2025-07-01',403);
  for(const api of [staff,viewer])for(const dataset of Object.keys(DATASETS))await exported(api,dataset,{},403);
  for(const dataset of Object.keys(DATASETS)){
   await owner('/api/crm/reports',{name:'Kept',definition:definition(dataset)},400);
   await viewer('/api/crm/reports',{name:'Kept',definition:definition(dataset)},403);
  }
  assert.deepEqual((await owner('/api/crm/reports')).reports,[]);
  await owner('/api/crm/report-schedules',{reportId:randomUUID(),reportVersion:1,dueAt:'2027-12-01T00:00:00.000Z'},404);
 });

 await t.test('another tenant sees none of it',async()=>{
  for(const dataset of Object.keys(DATASETS)){
   assert.deepEqual((await run(other,dataset)).rows,[],dataset);
   assert.equal(await count(other,dataset,'2025-07-01','2025-07-01'),0,dataset);
   assert.equal(await exported(other,dataset),DATASETS[dataset].join(',')+'\r\n',dataset);
  }
  assert.deepEqual((await run(other,'event_registrations',{filters:[{field:'eventId',operator:'eq',value:eventId}]})).rows,[]);
  await newEvent('Their event','2027-05-01T18:00:00.000Z','General',other);
  assert.deepEqual((await run(other,'events')).rows.map(row=>row.name),['Their event']);
  same((await run(owner,'events')).rows,moduleEvents);
 });

 await t.test('a paused module keeps its records readable and a disabled one is refused',async()=>{
  const change=(method,code,expectedVersion,extra={})=>modules[method]({tenantId,code,expectedVersion,reason:'Local reporting check',actorIdentityId:a.owner.identityId,...extra});
  await change('suspend','events',1);
  await change('suspend','volunteer',1);
  same((await run(owner,'events')).rows,moduleEvents);
  same((await run(owner,'volunteer_signups')).rows,moduleSignups);
  assert.match(await exported(owner,'event_registrations'),/waitlisted/);
  // The hours screen refuses a paused module, so the report does too.
  await owner(path+'/hours',undefined,403);
  await run(owner,'volunteer_hours',{},403);
  await exported(owner,'volunteer_hours',{},403);
  for(const code of ['events','volunteer']){
   await change('beginRetirement',code,2,{dependencyReview:true,exportReview:true});
   await change('disable',code,3);
  }
  await run(staff,'events',{},403);
  const caller={tenantId,actorIdentityId:a.owner.identityId,actorRole:'owner'};
  for(const dataset of Object.keys(DATASETS)){
   await assert.rejects(()=>service.executeReport({...caller,definition:definition(dataset)}),{status:403},dataset);
   await assert.rejects(()=>service.exportReport({...caller,definition:definition(dataset)}),{status:403},dataset);
   await count(owner,dataset,'2025-07-01','2025-07-01',403);
  }
 });

 await t.test('50,000 rows per source over two years finish inside the statement timeout',async()=>{
  const theirs=b.tenantId,url=localDatabaseUrl();url.pathname='/'+database;
  const admin=createPostgresPool({connectionString:url.toString(),max:1,statementTimeoutMs:120_000});
  t.after(()=>admin.end());
  // Seeded directly as the database owner, with triggers and foreign keys off; table checks still apply.
  await admin.withAdminSession(async db=>{
   await db.query("SET session_replication_role='replica'");
   const at="now()-interval '730 days'+n*(interval '730 days'/50000)",id=(kind,n)=>`md5('${kind}'||(${n}))::uuid`;
   const insert=(table,columns,select,rows=50000)=>db.query(`INSERT INTO ${table}(tenant_id,${columns}) SELECT $1,${select} FROM generate_series(1,${rows}) n`,[theirs]);
   await insert('event_sessions','event_id,name,location,starts_at,ends_at,capacity,created_by_identity_id',
    `${id('e','n')},'Event '||n,'Hall',${at},${at}+interval '1 hour',100,${id('actor',1)}`);
   await insert('event_ticket_types','event_id,ticket_type_id,name,capacity',`${id('e','n')},${id('t','n')},'General',100`);
   await insert('event_registrations','event_id,registration_id,ticket_type_id,party_id,status,queue_number,created_at',
    `${id('e','n')},${id('r','n')},${id('t','n')},${id('p','n')},CASE WHEN n%4=0 THEN 'waitlisted' ELSE 'confirmed' END,1,${at}`);
   await insert('volunteer_opportunities','opportunity_id,name,description,location,created_by_identity_id',
    `${id('o','n')},'Opportunity '||n,'Sort','Hall',${id('actor',1)}`,100);
   await insert('volunteer_shifts','opportunity_id,shift_id,name,starts_at,ends_at,capacity,created_by_identity_id',
    `${id('o','(n-1)%100+1')},${id('s','n')},'Shift '||n,now()-interval '730 days'+n*(interval '730 days'/500),now()-interval '730 days'+n*(interval '730 days'/500)+interval '2 hours',200,${id('actor',1)}`,500);
   await insert('volunteer_signups','opportunity_id,shift_id,signup_id,party_id,status,queue_number,created_by_identity_id,created_at',
    `${id('o','(n-1)%500%100+1')},${id('s','(n-1)%500+1')},${id('v','n')},${id('p','n')},'confirmed',n,${id('actor',1)},${at}`);
   for(const [version,action] of [[1,'submitted'],[2,'approved']])
    await insert('volunteer_hour_events','opportunity_id,shift_id,signup_id,version,action,starts_at,ends_at,minutes,actor_identity_id,request_id,at',
     `${id('o','(n-1)%500%100+1')},${id('s','(n-1)%500+1')},${id('v','n')},${version},'${action}',${at},${at}+interval '1 hour',60,${id('actor',version)},${id('q'+version,'n')},${at}`);
   await db.query('ANALYZE event_sessions');await db.query('ANALYZE event_registrations');await db.query('ANALYZE event_ticket_types');
   await db.query('ANALYZE volunteer_signups');await db.query('ANALYZE volunteer_shifts');await db.query('ANALYZE volunteer_opportunities');await db.query('ANALYZE volunteer_hour_events');
  });
  const timed=async(label,work)=>{const start=performance.now(),result=await work();t.diagnostic(`${label}: ${Math.round(performance.now()-start)} ms`);return result;};
  const caller={tenantId:theirs,actorIdentityId:b.owner.identityId,actorRole:'owner'};
  const from=days(-365),to=days(0);
  for(const dataset of Object.keys(DATASETS)){
   const date={events:'startsAt',event_registrations:'createdAt',volunteer_signups:'shiftStartsAt',volunteer_hours:'startsAt'}[dataset];
   const sort={field:date,direction:'desc'};
   const preview=await timed(`${dataset} preview, sorted`,()=>service.executeReport({...caller,definition:definition(dataset,{sort})}));
   assert.equal(preview.rows.length,1000,dataset);assert.equal(preview.truncated,true);
   const {total}=await timed(`${dataset} dashboard, one year`,()=>service.dashboard({...caller,dataset,from,to}));
   assert.ok(total>20_000&&total<30_000,`${dataset} ${total}`);
   // Export refuses more than 10,000 rows, so this asks for about eighty days of the two years.
   const file=await timed(`${dataset} export, sorted`,()=>service.exportReport({...caller,definition:definition(dataset,{sort,dateRange:{from:days(-80),to}})}));
   assert.ok(file.rowCount>4000,dataset);
  }
 });
});
