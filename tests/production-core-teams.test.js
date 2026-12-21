import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import express from 'express';
import {createControlRepository} from '../server/production/controlRepository.js';
import {createIdentityService} from '../server/production/identityService.js';
import {installProductionAuthRoutes} from '../server/production/authRoutes.js';

const origin='https://workspace.example',instant='2027-01-01T10:00:00.000Z',clock=()=>new Date(instant);
const manager={expectedVersion:3,coreProfile:'manager',coreExport:true,coreBulk:false,coreTitle:'Coordinator'};
const staff={coreProfile:'member',coreExport:false,coreBulk:false,coreTitle:null};

async function fixture(t){
 const tenantId=randomUUID(),identityId=randomUUID(),target=randomUUID(),teamId=randomUUID();
 const owner={identityId,tenantId,token:'session',membershipVersion:2,mfaVerifiedAt:instant,recentAuthenticatedAt:instant,
  tenant:{tenantId,status:'active'},identity:{identityId,status:'active'},membership:{tenantId,identityId,status:'active',version:2,role:'owner'}};
 const member={identityId:target,displayName:'Avery',role:'staff',status:'active',version:3,...staff};
 const row={membership_id:randomUUID(),identity_id:target,display_name:'Avery',role:'staff',status:'active',version:3,
  core_profile:'member',core_export:false,core_bulk:false,core_title:null,normalized_email:'private'};
 const f={tenantId,owner,member,target,teamId,enabled:true,calls:[],audit:[],memberCount:1,teamCount:1,row,
  roleCount:0,revocations:0,role:{role_id:randomUUID(),name:'Reporting lead',core_export:false,core_bulk:true,
   version:1,archived:false,assigned_count:0,private_note:'omit'},
  verified:{mfa_verified_at:instant,recent_authenticated_at:instant,expires_at:'2027-01-01T12:00:00Z'}};
 const db={query:async(sql,args=[])=>{
  f.calls.push(sql);
  if(['BEGIN','COMMIT','ROLLBACK'].includes(sql)||sql.includes('membership:lock'))return {rows:[]};
  if(sql.includes('membership:verify-owner')){
   assert.deepEqual(args.slice(0,3),[tenantId,identityId,2]);
   return {rows:[f.verified]};
  }
  if(sql.includes('FROM wimblo_platform.memberships WHERE identity_id=')){
   assert.match(sql,/core_profile/);
   return {rows:[{...row,tenant_id:tenantId}]};
  }
  assert.equal(args[0],tenantId);
  if(sql.includes('/*teams:members*/'))return {rows:Array(f.memberCount).fill(row)};
  if(sql.includes('/*teams:list*/'))return {rows:Array(f.teamCount).fill({team_id:teamId,name:'Office',version:1,archived:false,identity_ids:[target]})};
  if(sql.includes('/*teams:limits*/'))return {rows:[{members:f.memberCount,teams:f.teamCount,roles:f.roleCount}]};
  if(sql.includes('/*roles:list*/'))return {rows:Array(f.roleCount).fill(f.role)};
  if(sql.includes('/*roles:create*/')){
   assert.match(sql,/tenant_state/);
   return {rows:[{role_id:args[1],name:args[2],core_export:args[3],core_bulk:args[4],version:1,archived:false}]};
  }
  if(sql.includes('/*roles:update*/')){
   assert.match(sql,/NOT EXISTS[\s\S]+core_role_id/);
   const [,id,name,core_export,core_bulk,archived,version]=args;
   return {rows:id===f.role.role_id&&version===f.role.version&&!f.role.assigned_count?
    [{role_id:id,name,core_export,core_bulk,archived,version:version+1}]:[]};
  }
  if(sql.includes('/*roles:assignment*/')){
   assert.match(sql,/FOR SHARE/);
   assert.match(sql,/tenant_id=\$1 AND role_id=\$2 AND version=\$3 AND NOT archived/);
   return {rows:args[1]===f.role.role_id&&args[2]===f.role.version&&!f.role.archived?[f.role]:[]};
  }
  if(sql.includes('/*teams:validate*/'))return {rows:args[1].includes(target)?[row]:[]};
  if(sql.includes('/*teams:create*/'))return {rows:[{team_id:args[1],name:args[2],version:1,archived:false}]};
  if(sql.includes('/*teams:update*/'))return {rows:args[1]===teamId&&args[4]===1?[{team_id:teamId,name:args[2],archived:args[3],version:2}]:[]};
  if(sql.includes('wimblo_platform.core_team_members'))return {rows:[]};
  if(sql.includes('/*teams:staff*/'))return {rows:args[1]===target&&row.role==='staff'?[{...row}]:[]};
  if(sql.includes('/*teams:access*/')){
   const [,id,version,core_profile,core_export,core_bulk,core_title,,core_role_id]=args;
   assert.equal(id,target);assert.equal(version,row.version);
   assert.match(sql,/core_role_id=\$9/);
   Object.assign(row,{core_profile,core_export,core_bulk,core_title,core_role_id,version:version+1});
   return {rows:[row]};
  }
  if(sql.includes('UPDATE wimblo_platform.opaque_sessions')){
   assert.equal(args[1],target);f.revocations++;return {rows:[]};
  }
  if(sql.includes('INSERT INTO wimblo_platform.control_audit')){
   f.audit.push(args);if(f.auditFails)throw Error('Audit unavailable');
   return {rows:[{audit_id:1}]};
  }
  throw Error('Unexpected query '+sql);
 }};
 const repository=createControlRepository({pool:{withAdminSession:fn=>fn(db)},clock});
 f.repository=repository;
 f.auth={tenantId,actorIdentityId:identityId,actorMembershipVersion:2,sessionToken:owner.token};
 const connection={query:async(sql,args)=>{assert.equal(args[0],tenantId);return {rows:[{state:f.enabled?'enabled':'suspended'}]};}};
 const tenantPool={withTransaction:async(id,fn)=>{assert.equal(id,tenantId);return fn(connection);}};
 const moduleService={authorize:async(input,txn)=>{assert.equal(connection,txn);assert.equal(input.action,'admin');return {allowed:f.enabled};}};
 const identityService=createIdentityService({repository,tenantPool,moduleService,clock,passwordHash:async()=>'',verifyPassword:async()=>false,invitationSecret:'x'.repeat(32)});
 const sessionService={cookieName:'session',authenticate:async(token,options)=>{
  if(token==='staff')return {...owner,membership:(await repository.listMemberships(target))[0]};
  return token==='session'&&!options.allowUnverifiedMfa?owner:null;
 },isRecent:()=>true,verifyCsrf:(_,value)=>value==='valid'};
 const app=express();app.use(express.json());
 installProductionAuthRoutes(app,{identityService,sessionService,appOrigin:origin});
 app.use((error,req,res,next)=>res.sendStatus(error.status||500));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());
 f.request=(path='/teams',body,headers={})=>fetch('http://127.0.0.1:'+server.address().port+'/api/auth'+path,{
  method:body?'POST':'GET',headers:{Origin:origin,Cookie:'session=session','Content-Type':'application/json','X-CSRF-Token':'valid',...headers},body:JSON.stringify(body)});
 f.access=(body=manager)=>f.request('/teams/access/'+target,body);
 return f;
}

