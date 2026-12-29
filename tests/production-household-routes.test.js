import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import express from 'express';
import {installHouseholdRoutes} from '../server/production/crmHouseholdRoutes.js';

const partyId=randomUUID(),householdId=randomUUID(),of='/api/crm/parties/'+partyId+'/household',base='/api/crm/households/'+householdId;
const creation=()=>({householdId,name:'The Haddads',salutation:'Dear Ana and Omar'});
const change=()=>({name:'The Haddads',salutation:'Dear Ana and Omar',expectedVersion:1});
const COMMANDS=[
 ['GET',of,undefined,'read'],['POST',of,creation(),'create'],['PATCH',base,change(),'update'],
 ['POST',base+'/members',{partyId,expectedVersion:1},'add'],['POST',base+'/members/'+partyId+'/end',{expectedVersion:1},'remove'],
 ['GET','/api/fundraising/households/'+householdId+'/giving',undefined,'giving']
];

async function setup(t){
 const app=express(),auth={identityId:randomUUID(),tenantId:randomUUID(),membership:{role:'owner'}},calls=[],modules=[];
 const service=Object.fromEntries(COMMANDS.map(([,,,name])=>[name,async input=>{calls.push({name,input});return {name};}]));
 const gate=name=>(req,res,next)=>{if(req.get('x-deny')===name)return res.sendStatus(403);req.productionSession=auth;next();};
 app.use(express.json());
 installHouseholdRoutes(app,{service,requireTenantSession:gate('session'),requireCsrf:gate('csrf'),requireRecentAuthentication:gate('recent'),
  requireModule:(code,action)=>{modules.push([code,action]);return gate('module');}});
 app.use((error,req,res,next)=>res.sendStatus(error.status||500));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 const request=async(method,path,body,deny='')=>{
  const response=await fetch('http://127.0.0.1:'+server.address().port+path,{method,body:JSON.stringify(body),headers:{'content-type':'application/json','x-deny':deny}});
  await response.text();return response.status;
 };
 return {auth,calls,modules,request};
}

test('viewers read, staff change, helpers get nothing; changes need CSRF and a recent sign-in',async t=>{
 const {auth,calls,modules,request}=await setup(t);
 assert.deepEqual(modules,[['fundraising','read']]);
 for(const role of ['owner','admin','staff','viewer','helper'])for(const [method,path,body,name] of COMMANDS){
  auth.membership.role=role;
  const count=calls.length;
  for(const denial of ['session',...(body?['csrf','recent']:[]),...(name==='giving'?['module']:[])])assert.equal(await request(method,path,body,denial),403,denial);
  assert.equal(calls.length,count);
  const allowed=role!=='helper'&&(role!=='viewer'||!body);
  assert.equal(await request(method,path,body),allowed?200:403,`${role} ${name}`);
  assert.equal(calls.length,count+(allowed?1:0));
  if(allowed){assert.equal(calls.at(-1).name,name);assert.equal(calls.at(-1).input.auth,auth);}
 }
});

test('only exact, well formed commands reach the service, and text is trimmed',async t=>{
 const {calls,request}=await setup(t);
 for(const [method,path,body] of COMMANDS)assert.equal(await request(method,path+'?x=1',body),400);
 assert.equal(await request('GET','/api/crm/parties/nope/household'),400);
 for(const bad of [{name:''},{name:'  '},{name:'x'.repeat(201)},{name:'<b>'},{salutation:'a\nb'},{salutation:'a\u202eb'},{salutation:undefined},{householdId:'1'},{extra:1}])
  assert.equal(await request('POST',of,{...creation(),...bad}),400,JSON.stringify(bad));
 for(const bad of [{expectedVersion:0},{expectedVersion:'1'},{name:'<'}])assert.equal(await request('PATCH',base,{...change(),...bad}),400,JSON.stringify(bad));
 assert.equal(await request('POST',base+'/members',{partyId}),400);
 assert.equal(calls.length,0);
 assert.equal(await request('POST',of,{...creation(),name:'  عائلة حداد  '}),200);
 assert.equal(calls[0].input.body.name,'عائلة حداد');
});
