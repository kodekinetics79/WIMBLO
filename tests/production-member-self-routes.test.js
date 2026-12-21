import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import express from 'express';
import {installMemberSelfRoutes} from '../server/production/memberSelfRoutes.js';


const enrollmentId=randomUUID(),item='/api/membership/enrollments/'+enrollmentId,admin=item+'/access',inbox=item+'/renewal-request';
const list='/api/member-self/enrollments',ask=list+'/'+enrollmentId+'/renewal-request';
const grant={requestId:randomUUID(),expectedTermVersion:2,identityId:randomUUID(),assigned:true,expectedVersion:0,reason:'Reviewed active member'};
const renew={requestId:randomUUID(),expectedTermVersion:2,assignmentVersion:1,expectedRequestVersion:0,requested:true};

async function setup(t){
 const app=express(),auth={identityId:randomUUID(),tenantId:randomUUID(),membership:{role:'helper'}},calls=[];
 const service=Object.fromEntries(['helpers','assign','list','request','pending'].map(name=>[name,async input=>{calls.push({name,input});return {name};}]));
 const gate=name=>(req,res,next)=>{if(req.get('x-deny')===name)return res.sendStatus(403);req.productionSession=auth;next();};
 app.use(express.json());
 installMemberSelfRoutes(app,{service,requireTenantSession:gate('session'),requireCsrf:gate('csrf'),requireRecentAuthentication:gate('recent')});
 app.use((error,req,res,next)=>res.sendStatus(error.status||500));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 const request=async(path,body,deny='')=>{
  const response=await fetch('http://127.0.0.1:'+server.address().port+path,{method:body?'POST':'GET',
   body:JSON.stringify(body),headers:{'content-type':'application/json','x-deny':deny}});
  await response.text();return response.status;
 };
 return {auth,calls,request};
}

test('only assigned helpers request their own renewal, staff review and administrators control access',async t=>{
 const {auth,calls,request}=await setup(t);
 for(const role of ['owner','admin','staff','viewer','helper']){
  auth.membership.role=role;
  const manage=['owner','admin'].includes(role),personal=role==='helper';
  for(const [path,body,method,allowed] of [[admin,undefined,'helpers',manage],[admin,grant,'assign',manage],[inbox,undefined,'pending',manage||role==='staff'],
    [list,undefined,'list',personal],[ask,renew,'request',personal]]){
   const count=calls.length;
   for(const gate of ['session','recent',...(body?['csrf']:[])])assert.equal(await request(path,body,gate),403);
   assert.equal(calls.length,count);
   assert.equal(await request(path,body),allowed?200:403);
   if(!allowed){assert.equal(calls.length,count);continue;}
   const {name,input}=calls.at(-1);
   assert.equal(name,method);assert.equal(input.auth,auth);
   if(path!==list)assert.equal(input.enrollmentId,enrollmentId);
   if(body)assert.deepEqual(input.body,body);
  }
 }
});
test('member requests cannot change program dates, nominate another identity, control staff decisions or collect funds',async t=>{
 const {auth,calls,request}=await setup(t);
 for(const bad of [{identityId:randomUUID()},{partyId:randomUUID()},{access:true},{expectedRequestVersion:-1},{expectedTermVersion:0},{assignmentVersion:0},
  {expectedRequestVersion:'0'},{requested:1},{charge:true},{endsOn:'2028-12-31'},{actorIdentityId:randomUUID()},{status:'approved'}])
  assert.equal(await request(ask,{...renew,...bad}),400);
 assert.equal(await request(list+'?partyId=other'),400);
 auth.membership.role='admin';
 for(const bad of [{reason:'  '},{role:'owner'},{expectedVersion:-1},{expectedTermVersion:0},{assigned:1},{identityId:null}])
  assert.equal(await request(admin,{...grant,...bad}),400);
 assert.equal(await request(admin.replace(enrollmentId,'other')),400);
 assert.equal(calls.length,0);
});
