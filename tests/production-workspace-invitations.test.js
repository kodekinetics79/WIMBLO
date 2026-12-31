import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {createProductionApp} from '../server/production/app.js';
import {createIdentityService} from '../server/production/identityService.js';
import {createWorkspaceInvitations} from '../server/production/workspaceInvitations.js';
import {PERSISTENCE_CODES as C,persistenceFail} from '../server/persistence/contract.js';

const origin='https://workspace.example',email='recipient@example.com',password='  keep exact bytes  ';
const start='2027-01-01T00:00:00.000Z';
function session(role,address){
 const tenantId=randomUUID(),identityId=randomUUID();
 return {tenantId,identityId,token:role,membershipVersion:1,securityVersion:4,mfaVerifiedAt:start,recentAuthenticatedAt:start,
  tenant:{tenantId,status:'active'},identity:{identityId,status:'active',normalizedEmail:address,securityVersion:4},
  membership:{tenantId,identityId,status:'active',role,version:1}};
}
async function fixture(t,{disabled=false,ambiguous=false,link=false}={}){
 const f={owner:session('owner','owner@example.com'),viewer:session('viewer',email),inbox:[],logs:[],codes:[],now:Date.parse(start),calls:[]};
 const pool={healthy:async()=>true,withTransaction:async(id,fn)=>{
  assert.equal(id,f.owner.tenantId);return fn({query:async()=>({rows:[{state:'enabled'}]})});
 }};
 const moduleService={authorize:async()=>({allowed:true})};
 const repository={
  async findIdentityByEmail(value){return value===email?{...f.viewer.identity,passwordHash:'encoded:'+password}:null;},
  async getInvitation(id){assert.equal(id,f.record.invitationId);return f.record;},
  async listManagedInvitations(){return {invitations:f.record?[f.record]:[],nextCursor:null};},
  async createManagedInvitation(input){
   if(f.record?.status==='pending')persistenceFail(C.CONFLICT,'Pending invitation.');
   assert.equal(input.tenantId,f.owner.tenantId);assert.equal(input.actorIdentityId,f.owner.identityId);assert.equal(input.sessionToken,f.owner.token);
   f.record={...input,normalizedEmail:input.email,version:1,status:'pending',createdAt:start};return f.record;
  },
  async revokeManagedInvitation({invitationId,expectedVersion}){
   assert.equal(invitationId,f.record.invitationId);assert.equal(expectedVersion,1);
   f.record={...f.record,status:'revoked',version:2};return f.record;
  },
  async acceptManagedInvitation(input){
   f.calls.push(input);
   assert.equal(input.expectedInvitation.email,email);
   const identity={identityId:input.identityId,status:'active',normalizedEmail:email,securityVersion:1};
   f.record={...f.record,status:'consumed',version:2};
   return {identity,membership:{tenantId:f.owner.tenantId,identityId:input.identityId,status:'active',role:'staff',version:1},invitation:f.record};
  }
 };
 for(const key of ['getIdentity','getMembership','listMemberships','listTenantMemberships','changeMembership','createInvitation','acceptInvitationMembership','revokeInvitation','changeIdentity']){
  repository[key]=async()=>assert.fail('Unexpected legacy operation '+key);
 }
 const clock=()=>new Date(f.now);
 const deliverInvitation=disabled?null:async delivery=>{
  f.inbox.push(delivery);if(ambiguous)throw Error('provider lost connection '+delivery.token);
 };
 const identityService=createIdentityService({repository,tenantPool:pool,moduleService,clock,deliverInvitation,
  invitationLinkOrigin:link?origin:null,invitationSecret:'x'.repeat(48),passwordHash:async value=>'encoded:'+value,verifyPassword:async(value,hash)=>hash==='encoded:'+value});
 const sessionService={cookieName:'session',authenticate:async token=>f[token]??null,
  verifyCsrf:(_,value)=>value==='yes',isRecent:current=>f.now-Date.parse(current.recentAuthenticatedAt)<=900000,
  issue:async input=>{f.issued=input;return {cookie:'session=enrollment; HttpOnly',csrfToken:'enroll-csrf'};}};
 f.identityService=identityService;
 const services={identityService,moduleService,sessionService,mfaService:f.mfa={
  status:async()=>({enabled:f.twoStep===true}),createChallenge:async id=>({challengeToken:'challenge:'+id}),
  verifyChallenge:async(token,code)=>{
   f.codes.push(code);assert.equal(token,'challenge:'+f.viewer.identityId);
   if(f.mfaError)throw f.mfaError;
   if(code!=='123456')throw Object.assign(new Error('Wrong code'),{status:401});
   return {verified:true,identity:{identityId:f.viewer.identityId}};
  }}};
 const app=createProductionApp({services,controlPool:pool,tenantPool:pool,clock,deliverInvitation,log:event=>f.logs.push(event),
  config:{processRole:'web',appOrigin:origin,network:{trustedProxyCidrs:['127.0.0.1/32']}}});
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());
 f.request=(path='',body,actor='owner',headers={})=>fetch('http://127.0.0.1:'+server.address().port+'/api/auth/invitations'+path,{
  method:body?'POST':'GET',headers:{Origin:origin,'Content-Type':'application/json','X-Forwarded-Proto':'https',
   ...(actor?{Cookie:'session='+actor,'X-CSRF-Token':'yes'}:{}),...headers},body:JSON.stringify(body)});
 f.invite=()=>f.request('',{email:' Recipient@example.com ',role:'staff'});
 f.accept=(patch={},actor=null,headers={})=>f.request('/accept',{email,password,token:f.inbox[0]?.token,...patch},actor,headers);
 return f;
}

