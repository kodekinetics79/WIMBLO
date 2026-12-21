import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createProductionApp} from '../server/production/app.js';
import {createSessionService} from '../server/production/sessionService.js';
import {PERSISTENCE_CODES as C,persistenceFail} from '../server/persistence/contract.js';

const origin='https://crm.example.test';
const endpoint='/api/auth/first-owner/accept';
const form={token:'synthetic-owner-token',email:'Owner@example.test',password:'  preserve the spaces  ',displayName:'First owner'};
const identity={identityId:'new-owner',securityVersion:1,status:'active'};
const membership={identityId:identity.identityId,tenantId:'first-tenant',role:'owner',version:1,status:'active'};

async function fixture(t){
 const f={received:[],sessions:[],logs:[],result:{identity,membership}};
 const repository={
  createSession:async session=>{f.sessions.push(session);return session;},
  getSession:async token=>f.sessions.find(session=>session.token===token),
  getIdentity:async()=>identity,listMemberships:async()=>[membership],getMembership:async()=>membership,
  getTenantState:async()=>({status:'active'}),revokeSessions:async()=>assert.fail('unexpected revocation')
 };
 const services={
  sessionService:createSessionService({repository,cookieName:'owner_test'}),
  identityService:{
   acceptFirstOwner:async input=>{
    f.received.push(input);
    if(f.block)persistenceFail(f.block,JSON.stringify(input),input);
    return f.result;
   },
   acceptManagedInvitation:async()=>assert.fail('unexpected managed invitation'),
   acceptInvitation:async()=>assert.fail('unexpected legacy invitation')
  },
  mfaService:{beginEnrollment:async identityId=>({enrolling:identityId})},
  moduleService:{authorize:async()=>({allowed:true})}
 };
 const pool={healthy:async()=>true};
 const app=createProductionApp({services,controlPool:pool,tenantPool:pool,log:event=>f.logs.push(event),
  config:{processRole:'web',appOrigin:origin,network:{trustedProxyCidrs:['127.0.0.1/32']}}});
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());
 f.send=({path=endpoint,method='POST',headers={},body=form}={})=>fetch('http://127.0.0.1:'+server.address().port+path,{
  method,headers:{Origin:origin,'Content-Type':'application/json','X-Forwarded-Proto':'https',...headers},
  body:method==='GET'?undefined:JSON.stringify(body)
 });
 return f;
}

test('first owner receives a signed-out enrollment session with CSRF and no workspace access',async t=>{
 const f=await fixture(t);
 const response=await f.send({headers:{Cookie:'theme=dark'}});
 assert.equal(response.status,200);
 assert.deepEqual(f.received,[{body:form}]);
 assert.equal(f.sessions.length,1);
 const [session]=f.sessions;
 assert.equal(session.mfaVerifiedAt,null);
 assert.equal(session.identityId,identity.identityId);
 assert.equal(session.tenantId,membership.tenantId);
 const cookie=response.headers.get('set-cookie');
 assert.match(cookie,/^owner_test=.*; Secure; HttpOnly; SameSite=Lax$/);
 assert.equal(response.headers.get('cache-control'),'no-store');
 const result=await response.json();
 assert.ok(result.csrfToken);
 assert.deepEqual(result,{accepted:true,mfaEnrollmentRequired:true,csrfToken:result.csrfToken});
 const headers={Cookie:cookie.split(';')[0]};
 assert.equal((await f.send({path:'/api/auth/me',method:'GET',headers})).status,401);
 assert.equal((await f.send({path:'/api/auth/mfa/enroll',headers,body:{}})).status,403);
 headers['X-CSRF-Token']=result.csrfToken;
 const enroll=await f.send({path:'/api/auth/mfa/enroll',headers,body:{}});
 assert.equal(enroll.status,200);
 assert.deepEqual(await enroll.json(),{enrolling:identity.identityId});
 assert.equal((await f.send({headers})).status,403);
 assert.equal(f.received.length,1);
});

test('first-owner acceptance refuses missing or foreign origin, session cookies, query fields and non-JSON before consumption',async t=>{
 const f=await fixture(t);
 for(const [headers,status] of [
  [{Origin:''},403],[{Origin:'https://another.example.test'},403],
  [{Cookie:'owner_test=existing','X-CSRF-Token':'present'},403],
  [{Cookie:'owner_test=; owner_test=existing'},403],[{'Content-Type':'text/plain'},400]
 ])assert.equal((await f.send({headers})).status,status);
 assert.equal((await f.send({path:endpoint+'?token='+form.token})).status,400);
 assert.equal((await f.send({method:'GET'})).status,404);
 assert.equal(f.received.length,0);
 assert.equal(f.sessions.length,0);
});

test('first-owner refusals disclose no submitted values and a non-owner result cannot issue a session',async t=>{
 const f=await fixture(t);
 for(const [block,status] of [[C.CONFLICT,409],[C.INVALID,400],[C.UNAVAILABLE,503],[null,403]]){
  f.block=block;
  f.result={identity,membership:{...membership,role:'admin'}};
  const response=await f.send();
  assert.equal(response.status,status);
  assert.equal(response.headers.get('set-cookie'),null);
  const data=await response.json();
  assert.equal(data.code,status===503?'INTERNAL_ERROR':'REQUEST_REFUSED');
  for(const value of Object.values(form))assert.ok(!JSON.stringify([data,f.logs]).includes(value));
 }
 assert.ok(f.logs.some(event=>event.status===503));
 assert.equal(f.sessions.length,0);
});

test('first-owner acceptance limits normalized accounts and IPs before repeated consumption attempts',async t=>{
 const f=await fixture(t);
 f.block=C.CONFLICT;
 for(let i=0;i<10;i++)assert.equal((await f.send()).status,409);
 const blocked=await f.send({body:{...form,email:form.email.toLowerCase()}});
 assert.equal(blocked.status,429);
 assert.ok(blocked.headers.get('retry-after'));
 for(let i=11;i<30;i++)assert.equal((await f.send({body:{...form,email:'owner'+i+'@example.test'}})).status,409);
 assert.equal((await f.send({body:{...form,email:'other@example.test'}})).status,429);
 assert.equal(f.received.length,29);
 assert.equal(f.sessions.length,0);
});
