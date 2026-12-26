import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createProductionApp} from '../server/production/app.js';
import {createPlatformApp} from '../server/platform.js';
import {createApp} from '../server/app.js';

const TOKEN='scrape-token-0123456789abcdef';
const auth={Authorization:`Bearer ${TOKEN}`};

const productionConfig=()=>({
 processRole:'web',appOrigin:'https://crm.example.test',cookieName:'wimblo_session',mfaEncryptionKey:'11'.repeat(32),sessionSecret:'s'.repeat(40),
 network:{trustedProxyCidrs:['127.0.0.1/32']},limits:{dbPoolMax:4,jobConcurrency:2,jobLeaseMs:30_000},
 publicMetadata:()=>({mode:'saas',processRole:'web'})
});
const pool=(healthy=true,delayMs=0)=>({healthy:async()=>{if(delayMs)await new Promise(r=>setTimeout(r,delayMs));return healthy;},withAdminSession:async fn=>fn({query:async()=>({rows:[],rowCount:0})}),withTenantSession:async(_tenant,fn)=>fn({query:async()=>({rows:[],rowCount:0})})});
const productionServices=()=>({
 identityService:{authenticatePassword:async()=>{throw new Error('no');},listActiveMemberships:async()=>[]},
 mfaService:{status:async()=>({enabled:false}),createChallenge:async()=>({}),verifyChallenge:async()=>({}),beginEnrollment:async()=>({}),confirmEnrollment:async()=>({})},
 sessionService:{cookieName:'wimblo_session',authenticate:async()=>null,verifyCsrf:()=>false,isRecent:()=>false,issue:async()=>({}),switchTenant:async()=>({}),logout:async()=>({cookie:''})},
 moduleService:{list:async()=>[],enable:async()=>({}),suspend:async()=>({}),beginRetirement:async()=>({}),disable:async()=>({}),authorize:async()=>({allowed:false,state:'disabled'})}
});

async function production(t,{metrics={token:TOKEN},controlDelay=0}={}){
 const app=createProductionApp({config:productionConfig(),controlPool:pool(true,controlDelay),tenantPool:pool(),clock:()=>new Date('2026-11-11T12:00:00Z'),services:productionServices(),metrics});
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
 return `http://127.0.0.1:${server.address().port}`;
}

test('production web exposes /metrics to a bearer-token scraper without the HTTPS gate',async t=>{
 const base=await production(t);
 assert.equal((await fetch(`${base}/health`)).status,200);
 assert.equal((await fetch(`${base}/ready`,{headers:{'X-Forwarded-Proto':'https'}})).status,200);
 assert.equal((await fetch(`${base}/api/does-not-exist-12345`,{headers:{'X-Forwarded-Proto':'https'}})).status>=400,true);
 const scrape=await fetch(`${base}/metrics`,{headers:auth});
 assert.equal(scrape.status,200);
 const text=await scrape.text();
 assert.match(text,/http_requests_total\{service="wimblo-web",method="GET",route="\/health",status="200"\} 1/);
 assert.match(text,/http_requests_total\{service="wimblo-web",method="GET",route="\/ready",status="200"\} 1/);
 assert.doesNotMatch(text,/does-not-exist-12345/);
 assert.doesNotMatch(text,/route="\/metrics"/,'scrapes do not measure themselves');
});

test('production web refuses unauthenticated scrapes and is off without a token',async t=>{
 const on=await production(t);
 assert.equal((await fetch(`${on}/metrics`)).status,401);
 const off=await production(t,{metrics:{}});
 assert.equal((await fetch(`${off}/metrics`,{headers:auth})).status,404);
});

test('production web times each readiness dependency separately',async t=>{
 const base=await production(t,{controlDelay:30});
 await fetch(`${base}/ready`,{headers:{'X-Forwarded-Proto':'https'}});
 const text=await (await fetch(`${base}/metrics`,{headers:auth})).text();
 assert.match(text,/dependency_probe_duration_seconds_count\{service="wimblo-web",dependency="control_database",outcome="ok"\} 1/);
 assert.match(text,/dependency_probe_duration_seconds_count\{service="wimblo-web",dependency="tenant_database",outcome="ok"\} 1/);
 const sum=Number(/dependency_probe_duration_seconds_sum\{service="wimblo-web",dependency="control_database",outcome="ok"\} ([\d.e-]+)/.exec(text)?.[1]);
 assert.ok(sum>=0.025,`control probe should include the 30ms delay, got ${sum}`);
});

