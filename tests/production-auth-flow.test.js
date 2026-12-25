import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {createSessionService} from '../server/production/sessionService.js';
import {installProductionAuthRoutes} from '../server/production/authRoutes.js';

const start=Date.parse('2026-11-11T15:00:00.000Z');

function fixture(){
 let time=start;
 const tenantA=randomUUID(),tenantB=randomUUID(),identityId=randomUUID();
 const identity={identityId,normalizedEmail:'person@example.com',displayName:'Person',status:'active',securityVersion:1};
 const memberships=new Map([
  ['a',{membershipId:randomUUID(),tenantId:tenantA,identityId,role:'owner',status:'active',version:1}],
  ['b',{membershipId:randomUUID(),tenantId:tenantB,identityId,role:'viewer',status:'active',version:1}]
 ]),tenants=new Map([[tenantA,{tenantId:tenantA,status:'active',lifecycleVersion:1}],[tenantB,{tenantId:tenantB,status:'active',lifecycleVersion:1}]]),sessions=new Map();
 const repository={
  created:[],revoked:[],
  async createSession(input){this.created.push(input);const row={tenantId:input.tenantId,identityId:input.identityId,membershipVersion:input.membershipVersion,securityVersion:input.securityVersion,mfaVerifiedAt:input.mfaVerifiedAt,recentAuthenticatedAt:input.recentAuthenticatedAt,csrfHash:input.csrfHash,createdAt:new Date(time).toISOString(),expiresAt:new Date(input.expiresAt).toISOString(),revokedAt:null};sessions.set(input.token,row);return {...row};},
  async getSession(token){const row=sessions.get(token);return row?{...row}:null;},
  async revokeSessions({identityId:target,tenantId=null,token=null}){let count=0;for(const [key,row] of sessions)if(row.identityId===target&&(!tenantId||row.tenantId===tenantId)&&(!token||key===token)&&!row.revokedAt){row.revokedAt=new Date(time).toISOString();count++;}this.revoked.push({target,tenantId,token,count});return {revoked:count};},
  async getIdentity(){return {...identity};},
  async getMembership(id){const row=[...memberships.values()].find(value=>value.membershipId===id);return row&&{...row};},
  async listMemberships(){return [...memberships.values()].map(value=>({...value}));},
  async getTenantState(id){return {...tenants.get(id)};}
 };
 const service=createSessionService({repository,clock:()=>time,sessionTtlMs:60*60*1000,cookieName:'wimblo_session'});
 return {repository,service,identity,memberships,tenants,tenantA,tenantB,advance:ms=>time+=ms};
}

test('issued sessions use opaque tokens and a host-only hardened cookie',async()=>{
 const f=fixture(),membership=f.memberships.get('a');
 const issued=await f.service.issue({identity:f.identity,membership,mfaVerifiedAt:new Date(start),recentAuthenticatedAt:new Date(start)});
 assert.match(issued.token,/^[A-Za-z0-9_-]{43}$/);
 assert.match(issued.csrfToken,/^[A-Za-z0-9_-]{43}$/);
 assert.match(issued.cookie,/^wimblo_session=/);
 for(const flag of ['Secure','HttpOnly','SameSite=Lax','Path=/'])assert.match(issued.cookie,new RegExp(flag));
 assert.doesNotMatch(issued.cookie,/Domain=/i);
 assert.equal(f.repository.created[0].token,issued.token);
 assert.notEqual(f.repository.created[0].csrfHash,issued.csrfToken);
});

test('tenant switching requires an active membership and rotates the session token',async()=>{
 const f=fixture(),first=await f.service.issue({identity:f.identity,membership:f.memberships.get('a'),mfaVerifiedAt:new Date(start),recentAuthenticatedAt:new Date(start)});
 const switched=await f.service.switchTenant(first.token,f.memberships.get('b').membershipId);
 assert.notEqual(switched.token,first.token);
 assert.equal(switched.session.tenantId,f.tenantB);
 assert.equal((await f.service.authenticate(first.token)),null);
 const current=await f.service.issue({identity:f.identity,membership:f.memberships.get('a'),mfaVerifiedAt:new Date(start),recentAuthenticatedAt:new Date(start)});
 f.memberships.get('b').status='suspended';
 await assert.rejects(()=>f.service.switchTenant(current.token,f.memberships.get('b').membershipId),/active membership/i);
});