test('owner issuance delivers one 72-hour recipient token and never exposes it on list, revoke or errors',async t=>{
 const f=await fixture(t);
 assert.equal((await f.request('',{email,role:'staff'},'viewer')).status,403);
 assert.equal((await f.request('',{email,role:'owner'})).status,400);
 assert.equal((await f.request('',{email,role:'staff'},'owner',{'X-CSRF-Token':'no'})).status,403);
 assert.equal((await f.request('',{email,role:'staff',tenantId:randomUUID()})).status,400);
 const sent=await f.invite();assert.equal(sent.status,201);
 const {invitation}=await sent.json();
 assert.equal(invitation.status,'pending');assert.equal(invitation.expiresAt,'2027-01-04T00:00:00.000Z');
 assert.equal(f.inbox[0].email,email);assert.ok(f.inbox[0].token);
 assert.equal((await f.invite()).status,409);assert.equal(f.inbox.length,1);
 const page=await (await f.request('?limit=25')).json();
 assert.deepEqual(page,{invitations:[invitation],nextCursor:null,deliveryAvailable:true});
 assert.deepEqual(Object.keys(invitation).sort(),['createdAt','expiresAt','invitationId','normalizedEmail','role','status','version']);
 const revoked=await (await f.request('/'+invitation.invitationId+'/revoke',{expectedVersion:1})).json();
 assert.equal(revoked.invitation.status,'revoked');
 assert.equal((await f.accept({displayName:'New member'})).status,409);
 assert.equal(JSON.stringify([page,revoked,f.logs]).includes(f.inbox[0].token),false);
});

test('disabled delivery creates no invitation and ambiguous delivery stays pending without resending',async t=>{
 const off=await fixture(t,{disabled:true});
 const unavailable=await off.invite();assert.equal(unavailable.status,503);
 assert.equal((await unavailable.json()).code,'INVITATION_DELIVERY_DISABLED');assert.equal(off.record,undefined);
 assert.equal((await (await off.request()).json()).deliveryAvailable,false);
 const f=await fixture(t,{ambiguous:true});
 const response=await f.invite();assert.equal(response.status,503);
 assert.equal((await response.clone().json()).code,'INVITATION_DELIVERY_UNCONFIRMED');
 assert.equal(f.record.status,'pending');assert.equal((await f.invite()).status,409);
 assert.equal(f.inbox.length,1);assert.equal(JSON.stringify([await response.json(),f.logs]).includes(f.inbox[0].token),false);
});