test('platform process exposes /metrics and labels tenant API traffic by route template',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'wimblo-metrics-'));
 const app=createPlatformApp({rootDir:join(dir,'registry'),legacyDbPath:join(dir,'legacy.sqlite'),seedLegacy:true,initialPlatformAdmin:{name:'Operator',email:'operator@example.test',password:'PlatformSecure!2026'},tenantFactory:args=>createApp(args),metricsToken:TOKEN});
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(async()=>{await new Promise(r=>server.close(r));app.locals.close();await rm(dir,{recursive:true,force:true});});
 const base=`http://127.0.0.1:${server.address().port}`;
 assert.equal((await fetch(`${base}/healthz`)).status,200);
 await fetch(`${base}/api/platform/config`);
 await fetch(`${base}/api/auth/me`);
 const text=await (await fetch(`${base}/metrics`,{headers:auth})).text();
 assert.match(text,/http_requests_total\{service="wimblo-platform",method="GET",route="\/healthz",status="200"\} 1/);
 assert.match(text,/http_requests_total\{service="wimblo-platform",method="GET",route="[^"]*\/config",status="200"\} 1/);
 assert.match(text,/http_request_duration_seconds_bucket\{service="wimblo-platform",method="GET",route="\/healthz",status="200",le="\+Inf"\} 1/);
 assert.doesNotMatch(text,/operator@example\.test/);
 const unauth=await fetch(`${base}/metrics`);
 assert.equal(unauth.status,401);
});

test('platform process labels authenticated workspace routes by template and gate rejections honestly',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'wimblo-metrics-auth-'));
 const app=createPlatformApp({rootDir:join(dir,'registry'),legacyDbPath:join(dir,'legacy.sqlite'),seedLegacy:true,initialPlatformAdmin:{name:'Operator',email:'operator@example.test',password:'PlatformSecure!2026'},tenantFactory:args=>createApp(args),metricsToken:TOKEN});
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(async()=>{await new Promise(r=>server.close(r));app.locals.close();await rm(dir,{recursive:true,force:true});});
 const base=`http://127.0.0.1:${server.address().port}`;
 const login=await fetch(`${base}/api/auth/login`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:'alex@foundation.example',password:'FoundationDemo!2026'})});
 assert.equal(login.status,200);
 const cookie=login.headers.getSetCookie().map(v=>v.split(';')[0]).join('; ');
 await fetch(`${base}/api/auth/me`,{headers:{Cookie:cookie}});
 await fetch(`${base}/api/constituents/2e0f1e6a-0b64-4a1e-9f77-2f7a5a1b6a0c`,{headers:{Cookie:cookie}});
 await fetch(`${base}/api/anything-unauthenticated-7731`);
 await fetch(`${base}/random-scanner-path-8842`);
 const text=await (await fetch(`${base}/metrics`,{headers:auth})).text();
 assert.doesNotMatch(text,/route="\/api\/api/,'the workspace mount prefix is not doubled');
 assert.match(text,/route="\/api\/auth\/me",status="200"/);
 // Labels only: a memory or time value can contain the same digits by chance.
 assert.doesNotMatch(text,/\{[^}]*(?:2e0f1e6a|7731|8842)[^}]*\}/,'raw ids and paths never become labels');
 assert.match(text,/route="api_gate",status="401"/);
 assert.match(text,/route="unmatched",status="404"/);
});

test('platform process keeps /metrics off when no token is configured',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'wimblo-metrics-off-'));
 const previous=process.env.METRICS_TOKEN;delete process.env.METRICS_TOKEN;
 t.after(()=>{if(previous!==undefined)process.env.METRICS_TOKEN=previous;});
 const app=createPlatformApp({rootDir:join(dir,'registry'),legacyDbPath:join(dir,'legacy.sqlite'),seedLegacy:true,initialPlatformAdmin:{name:'Operator',email:'operator@example.test',password:'PlatformSecure!2026'},tenantFactory:args=>createApp(args)});
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(async()=>{await new Promise(r=>server.close(r));app.locals.close();await rm(dir,{recursive:true,force:true});});
 const response=await fetch(`http://127.0.0.1:${server.address().port}/metrics`,{headers:auth});
 assert.equal(response.status,404);
});
