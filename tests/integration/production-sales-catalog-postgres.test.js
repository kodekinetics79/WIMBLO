import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {createPostgresPool} from '../../server/persistence/index.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));

async function catalog(t,origin,{email,password,secret}){
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const client=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,extraHTTPHeaders:{Origin:origin},maxRedirects:0});
 t.after(()=>client.dispose());
 const {challengeToken}=await (await client.post('/api/auth/login',{data:{email,password}})).json();
 const verified=await client.post('/api/auth/mfa/verify',{data:{challengeToken,code:totp(secret)}});
 assert.equal(verified.status(),200);
 const {csrfToken}=await verified.json();
 const call=async(method,suffix,data,expected)=>{
  const response=await client.fetch('/api/crm/products'+suffix,{method,data,headers:{'X-CSRF-Token':csrfToken}});
  const status=response.status(),body=await response.json();
  if(expected!==null)assert.equal(status,expected,method+' '+suffix+' '+JSON.stringify(body));
  if(status>=500)assert.deepEqual(body,{error:'Internal service error.',code:'INTERNAL_ERROR'});
  else if(status>=400)assert.deepEqual(body,{error:'This could not be done. Refresh the page, check what you entered and try again. If it still fails, ask your workspace owner.',code:'REQUEST_REFUSED'});
  return expected===null?{status,body}:body;
 };
 return {list:(query='',status=200)=>call('GET',query,undefined,status),create:(data,status=201)=>call('POST','',data,status),
  edit:(id,data,status=200)=>call('PATCH','/'+id,data,status)};
}