test('signed-out acceptance binds token and email, preserves password bytes and grants only MFA enrollment',async t=>{
 const f=await fixture(t);assert.equal((await f.invite()).status,201);
 const patch={displayName:'New member'};
 assert.equal((await f.accept({...patch,password:'short'})).status,400);
 assert.equal((await f.accept({...patch,password:' '.repeat(18)})).status,400);
 assert.equal((await f.accept({...patch,password:'x'.repeat(14)+'\u0000'})).status,400,'a NUL byte does not count');
 assert.equal((await f.accept(patch,null,{Origin:''})).status,403);
 assert.equal((await f.accept({...patch,email:'other@example.org'})).status,409);
 assert.equal((await f.accept({...patch,token:'invalid'})).status,409);
 assert.equal(f.calls.length,0);
 const joined=await f.accept(patch);assert.equal(joined.status,200);
 assert.deepEqual(await joined.json(),{accepted:true,mfaEnrollmentRequired:true,csrfToken:'enroll-csrf'});
 assert.equal(f.calls[0].newIdentity.passwordHash,'encoded:'+password);
 assert.equal(f.issued.mfaVerifiedAt,null);assert.equal(f.issued.membership.tenantId,f.owner.tenantId);
 assert.match(joined.headers.get('set-cookie'),/session=enrollment/);
 assert.equal((await f.accept(patch)).status,409);assert.equal(f.calls.length,1);
});

test('existing account requires its verified session, matching identity, CSRF and fresh password reproof',async t=>{
 const f=await fixture(t);assert.equal((await f.invite()).status,201);
 assert.equal((await f.accept({},'owner')).status,409);
 assert.equal((await f.accept({},'viewer',{'X-CSRF-Token':'no'})).status,403);
 assert.equal((await f.accept({password:password.trim()},'viewer')).status,409);
 assert.equal(f.calls.length,0);
 const joined=await f.accept({},'viewer');assert.equal(joined.status,200);
 assert.deepEqual(await joined.json(),{accepted:true,mfaEnrollmentRequired:false});
 assert.equal(f.calls[0].identityId,f.viewer.identityId);assert.equal(f.calls[0].expectedSecurityVersion,4);
 assert.equal(f.calls[0].sessionToken,f.viewer.token);assert.equal(f.issued,undefined);
});

const refusedBody={error:'This could not be done. Refresh the page, check what you entered and try again. If it still fails, ask your workspace owner.',code:'REQUEST_REFUSED'};
test('a signed-out existing account is proven by password and second step, and gets no session',async t=>{
 const f=await fixture(t);assert.equal((await f.invite()).status,201);f.twoStep=true;
 const claim=(patch={},actor=null,headers={})=>f.accept({existingAccount:true,...patch},actor,headers);
 const same=async response=>{assert.equal(response.status,409);assert.deepEqual(await response.json(),refusedBody);};
 await same(await claim({password:'wrong',code:'123456'}));assert.deepEqual(f.codes,[],'a wrong password never reaches the code check');
 await same(await claim());
 await same(await claim({code:'000000'}));
 f.mfaError=Object.assign(new Error('Locked'),{status:429,lockout:'sign_in',lockedUntil:f.now+1000,account:email});
 await same(await claim({code:'123456'}));
 assert.deepEqual(f.logs.map(entry=>entry.event),['login_failed','mfa_failed','mfa_failed','identity_locked']);
 f.mfaError=Object.assign(new Error('Unreadable'),{status:503});
 assert.equal((await claim({code:'123456'})).status,503,'an outage is not reported as a refusal');
 f.mfaError=null;
 assert.equal((await claim({code:'123456'},null,{Origin:''})).status,403);
 assert.equal(f.calls.length,0);
 // A cookie, even another person's, plays no part in this path.
 const joined=await claim({code:' 123456 '},'owner',{'X-CSRF-Token':'no'});assert.equal(joined.status,200);
 assert.deepEqual(await joined.json(),{accepted:true,mfaEnrollmentRequired:false,signInRequired:true});
 assert.equal(joined.headers.get('set-cookie'),null);assert.equal(f.issued,undefined);
 const [call]=f.calls;
 assert.equal(call.identityId,f.viewer.identityId);assert.equal(call.accountProven,true);assert.equal(call.expectedSecurityVersion,4);
 assert.equal(call.newIdentity,undefined);assert.equal(call.sessionToken,undefined);
});

