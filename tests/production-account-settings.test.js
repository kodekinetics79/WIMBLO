import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {once} from 'node:events';
import {createHash,randomUUID} from 'node:crypto';
import {installProductionAuthRoutes} from '../server/production/authRoutes.js';
import {createSessionService} from '../server/production/sessionService.js';
import {createIdentityService} from '../server/production/identityService.js';
import {createControlRepository} from '../server/production/controlRepository.js';
import {PERSISTENCE_CODES} from '../server/persistence/index.js';

const origin='https://app.wimblo.example';
const start=Date.parse('2026-11-11T15:00:00.000Z');

// Real identity and session services over an in-memory repository.
async function app(t,{role='viewer'}={}){
 let time=start;
 const identityId=randomUUID(),tenantId=randomUUID();
 const identity={identityId,normalizedEmail:'person@example.com',displayName:'Person',passwordHash:'never-serialize-me',status:'active',securityVersion:1};
 const membership={membershipId:randomUUID(),identityId,tenantId,role,status:'active',version:1};
 const sessions=new Map(),renames=[];
 const nothing=async()=>{};
 const repository={
  getIdentity:async()=>({...identity}),findIdentityByEmail:async()=>({...identity}),
  getMembership:async()=>({...membership}),listMemberships:async()=>[{...membership}],listTenantMemberships:async()=>[{...membership}],
  changeMembership:nothing,createInvitation:nothing,getInvitation:nothing,acceptInvitationMembership:nothing,revokeInvitation:nothing,changeIdentity:nothing,
  getTenantState:async()=>({tenantId,status:'active'}),
  async renameIdentity(input){renames.push(input);identity.displayName=input.displayName;return {...identity};},
  async createSession(input){sessions.set(input.token,{...input,createdAt:new Date(time).toISOString(),expiresAt:new Date(input.expiresAt).toISOString(),revokedAt:null});},
  getSession:async token=>sessions.has(token)?{...sessions.get(token)}:null,
  revokeSessions:nothing,
  async listSessions({identityId:asked,currentToken}){assert.equal(asked,identityId);return [...sessions].map(([token,row])=>({signedInAt:row.createdAt,expiresAt:row.expiresAt,current:token===currentToken}));}
 };
 const clock=()=>time;
 const identityService=createIdentityService({repository,passwordHash:async value=>value,verifyPassword:async()=>false,invitationSecret:'synthetic-invitation-secret-for-tests-only',clock:()=>new Date(time)});
 const sessionService=createSessionService({repository,clock});
 const service=express();service.use(express.json());
 installProductionAuthRoutes(service,{identityService,mfaService:{},sessionService,appOrigin:origin});
 service.use((error,req,res,next)=>res.status(error.status||(error.code===PERSISTENCE_CODES.ISOLATION?403:400)).json({error:error.message}));
 const server=service.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
 const signIn=async(mfaVerifiedAt=new Date(time))=>{const issued=await sessionService.issue({identity,membership,mfaVerifiedAt});return {cookie:issued.cookie.split(';')[0],csrf:issued.csrfToken};};
 const call=async(method,path,session,body,headers={})=>{
  const response=await fetch(`http://127.0.0.1:${server.address().port}${path}`,{method,headers:{'Content-Type':'application/json',Origin:origin,...(session&&{Cookie:session.cookie,'X-CSRF-Token':session.csrf}),...headers},body:body&&JSON.stringify(body)});
  return {status:response.status,data:await response.json()};
 };
 return {call,signIn,identity,renames,advance:ms=>{time+=ms;}};
}

test('the account summary is the signed-in person with their own sessions and no secrets',async t=>{
 const f=await app(t,{role:'staff'}),first=await f.signIn();
 await f.signIn();
 const result=await f.call('GET','/api/auth/account?identityId='+randomUUID(),first);
 assert.equal(result.status,200);
 const {sessions,...summary}=result.data;
 assert.deepEqual(summary,{email:'person@example.com',displayName:'Person',role:'staff'});
 assert.equal(sessions.length,2);
 assert.equal(sessions.filter(item=>item.current).length,1);
 assert.equal(JSON.stringify(result.data).includes('never-serialize-me'),false);
 assert.equal((await f.call('GET','/api/auth/account',null)).status,401);
 assert.equal((await f.call('GET','/api/auth/account',await f.signIn(null))).status,401,'an unverified session is refused');
});

