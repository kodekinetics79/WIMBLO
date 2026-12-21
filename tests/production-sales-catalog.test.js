import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import express from 'express';
import {installSalesCatalogRoutes} from '../server/production/salesCatalog.js';

const product={productId:randomUUID(),sku:'SVC_10',name:'Review',kind:'service',unitPriceCents:Number.MAX_SAFE_INTEGER,currency:'CAD'};
const patch={expectedVersion:1,name:'New name',unitPriceCents:0,status:'archived'};
const at='2026-12-21T00:00:00.000Z';
const row={product_id:product.productId,sku:product.sku,name:product.name,kind:product.kind,unit_price_cents:String(product.unitPriceCents),currency:'CAD',status:'active',version:1,created_at:at,updated_at:at};
const item='/'+product.productId;

async function fixture(t){
 const app=express(),tenantId=randomUUID(),identityId=randomUUID(),events=[],queries=[];
 const state={role:'staff',allowed:true,csrf:true,recent:true,stored:null,liveRole:null};
 const db={query:async(sql,args)=>{
  queries.push({sql,args});
  assert.equal(args[0],tenantId);
  if(sql.includes('/*catalog:access*/')){
   assert.match(sql,/module_key='sales'[\s\S]*FOR SHARE/);
   assert.equal(args[1],identityId);
   return {rows:[{role:state.liveRole??state.role}]};
  }
  if(sql.includes('/*catalog:list*/'))return {rows:[row,{...row,sku:'SVC_20',product_id:randomUUID()}]};
  if(sql.includes('/*catalog:create*/')){
   assert.match(sql,/ON CONFLICT DO NOTHING/);
   if(state.stored)return {rows:[]};
   state.stored={...row,created_by:identityId,tenant_id:tenantId,currency:args[6],currency_scale:args[9],unit_price_cents:String(args[5])};
   return {rows:[state.stored]};
  }
  if(sql.includes('/*catalog:current*/'))return {rows:state.stored?[state.stored]:[]};
  if(sql.includes('/*catalog:update*/')){
   assert.match(sql,/version=version\+1.*WHERE tenant_id=\$1 AND product_id=\$2 AND version=\$3/s);
   state.stored={...state.stored,name:patch.name,unit_price_cents:'0',status:patch.status,version:2};
   return {rows:[state.stored]};
  }
  assert.fail(sql);
 }};
 app.use(express.json());
 installSalesCatalogRoutes(app,{
  tenantPool:{withTransaction:async(id,fn)=>{assert.equal(id,tenantId);return fn(db);}},
  moduleService:{authorize:async(input,session)=>{
   assert.equal(session,db);assert.equal(input.tenantId,tenantId);assert.equal(input.code,'sales');
   return {allowed:state.allowed};
  }},
  auditService:{
   assertActor:async(session,id,actor,auth)=>{assert.equal(session,db);assert.deepEqual([id,actor,auth.identityId],[tenantId,identityId,identityId]);},
   recordInTransaction:async(session,event)=>{assert.equal(session,db);events.push(event);}
  },
  clock:()=>new Date(at),
  requireTenantSession:(req,res,next)=>{req.productionSession={tenantId,identityId,membership:{role:state.role}};next();},
  requireCsrf:(req,res,next)=>state.csrf?next():res.sendStatus(403),
  requireRecentAuthentication:(req,res,next)=>state.recent?next():res.sendStatus(403)
 });
 app.use((error,req,res,next)=>res.status(error.status||500).json({code:error.code}));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
 const call=async(method,path='',body)=>fetch('http://127.0.0.1:'+server.address().port+'/api/crm/products'+path,
  {method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
 return {call,state,events,queries,identityId};
}

test('catalog writes bind actor, ID and exact terms, audit once and exclude internal fields',async t=>{
 const {call,state,events,identityId}=await fixture(t);
 const create=await call('POST','',product);
 assert.equal(create.status,201);
 const body=await create.json();
 assert.deepEqual(body,{product:{...product,version:1,status:'active',createdAt:at,updatedAt:at}});
 const again=await call('POST','',product);
 assert.equal(again.status,200);assert.deepEqual(await again.json(),body);
 for(const changed of [{name:'Other'},{unitPriceCents:1},{currency:'USD'},{kind:'product'},{sku:'DIFFERENT'},{productId:randomUUID()}])
  assert.equal((await call('POST','',{...product,...changed})).status,409);
 state.stored.created_by=randomUUID();
 assert.equal((await call('POST','',product)).status,409);
 state.stored.created_by=identityId;
 const saved=await call('PATCH',item,patch);
 assert.equal(saved.status,200);assert.equal((await saved.json()).product.unitPriceCents,0);
 assert.equal((await call('PATCH',item,patch)).status,409);
 assert.equal((await call('PATCH',item,{...patch,expectedVersion:2})).status,409);
 assert.equal((await call('POST','',product)).status,409);
 assert.deepEqual(events.map(event=>[event.action,event.targetType,event.targetId,event.details]),[
  ['sales.product.created','sales_product',product.productId,{status:'active',version:1}],
  ['sales.product.updated','sales_product',product.productId,{status:'archived',version:2}]
 ]);
});

test('catalog queries are tenant-scoped, literal, paginated and never expose actor metadata',async t=>{
 const {call,state,queries}=await fixture(t);
 state.role='viewer';state.csrf=false;
 const response=await call('GET','?status=archived&limit=1&offset=2&q=%25_');
 assert.equal(response.status,200);
 const {products,hasMore}=await response.json();
 assert.equal(products.length,1);assert.equal(hasMore,true);
 assert.equal(response.headers.get('cache-control'),'no-store');
 const {sql,args}=queries.at(-1);
 assert.deepEqual(args.slice(1),['archived','%_',2,2]);
 assert.match(sql,/strpos\(lower\(sku\),lower\(\$3\)\)/);
 assert.match(sql,/ORDER BY sku,product_id LIMIT \$4 OFFSET \$5/);
 assert.equal((await call('GET')).status,200);
 assert.deepEqual(queries.at(-1).args.slice(1),['active','',21,0]);
});

test('catalog rejects forged fields, unsafe cents, unsupported currency, invalid names and malformed pagination before SQL',async t=>{
 const {call,queries}=await fixture(t);
 for(const invalid of [{sku:'a b'},{sku:'x'},{sku:'-CODE'},{currency:'ZZZ'},{currency:'JPY',currencyScale:3},{currency:'KWD',currencyScale:0},{currencyScale:0},{currencyScale:'2'},{currency:'usd'},{currency:'JPY'},{currency:'KWD'},{name:'\0'},{name:'\uD800'},{name:' '},{unitPriceCents:-1},
  {unitPriceCents:1.2},{unitPriceCents:Number.MAX_SAFE_INTEGER+1},{kind:'other'},{tenantId:randomUUID()},{createdBy:randomUUID()},{status:'active'},{productId:'bad'}])
  assert.equal((await call('POST','',{...product,...invalid})).status,400);
 for(const invalid of [{currency:'USD'},{sku:'REPLACE'},{kind:'product'},{expectedVersion:0},{status:'deleted'}])
  assert.equal((await call('PATCH',item,{...patch,...invalid})).status,400);
 for(const query of ['limit=101','limit=0','offset=-1','limit=2&limit=1','status=other','q=%00','role=admin'])
  assert.equal((await call('GET','?'+query)).status,400);
 assert.equal(queries.length,0);
});

test('viewer, stale membership, module denial and missing write guards cannot mutate catalog records',async t=>{
 const {call,state,events,queries}=await fixture(t);
 for(const [key,value] of [['role','viewer'],['role','helper'],['liveRole','viewer'],['allowed',false],['csrf',false],['recent',false]]){
  const previous=state[key];state[key]=value;
  assert.equal((await call('POST','',product)).status,403);
  assert.equal((await call('PATCH',item,patch)).status,403);
  state[key]=previous;
 }
 assert.equal(events.length,0);
 assert.equal(queries.some(q=>q.sql.includes('INSERT INTO')||q.sql.includes('UPDATE sales_products')),false);
 assert.equal((await call('PATCH',item,patch)).status,404);
});

for(const [currency,currencyScale] of [['JPY',0],['KWD',3]])test(currency+' prices require explicit units on creation, retry and edit',async t=>{
 const {call,state,events}=await fixture(t);
 const input={...product,currency,currencyScale,unitPriceCents:1251};
 const created=await call('POST','',input);
 assert.equal(created.status,201);
 const body=await created.json();
 assert.deepEqual(body.product,{...input,status:'active',version:1,createdAt:at,updatedAt:at});
 assert.deepEqual(await (await call('POST','',input)).json(),body);
 assert.equal((await call('PATCH',item,patch)).status,400);
 const edit={...patch,currencyScale};
 state.stored.currency_scale=null;
 assert.equal((await call('POST','',input)).status,409);
 assert.equal((await call('PATCH',item,edit)).status,400);
 state.stored.currency_scale=currencyScale;
 assert.equal((await (await call('PATCH',item,edit)).json()).product.currencyScale,currencyScale);
 assert.equal(events.length,2);
});