test('teams require an active verified owner, recent MFA at both boundaries, Core and CSRF',async t=>{
 const f=await fixture(t),body={name:'Office',identityIds:[]};
 assert.equal((await f.request('/teams',body,{'X-CSRF-Token':'no'})).status,403);
 assert.equal((await f.request('/teams',undefined,{Cookie:''})).status,401);
 f.owner.membership.role='admin';assert.equal((await f.request()).status,403);f.owner.membership.role='owner';
 f.enabled=false;assert.equal((await f.request()).status,403);f.enabled=true;
 f.owner.mfaVerifiedAt='2027-01-01T09:44:59Z';assert.equal((await f.request()).status,403);
 assert.equal(f.calls.length,0);
 f.owner.mfaVerifiedAt=instant;f.verified.mfa_verified_at='2027-01-01T09:44:59Z';
 assert.equal((await f.access()).status,403);
 assert.equal(f.calls.at(-1),'ROLLBACK');assert.equal(f.audit.length,0);
});

test('bounded active rosters expose only public fields and fail visibly on excess',async t=>{
 const f=await fixture(t),response=await f.request();
 assert.equal(response.status,200);
 assert.ok(f.calls.some(sql=>sql.includes('membership:lock')),'roster and role counts cannot straddle an assignment');
 assert.deepEqual(await response.json(),{teams:[{teamId:f.teamId,name:'Office',archived:false,version:1,identityIds:[f.target]}],members:[f.member],roles:[]});
 f.memberCount=501;
 const full=await f.request();assert.equal(full.status,409);assert.equal((await full.json()).code,'CORE_MEMBER_LIMIT');
 f.memberCount=1;f.teamCount=100;
 const cap=await f.request('/teams',{name:'Extra',identityIds:[]});assert.equal(cap.status,409);assert.equal((await cap.json()).code,'CORE_TEAM_LIMIT');
 f.teamCount=101;assert.equal((await f.request()).status,409);
 f.teamCount=1;f.roleCount=101;
 const excessive=await f.request();
 assert.equal(excessive.status,409);
 assert.equal((await excessive.json()).code,'CORE_ROLE_LIMIT');
 assert.equal(f.audit.length,0);
});

