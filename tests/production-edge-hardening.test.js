import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {createProductionApp} from '../server/production/app.js';

const ORIGIN='https://crm.example.test',SECRET='hunter2-never-logged',EMAIL='victim@example.test';
const baseConfig=network=>({processRole:'web',appOrigin:ORIGIN,cookieName:'wimblo_session',mfaEncryptionKey:'11'.repeat(32),sessionSecret:'s'.repeat(40),network,limits:{dbPoolMax:4,jobConcurrency:2,jobLeaseMs:30_000}});
const cidrConfig=()=>baseConfig({trustedProxyCidrs:['127.0.0.1/32']});
const renderConfig=()=>baseConfig({trustedProxyProvider:'render',trustedProxyCidrs:[]});
const pool=(healthy=async()=>true)=>({
 healthy,
 async withTransaction(){throw new Error('Edge tests must not execute a database transaction.');}
});
const session=(identityId,role='owner')=>({identityId,tenantId:'30000000-0000-4000-8000-000000000001',identity:{identityId,normalizedEmail:`${identityId}@example.test`,displayName:'Person',status:'active'},membership:{membershipId:`m-${identityId}`,identityId,tenantId:'30000000-0000-4000-8000-000000000001',role,status:'active',version:1},csrfToken:'csrf'});
const services=(overrides={})=>({
 identityService:{authenticatePassword:async()=>{throw Object.assign(new Error(`bad credentials ${SECRET} ${EMAIL}`),{status:401});},listActiveMemberships:async()=>[]},
 mfaService:{status:async()=>({enabled:false}),verifyChallenge:async()=>{throw Object.assign(new Error(`bad code ${SECRET}`),{status:401});}},
 sessionService:{cookieName:'wimblo_session',authenticate:async token=>token?.startsWith('as-')?session(token.slice(3),token.includes('helper')?'helper':'owner'):null,verifyCsrf:(s,token)=>token==='csrf',isRecent:()=>true},
 moduleService:{list:async()=>[{code:'core'}]},
 crmService:{},crmReportingService:{executeReport:async()=>({rows:[]}),exportReport:async()=>({csv:'a'})},crmImportService:{},
 ...overrides
});
async function start(t,{config=cidrConfig(),svc=services(),controlPool=pool(),tenantPool=pool(),clock,log}={}){
 const lines=[],app=createProductionApp({config,controlPool,tenantPool,clock:clock||(()=>new Date('2026-11-11T12:00:00Z')),services:svc,log:log||(line=>lines.push(line))});
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
 const base=`http://127.0.0.1:${server.address().port}`;
 const request=(path,{headers={},...options}={})=>fetch(base+path,{...options,headers:{'X-Forwarded-Proto':'https',...headers}});
 return {request,lines,base};
}
const login=(f,{email=EMAIL,ip='198.51.100.1'}={})=>f.request('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json','X-Forwarded-For':ip},body:JSON.stringify({email,password:'wrong'})});
const verify=(f,{token,ip='198.51.100.1'})=>f.request('/api/auth/mfa/verify',{method:'POST',headers:{'Content-Type':'application/json','X-Forwarded-For':ip},body:JSON.stringify({challengeToken:token,code:'000000'})});
const asJson=line=>typeof line==='string'?JSON.parse(line):line;

test('render provider trusts exactly one proxy hop so rotating a spoofed X-Forwarded-For cannot bypass the login limiter',async t=>{
 const f=await start(t,{config:renderConfig()}),statuses=[];
 for(let index=0;index<11;index++)statuses.push((await login(f,{email:`user${index}@example.test`,ip:`10.9.9.${index}, 203.0.113.9`})).status);
 assert.deepEqual(statuses,[401,401,401,401,401,401,401,401,401,401,429]);
 assert.equal((await login(f,{email:'other@example.test',ip:'10.9.9.99, 203.0.113.77'})).status,401);
});

