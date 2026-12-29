import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));

async function login(t,origin,{email,password,secret}){
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const client=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,extraHTTPHeaders:{Origin:origin},maxRedirects:0});
 t.after(()=>client.dispose());
 const challenge=await client.post('/api/auth/login',{data:{email,password}});
 const {challengeToken}=await challenge.json();
 const verified=await client.post('/api/auth/mfa/verify',{data:{challengeToken,code:totp(secret)}});
 assert.equal(verified.status(),200);
 const {csrfToken}=await verified.json();
 return async(path,data,expected=200,method=data?'POST':'GET')=>{
  const response=await client.fetch('/api/crm/'+path,{method,data,headers:{'X-CSRF-Token':csrfToken}});
  const body=await response.json();
  if(expected!==null)assert.equal(response.status(),expected,path+' '+JSON.stringify(body));
  if(response.status()>=400)assert.deepEqual(body,{error:'This could not be done. Refresh the page, check what you entered and try again. If it still fails, ask your workspace owner.',code:'REQUEST_REFUSED'});
  return expected===null?{status:response.status(),body}:body;
 };
}

test('internal Sales quote drafts use versioned catalog and opportunity snapshots over HTTPS and PostgreSQL',async t=>{
 const {accounts,tenantPool,origin,database}=await createProductionHarness(root,cleanup=>t.after(cleanup),{includeStaff:true});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [staff,viewer,owner,other]=await Promise.all([a.staff,a.viewer,a.owner,b.owner].map(user=>login(t,origin,user)));
 const modules=createModuleService({tenantPool});
 const enable=account=>modules.enable({tenantId:account.tenantId,code:'sales',expectedVersion:0,actorIdentityId:account.owner.identityId,reason:'Verify local Sales quote drafts'});
 const enabled=await enable(a);
 await enable(b);
 const rows=async(sql,...params)=>(await tenantPool.withTenantSession(tenantId,s=>s.query(sql,[tenantId,...params]))).rows;
 const stages=['Discovery','Review','Won','Lost'].map((name,i)=>({
  name,stageId:randomUUID(),position:i+1,kind:['open','open','won','lost'][i],probability:[10,65,100,0][i]
 }));
 const {pipeline}=await staff('pipelines/default',{name:'Sales',stages},201);
 const {party}=await staff('people',{firstName:'Quinn',lastName:'Sample',displayName:'Quinn Sample'},201);
 async function opportunity(){
  const terms={currency:'USD',probability:20,expectedCloseDate:'2027-08-01'};
  const {lead}=await staff('leads',{...terms,partyId:party.partyId,pipelineId:pipeline.pipelineId,stageId:stages[0].stageId,
   source:'Referral',expectedValueCents:8500,ownerIdentityId:a.staff.identityId},201);
  return (await staff('leads/'+lead.leadId+'/convert',{...terms,name:'Installation',expectedVersion:1},201)).opportunity.opportunityId;
 }
 const add=async(sku,unitPriceCents,kind='product',currency='USD',actor=staff)=>(await actor('products',{
  productId:randomUUID(),sku,name:sku+' item',kind,currency,unitPriceCents
 },201)).product;
 const line=(product,quantity=1)=>({productId:product.productId,productVersion:product.version,quantity});
 const path=id=>'opportunities/'+id+'/quote-drafts';
 const command=(lines,expectedVersion=0)=>({requestId:randomUUID(),expectedVersion,expectedOpportunityVersion:1,expectedOwnerVersion:1,lines});
 const kit=await add('KIT',327),service=await add('INSTALL',1999,'service');
 const id=await opportunity(),route=path(id),input=command([line(kit,2),line(service,3)]);
 await viewer(route,input,403);
 await other(route,undefined,404);
 await other(route,input,404);
 assert.deepEqual(await viewer(route),{drafts:[],hasMore:false});
 const first=await staff(route,input,201);
 assert.deepEqual(first.draft,{opportunityId:id,version:1,requestId:input.requestId,opportunityVersion:1,ownerVersion:1,
  currency:'USD',totalCents:6651,createdAt:first.draft.createdAt,lines:[
   {...line(kit,2),name:kit.name,sku:kit.sku,kind:'product',unitPriceCents:327,lineTotalCents:654},
   {...line(service,3),name:service.name,sku:service.sku,kind:'service',unitPriceCents:1999,lineTotalCents:5997}
  ]});
 assert.ok(Number.isFinite(Date.parse(first.draft.createdAt)));

 const audit=()=>rows(`SELECT actor_identity_id,action,target_type,target_id,details FROM wimblo_platform.sensitive_audit
  WHERE tenant_id=$1 AND action='sales.quote_draft.created' ORDER BY audit_id`);
 await t.test('replays bind request, writer and ordered selections without repeating the audit',async()=>{
  assert.deepEqual(await staff(route,input),first);
  await owner(route,input,409);
  await staff(route,{...input,lines:[...input.lines].reverse()},409);
  await staff(route,{...input,requestId:randomUUID()},409);
  await staff(path(await opportunity()),input,409);
  assert.deepEqual(await viewer(route),{drafts:[first.draft],hasMore:false});
  assert.deepEqual(await audit(),[{actor_identity_id:a.staff.identityId,action:'sales.quote_draft.created',
   target_type:'sales_quote_draft',target_id:input.requestId,details:{version:1,lineCount:2}}]);
 });

 await t.test('client prices, invalid quantities, overflow and mismatched products leave no partial revision',async()=>{
  const huge=await add('LARGE',Number.MAX_SAFE_INTEGER),foreign=await add('REMOTE',12,'product','USD',other),euro=await add('EURO',300,'product','EUR');
  for(const lines of [[],[line(kit),line(kit)],[line(kit,0)],[line(kit,10001)],[line(kit,1.5)],[{...line(kit),unitPriceCents:1}],
   Array.from({length:26},()=>({...line(kit),productId:randomUUID()})),[line(huge,2)],[line(huge),line(kit)]]){
   await staff(route,command(lines,1),400);
  }
  await staff(route,{...command([line(kit)],1),totalCents:1},400);
  for(const bad of [line(euro),line(foreign),{...line(kit),productVersion:2}]){
   await staff(route,command([line(service),bad],1),409);
  }
  assert.deepEqual(await viewer(route),{drafts:[first.draft],hasMore:false});
  assert.equal((await audit()).length,1);
 });

 await t.test('catalog edits and archiving cannot reprice or relabel saved drafts',async()=>{
  const update={expectedVersion:1,name:'Repriced kit',unitPriceCents:400,status:'active'};
  const {product}=await staff('products/'+kit.productId,update,200,'PATCH');
  await staff(route,command([line(kit)],1),409);
  const {draft:second}=await staff(route,command([line(product,2)],1),201);
  assert.equal(second.version,2);
  assert.equal(second.totalCents,800);
  assert.equal(second.lines[0].name,update.name);
  const {product:archived}=await staff('products/'+kit.productId,{...update,status:'archived',expectedVersion:2},200,'PATCH');
  await staff(route,command([line(archived)],2),409);
  assert.deepEqual(await viewer(route),{drafts:[second,first.draft],hasMore:false});
  assert.deepEqual(await staff(route,input),first,'the original receipt survives catalog and revision changes');
  assert.deepEqual(await rows('SELECT amount_cents::integer AS amount,version FROM opportunities WHERE tenant_id=$1 AND opportunity_id=$2',id),
   [{amount:8500,version:1}]);
 });


 await t.test('PostgreSQL refuses draft mutation and a copied snapshot with a false total',async()=>{
  const base=localDatabaseUrl();base.pathname='/'+database;
  const db=createPostgresPool({connectionString:base.toString(),max:1,acquireAttempts:1});
  const saved=()=>rows('SELECT * FROM sales_quote_drafts WHERE tenant_id=$1 AND opportunity_id=$2 ORDER BY version',id);
  const before=await saved();
  assert.equal(before.length,2);
  assert.equal(before[0].created_by,a.staff.identityId);
  const lines=before[0].lines;
  assert.ok(Array.isArray(lines));
  assert.deepEqual(lines,first.draft.lines);
  const refuse=(pool,sql,code,...params)=>assert.rejects(()=>pool.withTransaction(tenantId,s=>s.query(sql,[tenantId,id,...params])),e=>e.detail?.pgCode===code);
  try{
   for(const mutation of ['UPDATE sales_quote_drafts SET total_cents=total_cents','DELETE FROM sales_quote_drafts']){
    const sql=mutation+' WHERE tenant_id=$1 AND opportunity_id=$2 AND version=1';
    await refuse(tenantPool,sql,'42501');
    await refuse(db,sql,'23514');
   }
   const insert=`INSERT INTO sales_quote_drafts(tenant_id,opportunity_id,version,request_id,opportunity_version,owner_version,
      lines,total_cents,currency,created_by,created_at)
     SELECT tenant_id,opportunity_id,3,gen_random_uuid(),opportunity_version,owner_version,
      $3::jsonb,$4,currency,created_by,created_at FROM sales_quote_drafts
     WHERE tenant_id=$1 AND opportunity_id=$2 AND version=1`;
   const total=first.draft.totalCents;
   await refuse(db,insert,'23514',JSON.stringify(lines),total+1);
   for(const invalid of [lines[0],[{...lines[0],quantity:'2'},lines[1]],[{...lines[0],extra:true},lines[1]],
    [lines[0],{...lines[1],productId:lines[0].productId}],[{...lines[0],lineTotalCents:0},lines[1]]]){
    await refuse(db,insert,'23514',JSON.stringify(invalid),total);
   }
   assert.deepEqual(await saved(),before);
   const foreign=await tenantPool.withTenantSession(b.tenantId,s=>s.query('SELECT request_id FROM sales_quote_drafts WHERE tenant_id=$1',[tenantId]));
   assert.equal(foreign.rowCount,0);
  }finally{await db.end();}
 });

 await t.test('competing revisions have one winner and simultaneous retries return one saved draft',async()=>{
  const opportunityId=await opportunity(),url=path(opportunityId),body=command([line(service)]);
  const pair=await Promise.all([staff(url,body,null),staff(url,body,null)]);
  assert.deepEqual(pair.map(r=>r.status).sort(),[200,201]);
  assert.deepEqual(pair[0].body,pair[1].body);
  const attempts=await Promise.all([2,3].map(quantity=>staff(url,command([line(service,quantity)],1),null)));
  assert.deepEqual(attempts.map(r=>r.status).sort(),[201,409]);
  const winner=attempts.find(r=>r.status===201).body.draft;
  assert.deepEqual(await viewer(url),{drafts:[winner,pair[0].body.draft],hasMore:false});
  const events=(await audit()).map(e=>e.target_id);
  for(const draft of [winner,pair[0].body.draft])assert.equal(events.filter(key=>key===draft.requestId).length,1);
 });

 await t.test('history uses an exclusive revision cursor even when another draft is saved',async()=>{
  const url=path(await opportunity()),all=[];
  const save=async()=>all.unshift((await staff(url,command([line(service,all.length+1)],all.length),201)).draft);
  for(let i=0;i<11;i++)await save();
  const firstPage=await viewer(url);
  assert.deepEqual(firstPage,{drafts:all.slice(0,10),hasMore:true});
  await save();
  assert.deepEqual(await viewer(url+'?beforeVersion='+firstPage.drafts.at(-1).version),{drafts:all.slice(11),hasMore:false});
  await viewer(url+'?beforeVersion=-1',undefined,400);
  await viewer(url+'?tenantId='+b.tenantId,undefined,400);
 });

 await t.test('current ownership, opportunity version and open status are checked for every new draft',async()=>{
  const deal=await opportunity(),url=path(deal),stage='opportunities/'+deal+'/stage';
  await owner('subjects/'+deal+'/owner',{newOwnerIdentityId:a.owner.identityId,expectedVersion:1},200,'PATCH');
  await staff(url,command([line(service)]),409);
  await staff(stage,{stageId:stages[1].stageId,expectedVersion:1,expectedOwnerVersion:2});
  await staff(url,{...command([line(service)]),expectedOwnerVersion:2},409);
  const {draft}=await owner(url,{...command([line(service)]),expectedOwnerVersion:2,expectedOpportunityVersion:2},201);
  assert.equal(draft.opportunityVersion,2);
  assert.equal(draft.ownerVersion,2);
  await staff(stage,{stageId:stages[2].stageId,expectedVersion:2,expectedOwnerVersion:2});
  await staff(url,{...command([line(service)],1),expectedOwnerVersion:2,expectedOpportunityVersion:3},409);
  assert.deepEqual(await viewer(url),{drafts:[draft],hasMore:false});
 });

 await t.test('an inactive party and disabled Sales block new drafts',async()=>{
  const url=path(await opportunity());
  await owner('parties/'+party.partyId,{expectedVersion:1,status:'inactive'},200,'PATCH');
  await staff(url,command([line(service)]),409);
  const scope={tenantId,code:'sales',reason:'Verify internal draft access'};
  const retiring=await modules.beginRetirement({...scope,expectedVersion:enabled.version,dependencyReview:true,exportReview:true});
  await modules.disable({...scope,expectedVersion:retiring.version});
  await staff(route,undefined,403);
  await staff(route,input,403);
 });
});
