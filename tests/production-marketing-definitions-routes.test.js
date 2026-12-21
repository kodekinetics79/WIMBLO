import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import express from 'express';
import {installMarketingDefinitionRoutes} from '../server/production/marketingDefinitionRoutes.js';


const audienceId=randomUUID(),templateId=randomUUID(),a='/api/marketing/audiences',b='/api/marketing/templates';
const revise=a+'/'+audienceId,preview=revise+'/preview',edit=b+'/'+templateId,approve=edit+'/approve';
const commit={requestId:randomUUID(),expectedVersion:1};
const audience={...commit,name:'Patrons',partyType:'person',tag:'Supporters',list:null};
const template={...commit,name:'Opening day',subject:'Office hours',body:'Here are our hours.\nThank you.'};
async function setup(t){
 const app=express(),auth={identityId:randomUUID(),tenantId:randomUUID(),membership:{role:'helper'}},calls=[];
 const service=Object.fromEntries(['audiences','templates','preview','approve','saveAudience','saveTemplate'].map(name=>[name,async input=>{calls.push({name,input});return {name};}]));
 const gate=name=>(req,res,next)=>{if(req.get('x-deny')===name)return res.sendStatus(403);req.productionSession=auth;next();};
 app.use(express.json());
 installMarketingDefinitionRoutes(app,{service,requireModule:(code,action)=>gate(code+'.'+action),requireTenantSession:gate('session'),requireCsrf:gate('csrf'),requireRecentAuthentication:gate('recent')});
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

test('audience previews and saved content are readable by staff, writable only with current administrative authority',async t=>{
 const {auth,calls,request}=await setup(t);
 for(const role of ['owner','admin','staff','viewer','helper']){
  auth.membership.role=role;
  for(const [path,body,method] of [[a,undefined,'audiences'],[b,undefined,'templates'],[preview+'?version=3&page=2',undefined,'preview'],
   [a,{...audience,expectedVersion:0},'saveAudience'],[revise,audience,'saveAudience'],[b,{...template,expectedVersion:0},'saveTemplate'],
   [edit,template,'saveTemplate'],[approve,commit,'approve']]){
   const count=calls.length;
   for(const denial of ['session','recent',...(body?['csrf','marketing.write']:['marketing.read'])])
    assert.equal(await request(path,body,denial),403);
   assert.equal(calls.length,count);
   const allowed=['owner','admin'].includes(role)||(!body&&role==='staff');
   assert.equal(await request(path,body),allowed?200:403);
   if(!allowed){assert.equal(calls.length,count);continue;}
   const {name,input}=calls.at(-1);
   assert.equal(name,method);assert.equal(input.auth,auth);
   if(method==='preview')assert.deepEqual(input,{auth,audienceId,version:3,page:2});
   if(path===revise)assert.equal(input.audienceId,audienceId);
   if(path===edit||path===approve)assert.equal(input.templateId,templateId);
   if(body)assert.deepEqual(input.body,body);
  }
 }
});
test('reject recipient injection, approvals with altered text, invalid revisions and unsupported channels',async t=>{
 const {auth,calls,request}=await setup(t);
 auth.membership.role='owner';
 for(const path of [preview,preview+'?version=0',preview+'?version=1&version=2',preview+'?version=1&partyId=other',a+'?page=0',b+'?q=x'])
  assert.equal(await request(path),400);
 for(const bad of [{partyType:'employee'},{tag:'Past,present'},{list:'One,Two'},{tag:'<a>'},{name:'\ud800'},{tag:'\udcff'},{list:'\udfff'},{tag:''},{list:'a'.repeat(81)},{expectedVersion:0},{contacts:[]},{channel:'sms'},{partyId:randomUUID()}])
  assert.equal(await request(revise,{...audience,...bad}),400);
 for(const bad of [{name:'Office\u200b hours'},{subject:'Alert\u2066'},{subject:'<span>'},{subject:'\ud800'},{body:'X\udcff'},{body:'<a href="https://example.invalid">Visit</a>'},
  {body:'Hi\tthere'},{body:'Hi\u200B'},{body:'Hi\u202E'},{body:'Hi\rthere'},{subject:'X\nY'},{name:' '},{expectedVersion:0},{status:'approved'},{body:'x'.repeat(10001)},{html:'<p>'}])
  assert.equal(await request(edit,{...template,...bad}),400);
 for(const bad of [{subject:'Other'},{actorIdentityId:randomUUID()},{expectedVersion:0},{status:'approved'},{body:'Different'}])
  assert.equal(await request(approve,{...commit,...bad}),400);
 assert.equal(await request(a,audience),400);
 assert.equal(await request(b,template),400);
 assert.equal(calls.length,0);
 assert.equal(await request(edit,{...template,body:'2 < 3\r\n4 > 1'}),200);
 assert.equal(await request(revise,{...audience,tag:'Donors > 500',list:'Gifts < 250'}),200);
 assert.equal(calls[1].input.body.tag,'Donors > 500');
 assert.equal(calls[1].input.body.list,'Gifts < 250');
 assert.equal(calls[0].input.body.body,'2 < 3\n4 > 1');
});
