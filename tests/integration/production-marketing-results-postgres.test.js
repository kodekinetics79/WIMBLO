import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {marketingResults} from '../../server/production/marketingResults.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
async function login(t,origin,{email,password,secret}){
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const client=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,extraHTTPHeaders:{Origin:origin},maxRedirects:0});
 t.after(()=>client.dispose());
 const {challengeToken}=await (await client.post('/api/auth/login',{data:{email,password}})).json();
 const verified=await client.post('/api/auth/mfa/verify',{data:{challengeToken,code:totp(secret)}});
 assert.equal(verified.status(),200);
 let {csrfToken}=await verified.json();
 const send=async(url,data,expected=200,method=data?'POST':'GET')=>{
  const response=await client.fetch(url,{method,data,headers:{'X-CSRF-Token':csrfToken,'Idempotency-Key':randomUUID()}});
  const status=response.status(),body=await response.json();
  if(expected!==null)assert.equal(status,expected,method+' '+url+' '+JSON.stringify(body));
  if(url==='/api/auth/tenant'&&status===200)csrfToken=body.csrfToken;
  return expected===null?{status,body}:body;
 };
 return send;
}

const DAY=86_400_000;
const today=new Date().toISOString().slice(0,10);
const day=offset=>new Date(Date.parse(today+'T00:00:00Z')+offset*DAY).toISOString().slice(0,10);
// The recorded test run is moved ten days back so that later records have somewhere to fall.
const RUN=-10;
const key=()=>({requestId:randomUUID()});
const command=(expectedVersion=0)=>({requestId:randomUUID(),expectedVersion});
const campaigns='/api/marketing/campaigns';
const results=(id,days,version=2)=>campaigns+'/'+id+'/results?version='+version+(days===undefined?'':'&days='+days);
const none={people:0};

