import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import express from 'express';
import {createIdentityService} from '../server/production/identityService.js';
import {installProductionAuthRoutes} from '../server/production/authRoutes.js';

function fixture(){
 const tenantId=randomUUID(),identityId=randomUUID(),now='2027-01-01T10:00:00Z';
 const member={identityId:randomUUID(),displayName:'Avery',status:'active',role:'staff',version:3};
 const session={tenantId,identityId,token:'owner-token',membershipVersion:2,mfaVerifiedAt:now,recentAuthenticatedAt:now,
  tenant:{tenantId,status:'active'},identity:{identityId,status:'active'},membership:{tenantId,identityId,status:'active',version:2,role:'owner'}};
 const f={member,session,sessionToken:session.token,calls:[],enabled:true,recent:true};
 const repository={
  async listManageableMembers(input){f.calls.push(input);return {members:[{...member,normalizedEmail:'private'}],nextCursor:null};},
  async changeManagedMember(input){f.calls.push(input);return {...member,...input,version:4};}
 };
 for(const name of ['findIdentityByEmail','getIdentity','getMembership','listMemberships','listTenantMemberships','changeMembership','createInvitation','getInvitation','acceptInvitationMembership','revokeInvitation','changeIdentity']){
  repository[name]=async()=>assert.fail('Unexpected legacy operation '+name);
 }
 const connection={query:async(sql,args)=>{assert.equal(args[0],tenantId);return {rows:[{state:f.enabled?'enabled':'suspended'}]};}};
 const tenantPool={withTransaction:async(id,fn)=>{assert.equal(id,tenantId);return fn(connection);}};
 const moduleService={authorize:async(input,active)=>{assert.equal(active,connection);assert.equal(input.code,'core');return {allowed:f.enabled};}};
 f.service=createIdentityService({repository,tenantPool,moduleService,clock:()=>new Date(now),passwordHash:async()=>'',verifyPassword:async()=>false,invitationSecret:'x'.repeat(32)});
 return f;
}

test('membership administration binds the verified owner and changes only one versioned membership field',async()=>{
 const f=fixture(),{service,member,session,sessionToken}=f;
 const input={session,sessionToken,identityId:member.identityId,expectedVersion:3};
 const change=await service.changeManagedMember({...input,status:'suspended'});
 assert.deepEqual(change,{...member,status:'suspended',version:4});
 assert.deepEqual(f.calls[0],{tenantId:session.tenantId,actorIdentityId:session.identityId,actorMembershipVersion:2,sessionToken,
  identityId:member.identityId,expectedVersion:3,status:'suspended'});
 for(const patch of [{role:'owner'},{role:'helper'},{role:'admin',status:'active'},{status:'revoked'},{role:'admin',expectedVersion:0},{role:'staff',tenantId:randomUUID()},{}]){
  await assert.rejects(()=>service.changeManagedMember({...input,...patch}),{status:400});
 }
 await assert.rejects(()=>service.changeManagedMember({...input,identityId:session.identityId,role:'staff'}),{status:403});
 assert.equal(f.calls.length,1);
});

test('membership service refuses stale, mismatched, suspended and unverified owner context before the control write',async()=>{
 const f=fixture(),{service,session,sessionToken}=f;
 for(const patch of [{membershipVersion:1},{identityId:randomUUID()},{tenantId:randomUUID()},{tenant:{...session.tenant,status:'suspended'}},
  {membership:{...session.membership,role:'admin'}},{membership:{...session.membership,status:'suspended'}},{mfaVerifiedAt:null},{recentAuthenticatedAt:'2027-01-01T09:40:00Z'}]){
  await assert.rejects(()=>service.listManageableMembers({session:{...session,...patch},sessionToken}),{status:403});
 }
 f.enabled=false;
 await assert.rejects(()=>service.changeManagedMember({session,sessionToken,identityId:f.member.identityId,expectedVersion:3,role:'viewer'}),{status:403});
 assert.equal(f.calls.length,0);
});

test('member routes require current owner, recent authentication and CSRF, and expose only tenant member fields',async t=>{
 const f=fixture(),app=express(),origin='https://workspace.example';
 const sessionService={cookieName:'session',authenticate:async(token,options)=>token===f.sessionToken&&!options.allowUnverifiedMfa?f.session:null,
  isRecent:()=>f.recent,verifyCsrf:(_,value)=>value==='valid'};
 app.use(express.json());
 installProductionAuthRoutes(app,{identityService:f.service,sessionService,appOrigin:origin});
 app.use((error,req,res,next)=>res.sendStatus(error.status||500));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());
 const request=(path='',body,headers={})=>fetch('http://127.0.0.1:'+server.address().port+'/api/auth/members'+path,{
  method:body?'PATCH':'GET',headers:{Origin:origin,Cookie:'session='+f.sessionToken,'Content-Type':'application/json','X-CSRF-Token':'valid',...headers},body:JSON.stringify(body)});
 const cursor=randomUUID(),list=await request('?limit=25&cursor='+cursor);
 assert.equal(list.status,200);assert.deepEqual(await list.json(),{members:[f.member],nextCursor:null});assert.equal(f.calls[0].cursor,cursor);
 const path='/'+f.member.identityId,body={expectedVersion:3,role:'admin'};
 const saved=await request(path,body);assert.equal(saved.status,200);assert.deepEqual(await saved.json(),{member:{...f.member,role:'admin',version:4}});
 for(const query of ['?limit=101','?cursor=invalid','?tenantId='+randomUUID(),'?limit=1&limit=2'])assert.equal((await request(query)).status,400);
 for(const patch of [{identityId:randomUUID()},{tenantId:randomUUID()},{role:'owner'},{status:'active'},{expectedVersion:'3'}]){
  assert.equal((await request(path,{...body,...patch})).status,400);
 }
 assert.equal((await request(path,body,{'X-CSRF-Token':'bad'})).status,403);
 assert.equal((await request('',undefined,{Cookie:''})).status,401);
 f.recent=false;assert.equal((await request()).status,403);assert.equal((await request(path,body)).status,403);
 f.recent=true;
 for(const role of ['admin','staff','viewer']){
  f.session.membership.role=role;
  assert.equal((await request()).status,403);assert.equal((await request(path,body)).status,403);
 }
 assert.equal(f.calls.length,2);
});
