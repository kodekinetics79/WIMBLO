// A donation another system reports: the signed request, before and around the database. PostgreSQL has its own suite.
import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {request as httpRequest} from 'node:http';
import {createHmac,randomUUID} from 'node:crypto';
import express from 'express';
import {createCrmConnectionService} from '../server/production/crmConnectionService.js';
import {createReportedDonationService} from '../server/production/giving/reportedDonations.js';
import {installReportedDonationRoute} from '../server/production/giving/givingRoutes.js';
import {PERSISTENCE_CODES as C,persistenceFail} from '../server/persistence/contract.js';

const start=Date.parse('2027-01-01T00:00:00.000Z');
const gift={id:'txn-1',source:'Acme Forms',donorName:'Sam Lee',donorEmail:'sam@example.test',amountMinor:2500,currency:'USD',paymentMethod:'credit_card',donatedAt:'2026-12-31T18:00:00-05:00'};

async function fixture(t){
 const tenantId=randomUUID(),identityId=randomUUID(),at=new Date(start).toISOString();
 const owner={tenantId,identityId,mfaVerifiedAt:at,recentAuthenticatedAt:at,membershipVersion:1,identity:{identityId,status:'active'},
  membership:{role:'owner',identityId,tenantId,version:1,status:'active'},tenant:{tenantId,status:'active'}};
 const f={tenantId,now:start,core:true,modules:true,base:'USD',row:null,donations:new Map(),writes:0,transactions:0,limited:0};
 const db={query:async(sql,args=[])=>{
  if(sql.includes('wimblo_crm_customization_role'))return {rows:[{role:'owner'}]};
  if(sql.includes('wimblo_crm_connection_enabled'))return {rows:[{enabled:f.core}]};
  assert.equal(args[0],tenantId);
  if(sql.includes('/*connection:read*/'))return {rows:f.row?[{...f.row}]:[]};
  if(sql.includes('/*connection:save*/')){
   const [tenant_id,credential_id,key_hash,enabled,notices_enabled,updated_at,expires_at,expected,donations_enabled]=args;
   f.row={tenant_id,credential_id,key_hash,enabled,notices_enabled,donations_enabled,updated_at,expires_at,version:expected+1};return {rows:[{...f.row}]};
  }
  if(sql.includes('UPDATE public.crm_notices'))return {rows:[]};
  if(sql.includes('/*reported:prior*/')){const found=f.donations.get(args[1]);return {rows:found?[found]:[]};}
  if(sql.includes('/*reported:ready*/'))return {rows:[{modules:f.modules?2:1,base_currency:f.base}]};
  f.writes++;
  if(sql.includes('/*reported:event*/'))f.donations.set(args[1],{donation_id:args[2],body_sha256:args[3],status:'reported'});
  return {rows:[]};
 }};
 const tenantPool={withTransaction:async(id,fn)=>{f.transactions++;assert.equal(id,tenantId);if(f.down)persistenceFail(C.UNAVAILABLE,'secret detail');if(f.busy)persistenceFail(C.CONFLICT,'deadlock',{transactionRetryable:true});return fn(db);}};
 const connectionService=createCrmConnectionService({tenantPool,clock:()=>f.now,secret:'x'.repeat(48),auditService:{assertActor:async()=>{},recordInTransaction:async()=>{}}});
 const change=(action,expectedVersion)=>connectionService.changeConnection({tenantId,actorIdentityId:identityId,auditSession:owner,action,expectedVersion});
 const app=express();
 installReportedDonationRoute(app,{service:createReportedDonationService({connectionService}),rateLimit:(req,res,next)=>{f.limited++;next();}});
 app.use((error,req,res,next)=>res.status(error?.type==='entity.too.large'?413:error.status||500).json({code:'GENERIC'}));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());
 f.credential=(await change('issue',0)).credential;await change('enableDonations',1);f.change=change;
 f.sign=(body,{credential=f.credential,timestamp=String(Math.floor(f.now/1000))}={})=>({'Wimblo-Key':credential.slice(0,credential.lastIndexOf('.')),'Wimblo-Timestamp':timestamp,
  'Wimblo-Signature':createHmac('sha256',credential).update(timestamp+'.').update(body).digest('hex')});
 // node:http, because fetch joins repeated headers and drops cookies.
 f.post=(body,headers=f.sign(body))=>new Promise((resolve,reject)=>{
  const call=httpRequest({host:'127.0.0.1',port:server.address().port,path:'/api/v1/donations',method:'POST',headers:{'Content-Type':'application/json',...headers}},response=>{
   let text='';response.setEncoding('utf8').on('data',data=>{text+=data;}).on('end',()=>resolve({status:response.statusCode,json:JSON.parse(text),text,cache:response.headers['cache-control']}));
  });
  call.on('error',reject);call.end(body);
 });
 f.send=(over={},options)=>{const body=JSON.stringify({...gift,...over});return f.post(body,f.sign(body,options));};
 return f;
}