test('the claim to an account is explicit, and its fields are refused anywhere else',async t=>{
 const f=await fixture(t);assert.equal((await f.invite()).status,201);
 for(const patch of [{existingAccount:false},{existingAccount:'true'},{existingAccount:true,displayName:'Name'},{displayName:'New member',code:'123456'},
  {displayName:'New member',accountProven:true}])assert.equal((await f.accept(patch)).status,400,JSON.stringify(patch));
 assert.equal((await f.accept({code:'123456'},'viewer')).status,400);
 assert.equal((await f.accept({existingAccount:true,email:'other@example.org'})).status,409);
 assert.equal(f.calls.length,0);assert.deepEqual(f.codes,[]);
});

test('password guesses on an invitation and at sign-in share one account limit',async t=>{
 const f=await fixture(t);assert.equal((await f.invite()).status,201);
 const signIn=ip=>f.request('/../login',{email,password:'wrong'},null,{'X-Forwarded-For':ip});
 for(let i=0;i<95;i++)assert.equal((await signIn('192.0.2.'+i)).status,400);
 const claims=[];
 for(let i=95;i<101;i++)claims.push((await f.accept({existingAccount:true,password:'wrong'},null,{'X-Forwarded-For':'192.0.2.'+i})).status);
 assert.deepEqual(claims,[409,409,409,409,409,429]);
 assert.equal((await signIn('192.0.2.200')).status,429);
});

test('wrong guesses from one address do not lock the account holder out elsewhere',async t=>{
 const f=await fixture(t);
 const signIn=ip=>f.request('/../login',{email,password:'wrong'},null,{'X-Forwarded-For':ip});
 const attacker=[];
 for(let i=0;i<12;i++)attacker.push((await signIn('198.51.100.7')).status);
 assert.deepEqual(attacker.slice(9),[400,429,429]);
 assert.equal((await signIn('192.0.2.1')).status,400);
});

test('expiry, rate limits and opaque generic acceptance errors apply before workspace access',async t=>{
 const f=await fixture(t);assert.equal((await f.invite()).status,201);
 f.now+=72*3600000;
 assert.equal((await f.accept({},'viewer')).status,403);
 const response=await f.accept({displayName:'Member'});assert.equal(response.status,409);
 for(let i=0;i<10;i++)await f.accept({displayName:'Member'});
 assert.equal((await f.accept({displayName:'Member'})).status,429);
 assert.equal(f.calls.length,0);
});

test('workspace invitations cannot be used with the legacy acceptance service or read from a URL',async t=>{
 const f=await fixture(t);assert.equal((await f.invite()).status,201);
 const token=f.inbox[0].token;
 await assert.rejects(f.identityService.acceptInvitation({token,password,displayName:'Recipient'}),{status:409});
 assert.equal((await f.request('?token=invalid')).status,400);
 assert.equal((await f.request('/accept?token=invalid')).status,404);
 assert.equal(f.calls.length,0);
});

test('fresh password authentication cannot substitute for recent MFA on either side',async t=>{
 const f=await fixture(t);
 const stale=new Date(f.now-900001).toISOString();
 f.owner.mfaVerifiedAt=stale;
 assert.equal((await f.request()).status,403);
 assert.equal((await f.invite()).status,403);assert.equal(f.inbox.length,0);
 f.owner.mfaVerifiedAt=start;
 assert.equal((await f.invite()).status,201);
 f.owner.mfaVerifiedAt=stale;
 assert.equal((await f.request('/'+f.record.invitationId+'/revoke',{expectedVersion:1})).status,403);
 f.viewer.mfaVerifiedAt=stale;
 assert.equal((await f.accept({},'viewer')).status,403);
 assert.equal(f.record.status,'pending');assert.equal(f.calls.length,0);
});

const tokenIn=link=>new URLSearchParams(new URL(link).hash.slice(1)).get('invitation');

test('link mode returns the one-time link from creation only, uncached, and never from list, revoke or logs',async t=>{
 const f=await fixture(t,{disabled:true,link:true});
 const created=await f.invite();assert.equal(created.status,201);
 assert.equal(created.headers.get('cache-control'),'no-store');
 const body=await created.json();
 assert.deepEqual(Object.keys(body).sort(),['invitation','link']);
 const token=tokenIn(body.link);
 assert.equal(body.link,origin+'/#invitation='+token);
 assert.equal(body.invitation.expiresAt,'2027-01-04T00:00:00.000Z');
 const duplicate=await f.invite();assert.equal(duplicate.status,409);
 const page=await (await f.request('?limit=25')).json();
 assert.deepEqual(page,{invitations:[body.invitation],nextCursor:null,deliveryAvailable:true,linkDelivery:true});
 const revoked=await (await f.request('/'+body.invitation.invitationId+'/revoke',{expectedVersion:1})).json();
 assert.equal(JSON.stringify([await duplicate.json(),page,revoked,f.logs]).includes(token),false);
});

