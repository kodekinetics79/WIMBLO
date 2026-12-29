import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {createProductionApp} from '../server/production/app.js';
import {currentAuditSession} from '../server/production/auditContext.js';
import {PERSISTENCE_CODES as C,persistenceFail} from '../server/persistence/contract.js';

const origin='https://workspace.example.test';
const roleId=randomUUID();
const create={name:'Outreach',coreExport:false,coreBulk:true};
const update={...create,coreExport:true,coreBulk:false,archived:false,expectedVersion:1};
const role={...create,roleId,version:1,archived:false,assignedCount:0};
const changes=[['/roles',create],['/roles/'+roleId,update]];

async function fixture(t){
 const owner={membership:{role:'owner'},identityId:randomUUID(),tenantId:randomUUID()};
 const f={owner,calls:[]};
 const record=(method,result)=>async input=>{
  f.calls.push({method,input,actor:currentAuditSession()});
  if(f.conflict)persistenceFail(C.CONFLICT,'Sensitive assignment detail',{limit:f.conflict});
  return result;
 };
 const identityService={
  createCoreRole:record('createCoreRole',{role}),
  updateCoreRole:record('updateCoreRole',{role:{...role,version:2,coreExport:true,coreBulk:false}}),
  updateCoreTeam:record('updateCoreTeam',{team:{version:2}}),
  changeCoreAccess:record('changeCoreAccess',{member:{version:4}})
 };
 const sessionService={
  cookieName:'session',
  authenticate:async(token,{allowUnverifiedMfa})=>{
   if(!token||token==='pending'&&!allowUnverifiedMfa)return null;
   if(token==='old')return {...owner,stale:true};
   return token==='owner'?owner:{...owner,membership:{role:token}};
  },
  isRecent:session=>!session.stale,verifyCsrf:(_,value)=>value==='csrf'
 };
 const pool={healthy:async()=>true};
 const app=createProductionApp({services:{identityService,sessionService,moduleService:{authorize:async()=>({allowed:true})}},
  controlPool:pool,tenantPool:pool,log:()=>{},config:{processRole:'web',appOrigin:origin,network:{trustedProxyCidrs:['127.0.0.1/32']}}});
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());
 f.post=(path,body,headers={})=>fetch('http://127.0.0.1:'+server.address().port+'/api/auth/teams'+path,{
  method:'POST',headers:{Origin:origin,'X-Forwarded-Proto':'https','Content-Type':'application/json',Cookie:'session=owner','X-CSRF-Token':'csrf',...headers},
  body:JSON.stringify(body)
 });
 return f;
}

test('owner role writes use role handlers, route IDs, original audit session and independent export and bulk grants',async t=>{
 const f=await fixture(t);
 const created=await f.post(...changes[0]);
 assert.equal(created.status,201);
 assert.deepEqual(await created.json(),{role});
 const edited=await f.post(...changes[1]);
 assert.equal(edited.status,200);
 assert.deepEqual(await edited.json(),{role:{...role,version:2,coreExport:true,coreBulk:false}});
 const context={session:f.owner,sessionToken:'owner'};
 assert.deepEqual(f.calls,[
  {method:'createCoreRole',input:{...context,body:create},actor:f.owner},
  {method:'updateCoreRole',input:{...context,body:update,roleId},actor:f.owner}
 ]);
});

test('role creation and edits require a current verified owner, origin, CSRF and JSON without query fields',async t=>{
 const f=await fixture(t);
 for(const [path,body] of changes){
  for(const [headers,status] of [
   [{Cookie:''},401],[{Cookie:'session=pending'},401],[{Cookie:'session=admin'},403],[{Cookie:'session=staff'},403],
   [{Cookie:'session=old'},403],[{Origin:''},403],[{Origin:'https://unrelated.example.test'},403],
   [{'X-CSRF-Token':'bad'},403],[{'Content-Type':'text/plain'},400]
  ])assert.equal((await f.post(path,body,headers)).status,status);
  assert.equal((await f.post(path+'?tenantId=another',body)).status,400);
 }
 assert.equal(f.calls.length,0);
});

test('the role limit has a fixed public code and assignment conflicts stay generic',async t=>{
 const f=await fixture(t);
 f.conflict='CORE_ROLE_LIMIT';
 const limited=await f.post(...changes[0]);
 assert.equal(limited.status,409);
 assert.equal((await limited.json()).code,'CORE_ROLE_LIMIT');
 f.conflict='assigned';
 const refused=await f.post(...changes[1]);
 assert.equal(refused.status,409);
 assert.deepEqual(await refused.json(),{code:'REQUEST_REFUSED',error:'This could not be done. Refresh the page, check what you entered and try again. If it still fails, ask your workspace owner.'});
});

test('team edits and role assignment still target the existing team and access handlers',async t=>{
 const f=await fixture(t),teamId=randomUUID(),identityId=randomUUID();
 const body={roleId,expectedVersion:3,roleVersion:1};
 assert.equal((await f.post('/'+teamId,{name:'Development',identityIds:[],expectedVersion:1,archived:false})).status,200);
 assert.equal((await f.post('/access/'+identityId,body)).status,200);
 assert.deepEqual(f.calls.map(call=>call.method),['updateCoreTeam','changeCoreAccess']);
 assert.equal(f.calls[0].input.teamId,teamId);
 assert.equal(f.calls[1].input.identityId,identityId);
 assert.deepEqual(f.calls[1].input.body,body);
});
