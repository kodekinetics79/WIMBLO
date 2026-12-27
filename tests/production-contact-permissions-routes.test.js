import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import express from 'express';
import {installContactPermissionRoutes} from '../server/production/contactPermissionRoutes.js';
import {marketingContact} from '../server/production/marketingRepository.js';

const partyId=randomUUID(),contactId=randomUUID();
const read='/api/crm/parties/'+partyId+'/contact-permissions';
const hold='/api/crm/parties/'+partyId+'/contact-hold';
const permission='/api/crm/contacts/'+contactId+'/permission';
const decision=()=>({requestId:randomUUID(),expectedVersion:0,contactVersion:1,partyVersion:1,action:'withdraw',reason:'Told us by phone'});
const holding=()=>({requestId:randomUUID(),expectedVersion:0,held:true,reason:'Asked us to stop'});

async function setup(t){
 const app=express(),auth={identityId:randomUUID(),tenantId:randomUUID(),membership:{role:'owner'}},calls=[];
 const service=Object.fromEntries(['read','decide','setHold'].map(name=>[name,async input=>{calls.push({name,input});return {name};}]));
 const gate=name=>(req,res,next)=>{if(req.get('x-deny')===name)return res.sendStatus(403);req.productionSession=auth;next();};
 app.use(express.json());
 installContactPermissionRoutes(app,{service,requireTenantSession:gate('session'),requireCsrf:gate('csrf'),requireRecentAuthentication:gate('recent')});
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

test('owner, admin and staff read and write; viewer and helper are refused; writes need CSRF and a recent sign-in',async t=>{
 const {auth,calls,request}=await setup(t);
 for(const role of ['owner','admin','staff','viewer','helper']){
  auth.membership.role=role;
  for(const [path,body,name] of [[read,undefined,'read'],[permission,decision(),'decide'],[hold,holding(),'setHold']]){
   const count=calls.length;
   for(const denial of ['session',...(body?['csrf','recent']:[])])assert.equal(await request(path,body,denial),403);
   assert.equal(calls.length,count);
   const allowed=['owner','admin','staff'].includes(role);
   assert.equal(await request(path,body),allowed?200:403,`${role} ${name}`);
   assert.equal(calls.length,count+(allowed?1:0));
   if(allowed){assert.equal(calls.at(-1).name,name);assert.equal(calls.at(-1).input.auth,auth);}
  }
 }
});

test('only exact, well formed commands reach the service',async t=>{
 const {calls,request}=await setup(t);
 assert.equal(await request(read+'?page=2'),400);
 assert.equal(await request('/api/crm/parties/not-an-id/contact-permissions'),400);
 for(const change of [{action:'suppress'},{action:'release'},{reason:'no'},{reason:'x'.repeat(501)},{reason:'<b>bold</b>'},{expectedVersion:-1},{contactVersion:0},{extra:1},{requestId:'1'}])
  assert.equal(await request(permission,{...decision(),...change}),400,JSON.stringify(change));
 for(const change of [{held:'yes'},{reason:'no'},{reason:'line\nbreak'},{expectedVersion:-1},{extra:1}])
  assert.equal(await request(hold,{...holding(),...change}),400,JSON.stringify(change));
 assert.equal(await request(permission+'?x=1',decision()),400);
 assert.equal(calls.length,0);
 assert.equal(await request(permission,{...decision(),action:'grant'}),200);
 assert.equal(await request(hold,{...holding(),held:false}),200);
});

test('a held person is never eligible in Marketing',()=>{
 const row={contact_id:contactId,party_id:partyId,party_name:'A',normalized_value:'a@example.invalid',contact_version:1,party_version:1,
  is_primary:true,active:true,version:1,consent:'granted',suppressed:false,decision_contact_version:1,decision_party_id:partyId};
 assert.equal(marketingContact(row).eligible,true);assert.equal(marketingContact(row).held,undefined);
 assert.deepEqual([marketingContact({...row,held:true}).eligible,marketingContact({...row,held:true}).held],[false,true]);
});