test('a deliverer takes precedence over link mode: the response carries no token',async t=>{
 const f=await fixture(t,{link:true});
 const body=await (await f.invite()).json();
 assert.deepEqual(Object.keys(body),['invitation']);assert.equal(f.inbox.length,1);
 assert.equal((await (await f.request()).json()).linkDelivery,undefined);
});

test('second use, revoked, expired at 72 hours plus one second and wrong email all give one generic refusal',async t=>{
 const refusals=[];
 const run=async(prepare,patch={})=>{
  const f=await fixture(t,{disabled:true,link:true});
  const {invitation,link}=await (await f.invite()).json(),token=tokenIn(link);
  const attempt=()=>f.accept({displayName:'New member',token,...patch},null);
  await prepare(f,invitation,attempt);
  const response=await attempt();
  refusals.push([response.status,await response.json()]);
 };
 {
  const f=await fixture(t,{disabled:true,link:true});
  const {link}=await (await f.invite()).json();
  f.now+=72*3600000-1000;
  assert.equal((await f.accept({displayName:'In time',token:tokenIn(link)})).status,200);
 }
 await run(async(_,__,attempt)=>{assert.equal((await attempt()).status,200);});
 await run(async(f,invitation)=>{assert.equal((await f.request('/'+invitation.invitationId+'/revoke',{expectedVersion:1})).status,200);});
 await run(async f=>{f.now+=72*3600000+1000;});
 await run(async()=>{},{email:'other@example.org'});
 assert.equal(refusals[0][0],409);
 for(const refusal of refusals)assert.deepEqual(refusal,refusals[0]);
});

test('link mode refuses to start without an exact https origin',()=>{
 for(const invitationLinkOrigin of ['http://workspace.example','http://localhost:3000','https://workspace.example/','workspace.example',''])
  assert.throws(()=>createWorkspaceInvitations({linkOrigin:invitationLinkOrigin}),/exact HTTPS origin/,invitationLinkOrigin);
});

// Refusal bodies are generic, so the acceptance screen needs its own code to say "sign in again".
test('a stale signed-in acceptance carries a sign-in-again code and no other refusal does',async t=>{
  const f=await fixture(t,{link:true});
  const stale=new Date(f.now-900001).toISOString();
  const refused=async()=>{const response=await f.accept({},'viewer');return [response.status,(await response.json()).code];};
  f.viewer.recentAuthenticatedAt=stale;
  assert.deepEqual(await refused(),[403,'SIGN_IN_AGAIN']);
  f.viewer.recentAuthenticatedAt=start;f.viewer.mfaVerifiedAt=stale;
  assert.deepEqual(await refused(),[403,'SIGN_IN_AGAIN']);
  f.viewer.mfaVerifiedAt=start;
  const csrf=await f.accept({},'viewer',{'X-CSRF-Token':'no'});
  assert.deepEqual([csrf.status,(await csrf.json()).code],[403,'REQUEST_REFUSED']);
});

test('the default services hand the app origin to invitations only when link delivery is on',()=>{
  const never=()=>assert.fail('Building the app must not require an open database.');
  const pool={healthy:never,withAdminSession:never,withTenantSession:never,withTransaction:never,end:never};
  const build=invitationDelivery=>createProductionApp({controlPool:pool,tenantPool:pool,config:{processRole:'web',invitationDelivery,
    appOrigin:'http://crm.example.test',cookieName:'wimblo_session',mfaEncryptionKey:'11'.repeat(32),sessionSecret:'s'.repeat(40),
    network:{trustedProxyCidrs:['127.0.0.1/32']},limits:{dbPoolMax:4,jobConcurrency:2,jobLeaseMs:30_000},publicMetadata:()=>({mode:'saas',processRole:'web'})}});
  assert.throws(()=>build('link'),/exact HTTPS origin/);
  assert.doesNotThrow(()=>build(null));
});