test('logout revokes the current session and all state-changing middleware requires exact origin and CSRF',async t=>{
 const f=fixture(),issued=await f.service.issue({identity:f.identity,membership:f.memberships.get('a'),mfaVerifiedAt:new Date(start),recentAuthenticatedAt:new Date(start)});
 const app=express();app.use(express.json());installProductionAuthRoutes(app,{sessionService:f.service,identityService:{},mfaService:{},appOrigin:'https://app.wimblo.example'});app.use((error,req,res,next)=>res.status(error.status||500).json({error:error.message}));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));const base=`http://127.0.0.1:${server.address().port}`;
 const request=(origin,csrf)=>fetch(`${base}/api/auth/logout`,{method:'POST',headers:{Cookie:`wimblo_session=${issued.token}`,Origin:origin,...(csrf?{'X-CSRF-Token':csrf}:{})}});
 assert.equal((await request('https://evil.example',issued.csrfToken)).status,403);
 assert.equal((await request('https://app.wimblo.example','wrong')).status,403);
 assert.equal((await request('https://app.wimblo.example',issued.csrfToken)).status,200);
 assert.equal(await f.service.authenticate(issued.token),null);
});

test('every stale session mutation is refused and revoked on its next protected use',async()=>{
 const scenarios=[
  ['membership role/version',f=>{const row=f.memberships.get('a');row.role='staff';row.version++;}],
  ['membership suspension',f=>{const row=f.memberships.get('a');row.status='suspended';row.version++;}],
  ['tenant suspension',f=>{f.tenants.get(f.tenantA).status='suspended';}],
  ['password security version',f=>{f.identity.securityVersion++;}],
  ['MFA security version',f=>{f.identity.securityVersion++;}]
 ];
 for(const [name,mutate] of scenarios){
  const f=fixture(),issued=await f.service.issue({identity:f.identity,membership:f.memberships.get('a'),mfaVerifiedAt:new Date(start),recentAuthenticatedAt:new Date(start)});mutate(f);
  assert.equal(await f.service.authenticate(issued.token),null,name);
  assert.ok(f.repository.revoked.some(entry=>entry.token===issued.token&&entry.count===1),name);
 }
});

test('password-only sessions are limited to MFA enrollment and logout until a verified factor rotates them',async()=>{
 const f=fixture(),issued=await f.service.issue({identity:f.identity,membership:f.memberships.get('a'),mfaVerifiedAt:null,recentAuthenticatedAt:new Date(start)});
 const identitySession=await f.service.authenticate(issued.token,{allowUnverifiedMfa:true});
 assert.equal(identitySession.mfaVerifiedAt,null);
 assert.equal(await f.service.authenticate(issued.token),null);
});

test('password-only HTTP sessions cannot read identity or tenant membership data',async t=>{
 const f=fixture(),issued=await f.service.issue({identity:f.identity,membership:f.memberships.get('a'),mfaVerifiedAt:null,recentAuthenticatedAt:new Date(start)}),app=express();app.use(express.json());
 installProductionAuthRoutes(app,{sessionService:f.service,identityService:{listActiveMemberships:async()=>{throw new Error('membership data must not be read');}},mfaService:{beginEnrollment:async()=>({secret:'synthetic'})},appOrigin:'https://app.wimblo.example'});app.use((error,req,res,next)=>res.status(error.status||500).json({error:error.message}));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));const base=`http://127.0.0.1:${server.address().port}`,headers={Cookie:`wimblo_session=${issued.token}`};
 for(const path of ['/api/auth/me','/api/auth/tenants'])assert.equal((await fetch(base+path,{headers})).status,401,path);
});