test('whole-roster edits require unique active tenant IDs, exact versions and an atomic audit',async t=>{
 const f=await fixture(t),body={name:'  Office  ',identityIds:[f.target]};
 for(const patch of [{tenantId:randomUUID()},{name:' '},{name:'A'.repeat(81)},{identityIds:[f.target,f.target.toUpperCase()]},{identityIds:Array.from({length:501},()=>randomUUID())}]){
  assert.equal((await f.request('/teams',{...body,...patch})).status,400);
 }
 assert.equal((await f.request('/teams',{...body,identityIds:[f.target,randomUUID()]})).status,409);
 const added=await f.request('/teams',body);assert.equal(added.status,201);
 const {team}=await added.json();assert.ok(team.teamId);
 assert.deepEqual(team,{...body,name:'Office',teamId:team.teamId,archived:false,version:1});
 const path='/teams/'+f.teamId;
 assert.equal((await f.request(path,{...body,expectedVersion:2,archived:true})).status,409);
 const changed=await f.request(path,{...body,expectedVersion:1,archived:true});
 assert.equal(changed.status,200);
 assert.deepEqual(await changed.json(),{team:{...team,teamId:f.teamId,version:2,archived:true}});
 assert.deepEqual(f.audit.map(args=>args[3]),['core.team.created','core.team.updated']);
 assert.equal(JSON.stringify(f.audit).includes('Office'),false);
 f.auditFails=true;assert.equal((await f.request(path,{...body,expectedVersion:1,archived:false})).status,500);
 assert.equal(f.calls.at(-1),'ROLLBACK');
});

test('only active staff may hold Manager permissions, with independent flags and session invalidation',async t=>{
 const f=await fixture(t);
 for(const patch of [{coreProfile:'owner'},{coreProfile:'member'},{coreTitle:'a'.repeat(61)},{role:'admin'},{coreBulk:'true'},{coreProfile:'member',coreExport:false,coreTitle:'Label'}]){
  assert.equal((await f.access({...manager,...patch})).status,400);
 }
 assert.equal((await f.access({...staff,expectedVersion:3})).status,400);
 assert.equal((await f.access({...manager,expectedVersion:1})).status,409);
 f.row.role='admin';assert.equal((await f.access()).status,409);f.row.role='staff';
 const changed=await f.access();assert.equal(changed.status,200);
 const {expectedVersion,...grants}=manager;
 assert.deepEqual(await changed.json(),{member:{...f.member,...grants,version:4}});
 assert.ok(f.calls.some(sql=>sql.includes('UPDATE wimblo_platform.opaque_sessions')));
 assert.equal(f.audit[0][3],'core.access.changed');assert.equal(f.audit[0][1],f.target);
 assert.equal(f.calls.at(-1),'COMMIT');
});

test('session membership projects Core access for active staff only, preserving the underlying role',async t=>{
 const f=await fixture(t);
 Object.assign(f.row,{core_profile:'manager',core_export:true,core_bulk:false,core_title:'Coordinator'});
 const me=async()=> (await (await f.request('/me',undefined,{Cookie:'session=staff'})).json()).membership;
 const membership=await me();assert.equal(membership.role,'staff');assert.equal(membership.coreProfile,'manager');
 assert.equal(membership.coreExport,true);assert.equal(membership.coreBulk,false);assert.equal(membership.coreTitle,'Coordinator');
 f.row.role='viewer';const viewer=await me();assert.equal(viewer.coreProfile,'member');assert.equal(viewer.coreExport,false);
});

const roleInput={name:'Coordinator',coreExport:true,coreBulk:false};
const roleEdit={...roleInput,archived:false,expectedVersion:1};

