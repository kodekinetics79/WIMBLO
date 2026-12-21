import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import express from 'express';
import {createCrmDirectoryService} from '../server/production/crmDirectoryService.js';
import {installCrmDirectoryRoutes} from '../server/production/crmDirectoryRoutes.js';

function session(role='owner',tenantId=randomUUID(),identityId=randomUUID()){
 return {tenantId,identityId,tenant:{tenantId,status:'active'},membership:{tenantId,identityId,status:'active',role,version:1}};
}
function fixture(){
 const auditSession=session(),partyId=randomUUID();
 const row={party_id:partyId,party_type:'person',display_name:'A',status:'active',version:1,profile_version:0,tags:[],lists:[]};
 const change={auditSession,operation:'add',field:'tags',value:'Secret name',selection:[{partyId,version:1,profileVersion:0}]};
 const writes=[],audits=[];
 let time=Date.parse('2026-10-01T12:00:00Z');
 const db={async query(sql,params){
  if(sql.includes('customization:role'))return {rows:[{role:'owner'}]};
  if(sql.includes('directory:selection'))return {rows:[row]};
  if(sql.includes('directory:list'))return {rows:[{...row,field_values:{confidential:true}},row]};
  if(sql.includes('directory:insert')||sql.includes('directory:update')){
   writes.push(params);return {rows:[{party_id:partyId}],rowCount:1};
  }
  throw Error('Unexpected query '+sql);
 }};
 const service=createCrmDirectoryService({
  tenantPool:{withTransaction:async(id,fn)=>fn(db)},moduleService:{authorize:async()=>({allowed:true})},
  auditService:{assertActor:async()=>{},recordInTransaction:async(db,entry)=>audits.push(entry)},
  reviewSecret:'x'.repeat(32),clock:()=>new Date(time)
 });
 return {service,row,change,writes,audits,advance:ms=>{time+=ms;}};
}

test('directory returns one page, with labels and versions only',async()=>{
 const {service,row,change:{auditSession}}=fixture();
 const page=await service.list({auditSession,search:' %_',limit:1});
 assert.deepEqual(page,{hasMore:true,parties:[{partyId:row.party_id,partyType:'person',displayName:'A',status:'active',version:1,profileVersion:0,tags:[],lists:[]}]});
});

test('bulk validation requires distinct exact versions, no arbitrary operations or properties',async()=>{
 const {service,change,writes}=fixture(),[target]=change.selection;
 for(const replacement of [
  {selection:[]},{selection:[target,{...target,partyId:target.partyId.toUpperCase()}]},
  {selection:[{...target,version:0}]},{selection:[{...target,profileVersion:-1}]},
  {selection:Array.from({length:101},()=>({...target,partyId:randomUUID()}))},
  {value:'x,y'},{value:'x\ny'},{value:' '.repeat(10)},{value:'a'.repeat(81)},
  {operation:'delete'},{field:'fieldValues'},{tenantId:randomUUID()}
 ])await assert.rejects(()=>service.preview({...change,...replacement}),{status:400});
 await assert.rejects(()=>service.preview({...change,auditSession:session('staff')}),{status:403});
 await assert.rejects(()=>service.preview({...change,auditSession:session('admin')}),{status:403});
 assert.deepEqual(writes,[]);
});

test('a preview binds actor, tenant, operation, labels, versions and expiration without leaking data',async()=>{
 const {service,row,change,writes,audits,advance}=fixture();
 const {preview}=await service.preview(change);
 assert.equal(preview.expiresAt,'2026-10-01T12:10:00.000Z');
 assert.equal(preview.changedCount,1);
 assert.ok(!JSON.stringify(preview).includes(change.value));
 const request={...change,token:preview.token};
 for(const replacement of [
  {auditSession:session('owner',change.auditSession.tenantId)},
  {auditSession:session('owner',randomUUID(),change.auditSession.identityId)},
  {token:'invalid'},{field:'lists'},{operation:'remove'},{value:'Other'}
 ])await assert.rejects(()=>service.confirm({...request,...replacement}),{status:409});
 row.version++;
 await assert.rejects(()=>service.confirm(request),{status:409});
 row.version--;
 advance(600_000);
 await assert.rejects(()=>service.confirm(request),{status:409});
 assert.deepEqual(writes,[]);
 assert.deepEqual(audits,[]);
});