test('login is also limited per normalized account email regardless of source address',async t=>{
 const f=await start(t),statuses=[];
 for(let index=0;index<11;index++)statuses.push((await login(f,{email:index%2?` ${EMAIL.toUpperCase()} `:EMAIL,ip:`198.51.100.${index+1}`})).status);
 assert.deepEqual(statuses,[401,401,401,401,401,401,401,401,401,401,429]);
 assert.equal((await login(f,{email:'someone-else@example.test',ip:'198.51.100.200'})).status,401);
});

test('MFA verification is limited per challenge regardless of source address',async t=>{
 const f=await start(t),statuses=[];
 for(let index=0;index<11;index++)statuses.push((await verify(f,{token:'challenge-a',ip:`198.51.100.${index+1}`})).status);
 assert.deepEqual(statuses,[401,401,401,401,401,401,401,401,401,401,429]);
 assert.equal((await verify(f,{token:'challenge-b',ip:'198.51.100.200'})).status,401);
});

test('bulk CRM prefixes are throttled before body parsing so an oversized body is refused by the limiter first',async t=>{
 for(const [path,type] of [['/api/crm/exports','application/json'],['/api/crm/reports/execute','application/json'],['/api/crm/cross-reports/members_giving/run','application/json'],['/api/crm/cross-reports/members_giving/export','application/json'],['/api/crm/imports/preview','text/csv']]){
  const f=await start(t),big='x'.repeat(2_000_000);let last;
  for(let index=0;index<60;index++)last=await f.request(path,{method:'POST',headers:{'Content-Type':type},body:'{}'});
  assert.equal(last.status,401,`${path} stays authentication-gated within the window`);
  const refused=await f.request(path,{method:'POST',headers:{'Content-Type':type},body:big});
  assert.equal(refused.status,429,`${path} limiter must run before body parsing`);assert.ok(Number(refused.headers.get('retry-after'))>=1);
 }
});

