import {z} from 'zod';
import {PERSISTENCE_CODES as codes,persistenceFail} from '../persistence/contract.js';
import {isSalesCurrency} from '../../shared/salesMoney.js';

const writers=['owner','admin','staff'],readers=[...writers,'viewer'];
const id=z.string().uuid().toLowerCase();
const maxVersion=2147483647;
const version=z.number().int().positive().max(maxVersion);
const page=z.object({
 beforeVersion:z.string().regex(/^[1-9][0-9]{0,9}$/).transform(Number).pipe(version).optional()
}).strict();
const line=z.object({productId:id,productVersion:version,quantity:z.number().int().min(1).max(10000)}).strict();
const create=z.object({
 requestId:id,expectedVersion:z.number().int().min(0).max(maxVersion-1),
 expectedOpportunityVersion:version,expectedOwnerVersion:version,
 currencyScale:z.union([z.literal(0),z.literal(3)]).optional(),
 lines:z.array(line).min(1).max(25).refine(items=>new Set(items.map(item=>item.productId)).size===items.length)
}).strict();
const denied=()=>persistenceFail(codes.ISOLATION,'Sales quote drafts are unavailable.');
const conflict=()=>persistenceFail(codes.CONFLICT,'The opportunity, quote draft or catalog changed. Reload before saving.');
const invalid=()=>persistenceFail(codes.INVALID,'Check the quote draft fields and quantities.');
const parse=(schema,value)=>{
 const result=schema.safeParse(value);
 if(!result.success)invalid();
 return result.data;
};

const fields='opportunity_id,version,request_id,opportunity_version,owner_version,lines,total_cents,currency,currency_scale,created_at';
const present=row=>({
 opportunityId:row.opportunity_id,version:Number(row.version),requestId:row.request_id,
 opportunityVersion:Number(row.opportunity_version),ownerVersion:Number(row.owner_version),
 lines:row.lines.map(({productId,productVersion,sku,name,kind,unitPriceCents,quantity,lineTotalCents})=>
  ({productId,productVersion,sku,name,kind,unitPriceCents,quantity,lineTotalCents})),
 ...(row.currency_scale===0||row.currency_scale===3?{currencyScale:row.currency_scale}:{}),
 totalCents:Number(row.total_cents),currency:row.currency,createdAt:row.created_at
});

function originalReceipt(row,actor,opportunityId,input){
 if(!isSalesCurrency(row.currency,row.currency_scale)||(row.currency_scale??2)!==(input.currencyScale??2)||
    row.created_by!==actor||row.opportunity_id!==opportunityId||row.request_id!==input.requestId||
    Number(row.version)!==input.expectedVersion+1||Number(row.opportunity_version)!==input.expectedOpportunityVersion||
    Number(row.owner_version)!==input.expectedOwnerVersion||row.lines.length!==input.lines.length)conflict();
 for(const [index,item] of input.lines.entries()){
  const original=row.lines[index];
  if(original.productId!==item.productId||original.productVersion!==item.productVersion||original.quantity!==item.quantity)conflict();
 }
 return {draft:present(row),created:false};
}

async function snapshot(db,tenantId,currency,currencyScale,items){
 // Lock by product ID in a consistent order, then restore the submitted order.
 const {rows}=await db.query(
  '/*draft:products*/ SELECT product_id,version,sku,name,kind,unit_price_cents,currency,currency_scale,status FROM sales_products '+
  'WHERE tenant_id=$1 AND product_id=ANY($2::uuid[]) ORDER BY product_id FOR SHARE',
  [tenantId,items.map(item=>item.productId)]);
 const byId=new Map(rows.map(product=>[product.product_id,product]));
 let total=0n;
 const lines=items.map(({productId,productVersion,quantity})=>{
  const product=byId.get(productId);
  if(!product||Number(product.version)!==productVersion||product.status!=='active'||product.currency!==currency||
     (product.currency_scale??2)!==(currencyScale??2))conflict();
  const price=BigInt(product.unit_price_cents),subtotal=price*BigInt(quantity);
  total+=subtotal;
  if(price<0n||total>BigInt(Number.MAX_SAFE_INTEGER))persistenceFail(codes.INVALID,'The quote total exceeds the supported amount.');
  return {productId,productVersion,sku:product.sku,name:product.name,kind:product.kind,
   unitPriceCents:Number(price),quantity,lineTotalCents:Number(subtotal)};
 });
 return {lines,totalCents:Number(total)};
}

