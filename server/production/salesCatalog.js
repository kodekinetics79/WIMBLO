import {z} from 'zod';
import {PERSISTENCE_CODES as codes,persistenceFail} from '../persistence/contract.js';

import {isSalesCurrency} from '../../shared/salesMoney.js';
const writers=['owner','admin','staff'],readers=[...writers,'viewer'];
const id=z.string().uuid().toLowerCase();
const text=z.string().regex(/^[^\u0000-\u001f\u007f-\u009f]*$/u).refine(value=>value.isWellFormed()).trim().max(160);
const terms={currencyScale:z.union([z.literal(0),z.literal(3)]).optional(),name:text.min(1),unitPriceCents:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)};
const status=z.enum(['active','archived']);
const create=z.object({
 productId:id,sku:z.string().regex(/^[A-Z0-9][A-Z0-9._-]{0,63}$/),...terms,
 kind:z.enum(['product','service']),currency:z.string()
}).strict().refine(input=>isSalesCurrency(input.currency,input.currencyScale));
const edit=z.object({...terms,status,expectedVersion:z.number().int().positive()}).strict();
const query=z.object({
 status:status.default('active'),q:text.default(''),
 limit:z.string().regex(/^(?:[1-9][0-9]?|100)$/).transform(Number).default(20),
 offset:z.string().regex(/^(?:0|[1-9][0-9]{0,15})$/).transform(Number).refine(Number.isSafeInteger).default(0)
}).strict();
const empty=z.object({}).strict();
const invalid=()=>persistenceFail(codes.INVALID,'Invalid catalog request.');
const denied=()=>persistenceFail(codes.ISOLATION,'Sales catalog access is unavailable.');
const conflict=()=>persistenceFail(codes.CONFLICT,'The product changed or its ID or SKU is already in use.');
function parse(schema,value){
 const result=schema.safeParse(value);
 if(!result.success)invalid();
 return result.data;
}

const fields='product_id,sku,name,kind,unit_price_cents,currency,currency_scale,status,version,created_at,updated_at';
const present=row=>({
 productId:row.product_id,sku:row.sku,name:row.name,kind:row.kind,
 unitPriceCents:Number(row.unit_price_cents),currency:row.currency,status:row.status,
 ...(row.currency_scale===0||row.currency_scale===3?{currencyScale:row.currency_scale}:{}),
 version:Number(row.version),createdAt:row.created_at,updatedAt:row.updated_at
});

async function current(db,tenantId,productId){
 const {rows:[row]}=await db.query(
  '/*catalog:current*/ SELECT '+fields+',created_by FROM sales_products WHERE tenant_id=$1 AND product_id=$2 FOR UPDATE',
  [tenantId,productId]);
 return row;
}

