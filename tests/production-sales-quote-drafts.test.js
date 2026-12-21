import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import express from 'express';
import {installSalesQuoteDraftRoutes} from '../server/production/salesQuoteDrafts.js';

const tenantId=randomUUID(),identityId=randomUUID(),opportunityId=randomUUID(),at='2026-12-22T11:00:00.000Z';
const product=(sku,price)=>({product_id:randomUUID(),version:3,sku,name:'Internal item '+sku,kind:'service',unit_price_cents:price,currency:'CAD',status:'active'});
const rows=[product('B','1250'),product('A','0')];
const lines=rows.map(row=>({productId:row.product_id,productVersion:3,quantity:2}));
const request={requestId:randomUUID(),expectedVersion:0,expectedOpportunityVersion:5,expectedOwnerVersion:2,lines};

async function fixture(t){
 const app=express(),audit=[],calls=[];
 const state={role:'staff',allowed:true,liveRole:null,csrf:true,recent:true,actor:identityId,products:structuredClone(rows).reverse(),saved:[],
  opportunity:{currency:'CAD',status:'open',party_status:'active',version:5,owner_version:2}};
 const db={query:async(sql,args)=>{
  calls.push(sql);assert.equal(args[0],tenantId);
  if(sql.includes('/*draft:access*/')){
   assert.match(sql,/module_key='sales'[\s\S]*FOR SHARE/);
   return {rows:[{role:state.liveRole??state.role}]};
  }
  if(sql.includes('/*draft:opportunity*/')){
   assert.equal(args[1],opportunityId);
   return {rows:state.opportunity?[state.opportunity]:[]};
  }
  if(sql.includes('/*draft:request*/'))return {rows:state.saved.filter(row=>row.request_id===args[1])};
  if(sql.includes('/*draft:latest*/'))return {rows:state.saved.slice(0,1)};
  if(sql.includes('/*draft:products*/')){
   assert.match(sql,/ORDER BY product_id FOR SHARE/);
   return {rows:state.products};
  }
  if(sql.includes('/*draft:insert*/')){
   const [,opportunity_id,version,request_id,opportunity_version,owner_version,lineData,total_cents,currency,created_by,created_at,currency_scale]=args;
   const draft={tenant_id:tenantId,opportunity_id,version,request_id,opportunity_version,owner_version,lines:JSON.parse(lineData),total_cents,currency,created_by,created_at,currency_scale};
   state.saved.unshift(draft);
   return {rows:[draft]};
  }
  if(sql.includes('/*draft:list*/')){
   assert.match(sql,/ORDER BY version DESC LIMIT 11/);
   return {rows:state.saved.filter(row=>!args[2]||row.version<args[2]).slice(0,11)};
  }
  assert.fail(sql);
 }};
 app.use(express.json());
 installSalesQuoteDraftRoutes(app,{
  tenantPool:{withTransaction:async(id,fn)=>{assert.equal(id,tenantId);return fn(db);}},
  moduleService:{authorize:async({code},session)=>{assert.equal(code,'sales');assert.equal(session,db);return {allowed:state.allowed};}},
  auditService:{
   assertActor:async(session,tenant,actor,auth)=>{assert.equal(session,db);assert.deepEqual([tenant,actor,auth.identityId],[tenantId,state.actor,state.actor]);},
   recordInTransaction:async(session,entry)=>{assert.equal(session,db);audit.push(entry);}
  },
  clock:()=>new Date(at),
  requireTenantSession:(req,res,next)=>{req.productionSession={tenantId,identityId:state.actor,membership:{role:state.role}};next();},
  requireRecentAuthentication:(req,res,next)=>state.recent?next():res.sendStatus(403),
  requireCsrf:(req,res,next)=>state.csrf?next():res.sendStatus(403)
 });
 app.use((error,req,res,next)=>res.status(error.status||500).json({code:error.code}));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
 const url='http://127.0.0.1:'+server.address().port+'/api/crm/opportunities/'+opportunityId+'/quote-drafts';
 const post=(body=request,suffix='')=>fetch(url+suffix,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
 return {get:(suffix='')=>fetch(url+suffix),post,state,audit,calls};
}

test('draft snapshots keep submitted order, exact totals and original terms after the catalog changes',async t=>{
 const {post,state,audit,calls}=await fixture(t);
 const response=await post();
 assert.equal(response.status,201);
 const saved=await response.json();
 assert.deepEqual(saved,{draft:{opportunityId,version:1,requestId:request.requestId,opportunityVersion:5,ownerVersion:2,
  lines:lines.map((line,i)=>({...line,sku:rows[i].sku,name:rows[i].name,kind:'service',unitPriceCents:i?0:1250,lineTotalCents:i?0:2500})),
  totalCents:2500,currency:'CAD',createdAt:at}});
 assert.match(calls.find(sql=>sql.includes('/*draft:opportunity*/')),/FOR UPDATE OF o/);
 state.products=[];state.opportunity.status='won';
 const again=await post();
 assert.equal(again.status,200);assert.deepEqual(await again.json(),saved);
 for(const change of [{expectedVersion:1},{expectedOwnerVersion:3},{expectedOpportunityVersion:6},{lines:[...lines].reverse()},{lines:[lines[0]]}]){
  assert.equal((await post({...request,...change})).status,409);
 }
 state.actor=randomUUID();
 assert.equal((await post()).status,409);
 assert.equal(audit.length,1);
 const event=audit[0];
 assert.deepEqual([event.targetType,event.targetId,event.action,event.details],['sales_quote_draft',request.requestId,'sales.quote_draft.created',{version:1,lineCount:2}]);
});

test('invalid client prices, duplicate items, quantities and malformed cursor inputs never reach SQL',async t=>{
 const {post,get,calls}=await fixture(t);
 for(const patch of [{currency:'USD'},{totalCents:0},{expectedVersion:-1},{expectedOpportunityVersion:0},{expectedOwnerVersion:0},{lines:[]},
  {lines:Array.from({length:26},()=>({...lines[0],productId:randomUUID()}))},{lines:[lines[0],{...lines[0],productId:lines[0].productId.toUpperCase()}]},
  ...[{unitPriceCents:0},{productVersion:0},{quantity:0},{quantity:10001},{quantity:2.5}].map(change=>({lines:[{...lines[0],...change}]}))])
  assert.equal((await post({...request,...patch})).status,400);
 for(const q of ['?beforeVersion=0','?beforeVersion=1e3','?beforeVersion=2147483648','?tenant=other'])assert.equal((await get(q)).status,400);
 assert.equal((await post(request,'?status=open')).status,400);
 assert.equal(calls.length,0);
});

test('stale opportunity, owner, party, draft revision and catalog references fail before writing',async t=>{
 const {post,state,audit}=await fixture(t);
 for(const patch of [{version:6},{status:'lost'},{party_status:'inactive'},{owner_version:3}]){
  const original=state.opportunity;state.opportunity={...original,...patch};
  assert.equal((await post()).status,409);
  state.opportunity=original;
 }
 for(const patch of [{version:4},{status:'archived'},{currency:'USD'},{product_id:randomUUID()}]){
  state.products=[rows[0],{...rows[1],...patch}];
  assert.equal((await post()).status,409);
 }
 state.products=rows;
 assert.equal((await post({...request,expectedVersion:2})).status,409);
 state.opportunity=null;
 assert.equal((await post()).status,404);
 assert.equal(audit.length,0);
});

test('safe integer boundary is exact per line and across lines',async t=>{
 const {state,post,audit}=await fixture(t);
 const max=String(Number.MAX_SAFE_INTEGER);
 state.products=[{...rows[0],unit_price_cents:max},{...rows[1],unit_price_cents:'1'}];
 assert.equal((await post()).status,400);
 const single={...request,lines:lines.map(item=>({...item,quantity:1}))};
 assert.equal((await post(single)).status,400);
 state.products[1].unit_price_cents='0';
 const response=await post(single);
 assert.equal(response.status,201);assert.equal((await response.json()).draft.totalCents,Number.MAX_SAFE_INTEGER);
 assert.equal(audit.length,1);
});

test('latest 10 revisions page without overlap, preserving read-only viewer access and middleware denials',async t=>{
 const {get,post,state,audit}=await fixture(t);
 assert.equal((await post()).status,201);
 state.saved=Array.from({length:11},(_,i)=>({...state.saved[0],version:11-i}));
 state.role='viewer';
 const page=await get();
 assert.equal(page.status,200);assert.equal(page.headers.get('cache-control'),'no-store');
 const first=await page.json();
 assert.equal(first.hasMore,true);assert.equal(first.drafts.length,10);
 const tail=await (await get('?beforeVersion=2')).json();
 assert.deepEqual(tail.drafts.map(row=>row.version),[1]);assert.equal(tail.hasMore,false);
 assert.equal((await post()).status,403);
 state.role='staff';
 for(const [field,value] of [['liveRole','viewer'],['allowed',false],['csrf',false],['recent',false]]){
  const original=state[field];state[field]=value;
  assert.equal((await post()).status,403);
  state[field]=original;
 }
 assert.equal(audit.length,1);
});

test('later revisions reprice only from active catalog versions and retain historical receipts',async t=>{
 const {post,get,state,audit}=await fixture(t);
 const original=await (await post()).json();
 const changed=state.products.find(item=>item.product_id===lines[0].productId);
 changed.version=4;changed.unit_price_cents='2750';
 const next={...request,requestId:randomUUID(),expectedVersion:1,lines:[{...lines[0],productVersion:4}]};
 const response=await post(next);
 assert.equal(response.status,201);
 const {draft}=await response.json();
 assert.equal(draft.totalCents,5500);
 assert.equal(draft.version,2);
 assert.deepEqual((await (await get()).json()).drafts,[draft,original.draft]);
 assert.deepEqual(await (await post()).json(),original);
 assert.equal(audit.length,2);
});

test('new quote revisions refuse legacy unmarked zero and three digit currencies',async t=>{
 const {post,state,audit}=await fixture(t);
 for(const currency of ['JPY','KWD']){
  state.opportunity.currency=currency;
  state.products=rows.map(item=>({...item,currency}));
  assert.equal((await post()).status,409);
 }
 assert.equal(audit.length,0);
});

for(const [currency,currencyScale] of [['JPY',0],['KWD',3]])test(currency+' drafts match the opportunity and every product scale, including retries',async t=>{
 const {post,get,state,audit}=await fixture(t);
 const input={...request,currencyScale};
 state.opportunity.currency=currency;
 state.products=rows.map(item=>({...item,currency,currency_scale:currencyScale}));
 assert.equal((await post(input)).status,409);
 state.opportunity.currency_scale=currencyScale;
 assert.equal((await post()).status,409);
 state.products[0].currency_scale=null;
 assert.equal((await post(input)).status,409);
 state.products[0].currency_scale=currencyScale;
 const saved=await post(input);
 assert.equal(saved.status,201);
 const {draft}=await saved.json();
 assert.equal(draft.currencyScale,currencyScale);
 assert.equal(draft.currency,currency);
 assert.equal(draft.totalCents,2500);
 assert.ok(draft.lines.every(item=>!('currencyScale' in item)));
 assert.deepEqual((await (await get()).json()).drafts,[draft]);
 assert.equal((await post()).status,409);
 assert.deepEqual(await (await post(input)).json(),{draft});
 assert.equal(audit.length,1);
});
