import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createProductionHarness} from '../e2e/production-harness.mjs';
import {createModuleService} from '../../server/production/moduleService.js';
import {SIGN_IN_AGAIN_MESSAGE} from '../../shared/signInAgain.js';

const root=fileURLToPath(new URL('../../',import.meta.url));
const reason='Checked with the person by phone';
const refused={error:'This could not be done. Refresh the page, check what you entered and try again. If it still fails, ask your workspace owner.',code:'REQUEST_REFUSED'};

async function login(t,origin,{email,password,secret}){
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const client=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,extraHTTPHeaders:{Origin:origin},maxRedirects:0});
 t.after(()=>client.dispose());
 const {challengeToken}=await (await client.post('/api/auth/login',{data:{email,password}})).json();
 const verified=await client.post('/api/auth/mfa/verify',{data:{challengeToken,code:totp(secret)}});
 assert.equal(verified.status(),200);
 const {csrfToken}=await verified.json();
 return async(url,data,method=data?'POST':'GET',headers={'X-CSRF-Token':csrfToken})=>{
  const response=await client.fetch(url,{method,data,headers});
  return {status:response.status(),body:await response.json()};
 };
}
const ok=async(promise,status=200)=>{const out=await promise;assert.equal(out.status,status,JSON.stringify(out.body));return out.body;};

