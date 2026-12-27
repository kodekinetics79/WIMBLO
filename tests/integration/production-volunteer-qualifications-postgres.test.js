// Qualification requirements over authenticated HTTPS and PostgreSQL: the one SQL eligibility function decides.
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
 let {csrfToken}=await verified.json();
 return async(url,data,expected=200,method=data?'POST':'GET',extraHeaders={})=>{
  const response=await client.fetch(url,{method,data,headers:{'X-CSRF-Token':csrfToken,...extraHeaders}});
  const status=response.status(),body=await response.json();
  if(expected?.status)return assert.deepEqual({status,body},expected);
  if(expected!==null)assert.equal(status,expected,method+' '+url+' '+JSON.stringify(body));
  if(status>=400&&status<500)assert.deepEqual(body,{error:'Request was refused.',code:'REQUEST_REFUSED'});
  if(url==='/api/auth/tenant'&&status===200)csrfToken=body.csrfToken;
  return expected===null?{status,body}:body;
 };
}

const key=()=>({requestId:randomUUID()});

test('a required, unexpired qualification decides every volunteer assignment',async t=>{
 const {origin,accounts,tenantPool}=await createProductionHarness(root,cleanup=>t.after(cleanup),{includeVolunteer:true,includeStaff:true});
 const {desktop:a}=accounts,{tenantId}=a;
 const [owner,staff,viewer]=await Promise.all([a.owner,a.staff,a.viewer].map(user=>login(t,origin,user)));
 const person=async name=>(await owner('/api/crm/people',{firstName:name,lastName:'Local',displayName:name+' Local',status:'active'},201)).party.partyId;
 const [ada,bea,cal,dee,eve]=await Promise.all(['Ada','Bea','Cal','Dee','Eve'].map(person));
 const base='/api/volunteer/opportunities';
 const {opportunityId}=await owner(base,{...key(),name:'First aid post',location:'Hall',description:'Staff the post.'},201);
 const path=base+'/'+opportunityId;
 const {shiftId}=await owner(path+'/shifts',{...key(),name:'Morning',startsAt:'2025-07-01T09:00:00.000Z',endsAt:'2025-07-01T11:00:00.000Z',capacity:1},201);
 const url=path+'/shifts/'+shiftId+'/signups';
 const signup=(partyId,expected)=>staff(url,{...key(),partyId},expected);
 const {typeId}=await owner('/api/volunteer/qualification-types',{...key(),name:'First aid'},201);
 const requirement=path+'/requirements/'+typeId;
 const verify=(partyId,expiresOn,expected=201)=>staff('/api/volunteer/people/'+partyId+'/qualifications',{...key(),typeId,validFrom:'2025-01-01',expiresOn},expected);

 await t.test('applications are recorded once and decided once',async()=>{
  const {applicationId}=await staff('/api/volunteer/applications',{...key(),partyId:ada},201);
  await staff('/api/volunteer/applications',{...key(),partyId:ada},409);
  await staff('/api/volunteer/applications/'+applicationId+'/approve',{...key(),expectedVersion:1});
  await staff('/api/volunteer/applications/'+applicationId+'/decline',{...key(),expectedVersion:1,reason:'Too late'},409);
  const {items}=await staff('/api/volunteer/applications?state=approved');
  assert.deepEqual(items.map(item=>[item.partyId,item.state]),[[ada,'approved']]);
 });
 await t.test('records are staff only and requirements are set by administrators',async()=>{
  await viewer('/api/volunteer/people/'+ada+'/qualifications',undefined,403);
  await staff(requirement,{...key(),expectedVersion:0,required:true},403,'PUT');
  await owner(requirement,{...key(),expectedVersion:0,required:true},200,'PUT');
 });
 let held;
 await t.test('missing and expired qualifications are refused; a current one is accepted',async()=>{
  await signup(ada,409);
  await verify(ada,'2025-06-30');
  await signup(ada,409);
  ({items:[held]}=await staff('/api/volunteer/people/'+ada+'/qualifications'));
  await staff('/api/volunteer/qualifications/'+held.qualificationId+'/renew',{...key(),expectedVersion:1,validFrom:'2025-01-01',expiresOn:'2025-07-01'});
  await signup(ada,201);
 });
 await t.test('promotion passes over a waiter who is no longer qualified',async()=>{
  await verify(bea,null);await verify(cal,null);
  await signup(bea,201);await signup(cal,201);
  const {items:[mine]}=await staff('/api/volunteer/people/'+bea+'/qualifications');
  await staff('/api/volunteer/qualifications/'+mine.qualificationId+'/revoke',{...key(),expectedVersion:1,reason:'Withdrawn'});
  const rows=async()=>(await staff(url)).items;
  const first=(await rows()).find(row=>row.partyId===ada);
  await staff(url+'/'+first.signupId+'/cancel',{...key(),expectedVersion:first.version,reason:'Unable to attend'});
  const after=await rows(),of=id=>after.find(row=>row.partyId===id);
  assert.equal(of(cal).status,'confirmed');assert.equal(of(bea).status,'waitlisted');
  assert.equal(of(bea).qualificationNeeded,true);assert.equal(of(cal).qualificationNeeded,undefined);
  assert.equal((await viewer(url)).items.some(row=>'qualificationNeeded' in row),false);
 });
 await t.test('renewing early, from a later date, leaves no gap before it',async()=>{
  const fay=await person('Fay');
  await verify(fay,'2099-01-31');
  const {items:[record]}=await staff('/api/volunteer/people/'+fay+'/qualifications');
  await staff('/api/volunteer/qualifications/'+record.qualificationId+'/renew',{...key(),expectedVersion:1,validFrom:'2099-01-01',expiresOn:'2100-01-01'});
  const early=await owner(path+'/shifts',{...key(),name:'Evening',startsAt:'2025-07-01T18:00:00.000Z',endsAt:'2025-07-01T19:00:00.000Z',capacity:1},201);
  await staff(path+'/shifts/'+early.shiftId+'/signups',{...key(),partyId:fay},201);
 });
 await t.test('a required type stays active, and history cannot be changed',async()=>{
  await owner('/api/volunteer/qualification-types/'+typeId,{...key(),expectedVersion:1,name:'First aid',active:false},409,'PUT');
  await assert.rejects(tenantPool.withTenantSession(tenantId,db=>db.query('UPDATE volunteer_qualifications SET expires_on=NULL WHERE tenant_id=$1',[tenantId])));
 });
 await t.test('a record held before a merge counts for the surviving person',async()=>{
  await verify(dee,null);
  // The administrator who set the requirement above.
  const {rows:[{actor_identity_id:userId}]}=await tenantPool.withTenantSession(tenantId,db=>db.query('SELECT actor_identity_id FROM volunteer_requirements WHERE tenant_id=$1',[tenantId]));
  await tenantPool.withTransaction(tenantId,async db=>{
   await db.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[userId]);
   const review=(await db.query('SELECT public.wimblo_crm_merge_review_v2($1,$2) r',[dee,eve])).rows[0].r;
   await db.query('SELECT public.wimblo_crm_merge_commit_v2($1,$2::jsonb,$3,$4,$5,$5)',[randomUUID(),JSON.stringify(review),'Both records are one person',randomUUID(),'a'.repeat(64)]);
  });
  const {items}=await staff('/api/volunteer/people/'+eve+'/qualifications');
  assert.deepEqual(items.map(item=>item.state),['valid']);
  await verify(eve,null,409);
  const second=await owner(path+'/shifts',{...key(),name:'Afternoon',startsAt:'2025-07-01T13:00:00.000Z',endsAt:'2025-07-01T15:00:00.000Z',capacity:1},201);
  await staff(path+'/shifts/'+second.shiftId+'/signups',{...key(),partyId:eve},201);
 });
});
