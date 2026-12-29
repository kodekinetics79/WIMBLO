import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createProductionHarness} from '../e2e/production-harness.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
async function login(t,origin,{email,password,secret}){
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const client=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,extraHTTPHeaders:{Origin:origin},maxRedirects:0});
 t.after(()=>client.dispose());
 const {challengeToken}=await (await client.post('/api/auth/login',{data:{email,password}})).json();
 const verified=await client.post('/api/auth/mfa/verify',{data:{challengeToken,code:totp(secret)}});
 assert.equal(verified.status(),200);
 const {csrfToken}=await verified.json();
 return async(url,data,expected=200,method=data?'POST':'GET')=>{
  const response=await client.fetch(url,{method,data,headers:{'X-CSRF-Token':csrfToken}});
  const body=await response.json();
  assert.equal(response.status(),expected,method+' '+url+' '+JSON.stringify(body));
  return body;
 };
}

const key=()=>({requestId:randomUUID()});
const reason='Synthetic Home totals record';
const ZONE='America/New_York';
const today=new Date().toISOString().slice(0,10);
const day=n=>new Date(Date.parse(today+'T00:00:00Z')+n*86_400_000).toISOString().slice(0,10);
// The month now in the workspace's zone; "back" counts whole months before it.
const [year,month]=new Intl.DateTimeFormat('en-CA',{timeZone:ZONE,year:'numeric',month:'2-digit'}).format(new Date()).split('-').map(Number);
const monthKey=back=>new Date(Date.UTC(year,month-1-back,1)).toISOString().slice(0,7);
const instant=(back,date,hour,minutes=0)=>new Date(Date.UTC(year,month-1-back,date,hour,minutes)).toISOString();
const months=approved=>Array.from({length:12},(_,index)=>({month:monthKey(11-index),approvedMinutes:approved[11-index]??0}));

// Records one shift in the past for a new volunteer, then applies the listed decisions to their hours.
async function hours({owner,staff},base,personId,{back,date=10,hour=15,minutes,decisions=[]}){
 const times={startsAt:instant(back,date,hour),endsAt:instant(back,date,hour,minutes)};
 const {shiftId}=await staff(base+'/shifts',{...key(),name:'Shift '+randomUUID(),capacity:4,...times},201);
 const {signupId}=await staff(base+'/shifts/'+shiftId+'/signups',{...key(),partyId:personId},201);
 const record=base+'/hours/'+signupId,command={shiftId,signupVersion:1};
 await staff(record+'/submit',{...key(),...command,expectedVersion:0,...times});
 for(const [index,action] of decisions.entries()){
  await owner(record+'/'+action,{...key(),...command,expectedVersion:index+1,...(action==='approve'?{}:{reason})});
 }
}
const person=async(owner,name)=>(await owner('/api/crm/people',{displayName:name+' Local',firstName:name,lastName:'Local',status:'active'},201)).party.partyId;
const opportunity=async staff=>'/api/volunteer/opportunities/'+(await staff('/api/volunteer/opportunities',
 {...key(),name:'Food pantry',description:'Sort donations',location:'Local hall'},201)).opportunityId;
async function membershipPlan(owner){
 const {planId}=await owner('/api/membership/plans',{...key(),expectedVersion:0,name:'Annual',description:'Local',active:true,graceDays:10});
 return async(partyId,from,to)=>(await owner('/api/membership/enrollments',
  {...key(),partyId,partyVersion:1,planId,planVersion:1,startsOn:day(from),endsOn:day(to),reason})).enrollmentId;
}

test('Home totals count every membership and volunteer hour of one organization in PostgreSQL',async t=>{
 const {origin,accounts}=await createProductionHarness(root,cleanup=>t.after(cleanup),
  {includeMembership:true,includeVolunteer:true,includeStaff:true});
 const {desktop:a,mobile:b}=accounts;
 const [owner,staff,viewer,otherOwner,otherStaff]=await Promise.all([a.owner,a.staff,a.viewer,b.owner,b.staff].map(user=>login(t,origin,user)));
 const empty={memberships:{active:0,grace:0,scheduled:0,lapsed:0,cancelled:0},
  volunteerHours:{months:months({}),pendingMinutes:0,hasRecords:false}};

 const settings=(await owner('/api/crm/settings')).settings;
 await owner('/api/crm/settings',{expectedVersion:settings.version,brandingName:settings.brandingName,locale:settings.locale,
  defaultCurrency:settings.defaultCurrency,displayTimezone:ZONE},200,'PUT');
 assert.deepEqual(await owner('/api/home/totals'),empty);

 const enroll=await membershipPlan(owner);
 await enroll(await person(owner,'Ann'),-30,30);
 const rejoined=await person(owner,'Bea');
 await enroll(rejoined,-400,-40);
 await enroll(rejoined,-20,300);
 await enroll(await person(owner,'Cal'),-400,-40);
 await enroll(await person(owner,'Dot'),-100,-3);
 await enroll(await person(owner,'Eve'),10,100);
 const cancelled=await enroll(await person(owner,'Fay'),-10,100);
 await owner(`/api/membership/enrollments/${cancelled}/cancel`,{...key(),expectedVersion:1,reason});
 const renewed=await enroll(await person(owner,'Gil'),-30,10);
 await owner(`/api/membership/enrollments/${renewed}/renew`,{...key(),expectedVersion:1,planVersion:1,partyVersion:1,endsOn:day(200),reason});

 const base=await opportunity(staff),volunteer=await person(owner,'Vol'),users={owner,staff};
 await hours(users,base,volunteer,{back:1,minutes:60,decisions:['approve']});
 await hours(users,base,volunteer,{back:3,minutes:90,decisions:['approve']});
 // 02:00 UTC on the first is still the month before in New York.
 await hours(users,base,volunteer,{back:5,date:1,hour:2,minutes:30,decisions:['approve']});
 await hours(users,base,volunteer,{back:1,date:12,minutes:45});
 await hours(users,base,volunteer,{back:3,date:12,minutes:40,decisions:['approve','reverse']});
 await hours(users,base,volunteer,{back:2,minutes:50,decisions:['reject']});
 await hours(users,base,volunteer,{back:14,minutes:20,decisions:['approve']});

 // The second organization has its own records, which must not reach the first.
 const otherEnroll=await membershipPlan(otherOwner);
 await otherEnroll(await person(otherOwner,'Zed'),-30,30);
 await hours({owner:otherOwner,staff:otherStaff},await opportunity(otherStaff),await person(otherOwner,'Yan'),{back:1,minutes:15,decisions:['approve']});

 const expected={memberships:{active:3,grace:1,scheduled:1,lapsed:1,cancelled:1},
  volunteerHours:{months:months({1:60,3:90,6:30}),pendingMinutes:45,hasRecords:true}};
 assert.deepEqual(await owner('/api/home/totals'),expected);
 assert.deepEqual(await staff('/api/home/totals'),expected);
 assert.deepEqual(await otherOwner('/api/home/totals'),{memberships:{active:1,grace:0,scheduled:0,lapsed:0,cancelled:0},
  volunteerHours:{months:months({1:15}),pendingMinutes:0,hasRecords:true}});
 await viewer('/api/home/totals',undefined,403);
});