test('bulk CRM prefixes carry a low per-identity limit that does not cross identities',async t=>{
 const f=await start(t),call=(identity,path='/api/crm/reports/execute')=>f.request(path,{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':'csrf',Origin:ORIGIN,Cookie:`wimblo_session=as-${identity}`},body:'{}'});
 let last;for(let index=0;index<20;index++){last=await call('identity-a');assert.notEqual(last.status,429,`request ${index+1} is within the identity limit`);}
 assert.equal((await call('identity-a')).status,429);assert.equal((await call('identity-a','/api/crm/exports')).status,429,'exports share the identity bulk budget');
 assert.notEqual((await call('identity-b')).status,429);
});

test('running and exporting a cross-module report each count against one person',async t=>{
 for(const path of ['/api/crm/cross-reports/members_giving/run','/api/crm/cross-reports/members_giving/export']){
  // A server per route, so that the limit reached is the person's and not the address's.
  const f=await start(t),call=()=>f.request(path,{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':'csrf',Origin:ORIGIN,Cookie:'wimblo_session=as-identity-a'},body:'{}'});
  for(let index=0;index<20;index++)assert.notEqual((await call()).status,429,`${path} request ${index+1}`);
  assert.equal((await call()).status,429,`${path} is limited per person`);
 }
});

test('GET /ready shares one probe per window across concurrent callers and reprobes after the window',async t=>{
 let controlCalls=0,tenantCalls=0,now=Date.parse('2026-11-11T12:00:00Z');
 const f=await start(t,{clock:()=>new Date(now),controlPool:pool(async()=>{controlCalls++;await new Promise(r=>setTimeout(r,20));return true;}),tenantPool:pool(async()=>{tenantCalls++;return true;})});
 const burst=await Promise.all(Array.from({length:25},()=>f.request('/ready')));assert.ok(burst.every(response=>response.status===200));
 assert.equal((await f.request('/ready')).status,200);assert.deepEqual([controlCalls,tenantCalls],[1,1]);
 now+=6_000;assert.equal((await f.request('/ready')).status,200);assert.deepEqual([controlCalls,tenantCalls],[2,2]);
});

test('GET /ready caches an unavailable result for the window as well',async t=>{
 let calls=0;const f=await start(t,{tenantPool:pool(async()=>{calls++;return false;})});
 for(let index=0;index<5;index++)assert.equal((await f.request('/ready')).status,503);assert.equal(calls,1);
});

test('GET /health names the running commit when Render supplies one, so a release can confirm it is live',async t=>{
 const before=process.env.RENDER_GIT_COMMIT;
 t.after(()=>{if(before===undefined)delete process.env.RENDER_GIT_COMMIT;else process.env.RENDER_GIT_COMMIT=before;});
 delete process.env.RENDER_GIT_COMMIT;
 assert.equal((await (await start(t)).request('/health')).headers.get('x-wimblo-commit'),null);
 process.env.RENDER_GIT_COMMIT='0123456789abcdef0123456789abcdef01234567';
 assert.equal((await (await start(t)).request('/health')).headers.get('x-wimblo-commit'),'0123456789abcdef0123456789abcdef01234567');
});

test('GET /health stays reachable without a forwarded-proto header because Render probes it directly',async t=>{
 const f=await start(t),secure=await f.request('/health');assert.equal(secure.status,200);assert.deepEqual(await secure.json(),{status:'ok',service:'wimblo-web'});
 const bare=await fetch(`${f.base}/health`);assert.equal(bare.status,200);
});

test('GET /api/modules requires a CRM read role so helper is denied and viewer is allowed',async t=>{
 const f=await start(t),get=who=>f.request('/api/modules',{headers:{Cookie:`wimblo_session=as-${who}`}});
 assert.equal((await get('helper-1')).status,403);assert.equal((await get('viewer-1')).status,200);
});

test('a failed login writes exactly one structured line with no credentials, email, cookie or message',async t=>{
 const f=await start(t),response=await login(f);assert.equal(response.status,401);
 assert.equal(f.lines.length,1);const raw=typeof f.lines[0]==='string'?f.lines[0]:JSON.stringify(f.lines[0]),entry=asJson(f.lines[0]);
 assert.doesNotMatch(raw,new RegExp(`${SECRET}|victim|example\\.test|wrong|cookie|bad credentials`,'i'));
 assert.deepEqual(Object.keys(entry).sort(),['code','event','level','method','route','status','tenantId','timestamp']);
 assert.equal(entry.event,'login_failed');assert.equal(entry.status,401);assert.equal(entry.method,'POST');assert.equal(entry.route,'/api/auth/login');assert.equal(entry.tenantId,null);assert.equal(entry.timestamp,'2026-11-11T12:00:00.000Z');
});

test('server errors, failed MFA, origin refusal, CSRF failure and authorization denial each write one line; successes write none',async t=>{
 const svc=services({moduleService:{list:async()=>{throw new Error(`db exploded ${SECRET}`);}}}),f=await start(t,{svc}),cookie={Cookie:'wimblo_session=as-owner-1'};
 await f.request('/api/modules',{headers:cookie});
 await verify(f,{token:'challenge-z'});
 await f.request('/ready',{headers:{Origin:'https://attacker.example'}});
 await f.request('/api/auth/logout',{method:'POST',headers:{...cookie,Origin:ORIGIN,'X-CSRF-Token':'wrong'}});
 await f.request('/api/modules',{headers:{Cookie:'wimblo_session=as-helper-1'}});
 await f.request('/health');
 const entries=f.lines.map(asJson);assert.deepEqual(entries.map(entry=>entry.event),['server_error','mfa_failed','origin_refused','csrf_rejected','authorization_denied']);
 assert.deepEqual(entries.map(entry=>entry.status),[500,401,403,403,403]);assert.equal(entries[0].level,'error');assert.equal(entries[0].tenantId,'30000000-0000-4000-8000-000000000001');
 assert.doesNotMatch(JSON.stringify(entries),new RegExp(`${SECRET}|exploded`));
});

test('the default sink writes one JSON line to stderr',async t=>{
 const written=[],original=process.stderr.write;process.stderr.write=chunk=>{written.push(String(chunk));return true;};
 try{
  const app=createProductionApp({config:cidrConfig(),controlPool:pool(),tenantPool:pool(),services:services()}),server=app.listen(0,'127.0.0.1');await once(server,'listening');
  try{await fetch(`http://127.0.0.1:${server.address().port}/api/auth/login`,{method:'POST',headers:{'X-Forwarded-Proto':'https','Content-Type':'application/json'},body:'{"email":"a@example.test","password":"x"}'});}finally{await new Promise(resolve=>server.close(resolve));}
 }finally{process.stderr.write=original;}
 const lines=written.filter(chunk=>chunk.includes('"event"'));assert.equal(lines.length,1);assert.equal(JSON.parse(lines[0]).event,'login_failed');assert.ok(lines[0].endsWith('\n'));
});

test('typed CRM import preflight allows the entity header only for the trusted app origin',async t=>{
 const f=await start(t),headers={Origin:ORIGIN,'Access-Control-Request-Method':'POST','Access-Control-Request-Headers':'Content-Type,X-Entity-Type,Idempotency-Key,X-Source-System,X-Source-SHA256,If-Match,X-CSRF-Token'};
 const response=await f.request('/api/crm/imports/preview',{method:'OPTIONS',headers});
 assert.equal(response.status,204);
 assert.equal(response.headers.get('access-control-allow-origin'),ORIGIN);
 assert.ok(response.headers.get('access-control-allow-headers').toLowerCase().split(',').includes('x-entity-type'));
 assert.equal((await f.request('/api/crm/imports/preview',{method:'OPTIONS',headers:{...headers,Origin:'https://untrusted.example.test'}})).status,403);
});

test('a rate-limit refusal is logged once per window with a keyed account pseudonym and never the email',async t=>{
 const f=await start(t);
 for(let index=0;index<13;index++)await login(f,{email:index%2?` ${EMAIL.toUpperCase()} `:EMAIL,ip:`198.51.100.${index+1}`});
 const refusals=f.lines.map(asJson).filter(line=>line.event==='rate_limited');
 assert.equal(refusals.length,1);
 assert.equal(refusals[0].status,429);
 assert.equal(refusals[0].code,'RATE_LIMITED');
 assert.equal(refusals[0].route,'/api/auth/login');
 assert.match(refusals[0].account,/^[A-Za-z0-9_-]{43}$/);
 assert.notEqual(refusals[0].account,createHash('sha256').update(EMAIL).digest('base64url'),'the pseudonym must be keyed');
 assert.equal(JSON.stringify(f.lines).toLowerCase().includes(EMAIL),false);
});

const accountServices=()=>services({
 identityService:{authenticatePassword:async()=>{throw new Error('unused');}},
 mfaService:{stepUp:async()=>{throw Object.assign(new Error('refused'),{status:400});}},
 sessionService:{cookieName:'wimblo_session',authenticate:async token=>token?.startsWith('as-')?session(token.slice(3)):null,verifyCsrf:(s,token)=>token==='csrf',isRecent:()=>true,revokeOthers:async()=>({revoked:0})}
});
const accountPost=(f,path,{identity,ip,body})=>f.request('/api/auth/account/'+path,{method:'POST',headers:{'Content-Type':'application/json','X-Forwarded-For':ip,Origin:cidrConfig().appOrigin,...(identity?{Cookie:`wimblo_session=as-${identity}`,'X-CSRF-Token':'csrf'}:{})},body:JSON.stringify(body)});
const proofs={password:{currentPassword:'Synthetic-current-password',newPassword:'Synthetic-replacement-password',code:'123456'},'recovery-codes':{currentPassword:'Synthetic-current-password',code:'123456'}};

for(const [path,body] of Object.entries(proofs)){
 test(`account ${path} is limited per source address before any identity is known`,async t=>{
  const f=await start(t,{svc:accountServices()}),statuses=[];
  for(let index=0;index<11;index++)statuses.push((await accountPost(f,path,{ip:'198.51.100.7',body})).status);
  assert.deepEqual(statuses,[...Array(10).fill(401),429]);
 });
 test(`account ${path} is limited per identity regardless of source address`,async t=>{
  const f=await start(t,{svc:accountServices()}),statuses=[];
  for(let index=0;index<11;index++)statuses.push((await accountPost(f,path,{identity:'one',ip:`198.51.100.${index+1}`,body})).status);
  assert.deepEqual(statuses,[...Array(10).fill(400),429]);
  assert.equal((await accountPost(f,path,{identity:'two',ip:'198.51.100.200',body})).status,400);
 });
}

test('signing out other sessions is limited per identity, far above ordinary use',async t=>{
 const f=await start(t,{svc:accountServices()}),statuses=[];
 for(let index=0;index<31;index++)statuses.push((await accountPost(f,'sessions/revoke-others',{identity:'one',ip:`198.51.100.${index+1}`,body:{}})).status);
 assert.deepEqual(statuses,[...Array(30).fill(200),429]);
 assert.equal((await accountPost(f,'sessions/revoke-others',{identity:'two',ip:'198.51.100.200',body:{}})).status,200);
});

test('refused step-ups are logged each time and an identity lockout once per window, by pseudonym only',async t=>{
 let time=Date.parse('2026-12-25T10:00:00Z'),locked=false;
 const email='owner-one@example.test',until=()=>time+15*60*1000;
 const svc=accountServices();
 svc.sessionService.authenticate=async token=>token?.startsWith('as-')?{...session(token.slice(3)),identity:{normalizedEmail:email}}:null;
 svc.mfaService.stepUp=async()=>{throw Object.assign(new Error('refused'),locked?{status:429,lockout:'step_up',lockedUntil:until()}:{status:400,stepUpFailed:true});};
 svc.mfaService.verifyChallenge=async()=>{throw Object.assign(new Error('locked'),{status:429,lockout:'sign_in',lockedUntil:until(),account:email});};
 const f=await start(t,{svc,clock:()=>time});
 const send=path=>accountPost(f,path,{identity:'one',ip:'198.51.100.7',body:proofs['recovery-codes']});
 await send('recovery-codes');await send('recovery-codes');
 locked=true;await send('recovery-codes');await send('recovery-codes');
 await f.request('/api/auth/mfa/verify',{method:'POST',headers:{'Content-Type':'application/json',Origin:cidrConfig().appOrigin},body:'{"challengeToken":"x","code":"000000"}'});
 const of=name=>f.lines.map(asJson).filter(line=>line.event===name);
 assert.equal(of('step_up_failed').length,2);
 assert.deepEqual(of('identity_locked').map(line=>line.scope),['step_up','sign_in']);
 const accounts=[...of('step_up_failed'),...of('identity_locked')].map(line=>line.account);
 assert.ok(accounts[0]);assert.equal(new Set(accounts).size,1);
 assert.equal(JSON.stringify(f.lines).includes(email),false);assert.equal(JSON.stringify(f.lines).includes('198.51.100.7'),false);
 time+=15*60*1000;await send('recovery-codes');
 assert.equal(of('identity_locked').length,3);
});

test('a refused sign-in or code says which was wrong without repeating anything secret',async t=>{
 const f=await start(t);
 assert.equal((await (await login(f)).json()).error,'Email or password was not accepted.');
 assert.equal((await (await verify(f,{token:'t'})).json()).error,'That code was not accepted. Try a new code, or start sign-in again.');
});