export function installSalesQuoteDraftRoutes(app,{
 tenantPool,moduleService,auditService,clock=()=>new Date(),requireTenantSession,requireCsrf,requireRecentAuthentication
}){
 if(!tenantPool?.withTransaction||!moduleService?.authorize||!auditService?.assertActor||!auditService?.recordInTransaction)
  throw new TypeError('Quote drafts require tenant transactions, authorization and audit.');

 const path='/api/crm/opportunities/:opportunityId/quote-drafts';
 function run(req,action,execute){
  const auth=req.productionSession,role=auth?.membership?.role,write=action==='write';
  if(!(write?writers:readers).includes(role))denied();
  const opportunityId=parse(id,req.params.opportunityId);
  const {tenantId,identityId:actorIdentityId}=auth;
  return tenantPool.withTransaction(tenantId,async db=>{
   await auditService.assertActor(db,tenantId,actorIdentityId,auth);
   const {rows:[access]}=await db.query(
    "/*draft:access*/ SELECT public.wimblo_crm_customization_role($2::uuid) AS role "+
    "FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key='sales' "+
    "AND (state='enabled' OR ($3='read' AND state IN ('suspended','retiring'))) FOR SHARE",
    [tenantId,actorIdentityId,action]);
   if(access?.role!==role||!(await moduleService.authorize({tenantId,code:'sales',action},db))?.allowed)denied();
   // Serialize new revisions on the existing opportunity even before revision 1.
   const {rows:[opportunity]}=await db.query(
    '/*draft:opportunity*/ SELECT o.status,o.currency,o.currency_scale,o.version,c.version AS owner_version,p.status AS party_status '+
    'FROM opportunities o JOIN crm_subjects c ON c.tenant_id=o.tenant_id AND c.subject_id=o.opportunity_id AND c.opportunity_id=o.opportunity_id '+
    'AND c.owner_identity_id IS NOT DISTINCT FROM o.owner_identity_id '+
    'JOIN parties p ON p.tenant_id=o.tenant_id AND p.party_id=o.party_id WHERE o.tenant_id=$1 AND o.opportunity_id=$2'+
    (write?' FOR UPDATE OF o FOR SHARE OF c,p':''),[tenantId,opportunityId]);
   if(!opportunity)persistenceFail(codes.NOT_FOUND,'Opportunity was not found.');
   return execute(db,{tenantId,actorIdentityId,opportunityId,opportunity});
  });
 }

 app.get(path,requireTenantSession,requireRecentAuthentication,async(req,res)=>{
  const {beforeVersion}=parse(page,req.query);
  const result=await run(req,'read',async(db,{tenantId,opportunityId})=>{
   const {rows}=await db.query(
    '/*draft:list*/ SELECT '+fields+' FROM sales_quote_drafts WHERE tenant_id=$1 AND opportunity_id=$2 '+
    'AND ($3::integer IS NULL OR version<$3) ORDER BY version DESC LIMIT 11',[tenantId,opportunityId,beforeVersion??null]);
   return {drafts:rows.slice(0,10).map(present),hasMore:rows.length>10};
  });
  res.set('Cache-Control','no-store').json(result);
 });

 app.post(path,requireTenantSession,requireCsrf,requireRecentAuthentication,async(req,res)=>{
  if(!req.is('application/json')||Object.keys(req.query).length)invalid();
  const input=parse(create,req.body);
  const result=await run(req,'write',async(db,{tenantId,actorIdentityId,opportunityId,opportunity})=>{
   // A retry reads the immutable revision, even after the catalog or opportunity changes.
   const {rows:[existing]}=await db.query(
    '/*draft:request*/ SELECT '+fields+',created_by FROM sales_quote_drafts WHERE tenant_id=$1 AND request_id=$2',
    [tenantId,input.requestId]);
   if(existing)return originalReceipt(existing,actorIdentityId,opportunityId,input);

   if(!isSalesCurrency(opportunity.currency,opportunity.currency_scale)||(opportunity.currency_scale??2)!==(input.currencyScale??2)||
      opportunity.status!=='open'||opportunity.party_status!=='active'||
      Number(opportunity.version)!==input.expectedOpportunityVersion||Number(opportunity.owner_version)!==input.expectedOwnerVersion)conflict();
   const {rows:[latest]}=await db.query(
    '/*draft:latest*/ SELECT version FROM sales_quote_drafts WHERE tenant_id=$1 AND opportunity_id=$2 ORDER BY version DESC LIMIT 1',
    [tenantId,opportunityId]);
   if(Number(latest?.version??0)!==input.expectedVersion)conflict();
   const {lines,totalCents}=await snapshot(db,tenantId,opportunity.currency,opportunity.currency_scale,input.lines);
   const {rows:[saved]}=await db.query(
    '/*draft:insert*/ INSERT INTO sales_quote_drafts(tenant_id,opportunity_id,version,request_id,opportunity_version,owner_version,lines,total_cents,currency,created_by,created_at,currency_scale) '+
    'VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING RETURNING '+fields,
    [tenantId,opportunityId,input.expectedVersion+1,input.requestId,input.expectedOpportunityVersion,input.expectedOwnerVersion,
     JSON.stringify(lines),totalCents,opportunity.currency,actorIdentityId,new Date(clock()).toISOString(),opportunity.currency_scale??null]);
   if(!saved)conflict();
   const draft=present(saved);
   await auditService.recordInTransaction(db,{
    auditSession:req.productionSession,tenantId,actorIdentityId,action:'sales.quote_draft.created',
    targetType:'sales_quote_draft',targetId:input.requestId,details:{version:draft.version,lineCount:lines.length}
   });
   return {draft,created:true};
  });
  res.set('Cache-Control','no-store').status(result.created?201:200).json({draft:result.draft});
 });
}