test('owner role definitions require exact, normalized grants and an unused versioned role',async t=>{
 const f=await fixture(t),{repository,auth,role}=f;
 const create=body=>repository.createCoreRole({...auth,body});
 const update=body=>repository.updateCoreRole({...auth,roleId:role.role_id,body});
 for(const patch of [{name:' '},{name:'x'.repeat(61)},{name:'part\u0000time'},{coreBulk:1},
  {coreProfile:'admin'},{owner:true},{archived:true},{coreExport:undefined},{tenantId:f.tenantId}]){
  await assert.rejects(()=>create({...roleInput,...patch}),{status:400});
 }
 const created=await create({...roleInput,name:'  E\u0301quipe  '});
 assert.deepEqual(created.role,{...roleInput,name:'Équipe',roleId:created.role.roleId,version:1,archived:false,assignedCount:0});
 assert.match(created.role.roleId,/^[0-9a-f-]{36}$/);
 await assert.rejects(()=>update({...roleEdit,expectedVersion:2}),{status:409});
 role.assigned_count=1;
 await assert.rejects(()=>update({...roleEdit,coreBulk:true}),{status:409});
 await assert.rejects(()=>update({...roleEdit,archived:true}),{status:409});
 role.assigned_count=0;
 const edited=await update({...roleEdit,coreBulk:true,archived:true});
 assert.deepEqual(edited.role,{...roleInput,roleId:role.role_id,coreBulk:true,archived:true,version:2,assignedCount:0});
 assert.deepEqual(f.audit.map(args=>args[3]),['core.role.created','core.role.updated']);
 assert.ok(f.audit.every(args=>args[4]==='core_role'&&args[2]===f.owner.identityId));
 assert.doesNotMatch(JSON.stringify(f.audit),/Équipe|Coordinator/);
 f.roleCount=100;
 await assert.rejects(()=>create(roleInput),error=>error.status===409&&error.detail.limit==='CORE_ROLE_LIMIT');
 assert.equal(f.calls.at(-1),'ROLLBACK');
 f.roleCount=1;
 f.auditFails=true;
 await assert.rejects(()=>create(roleInput),/Audit unavailable/);
 assert.equal(f.calls.at(-1),'ROLLBACK');
});

test('assignment locks a live versioned role and materializes only its approved Manager grants',async t=>{
 const f=await fixture(t),{role,row,auth,repository}=f;
 const body={expectedVersion:3,roleId:role.role_id,roleVersion:1};
 const assign=patch=>repository.changeCoreAccess({...auth,identityId:f.target,body:{...body,...patch}});
 for(const patch of [{roleId:'bad'},{roleVersion:0},{roleVersion:undefined},{roleVersion:2**31},
  {coreBulk:true},{coreExport:true},{coreProfile:'manager'},{coreTitle:role.name},{tenantId:f.tenantId}]){
  await assert.rejects(()=>assign(patch),{status:400});
 }
 for(const patch of [{roleId:randomUUID()},{roleVersion:2},{expectedVersion:1}]){
  await assert.rejects(()=>assign(patch),{status:409});
 }
 role.archived=true;
 await assert.rejects(()=>assign(),{status:409});
 role.archived=false;
 row.role='admin';
 await assert.rejects(()=>assign(),{status:409});
 row.role='staff';
 assert.equal(f.audit.length,0);
 const changed=await assign({roleId:role.role_id.toUpperCase()});
 const expected={...f.member,version:4,coreRoleId:role.role_id,coreProfile:'manager',coreExport:false,coreBulk:true,coreTitle:role.name};
 assert.deepEqual(changed.member,expected);
 assert.ok(f.calls.some(sql=>sql.includes('membership:lock')));
 assert.equal(f.revocations,1);
 assert.equal(f.audit[0][3],'core.access.changed');
 const details=JSON.parse(f.audit[0][6]);
 assert.equal(details.roleId,role.role_id);
 assert.equal(details.roleVersion,1);
 assert.equal(details.coreBulk,true);
 assert.equal(details.coreExport,false);
 assert.equal(f.audit[0][6].includes(role.name),false);
 role.assigned_count=1;f.roleCount=1;
 const view=await repository.listCoreTeams(auth);
 assert.deepEqual(view.members,[expected]);
 assert.deepEqual(view.roles,[{roleId:role.role_id,name:role.name,coreExport:false,coreBulk:true,archived:false,assignedCount:1,version:1}]);
 await assert.rejects(()=>assign({expectedVersion:4}),{status:400});
 assert.equal(f.revocations,1);
});

test('personal grants detach a role even when identical, and failure to audit rolls back revocation',async t=>{
 const f=await fixture(t),{role,row,auth,repository}=f;
 Object.assign(role,{name:manager.coreTitle,core_export:manager.coreExport,core_bulk:manager.coreBulk});
 Object.assign(row,{core_role_id:role.role_id,core_profile:'manager',core_export:true,core_bulk:false,core_title:manager.coreTitle});
 const change=body=>repository.changeCoreAccess({...auth,identityId:f.target,body});
 const {member}=await change(manager);
 assert.equal(Object.hasOwn(member,'coreRoleId'),false);
 assert.equal(member.coreTitle,manager.coreTitle);
 assert.equal(f.revocations,1);
 assert.equal(JSON.parse(f.audit[0][6]).previousRoleId,role.role_id);
 row.core_role_id=role.role_id;
 const reset=await change({...staff,expectedVersion:4});
 assert.deepEqual(reset.member,{...f.member,version:5});
 assert.equal(f.revocations,2);
 f.auditFails=true;
 await assert.rejects(()=>change({roleId:role.role_id,roleVersion:1,expectedVersion:5}),/Audit unavailable/);
 assert.equal(f.calls.at(-1),'ROLLBACK');
});