test('correction routes and their effect on approved campaigns over HTTP',{timeout:600000},async t=>{
 const harness=await createProductionHarness(root,cleanup=>t.after(cleanup),{includeMarketing:true,includeStaff:true,includeHelper:true,marketingTestOnly:true});
 const {origin,accounts,ageSignIns}=harness,{desktop:a,mobile:b}=accounts;
 const [owner,staff,viewer,helper,foreign]=await Promise.all([a.owner,a.staff,a.viewer,a.helper,b.owner].map(user=>login(t,origin,user)));
 const person=async name=>{
  const {party:{partyId}}=await ok(owner('/api/crm/people',{firstName:name,lastName:'Local',displayName:name+' Local'}),201);
  const {contact:{contactId}}=await ok(owner('/api/crm/parties/'+partyId+'/contacts',{type:'email',value:name.toLowerCase()+'@example.invalid',isPrimary:true}),201);
  return {partyId,contactId};
 };
 const details=(who,partyId,body)=>who('/api/crm/parties/'+partyId+'/details',body,'PATCH');
 const contact=(who,contactId,body)=>who('/api/crm/contacts/'+contactId,body,'PATCH');
 const command=(expectedVersion=0)=>({requestId:randomUUID(),expectedVersion});
 const ada=await person('Ada'),bea=await person('Bea'),cal=await person('Cal');

 await t.test('staff may correct; the saved record and contact come back',async()=>{
  const {party}=await ok(details(staff,ada.partyId,{expectedVersion:1,reason,changes:{firstName:'Adah',birthDate:'1990-05-04'},displayName:'Adah Local'}));
  assert.equal(party.version,2);assert.equal(party.person.firstName,'Adah');assert.equal(party.person.birthDate,'1990-05-04');assert.equal(party.displayName,'Adah Local');
  assert.equal((await ok(staff('/api/crm/parties/'+ada.partyId))).party.person.birthDate,'1990-05-04');
  const saved=await ok(contact(staff,ada.contactId,{expectedVersion:1,reason,action:'correct',value:'adah@example.invalid'}));
  assert.equal(saved.contact.version,2);assert.equal(saved.consentWasGiven,false);
  const conflict=await details(owner,ada.partyId,{expectedVersion:1,reason,changes:{firstName:'Other'}});
  assert.deepEqual(conflict,{status:409,body:{error:'Someone changed this record. Reload to see the saved details.',code:'CONFLICT_REFUSED'}});
  const taken=await contact(owner,ada.contactId,{expectedVersion:2,reason,action:'correct',value:'bea@example.invalid'});
  assert.deepEqual(taken,{status:409,body:{error:'This email is already on another record.',code:'CONFLICT_REFUSED'}});
 });

 await t.test('bad bodies and IDs are refused',async()=>{
  for(const body of [{expectedVersion:2,reason,changes:{partyType:'organization'}},{expectedVersion:2,reason,changes:{legalName:'X'}},{expectedVersion:2,reason:'short',changes:{firstName:'X'}},{reason,changes:{firstName:'X'}},{expectedVersion:2,reason,changes:{firstName:'X'},extra:1}])
   assert.equal((await details(owner,ada.partyId,body)).status,400,JSON.stringify(body));
  for(const body of [{expectedVersion:2,reason,action:'correct'},{expectedVersion:2,reason,action:'retire',value:'x@example.invalid'},{expectedVersion:2,reason,action:'delete'},{expectedVersion:2,reason,action:'retire',partyId:bea.partyId}])
   assert.equal((await contact(owner,ada.contactId,body)).status,400,JSON.stringify(body));
  assert.equal((await details(owner,'not-a-uuid',{expectedVersion:1,reason,changes:{firstName:'X'}})).status,400);
 });

 await t.test('another tenant gets 404 and viewers and helpers get 403',async()=>{
  const body={expectedVersion:2,reason,changes:{firstName:'X'}},change={expectedVersion:2,reason,action:'retire'};
  assert.deepEqual(await details(foreign,ada.partyId,body),{status:404,body:refused});
  assert.deepEqual(await contact(foreign,ada.contactId,change),{status:404,body:refused});
  for(const who of [viewer,helper]){
   assert.equal((await details(who,ada.partyId,body)).status,403);
   assert.equal((await contact(who,ada.contactId,change)).status,403);
  }
 });

 await t.test('a missing CSRF token is refused',async()=>{
  assert.equal((await owner('/api/crm/parties/'+ada.partyId+'/details',{expectedVersion:2,reason,changes:{firstName:'X'}},'PATCH',{})).status,403);
  assert.equal((await owner('/api/crm/contacts/'+ada.contactId,{expectedVersion:2,reason,action:'retire'},'PATCH',{})).status,403);
 });

 await t.test('a correction made after approval keeps the old yes and the dead out of the run; approval against correction has one consistent outcome',async()=>{
  for(const who of [bea,cal])await ok(owner('/api/marketing/contacts/'+who.contactId+'/decisions',{...command(),action:'grant',partyVersion:1,contactVersion:1,reason:'Local synthetic evidence'}));
  const {audienceId}=await ok(owner('/api/marketing/audiences',{...command(),name:'Whole directory',partyType:'all',tag:null,list:null}));
  const {templateId}=await ok(owner('/api/marketing/templates',{...command(),name:'News',subject:'Local preview only',body:'Line one.'}));
  await ok(owner('/api/marketing/templates/'+templateId+'/approve',command(1)));
  const prepare=async name=>{
   const {campaignId}=await ok(owner('/api/marketing/campaigns',{...command(),name,audienceId,audienceVersion:1,templateId,templateVersion:2}));
   const {sourceDigest,eligibleCount}=await ok(owner('/api/marketing/audiences/'+audienceId+'/preview?version=1&page=1'));
   return {campaignId,sourceDigest,eligibleCount,approve:()=>owner('/api/marketing/campaigns/'+campaignId+'/approve',{...command(1),sourceDigest,eligibleCount})};
  };
  const run=campaign=>owner('/api/marketing/campaigns/'+campaign.campaignId+'/test-run',{...command(2),sourceDigest:campaign.sourceDigest});

  const first=await prepare('Deceased after approval');assert.equal(first.eligibleCount,2);await ok(first.approve());
  await ok(details(staff,bea.partyId,{expectedVersion:1,reason,changes:{deceased:true}}));
  assert.equal((await run(first)).status,409);

  const second=await prepare('Raced correction');assert.equal(second.eligibleCount,1);
  const [approval,correction]=await Promise.all([second.approve(),contact(staff,cal.contactId,{expectedVersion:1,reason,action:'correct',value:'cal.new@example.invalid'})]);
  assert.equal(correction.status,200,JSON.stringify(correction.body));assert.equal(correction.body.consentWasGiven,true);
  assert.ok([200,409].includes(approval.status),'approval: '+approval.status);
  if(approval.status===200)assert.equal((await run(second)).status,409,'the approved snapshot no longer matches the corrected address');
 });

 await t.test('a NUL character is a bad request, not an outage',async()=>{
  const bad='a\u0000b';
  for(const body of [{reason:reason+bad,changes:{firstName:'X'}},{reason,displayName:bad,changes:{firstName:'X'}},
   ...['firstName','middleName','lastName','preferredName','legalName','domain','industry'].map(name=>({reason,changes:{[name]:bad}}))])
   assert.equal((await details(owner,ada.partyId,{expectedVersion:2,...body})).status,400,JSON.stringify(body));
  for(const body of [{reason:reason+bad,action:'retire'},{reason,action:'correct',value:bad}])
   assert.equal((await contact(owner,ada.contactId,{expectedVersion:2,...body})).status,400,JSON.stringify(body));
 });

 await t.test('a paused core module refuses both routes',async()=>{
  const tenantId=b.tenantId,modules=createModuleService({tenantPool:harness.tenantPool});
  const {party:{partyId}}=await ok(foreign('/api/crm/people',{firstName:'Pau',lastName:'Local',displayName:'Pau Local'}),201);
  const {contact:{contactId}}=await ok(foreign('/api/crm/parties/'+partyId+'/contacts',{type:'email',value:'pau@example.invalid'}),201);
  for(const code of ['marketing','core']){
   const {version}=(await modules.list(tenantId)).find(item=>item.code===code);
   await modules.suspend({tenantId,code,expectedVersion:version,reason:'Synthetic pause check',actorIdentityId:b.owner.identityId});
  }
  const one=await details(foreign,partyId,{expectedVersion:1,reason,changes:{firstName:'X'}}),two=await contact(foreign,contactId,{expectedVersion:1,reason,action:'retire'});
  for(const out of [one,two])assert.ok([403,404].includes(out.status),JSON.stringify(out));
 });

 await t.test('a sign-in older than fifteen minutes is refused',async()=>{
  await ageSignIns(a.staff.identityId);
  const signIn={status:403,body:{error:SIGN_IN_AGAIN_MESSAGE,code:'SIGN_IN_AGAIN'}};
  assert.deepEqual(await details(staff,ada.partyId,{expectedVersion:2,reason,changes:{firstName:'X'}}),signIn);
  assert.deepEqual(await contact(staff,ada.contactId,{expectedVersion:2,reason,action:'retire'}),signIn);
 });
});