test('Campaign results: counts and totals that followed a test run, over authenticated HTTPS and PostgreSQL',async t=>{
 const {origin,accounts,tenantPool,grantMembership,database}=await createProductionHarness(root,cleanup=>t.after(cleanup),
  {includeMarketing:true,marketingTestOnly:true,includeStaff:true,includeHelper:true,includeFundraising:true,includeEvents:true,includeMembership:true,includeVolunteer:true});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [owner,staff,viewer,helper,foreign]=await Promise.all([a.owner,a.staff,a.viewer,a.helper,b.owner].map(user=>login(t,origin,user)));
 const local=localDatabaseUrl();local.pathname='/'+database;
 const db=createPostgresPool({connectionString:local.toString(),max:1,acquireAttempts:1});
 t.after(()=>db.end());
 // Fixture only: replica mode lets a test move time and bulk-load rows that application triggers would otherwise guard.
 const fixture=work=>db.withAdminSession(async session=>{
  await session.query("SET session_replication_role='replica'");
  try{return await work(session);}finally{await session.query('RESET session_replication_role');}
 });

 const names=['Ada','Bea','Cal'],people={};
 for(const name of [...names,'Dia']){
  const {party:{partyId}}=await owner('/api/crm/people',{firstName:name,lastName:'Local',displayName:name+' Local',status:'active'},201);
  people[name]={partyId};
  if(name==='Dia')continue;
  const {contact:{contactId}}=await owner('/api/crm/parties/'+partyId+'/contacts',{type:'email',value:name.toLowerCase()+'@example.invalid',isPrimary:true},201);
  await owner('/api/marketing/contacts/'+contactId+'/decisions',{...command(),action:'grant',partyVersion:1,contactVersion:1,reason:'Local synthetic evidence'});
  people[name].contactId=contactId;
 }
 const {audienceId}=await owner('/api/marketing/audiences',{...command(),name:'Whole directory',partyType:'all',tag:null,list:null});
 const {templateId}=await owner('/api/marketing/templates',{...command(),name:'Spring newsletter',subject:'Local preview only',body:'Private draft line.'});
 await owner('/api/marketing/templates/'+templateId+'/approve',command(1));
 const approve=async name=>{
  const {campaignId}=await owner(campaigns,{...command(),name,audienceId,audienceVersion:1,templateId,templateVersion:2});
  const {sourceDigest,eligibleCount}=await owner('/api/marketing/audiences/'+audienceId+'/preview?version=1&page=1');
  assert.equal(eligibleCount,3);
  await owner(campaigns+'/'+campaignId+'/approve',{...command(1),sourceDigest,eligibleCount});
  return {campaignId,sourceDigest};
 };
 const {campaignId,sourceDigest}=await approve('Local test campaign');
 const untested=await approve('Never tested');

 await t.test('before a test run there are no results, and no figure is offered as zero',async()=>{
  assert.deepEqual(await owner(results(campaignId)),{campaignId,version:2,basis:null});
 });
 await owner(campaigns+'/'+campaignId+'/test-run',{...command(2),sourceDigest});
 // Dated from the same `today` as every record below, so a run that crosses midnight keeps one calendar.
 await fixture(session=>session.query('UPDATE marketing_test_runs SET at=$2 WHERE campaign_id=$1',[campaignId,day(RUN)+'T12:00:00.000Z']));

 // Giving
 await owner('/api/fundraising/settings',{baseCurrency:'USD',fiscalYearStartMonth:1,acknowledgementTaskEnabled:false,expectedVersion:0},200,'PUT');
 const {designation:{designationId}}=await owner('/api/fundraising/designations',{name:'General'},201);
 const gift=async(name,offset,amountCents,giftType='cash')=>(await owner('/api/fundraising/gifts',{partyId:people[name].partyId,giftDate:day(offset),
  amountCents,currency:'USD',giftType,paymentMethod:giftType==='in_kind'?'in_kind':'check',allocations:[{designationId,amountCents}]},201)).gift;
 await gift('Ada',RUN-1,111100);
 await gift('Ada',RUN,99900);
 await gift('Ada',RUN+1,10000);
 // Posted as 90.00 and then corrected to 50.00: only the corrected amount counts, once.
 const mistaken=await gift('Ada',RUN+5,9000);
 await owner('/api/fundraising/gifts/'+mistaken.giftId+'/corrections',{expectedVersion:mistaken.version,reason:'Amount entered wrongly',
  amountCents:5000,allocations:[{designationId,amountCents:5000}]});
 await gift('Ada',RUN+5,2000,'in_kind');
 await gift('Cal',RUN+3,3000);
 await gift('Dia',RUN+3,50000);
 const voided=await gift('Bea',RUN+2,7000),refunded=await gift('Bea',RUN+2,8000);
 await owner('/api/fundraising/gifts/'+voided.giftId+'/void',{expectedVersion:voided.version,reason:'Entered in error'});
 await owner('/api/fundraising/gifts/'+refunded.giftId+'/refund',{expectedVersion:refunded.version,reason:'Returned to donor',refundDate:today});

 // Events: Bea cancels, Dia is not a recipient.
 const event=await owner('/api/events',{...key(),name:'Community workshop',location:'North room',startsAt:'2027-04-05T13:00:00.000Z',
  endsAt:'2027-04-05T15:00:00.000Z',capacity:10,ticketTypes:[{name:'General',capacity:10}]},201);
 const eventPath='/api/events/'+event.eventId;
 const [{ticketTypeId}]=(await owner(eventPath)).ticketTypes;
 const register=async name=>(await owner(eventPath+'/registrations',{...key(),partyId:people[name].partyId,ticketTypeId},201)).registrationId;
 await register('Ada');await register('Dia');
 // Ada also registers for a second event: two registrations, still one person.
 const second=await owner('/api/events',{...key(),name:'Autumn workshop',location:'North room',startsAt:'2027-10-05T13:00:00.000Z',
  endsAt:'2027-10-05T15:00:00.000Z',capacity:10,ticketTypes:[{name:'General',capacity:10}]},201);
 const [secondTicket]=(await owner('/api/events/'+second.eventId)).ticketTypes;
 await owner('/api/events/'+second.eventId+'/registrations',{...key(),partyId:people.Ada.partyId,ticketTypeId:secondTicket.ticketTypeId},201);
 const beaPlace=await register('Bea');
 await owner(eventPath+'/registrations/'+beaPlace+'/cancel',{...command(1),reason:'Schedule change'});

 // Memberships: Ada joins and renews (two records, one person); Bea's cancelled enrollment is left out.
 const {planId}=await owner('/api/membership/plans',{...command(),name:'Local program',description:'Internal plan',active:true,graceDays:0});
 const enroll=async name=>(await owner('/api/membership/enrollments',{...key(),partyId:people[name].partyId,partyVersion:1,planId,planVersion:1,
  startsOn:day(-1),endsOn:day(10),reason:'Local evidence'})).enrollmentId;
 const adaTerm=await enroll('Ada'),beaTerm=await enroll('Bea');
 await owner('/api/membership/enrollments/'+adaTerm+'/renew',{...command(1),planVersion:1,partyVersion:1,endsOn:day(20),reason:'Local evidence'});
 await owner('/api/membership/enrollments/'+beaTerm+'/cancel',{...command(1),reason:'Local evidence'});

 // Volunteer hours: only approved service that started after the run counts.
 const {opportunityId}=await staff('/api/volunteer/opportunities',{...key(),name:'Sorting',description:'Sort donations',location:'Local hall'},201);
 const opportunity='/api/volunteer/opportunities/'+opportunityId;
 const serve=async(offset,volunteers)=>{
  const times={startsAt:day(offset)+'T10:00:00.000Z',endsAt:day(offset)+'T11:30:00.000Z'};
  const {shiftId}=await staff(opportunity+'/shifts',{...key(),name:'Shift '+offset,capacity:4,...times},201);
  const out={};
  for(const name of volunteers){
   const {signupId}=await staff(opportunity+'/shifts/'+shiftId+'/signups',{...key(),partyId:people[name].partyId},201);
   const change=expectedVersion=>({...key(),shiftId,signupVersion:1,expectedVersion}),record=opportunity+'/hours/'+signupId;
   await staff(record+'/submit',{...change(0),...times});
   await owner(record+'/approve',change(1));
   out[name]={record,change};
  }
  return out;
 };
 const served=await serve(RUN+7,['Ada','Bea']);
 await serve(RUN+8,['Ada']);
 await serve(RUN-10,['Cal']);
 await owner(served.Bea.record+'/reverse',{...served.Bea.change(2),reason:'Recorded against the wrong shift'});

 await owner('/api/marketing/contacts/'+people.Cal.contactId+'/decisions',{...command(1),action:'withdraw',partyVersion:1,contactVersion:1,reason:'Local synthetic evidence'});
 // Granting again later does not undo that a withdrawal followed the run.
 await owner('/api/marketing/contacts/'+people.Cal.contactId+'/decisions',{...command(2),action:'grant',partyVersion:1,contactVersion:1,reason:'Local synthetic evidence'});

 const available=value=>({status:'available',...value});
 const usd=(gifts,cashMinor,inKindMinor,currency='USD')=>({currency,scale:2,gifts,cashMinor,inKindMinor});
 const expected={
  gifts:available({people:2,totals:[usd(4,18000,2000)]}),
  events:available({people:1,registrations:2}),
  memberships:available({people:1,memberships:2}),
  volunteerHours:available({people:1,minutes:180}),
  consentWithdrawn:available({people:1})
 };
 const figures=body=>Object.fromEntries(Object.keys(expected).map(name=>[name,body[name]]));

 await t.test('each figure counts only what followed, for frozen recipients, once per person',async()=>{
  const body=await owner(results(campaignId));
  assert.deepEqual(figures(body),expected);
  assert.deepEqual([body.basis,body.sent,body.days,body.startDay,body.endDay,body.recipientCount],['test_run',0,30,day(RUN),day(RUN+30),3]);
  // Only the day after the start: the same-day gift stays out and today's records are outside the window.
  const short=await owner(results(campaignId,1));
  assert.deepEqual(figures(short),{gifts:available({people:1,totals:[usd(1,10000,0)]}),events:available({...none,registrations:0}),
   memberships:available({...none,memberships:0}),volunteerHours:available({...none,minutes:0}),consentWithdrawn:available(none)});
  const text=JSON.stringify(body);
  for(const hidden of [...names,'example.invalid',...Object.values(people).flatMap(person=>Object.values(person))])assert.ok(!text.includes(hidden),hidden);
 });

 await t.test('owner, admin and staff read results; viewer, helper and another tenant do not',async()=>{
  assert.deepEqual(figures(await staff(results(campaignId))),expected);
  for(const actor of [viewer,helper])await actor(results(campaignId),undefined,403);
  await foreign(results(campaignId),undefined,404);
  // Sign-ins are rate limited, so the other tenant's session becomes the administrator here.
  const {membershipId}=await grantMembership({tenantId,identityId:b.owner.identityId,role:'admin'});
  await foreign('/api/auth/tenant',{membershipId});
  assert.deepEqual(figures(await foreign(results(campaignId))),expected);
  await owner(results(randomUUID()),undefined,404);
  await owner(results(campaignId,30,9),undefined,404);
  assert.deepEqual(await owner(results(untested.campaignId)),{campaignId:untested.campaignId,version:2,basis:null});
 });

 await t.test('days outside 1 to 90 and unknown parameters are refused',async()=>{
  for(const days of ['0','91','-1','1.5','01','all',''])await owner(results(campaignId,days),undefined,400);
  await owner(results(campaignId,30)+'&party='+people.Ada.partyId,undefined,400);
  await owner(results(campaignId,90));
  await owner(results(campaignId,1));
 });

 await t.test('a few thousand recipients are answered quickly',async()=>{
  const size=5000;
  // Clone one real row per table for each synthetic person, plus as many gifts from people outside the audience.
  const clone=(session,table,where,overrides,from=1)=>session.query(`INSERT INTO ${table}
   SELECT (jsonb_populate_record(NULL::${table},to_jsonb(s)||jsonb_build_object(${overrides}))).*
   FROM (SELECT * FROM ${table} WHERE ${where} LIMIT 1) s, generate_series(${from},${from+size-1}) n`);
  const id=prefix=>`md5('${prefix}'||n)::uuid`,mine=`party_id='${people.Ada.partyId}'`;
  await fixture(async session=>{
   await clone(session,'marketing_recipients',`campaign_id='${campaignId}' AND ${mine}`,`'position',n+3,'party_id',${id('p')},'contact_id',${id('c')}`);
   await clone(session,'fundraising_gifts',`${mine} AND status='posted' AND gift_date='${day(RUN+1)}'`,
    `'gift_id',${id('g')},'party_id',${id('p')},'idempotency_key','bulk-'||n`);
   await clone(session,'fundraising_gifts',`${mine} AND status='posted' AND gift_date='${day(RUN+1)}'`,
    `'gift_id',${id('o')},'party_id',${id('x')},'idempotency_key','other-'||n`,size+1);
   await clone(session,'event_registrations',mine,`'registration_id',${id('r')},'party_id',${id('p')},'queue_number',n+10`);
   await clone(session,'membership_terms',`${mine} AND action='enroll'`,`'enrollment_id',${id('m')},'party_id',${id('p')},'request_id',${id('mq')}`);
   const oneSignup=`signup_id=(SELECT signup_id FROM volunteer_signups WHERE ${mine} ORDER BY signup_id LIMIT 1)`;
   await clone(session,'volunteer_signups',oneSignup,`'signup_id',${id('s')},'party_id',${id('p')},'queue_number',n+10`);
   await clone(session,'volunteer_hour_events',`${oneSignup} AND action='approved'`,
    `'signup_id',${id('s')},'request_id',${id('sq')}`);
   await clone(session,'marketing_contact_events',`contact_id='${people.Cal.contactId}' AND action='withdraw'`,
    `'event_id',${id('e')},'contact_id',${id('c')},'request_id',${id('eq')}`);
   for(const table of ['marketing_recipients','fundraising_gifts','event_registrations','membership_terms','volunteer_signups','volunteer_hour_events','marketing_contact_events'])
    await session.query('ANALYZE '+table);
  });
  const times=[];let body;
  for(let attempt=0;attempt<5;attempt++){
   const started=performance.now();
   body=await owner(results(campaignId,90));
   times.push(Math.round(performance.now()-started));
  }
  assert.deepEqual(figures(body),{gifts:available({people:size+2,totals:[usd(size+4,size*10000+18000,2000)]}),
   events:available({people:size+1,registrations:size+2}),memberships:available({people:size+1,memberships:size+2}),
   volunteerHours:available({people:size+1,minutes:(size+2)*90}),consentWithdrawn:available({people:size+1})});
  t.diagnostic(`results request with ${size+3} recipients and ${2*size} extra gifts, ms per attempt: ${times.join(', ')}`);
  assert.ok(Math.max(...times)<5000,'slowest '+Math.max(...times)+' ms');
  const spent={};
  await tenantPool.withTransaction(tenantId,tx=>marketingResults({tenantId,role:'owner',moduleService:createModuleService({tenantPool}),db:{
   async query(sql,args){
    const started=performance.now(),result=await tx.query(sql,args),name=/marketing:results-(\w+)/.exec(sql)?.[1];
    if(name)spent[name]=Math.round(performance.now()-started);
    return result;
   }
  }},{campaignId,version:2,days:90}));
  t.diagnostic('ms per query: '+Object.entries(spent).map(([name,ms])=>name+' '+ms).join(', '));
  assert.equal(Object.keys(spent).length,6);
 });

 await t.test('a second currency is totalled on its own',async()=>{
  // Fundraising allows one currency per tenant, so this row is forced to prove the totals are never added together.
  await fixture(session=>session.query(`UPDATE fundraising_gifts SET currency='EUR' WHERE party_id=$1 AND gift_date=$2`,[people.Cal.partyId,day(RUN+3)]));
  const {gifts}=await owner(results(campaignId));
  assert.deepEqual(gifts.totals.map(total=>[total.currency,total.cashMinor]),[['EUR',3000],['USD',5000*10000+15000]]);
 });

 await t.test('a paused, retiring or disabled source is Unavailable; paused marketing still reads and disabled marketing does not',async()=>{
  const modules=createModuleService({tenantPool});
  const change=async(code,method,extra={})=>{
   const current=(await modules.list(tenantId)).find(item=>item.code===code);
   await modules[method]({tenantId,code,expectedVersion:current.version,reason:'Local results check',actorIdentityId:a.owner.identityId,...extra});
  };
  const states=async()=>Object.fromEntries(Object.entries(figures(await owner(results(campaignId)))).map(([name,value])=>[name,value.status]));
  const review={dependencyReview:true,exportReview:true};
  await change('fundraising','suspend');
  await change('events','suspend');
  await change('membership','beginRetirement',review);
  await change('volunteer','beginRetirement',review);
  await change('volunteer','disable',review);
  assert.deepEqual(await states(),{gifts:'unavailable',events:'unavailable',memberships:'unavailable',volunteerHours:'unavailable',consentWithdrawn:'available'});
  const {gifts}=await owner(results(campaignId));
  assert.deepEqual(gifts,{status:'unavailable'});
  await change('marketing','suspend');
  assert.equal((await states()).consentWithdrawn,'available');
  await change('marketing','beginRetirement',review);
  await change('marketing','disable',review);
  const refused=await owner(results(campaignId),undefined,null);
  assert.ok([403,404,409].includes(refused.status),String(refused.status));
  assert.equal(refused.body.gifts,undefined);
 });
});