export function installSalesCatalogRoutes(app,{
 tenantPool,moduleService,auditService,clock=()=>new Date(),requireTenantSession,requireCsrf,requireRecentAuthentication
}){
 if(!tenantPool?.withTransaction||!moduleService?.authorize||!auditService?.assertActor||!auditService?.recordInTransaction)
  throw new TypeError('Sales catalog requires tenant transactions, authorization and audit.');

 const path='/api/crm/products',writes=[requireTenantSession,requireCsrf,requireRecentAuthentication];
 const now=()=>new Date(clock()).toISOString();
 const run=(req,action,execute)=>{
  const auth=req.productionSession;
  const role=auth?.membership?.role;
  if(!(action==='write'?writers:readers).includes(role))denied();
  const {tenantId,identityId:actorIdentityId}=auth;
  return tenantPool.withTransaction(tenantId,async db=>{
   await auditService.assertActor(db,tenantId,actorIdentityId,auth);
   // Lock the Sales state and verify the current tenant, Core and member role
   // in this transaction. Suspended and retiring modules retain read access.
   const {rows:[access]}=await db.query(
    "/*catalog:access*/ SELECT public.wimblo_crm_customization_role($2::uuid) AS role "+
    "FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key='sales' "+
    "AND (state='enabled' OR ($3='read' AND state IN ('suspended','retiring'))) FOR SHARE",
    [tenantId,actorIdentityId,action]);
   if(access?.role!==role||!(await moduleService.authorize({tenantId,code:'sales',action},db))?.allowed)denied();
   const audit=(event,product)=>auditService.recordInTransaction(db,{
    auditSession:auth,tenantId,actorIdentityId,action:event,targetType:'sales_product',targetId:product.productId,
    details:{status:product.status,version:product.version}
   });
   return execute(db,{tenantId,actorIdentityId,audit});
  });
 };

 app.get(path,requireTenantSession,requireRecentAuthentication,async(req,res)=>{
  const {status,q,limit,offset}=parse(query,req.query);
  const result=await run(req,'read',async(db,{tenantId})=>{
   const {rows}=await db.query(
    '/*catalog:list*/ SELECT '+fields+' FROM sales_products WHERE tenant_id=$1 AND status=$2 '+
    'AND (strpos(lower(sku),lower($3))>0 OR strpos(lower(name),lower($3))>0) '+
    'ORDER BY sku,product_id LIMIT $4 OFFSET $5',[tenantId,status,q,limit+1,offset]);
   return {products:rows.slice(0,limit).map(present),hasMore:rows.length>limit};
  });
  res.set('Cache-Control','no-store').json(result);
 });

 app.post(path,...writes,async(req,res)=>{
  parse(empty,req.query);
  if(!req.is('application/json'))invalid();
  const input=parse(create,req.body);
  const {productId,sku,name,kind,unitPriceCents,currency,currencyScale}=input;
  const result=await run(req,'write',async(db,{tenantId,actorIdentityId,audit})=>{
   const {rows:[saved]}=await db.query(
    '/*catalog:create*/ INSERT INTO sales_products(tenant_id,product_id,sku,name,kind,unit_price_cents,currency,created_by,created_at,updated_at,currency_scale) '+
    'VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$10) ON CONFLICT DO NOTHING RETURNING '+fields,
    [tenantId,productId,sku,name,kind,unitPriceCents,currency,actorIdentityId,now(),currencyScale??null]);
   if(!saved){
    const prior=await current(db,tenantId,productId);
    if(!prior||prior.created_by!==actorIdentityId||Number(prior.version)!==1||prior.status!=='active'||
       prior.product_id!==productId||prior.sku!==sku||prior.name!==name||prior.kind!==kind||
       Number(prior.unit_price_cents)!==unitPriceCents||prior.currency!==currency||
       (prior.currency_scale??2)!==(currencyScale??2))conflict();
    return {product:present(prior),created:false};
   }
   const product=present(saved);
   await audit('sales.product.created',product);
   return {product,created:true};
  });
  res.set('Cache-Control','no-store').status(result.created?201:200).json({product:result.product});
 });

 app.patch(path+'/:productId',...writes,async(req,res)=>{
  parse(empty,req.query);
  if(!req.is('application/json'))invalid();
  const productId=parse(id,req.params.productId);
  const {name,unitPriceCents,status,expectedVersion,currencyScale}=parse(edit,req.body);
  const product=await run(req,'write',async(db,{tenantId,audit})=>{
   const prior=await current(db,tenantId,productId);
   if(!prior)persistenceFail(codes.NOT_FOUND,'Product was not found.');
   if(!isSalesCurrency(prior.currency,prior.currency_scale)||(prior.currency_scale??2)!==(currencyScale??2))invalid();
   if(Number(prior.version)!==expectedVersion)conflict();
   if(prior.name===name&&Number(prior.unit_price_cents)===unitPriceCents&&prior.status===status)
    persistenceFail(codes.CONFLICT,'The product already has these values.');
   const {rows:[saved]}=await db.query(
    '/*catalog:update*/ UPDATE sales_products SET name=$4,unit_price_cents=$5,status=$6,version=version+1,updated_at=$7 '+
    'WHERE tenant_id=$1 AND product_id=$2 AND version=$3 RETURNING '+fields,
    [tenantId,productId,expectedVersion,name,unitPriceCents,status,now()]);
   if(!saved)conflict();
   const updated=present(saved);
   await audit('sales.product.updated',updated);
   return updated;
  });
  res.set('Cache-Control','no-store').json({product});
 });
}
