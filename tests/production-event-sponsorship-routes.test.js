import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import express from 'express';
import {installEventSponsorshipRoutes} from '../server/production/eventSponsorshipRoutes.js';

const eventId=randomUUID(),sponsorshipId=randomUUID(),partyId=randomUUID(),requestId=randomUUID();
const base='/api/events/'+eventId+'/sponsorships',item=base+'/'+sponsorshipId;
const create={requestId,partyId,title:'Community partner',amountCents:200075,currency:'USD',benefits:['Logo','Booth']};
const benefit={requestId,expectedVersion:1,index:0,completed:true};
const link={requestId,expectedVersion:2,giftId:randomUUID(),giftVersion:1};
const unlink={...link,expectedVersion:3,reason:'Incorrect agreement'};

async function setup(t){
 const app=express(),user={identityId:randomUUID(),tenantId:randomUUID(),membership:{role:'owner'}},calls=[];
 const service=Object.fromEntries(['list','eligible','mutate'].map(name=>[name,async input=>{calls.push({name,input});return {name};}]));
 const guard=name=>(req,res,next)=>{
  if(req.get('x-deny')===name)return res.sendStatus(403);
  req.productionSession=user;next();
 };
 app.use(express.json());
 installEventSponsorshipRoutes(app,{service,requireTenantSession:guard('session'),requireRecentAuthentication:guard('recent'),requireCsrf:guard('csrf')});
 app.use((e,req,res,next)=>res.sendStatus(e.status||500));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 const request=async(path,body,deny='')=>{
  const r=await fetch('http://127.0.0.1:'+server.address().port+path,{method:body?'POST':'GET',body:JSON.stringify(body),
   headers:{'content-type':'application/json','x-deny':deny}});
  await r.text();return r.status;
 };
 return {calls,user,request};
}

test('sponsorship financial changes require fresh admin access, staff can update benefits',async t=>{
 const {user,calls,request}=await setup(t);
 for(const role of ['owner','admin','staff','viewer','helper']){
  user.membership.role=role;
  const admin=['owner','admin'].includes(role),staff=admin||role==='staff';
  assert.equal(await request(base),staff?200:403);
  assert.equal(await request(item+'/eligible-gifts?offset=50'),admin?200:403);
  if(admin)assert.deepEqual(calls.at(-1),{name:'eligible',input:{auth:user,eventId,sponsorshipId,offset:50}});
  for(const [path,action,body] of [[base,'create',create],[item+'/benefits','benefit',benefit],[item+'/links','link',link],[item+'/unlink','unlink',unlink]]){
   const allowed=action==='benefit'?staff:admin;
   assert.equal(await request(path,body),allowed?200:403);
   if(allowed){
    const last=calls.at(-1);
    assert.equal(last.name,'mutate');assert.equal(last.input.action,action);assert.equal(last.input.auth,user);
    assert.equal(last.input.eventId,eventId);assert.equal(last.input.sponsorshipId,action==='create'?undefined:sponsorshipId);
    assert.deepEqual(last.input.body,body);
   }
   const length=calls.length;
   for(const deny of ['csrf','session','recent'])assert.equal(await request(path,body,deny),403);
   assert.equal(calls.length,length);
  }
 }
});

test('sponsorship rejects ambiguous amounts, duplicate benefits and unreviewed gifts before service calls',async t=>{
 const {calls,request}=await setup(t);
 for(const patch of [{currency:'JPY'},{currency:'KWD'},{currency:'ZZZ'},{currency:'usd'},{amountCents:'42'},{amountCents:0},
  {amountCents:1000000000001},{amountCents:1.2},{title:' '},{title:'a\u202eb'},{partyId:'other'},{benefits:[]},
  {benefits:['Banner',' banner ']},{benefits:['']},{benefits:Array.from({length:21},(_,i)=>String(i))},{receivedCents:1},{actorIdentityId:partyId}])
  assert.equal(await request(base,{...create,...patch}),400,JSON.stringify(patch));
 for(const patch of [{completed:1},{index:20},{index:-1},{index:'0'},{expectedVersion:null},{giftId:link.giftId}])
  assert.equal(await request(item+'/benefits',{...benefit,...patch}),400);
 for(const patch of [{giftVersion:0},{giftVersion:null},{amountCents:100},{expectedVersion:1.1},{giftId:'someone'}])
  assert.equal(await request(item+'/links',{...link,...patch}),400);
 assert.equal(await request(item+'/unlink',{...unlink,reason:'  '}),400);
 for(const query of ['offset=-1','offset=1.5','offset=2&offset=3','offset=1e2','tenantId=x'])
  assert.equal(await request(item+'/eligible-gifts?'+query),400);
 assert.equal(await request(base+'?partyId=private'),400);
 assert.equal(await request(base.replace(eventId,'other'),create),400);
 assert.equal(calls.length,0);
});