test('a signed donation is taken once, and the same ID with other content is refused',async t=>{
 const f=await fixture(t),first=await f.send();
 assert.equal(first.status,201);assert.equal(first.cache,'no-store');
 assert.deepEqual({...first.json,donationId:null},{donationId:null,status:'reported',replayed:false});
 const writes=f.writes;
 // A retry signs again, and may write the same facts another way.
 f.now+=3600_000;
 const again=await f.send({donatedAt:'2026-12-31T23:00:00Z'});
 assert.deepEqual([again.status,again.json],[200,{...first.json,replayed:true}]);
 f.modules=false;assert.equal((await f.send()).status,200,'an answer already given stays the same');f.modules=true;
 const other=await f.send({amountMinor:2600});
 assert.deepEqual([other.status,other.json.code],[409,'DONATION_CONFLICT']);
 assert.equal(f.writes,writes);
 assert.equal((await f.send({source:'Other Forms'})).status,201,'two systems may use the same ID');
 assert.equal(f.limited,5);
});

test('every request that is not signed with the current credential gets one and the same refusal',async t=>{
 const f=await fixture(t),body=JSON.stringify(gift),good=f.sign(body),now=Math.floor(f.now/1000);
 const forged=f.credential.slice(0,-1)+(f.credential.endsWith('A')?'B':'A');
 const cases={
  'no headers':{},'no key':{...good,'Wimblo-Key':''},'no signature':{...good,'Wimblo-Signature':''},'no timestamp':{...good,'Wimblo-Timestamp':''},
  'the whole credential as the key':{...good,'Wimblo-Key':f.credential},'a cookie':{...good,Cookie:'wimblo_session=x'},
  'two signatures':{...good,'Wimblo-Signature':[good['Wimblo-Signature'],good['Wimblo-Signature']]},'two keys':{...good,'Wimblo-Key':[good['Wimblo-Key'],good['Wimblo-Key']]},
  'a guessed credential':f.sign(body,{credential:forged}),'the key alone':f.sign(body,{credential:good['Wimblo-Key']+'.'}),
  'another workspace':{...good,'Wimblo-Key':good['Wimblo-Key'].replace(f.tenantId,randomUUID())},
  'another timestamp':{...good,'Wimblo-Timestamp':String(now+1)},'too old':f.sign(body,{timestamp:String(now-301)}),'too far ahead':f.sign(body,{timestamp:String(now+301)}),
  'not a number':f.sign(body,{timestamp:'0x10'}),'upper case':{...good,'Wimblo-Signature':good['Wimblo-Signature'].toUpperCase()}
 };
 for(const [label,headers] of Object.entries(cases)){
  const reply=await f.post(body,headers);
  assert.equal(reply.status,401,label);assert.deepEqual(reply.json,{code:'INVALID_CREDENTIAL',error:'A valid connection credential and signature are required.'},label);
 }
 assert.equal((await f.post(body.replace('2500','9500'),good)).status,401,'another body');
 assert.equal(f.transactions,2,'none of these reached the database: the two transactions set the credential up');
 for(const timestamp of [now-300,now+300])assert.notEqual((await f.post(body,f.sign(body,{timestamp:String(timestamp)}))).status,401);
});

test('a rotated, revoked or expired credential and a workspace without Core are refused',async t=>{
 const f=await fixture(t),old=f.credential;
 f.core=false;assert.equal((await f.send()).status,401);f.core=true;
 f.credential=(await f.change('rotate',2)).credential;await f.change('enableDonations',3);
 assert.equal((await f.send({},{credential:old})).status,401);assert.equal((await f.send()).status,201);
 f.now=start+91*86400000;assert.equal((await f.send({id:'late'})).status,401);
 f.now=start;await f.change('revoke',4);assert.equal((await f.send({id:'after'})).status,401);
 assert.equal(f.donations.size,1);
});

