import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID,createHash} from 'node:crypto';
import {createProductionApp} from '../server/production/app.js';
import {createSessionService} from '../server/production/sessionService.js';
import {createCrmReportingService} from '../server/production/crmReportingService.js';
import {SIGN_IN_AGAIN_MESSAGE} from '../shared/signInAgain.js';
import {productionRequest,setProductionCsrf,subscribeProductionSession} from '../src/production/productionApi.js';

const ORIGIN='https://crm.example.test',NOW=Date.parse('2027-01-01T12:00:00Z');
const STALE={error:SIGN_IN_AGAIN_MESSAGE,code:'SIGN_IN_AGAIN'},GENERIC={error:'This could not be done. Refresh the page, check what you entered and try again. If it still fails, ask your workspace owner.',code:'REQUEST_REFUSED'};
const never=async()=>assert.fail('A refused request reached a service.');

// The real session service and reporting service decide; only storage is faked.
async function fixture(t,{role='owner',age=15*60_000+1,moduleAllowed=true}={}){
 const tenantId=randomUUID(),identityId=randomUUID(),logs=[];
 const repository={
  getSession:async token=>token==='token'?{tenantId,identityId,membershipVersion:1,securityVersion:1,csrfHash:createHash('sha256').update('csrf').digest('hex'),
   mfaVerifiedAt:new Date(NOW).toISOString(),recentAuthenticatedAt:new Date(NOW-age).toISOString(),expiresAt:new Date(NOW+3_600_000).toISOString()}:null,
  getIdentity:async()=>({identityId,status:'active',securityVersion:1,normalizedEmail:'person@example.test'}),
  listMemberships:async()=>[{tenantId,identityId,status:'active',version:1,role}],
  getTenantState:async()=>({tenantId,status:'active'}),
  createSession:never,revokeSessions:never,getMembership:never
 };
 const sessionService=createSessionService({repository,clock:()=>NOW});
 const moduleService={authorize:async()=>({allowed:moduleAllowed}),list:async()=>[]};
 const pool={healthy:async()=>true,withTenantSession:never,withTransaction:never};
 const services={sessionService,moduleService,mfaService:{},identityService:{listManageableMembers:never},
  crmService:{createPerson:never},crmImportService:{},
  crmReportingService:createCrmReportingService({tenantPool:pool,moduleService,auditService:{},clock:()=>new Date(NOW)}),
  crmReportScheduleService:{create:never},crmNoticeService:{list:never,dispatch:never,retry:never}};
 const app=createProductionApp({services,controlPool:pool,tenantPool:pool,clock:()=>new Date(NOW),log:line=>logs.push(line),
  config:{processRole:'web',appOrigin:ORIGIN,sessionSecret:'s'.repeat(40),network:{trustedProxyCidrs:['127.0.0.1/32']}}});
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
 const call=async(path,{method='POST',headers={},body={}}={})=>{
  const response=await fetch(`http://127.0.0.1:${server.address().port}${path}`,{method,
   headers:{'X-Forwarded-Proto':'https',Origin:ORIGIN,'X-CSRF-Token':'csrf',Cookie:'wimblo_session=token','Content-Type':'application/json',...headers},
   body:method==='GET'?undefined:JSON.stringify(body)});
  return [response.status,await response.json()];
 };
 return {call,logs,tenantId};
}
const report={definition:{dataset:'payment_records',columns:['status'],dateRange:{from:'2026-01-01',to:'2026-12-31'}}};

test('a stale session is told to sign in again, by the route guard and by the report check',async t=>{
 const f=await fixture(t);
 assert.deepEqual(await f.call('/api/crm/people'),[403,STALE]);
 assert.deepEqual(await f.call('/api/auth/members',{method:'GET'}),[403,STALE]);
 assert.deepEqual(await f.call('/api/crm/reports/execute',{body:report}),[403,STALE]);
 assert.deepEqual(f.logs.map(line=>[line.event,line.status,line.code,line.route,line.tenantId]),[
  ['authorization_denied',403,'PERSISTENCE_TENANT_ISOLATION','/api/crm/people',f.tenantId],
  ['authorization_denied',403,'PERSISTENCE_TENANT_ISOLATION','/api/auth/members',f.tenantId],
  ['authorization_denied',403,'PERSISTENCE_TENANT_ISOLATION','/api/crm/reports/execute',f.tenantId]]);
});

test('origin and CSRF refusals keep the generic body, even for a stale session',async t=>{
 const f=await fixture(t);
 for(const path of ['/api/crm/people','/api/crm/connection/notices/dispatch','/api/crm/report-schedules']){
  assert.deepEqual(await f.call(path,{headers:{Origin:'https://elsewhere.example.test'}}),[403,{error:'Origin is not allowed.',code:'ORIGIN_REFUSED'}],path);
  assert.deepEqual(await f.call(path,{headers:{'X-CSRF-Token':'wrong'}}),[403,GENERIC],path);
 }
 assert.deepEqual([...new Set(f.logs.filter(line=>line.code==='PERSISTENCE_TENANT_ISOLATION').map(line=>line.event))],['csrf_rejected']);
});

test('role and module refusals keep the generic body',async t=>{
 const viewer=await fixture(t,{role:'viewer',age:0});
 assert.deepEqual(await viewer.call('/api/crm/people'),[403,GENERIC]);
 assert.deepEqual(await viewer.call('/api/auth/members',{method:'GET'}),[403,GENERIC]);
 const off=await fixture(t,{age:0,moduleAllowed:false});
 assert.deepEqual(await off.call('/api/crm/reports/execute',{body:report}),[403,GENERIC]);
 // Refused for the role before the sign-in age is looked at.
 const stale=await fixture(t,{role:'viewer'});
 assert.deepEqual(await stale.call('/api/crm/report-schedules'),[403,GENERIC]);
 assert.deepEqual(await stale.call('/api/crm/reports/execute',{body:report}),[403,GENERIC]);
});

test('no session is still a sign-in request, not a stale one',async t=>{
 const f=await fixture(t);
 assert.equal((await f.call('/api/crm/people',{headers:{Cookie:''}}))[0],401);
});

test('the client announces a stale sign-in for the current session only',async t=>{
 const real=globalThis.fetch,events=[];t.after(()=>{globalThis.fetch=real;setProductionCsrf('');});
 const unsubscribe=subscribeProductionSession(event=>events.push(event.type));t.after(unsubscribe);
 const reply=(body,after)=>{globalThis.fetch=async()=>{after?.();return new Response(JSON.stringify(body),{status:403,headers:{'content-type':'application/json'}});};};
 setProductionCsrf('one');reply(STALE);
 await assert.rejects(productionRequest('/crm/people',{method:'POST',body:{}}),{code:'SIGN_IN_AGAIN',message:SIGN_IN_AGAIN_MESSAGE});
 assert.deepEqual(events,['sign-in-again']);
 reply(GENERIC);await assert.rejects(productionRequest('/crm/people'),{code:'REQUEST_REFUSED'});
 reply(STALE,()=>setProductionCsrf('two'));await assert.rejects(productionRequest('/crm/people'),{code:'SIGN_IN_AGAIN'});
 assert.deepEqual(events,['sign-in-again']);
});