test('Sales catalog access, writes and audit over production HTTPS and PostgreSQL',async t=>{
 const {accounts,tenantPool,origin,database}=await createProductionHarness(root,cleanup=>t.after(cleanup),{includeStaff:true});
 const {desktop:a,mobile:b}=accounts,{tenantId}=a;
 const [staff,viewer,owner,other]=await Promise.all([a.staff,a.viewer,a.owner,b.owner].map(user=>catalog(t,origin,user)));
 const rows=async(sql,...params)=>(await tenantPool.withTenantSession(tenantId,s=>s.query(sql,[tenantId,...params]))).rows;
 const audit=id=>rows(`SELECT actor_identity_id,action,target_type,details FROM wimblo_platform.sensitive_audit
  WHERE tenant_id=$1 AND target_id=$2 ORDER BY audit_id`,id);
 const item={productId:randomUUID(),sku:'KIT_1',name:'Setup 20% off',kind:'service',unitPriceCents:12345,currency:'USD'};
 const id=item.productId,archive={expectedVersion:1,name:'Revised setup',unitPriceCents:14000,status:'archived'};
 await staff.list('',403);
 await staff.create(item,403);
 const modules=createModuleService({tenantPool});
 const enable=account=>modules.enable({tenantId:account.tenantId,code:'sales',expectedVersion:0,actorIdentityId:account.owner.identityId,reason:'Verify local Sales catalog'});
 const enabled=await enable(a);
 await enable(b);
 await viewer.create(item,403);
 assert.deepEqual(await viewer.list(),{products:[],hasMore:false});
 const created=await staff.create(item),first=created.product;
 assert.deepEqual(first,{...item,status:'active',version:1,createdAt:first.createdAt,updatedAt:first.updatedAt});

 await t.test('exact retries bind the original writer and terms and never repeat the audit',async()=>{
  assert.deepEqual(await staff.create(item,200),created);
  await owner.create(item,409);
  await staff.create({...item,name:'Other name'},409);
  await staff.create({...item,productId:randomUUID()},409);
  assert.deepEqual(await viewer.list(),{products:[first],hasMore:false});
  assert.deepEqual(await audit(id),[{actor_identity_id:a.staff.identityId,action:'sales.product.created',target_type:'sales_product',details:{version:1,status:'active'}}]);
 });

 await t.test('tenant-local SKUs allow independent catalogs and block foreign edits',async()=>{
  assert.deepEqual(await other.list(),{products:[],hasMore:false});
  await other.edit(id,archive,404);
  const foreign={...item,productId:randomUUID(),name:'Separate tenant'};
  const {product}=await other.create(foreign);
  assert.deepEqual(await other.list(),{products:[product],hasMore:false});
  assert.deepEqual(await viewer.list(),{products:[first],hasMore:false});
  assert.deepEqual(await rows('SELECT product_id FROM sales_products WHERE tenant_id<>$1'),[]);
  assert.deepEqual(await rows('SELECT created_by FROM sales_products WHERE tenant_id=$1 AND product_id=$2',id),[{created_by:a.staff.identityId}]);
 });

 await t.test('search treats wildcard characters literally, matches either field and pages by SKU',async()=>{
  const {product}=await owner.create({...item,productId:randomUUID(),sku:'ALPHA-KIT01',name:'Office pack',kind:'product',unitPriceCents:0});
  for(const q of ['_','%','it_1','sETuP'])assert.deepEqual(await viewer.list('?q='+encodeURIComponent(q)),{products:[first],hasMore:false});
  assert.deepEqual(await viewer.list('?q=kit&limit=1&offset=0'),{products:[product],hasMore:true});
  assert.deepEqual(await viewer.list('?q=kit&limit=1&offset=1'),{products:[first],hasMore:false});
  for(const query of ['?status=unknown','?offset=-1','?limit=0','?tenantId='+b.tenantId])await viewer.list(query,400);
 });

 await t.test('invalid inputs and read-only roles cannot alter product identity or price',async()=>{
  await viewer.edit(id,archive,403);
  for(const field of [{sku:'CHANGED'},{kind:'product'},{currency:'CAD'},{unitPriceCents:-1},{unitPriceCents:0.5}]){
   await staff.edit(id,{...archive,...field},400);
  }
  for(const field of [{sku:'BAD SKU'},{unitPriceCents:Number.MAX_SAFE_INTEGER+1},{currency:'ZZZ'},{kind:'other'}]){
   await staff.create({...item,sku:'INVALID',productId:randomUUID(),...field},400);
  }
  assert.deepEqual(await viewer.list('?q=INVALID'),{products:[],hasMore:false});
  assert.equal((await audit(id)).length,1);
 });

 await t.test('archive and restore keep SKU reserved and refuse stale and no-op updates',async()=>{
  const {product:archived}=await staff.edit(id,archive);
  assert.equal(archived.version,2);
  assert.equal(archived.unitPriceCents,14000);
  assert.deepEqual(await viewer.list('?q=KIT_1'),{products:[],hasMore:false});
  assert.deepEqual(await viewer.list('?status=archived'),{products:[archived],hasMore:false});
  await staff.create({...item,productId:randomUUID()},409);
  await staff.create(item,409);
  await owner.edit(id,{...archive,status:'active'},409);
  await owner.edit(id,{...archive,expectedVersion:2},409);
  const {product:restored}=await owner.edit(id,{...archive,expectedVersion:2,status:'active'});
  assert.deepEqual(restored,{...first,name:archive.name,unitPriceCents:14000,version:3,updatedAt:restored.updatedAt});
  assert.deepEqual(await staff.list('?status=archived'),{products:[],hasMore:false});
  assert.deepEqual(await viewer.list('?q=KIT_1'),{products:[restored],hasMore:false});
  assert.deepEqual((await audit(id)).map(row=>[row.actor_identity_id,row.action,row.details]),[
   [a.staff.identityId,'sales.product.created',{version:1,status:'active'}],
   [a.staff.identityId,'sales.product.updated',{version:2,status:'archived'}],
   [a.owner.identityId,'sales.product.updated',{version:3,status:'active'}]
  ]);
 });

 await t.test('two distinct IDs racing for one SKU leave exactly one product and audit event',async()=>{
  const ids=[randomUUID(),randomUUID()];
  const attempts=await Promise.all(ids.map(productId=>staff.create({...item,sku:'RACE',productId},null)));
  assert.deepEqual(attempts.map(r=>r.status).sort(),[201,409]);
  const winner=attempts.find(r=>r.status===201).body.product;
  assert.deepEqual(await viewer.list('?q=RACE'),{products:[winner],hasMore:false});
  assert.ok(ids.includes(winner.productId));
  assert.equal((await audit(winner.productId)).length,1);
  assert.deepEqual(await audit(ids.find(id=>id!==winner.productId)),[]);
 });

 await t.test('concurrent identical creates replay, and competing price edits commit one version',async()=>{
  const productId=randomUUID(),input={...item,productId,sku:'SIMULTANEOUS'};
  const pair=await Promise.all([staff.create(input,null),staff.create(input,null)]);
  assert.deepEqual(pair.map(r=>r.status).sort(),[200,201]);
  assert.deepEqual(pair[0].body,pair[1].body);
  const edit=unitPriceCents=>staff.edit(productId,{name:input.name,status:'active',expectedVersion:1,unitPriceCents},null);
  const attempts=await Promise.all([edit(100),edit(200)]);
  assert.deepEqual(attempts.map(r=>r.status).sort(),[200,409]);
  const winner=attempts.find(r=>r.status===200).body.product;
  assert.equal(winner.version,2);
  assert.deepEqual(await viewer.list('?q=SIMULTANEOUS'),{products:[winner],hasMore:false});
  assert.deepEqual((await audit(productId)).map(row=>row.details.version),[1,2]);
 });

 await t.test('an unavailable audit sink rolls back both creation and price changes',async()=>{
  const url=localDatabaseUrl();url.pathname='/'+database;
  const db=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1});
  try{
   await db.withAdminSession(async s=>{
    await s.query(`CREATE FUNCTION reject_catalog_audit() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN IF NEW.action LIKE 'sales.product.%' THEN RAISE EXCEPTION 'Synthetic catalog audit failure'; END IF; RETURN NEW; END $$`);
    await s.query('CREATE TRIGGER reject_catalog_audit BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION reject_catalog_audit()');
   });
   const before=await staff.list(),failedId=randomUUID();
   const state=()=>rows('SELECT * FROM sales_products WHERE tenant_id=$1 ORDER BY product_id');
   const saved=await state();
   for(const result of [await staff.create({...item,sku:'ROLLBACK',productId:failedId},null),await staff.edit(id,{...archive,expectedVersion:3,unitPriceCents:1},null)]){
    assert.ok([500,503].includes(result.status));
   }
   assert.deepEqual(await state(),saved);
   assert.deepEqual(await staff.list(),before);
   assert.deepEqual(await audit(failedId),[]);
   assert.equal((await audit(id)).length,3);
  }finally{
   try{await db.withAdminSession(async s=>{
    await s.query('DROP TRIGGER IF EXISTS reject_catalog_audit ON wimblo_platform.sensitive_audit');
    await s.query('DROP FUNCTION IF EXISTS reject_catalog_audit()');
   });}
   finally{await db.end();}
  }
 });

 await t.test('suspension preserves reads but blocks writes, and disabling removes catalog access',async()=>{
  const scope={tenantId,code:'sales',reason:'Verify Sales lifecycle'};
  const paused=await modules.suspend({...scope,expectedVersion:enabled.version});
  assert.equal((await viewer.list('?q=KIT_1')).products.length,1);
  await owner.edit(id,{...archive,expectedVersion:3},403);
  const retiring=await modules.beginRetirement({...scope,expectedVersion:paused.version,dependencyReview:true,exportReview:true});
  await modules.disable({...scope,expectedVersion:retiring.version});
  await owner.list('',403);
  await owner.create({...item,productId:randomUUID(),sku:'DISABLED'},403);
 });
});