test('bulk work skips existing labels, rejects disabled records, and applies only a reviewed change',async()=>{
 const {service,row,change,writes,audits}=fixture();
 row.status='inactive';
 await assert.rejects(()=>service.preview(change),{status:409});
 row.status='active';row.tags=['SECRET NAME'];row.profile_version=1;change.selection[0].profileVersion=1;
 const {preview:unchanged}=await service.preview(change);
 assert.equal(unchanged.unchangedCount,1);
 await assert.rejects(()=>service.confirm({...change,token:unchanged.token}),{status:409});
 assert.deepEqual(writes,[]);
 change.operation='remove';
 const {preview}=await service.preview(change);
 assert.deepEqual(await service.confirm({...change,token:preview.token}),{selectedCount:1,changedCount:1,unchangedCount:0});
 assert.equal(writes.length,1);
 assert.deepEqual(audits.map(e=>e.details),[{operation:'remove',field:'tags',selectedCount:1,changedCount:1,unchangedCount:0}]);
});

test('routes enforce tenant, CSRF, role and recent authentication before bulk requests',async t=>{
 const {service,change}=fixture(),{auditSession,...body}=change;
 const app=express();app.use(express.json());
 installCrmDirectoryRoutes(app,{
  directoryService:service,
  requireTenantSession(req,res,next){if(!req.headers.role)return res.sendStatus(401);req.productionSession=session(req.headers.role);next();},
  requireCsrf(req,res,next){if(!req.headers.csrf)return res.sendStatus(403);next();},
  requireRecentAuthentication(req,res,next){if(!req.headers.recent)return res.sendStatus(428);next();}
 });
 app.use((err,req,res,next)=>res.status(err.status??500).end());
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());
 const post=async(path,headers,payload=body)=>{
  const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/crm/directory/'+path,{
   method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(payload)
  });
  await res.text();return res.status;
 };
 const headers={role:'owner',csrf:'ok',recent:'ok'};
 for(const path of ['bulk/preview','bulk/confirm']){
  assert.equal(await post(path,{}),401);
  assert.equal(await post(path,{role:'owner'}),403);
  assert.equal(await post(path,{role:'owner',csrf:'ok'}),428);
  assert.equal(await post(path,{...headers,role:'viewer'}),403);
  assert.equal(await post(path+'?tenantId=other',headers),400);
  assert.equal(await post(path,headers,{...body,auditSession}),400);
 }
 assert.equal(await post('bulk/preview',headers),200);
 assert.equal(await post('views',{role:'viewer'}),403);
 assert.equal(await post('views',headers,{name:'A',filters:{ownerIdentityId:'other'}}),400);
 assert.equal(await post('views',headers,{name:'A',filters:{},ownerIdentityId:randomUUID()}),400);
});

test('directory and personal filter inputs are bounded and cannot contain session, owner or paging changes',async()=>{
 const {service,change:{auditSession}}=fixture();
 for(const params of [
  {type:'group'},{limit:'0'},{limit:101},{limit:['2']},{offset:-1},{offset:'1e3'},{offset:'3.5'},
  {search:' '},{search:'x'.repeat(201)},{search:'x\u0000'},{tag:'one,two'},{list:'x'.repeat(81)},
  {tenantId:randomUUID()},{actorIdentityId:randomUUID()}
 ])await assert.rejects(()=>service.list({...params,auditSession}),{status:400});
 for(const filters of [{limit:1},{offset:0},{ownerIdentityId:randomUUID()},{list:''},{type:'all'}]){
  await assert.rejects(()=>service.saveView({name:'Mine',filters,auditSession}),{status:400});
 }
 await assert.rejects(()=>service.list({auditSession:{...auditSession,identityId:randomUUID()}}),{status:403});
 await assert.rejects(()=>service.removeView({auditSession,viewId:randomUUID(),expectedVersion:0}),{status:400});
});

test('adding a list to an absent profile creates it with the current actor only after confirmation',async()=>{
 const {service,change,writes,audits}=fixture();
 const request={...change,field:'lists',value:'  Community  '};
 const {preview}=await service.preview(request);
 assert.deepEqual(writes,[]);
 assert.deepEqual(audits,[]);
 const result=await service.confirm({...request,token:preview.token});
 assert.equal(result.changedCount,1);
 assert.deepEqual(writes,[[change.auditSession.tenantId,change.selection[0].partyId,['Community'],change.auditSession.identityId]]);
 assert.equal(audits[0].action,'crm.directory.bulk_applied');
 assert.equal(audits[0].targetType,'directory_bulk');
 assert.ok(!JSON.stringify(audits[0]).includes('Community'));
});

test('label duplicates normalize accents and case, and a full label array blocks the preview',async()=>{
 const {service,change,row,writes}=fixture();
 row.tags=Array.from({length:49},(_,n)=>String(n)).concat('Café');
 row.profile_version=1;change.selection[0].profileVersion=1;
 const {preview}=await service.preview({...change,value:'CAFE\u0301'});
 assert.equal(preview.unchangedCount,1);
 await assert.rejects(()=>service.preview(change),{status:409});
 assert.deepEqual(writes,[]);
});