test('a credential that may only read is told so, whatever it sends, and nothing is kept',async t=>{
 const f=await fixture(t);await f.send();await f.change('disableDonations',2);const {writes}=f;
 for(const reply of [await f.send({id:'txn-2'}),await f.send(),await f.post('{')]){
  assert.equal(reply.status,403);assert.equal(reply.cache,'no-store');
  assert.deepEqual(reply.json,{code:'DONATIONS_NOT_ALLOWED',error:'This credential may not send donations. An owner can allow it under Workspace connection.'});
 }
 assert.equal((await f.send({},{credential:f.credential.slice(0,-1)+(f.credential.endsWith('A')?'B':'A')})).status,401,'a wrong signature learns nothing');
 assert.equal(f.writes,writes);
 await f.change('enableDonations',3);assert.equal((await f.send({id:'txn-2'})).status,201);
});

test('a dismissed donation that is sent again stays dismissed',async t=>{
 const f=await fixture(t),first=await f.send();for(const row of f.donations.values())row.status='dismissed';
 const {writes}=f,again=await f.send();
 assert.deepEqual([again.status,again.json],[200,{donationId:first.json.donationId,status:'dismissed',replayed:true}]);
 assert.equal((await f.send({amountMinor:2600})).status,409);assert.equal(f.writes,writes);
});

test('the body is strict, and a refusal names the field and never repeats a value',async t=>{
 const f=await fixture(t);
 const bad=[[{id:''},'id'],[{id:'a b'},'id'],[{id:'x'.repeat(101)},'id'],[{id:7},'id'],[{source:''},'source'],[{source:'x'.repeat(81)},'source'],[{source:'A\nB'},'source'],
  [{donorName:' '},'donorName'],[{donorName:'Sam\u202eLee'},'donorName'],[{donorEmail:'sam'},'donorEmail'],[{amountMinor:0},'amountMinor'],[{amountMinor:-1},'amountMinor'],[{amountMinor:'2500'},'amountMinor'],
  [{amountMinor:1_000_000_000_001},'amountMinor'],[{currency:'usd'},'currency'],[{currency:'EUR'},'currency'],[{paymentMethod:'in_kind'},'paymentMethod'],[{paymentMethod:undefined},'paymentMethod'],
  [{donatedAt:'2026-12-31'},'donatedAt'],[{donatedAt:'2026-12-31T20:00:00'},'donatedAt'],[{donatedAt:'2027-01-01T00:06:00Z'},'donatedAt'],[{donatedAt:'1999-12-31T00:00:00Z'},'donatedAt'],
  [{partyId:'secret-value'},null],[{tenantId:randomUUID()},null]];
 for(const [over,field] of bad){
  const reply=await f.send(over),label=JSON.stringify(over);
  assert.equal(reply.status,400,label);assert.equal(reply.json.code,'DONATION_INVALID',label);assert.equal(reply.json.field??null,field,label);
  assert.doesNotMatch(reply.text,/secret-value|sam@example/,label);
 }
 const exact=JSON.stringify(gift);
 for(const raw of ['','null','[]','{',exact.replace('2500','2500.00000000000000001'),exact.replace('2500','2.5e3')])assert.equal((await f.post(raw)).status,400,raw);
 const broken=Buffer.concat([Buffer.from(exact.slice(0,-1)+',"source":"'),Buffer.from([0xff]),Buffer.from('"}')]);assert.equal((await f.post(broken)).status,400,'not UTF-8');
 assert.equal((await f.post(' '.repeat(8193))).status,413);
 assert.equal(f.writes,0);
});

test('a workspace that cannot take donations yet asks the sender to try later, without a reason from inside',async t=>{
 const f=await fixture(t);
 for(const off of [{modules:false},{base:null},{down:true}]){
  Object.assign(f,off);const reply=await f.send();
  assert.equal(reply.status,503,JSON.stringify(off));assert.equal(reply.json.code,'DONATIONS_UNAVAILABLE');assert.doesNotMatch(reply.text,/secret/);
  Object.assign(f,{modules:true,base:'USD',down:false});
 }
 f.base='JPY';assert.equal((await f.send({currency:'JPY'})).status,503,'amounts are in hundredths');
 assert.equal(f.writes,0);
});

test('a transaction the database rolled back asks the sender to try again, not to give up',async t=>{
 const f=await fixture(t);f.busy=true;
 const reply=await f.send();
 assert.deepEqual([reply.status,reply.json.code],[503,'DONATIONS_UNAVAILABLE']);
});