test('a verified hard-reload session restores its CSRF token from auth me',async t=>{
 const f=fixture(),issued=await f.service.issue({identity:f.identity,membership:f.memberships.get('a'),mfaVerifiedAt:new Date(start),recentAuthenticatedAt:new Date(start)}),app=express();app.use(express.json());
 installProductionAuthRoutes(app,{sessionService:f.service,identityService:{},mfaService:{},appOrigin:'https://app.wimblo.example'});app.use((error,req,res,next)=>res.status(error.status||500).json({error:error.message}));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));const base=`http://127.0.0.1:${server.address().port}`;
 const response=await fetch(base+'/api/auth/me',{headers:{Cookie:`wimblo_session=${issued.token}`}});
 assert.equal(response.status,200);
 const body=await response.json();
 assert.equal(body.csrfToken,issued.csrfToken);
 assert.equal(body.identity.identityId,f.identity.identityId);
 assert.equal(body.membership.tenantId,f.tenantA);
});

test('sign-in chooses the first membership whose workspace is active, and refuses when none is',async t=>{
 const f=fixture();
 const app=express();app.use(express.json());
 installProductionAuthRoutes(app,{sessionService:f.service,appOrigin:'https://app.wimblo.example',
  identityService:{authenticatePassword:async()=>f.identity,listActiveMemberships:async()=>[...f.memberships.values()].map(value=>({...value}))},
  mfaService:{status:async()=>({enabled:false}),verifyChallenge:async()=>({identity:f.identity})}});
 app.use((error,req,res,next)=>res.status(error.status||(error.code==='PERSISTENCE_ISOLATION'?403:500)).json({error:error.message}));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
 const post=path=>fetch(`http://127.0.0.1:${server.address().port}${path}`,{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
 f.tenants.get(f.tenantA).status='suspended';
 for(const path of ['/api/auth/login','/api/auth/mfa/verify']){
  assert.equal((await post(path)).status,200,path);
  assert.equal(f.repository.created.at(-1).tenantId,f.tenantB,path);
 }
 f.tenants.get(f.tenantB).status='suspended';
 const issued=f.repository.created.length;
 for(const path of ['/api/auth/login','/api/auth/mfa/verify'])assert.equal((await post(path)).status,403,path);
 assert.equal(f.repository.created.length,issued);
});

async function accountApp(t,{identityService,mfaService}){
 const f=fixture(),issued=await f.service.issue({identity:f.identity,membership:f.memberships.get('a'),mfaVerifiedAt:new Date(start),recentAuthenticatedAt:new Date(start)});
 const app=express();app.use(express.json());
 installProductionAuthRoutes(app,{sessionService:f.service,identityService,mfaService,appOrigin:'https://app.wimblo.example'});
 app.use((error,req,res,next)=>res.status(error.status||400).json({error:error.message}));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
 const post=(path,body)=>fetch(`http://127.0.0.1:${server.address().port}${path}`,{method:'POST',headers:{'Content-Type':'application/json',Cookie:`wimblo_session=${issued.token}`,Origin:'https://app.wimblo.example','X-CSRF-Token':issued.csrfToken},body:JSON.stringify(body)});
 return {...f,post};
}

test('a password proof for a different identity than the session changes nothing',async t=>{
 const changes=[];
 const f=await accountApp(t,{
  identityService:{authenticatePassword:async()=>({identityId:randomUUID(),normalizedEmail:'person@example.com',status:'active',securityVersion:1}),changeOwnPassword:async input=>{changes.push(input);return input.account;}},
  mfaService:{stepUp:async(id,code,reprove)=>{const proven=await reprove();if(!proven)throw Object.assign(new Error('refused'),{status:400});return proven;}}
 });
 const response=await f.post('/api/auth/account/password',{currentPassword:'Synthetic-current-password',newPassword:'Synthetic-replacement-password',code:'123456'});
 assert.equal(response.status,400);
 assert.equal(changes.length,0);
});

test('recovery reset reports that nothing is pending before it looks at the password',async t=>{
 let checked=0;
 const f=await accountApp(t,{
  identityService:{authenticatePassword:async()=>{checked++;throw new Error('the password must not be checked');}},
  mfaService:{assertRecoveryDeliveryPending:async()=>{throw Object.assign(new Error('MFA recovery delivery is not pending.'),{status:409});}}
 });
 for(const password of ['right-or-wrong','another'])assert.equal((await f.post('/api/auth/mfa/recovery/reset',{password})).status,409);
 assert.equal(checked,0);
});