test('a person renames only themselves; the name is trimmed and checked, and the session stays signed in',async t=>{
 const f=await app(t),session=await f.signIn();
 const rename=(body,headers)=>f.call('POST','/api/auth/account/profile',session,body,headers);
 for(const body of [{displayName:'   '},{displayName:'a'.repeat(201)},{displayName:'Bad\u0007name'},{displayName:'Two\nlines'},{displayName:'\ud800'},{},{displayName:'Ok',email:'other@example.com'},{displayName:'Ok',identityId:randomUUID()}])
  assert.equal((await rename(body)).status,400,JSON.stringify(body));
 assert.equal((await rename({displayName:'Ok'},{Origin:'https://evil.example'})).status,403);
 assert.equal((await rename({displayName:'Ok'},{'X-CSRF-Token':'wrong'})).status,403);
 assert.deepEqual(f.renames,[]);
 const done=await rename({displayName:'  Ada Lovelace  '});
 assert.deepEqual(done.data,{displayName:'Ada Lovelace'});
 assert.deepEqual(f.renames,[{identityId:f.identity.identityId,displayName:'Ada Lovelace',actorIdentityId:f.identity.identityId}]);
 assert.equal((await f.call('GET','/api/auth/me',session)).data.identity.displayName,'Ada Lovelace');
 assert.equal((await rename({displayName:'b'.repeat(200)})).status,200);
 f.advance(16*60*1000);
 assert.equal((await rename({displayName:'Later'})).status,403,'a recent sign-in is required');
});

function scriptedRepository(responder){
 const calls=[];
 const session={async query(text,values=[]){const sql=String(text).trim();calls.push({sql,values});if(['BEGIN','COMMIT','ROLLBACK'].includes(sql))return {rows:[],rowCount:0};return responder(sql,values);}};
 return {calls,repository:createControlRepository({pool:{withAdminSession:async fn=>fn(session)},clock:()=>new Date(start)})};
}

test('the rename is stored without touching sessions or the security version, and is audited without the name',async()=>{
 const identityId=randomUUID(),at=new Date(start).toISOString();
 const {calls,repository}=scriptedRepository((sql,values)=>sql.startsWith('UPDATE wimblo_platform.global_identities')
  ?{rows:[{identity_id:identityId,normalized_email:'person@example.com',display_name:values[1],password_hash:'hash',status:'active',security_version:1,created_at:at,updated_at:at}]}
  :{rows:[{audit_id:'1',action:'identity.profile.changed',target_type:'identity',target_id:identityId,details:{},at}]});
 assert.equal((await repository.renameIdentity({identityId,displayName:'Ada',actorIdentityId:identityId})).displayName,'Ada');
 assert.equal(calls.some(call=>/opaque_sessions|security_version=/.test(call.sql)),false);
 const audit=calls.find(call=>call.sql.includes('INSERT INTO wimblo_platform.control_audit'));
 assert.equal(audit.values[3],'identity.profile.changed');
 assert.equal(audit.values[2],identityId);
 assert.equal(JSON.stringify(audit.values).includes('Ada'),false);
});

test('listing sessions is scoped to one identity and returns no token or token hash',async()=>{
 const identityId=randomUUID(),at=new Date(start).toISOString();
 const {calls,repository}=scriptedRepository(()=>({rows:[{created_at:at,expires_at:at,current:true,token_hash:'x'.repeat(64)}]}));
 assert.deepEqual(await repository.listSessions({identityId,currentToken:'raw-token'}),[{signedInAt:at,expiresAt:at,current:true}]);
 const [query]=calls;
 assert.deepEqual(query.values,[identityId,createHash('sha256').update('raw-token').digest('hex'),at]);
 assert.match(query.sql,/WHERE s\.identity_id=\$1 AND s\.revoked_at IS NULL/);
});

test('a name cannot hide or reorder text, and listed sessions belong to active workspaces only',async()=>{
 const {profileName}=await import('../server/production/identityService.js');
 for(const bad of ['\u202eEvil','A\u200bB','\u2066x','\ufeff'])assert.equal(profileName.safeParse(bad).success,false,JSON.stringify(bad));
 for(const good of ['Sam Lee','Zo\u00eb \u674e'])assert.equal(profileName.safeParse(good).success,true,good);
 let sql='';
 const repository=createControlRepository({pool:{withAdminSession:async run=>run({query:async text=>{sql+=text;return {rows:[]};}})}});
 await repository.listSessions({identityId:randomUUID(),currentToken:'token'});
 assert.match(sql,/tenant_state\(s\.tenant_id\) WHERE status='active'/);
});
