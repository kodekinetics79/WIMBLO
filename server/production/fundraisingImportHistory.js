import {z} from 'zod';
import {PERSISTENCE_CODES as codes,persistenceFail} from '../persistence/contract.js';
import {assertUuid,MAX_ALLOCATIONS} from './fundraisingRules.js';

const invalid=()=>persistenceFail(codes.INVALID,'Invalid import history page.');
const incomplete=()=>persistenceFail(codes.CONFLICT,'The batch could not be reconciled with the gift ledger.');
const id=z.string().uuid(),name=z.string().min(1);
const money=z.number().int().positive();
const allocation=z.object({designationId:id,name,amountCents:money});
const validAllocations=(items,amount,min=1)=>Array.isArray(items)&&items.length>=min&&items.length<=MAX_ALLOCATIONS&&
 new Set(items.map(a=>a.designationId)).size===items.length&&
 items.every(a=>id.safeParse(a.designationId).success&&typeof a.name==='string'&&a.name.trim()&&Number.isSafeInteger(a.amountCents)&&a.amountCents>0)&&
 items.reduce((sum,a)=>sum+a.amountCents,0)===amount;
const originalAllocations=row=>row.allocations??[{designationId:row.designationId,name:row.designationName,amountCents:row.amountCents}];
// Whitelist the public original data at every level. The stored receipt also
// contains a review token which is private to the original import protocol.
const originalSchema=z.object({
 giftIds:z.array(id).min(1).max(100),receiptCount:z.literal(0),
 rows:z.array(z.object({
  externalRef:name,partyId:id,donorName:name,giftDate:z.iso.date(),amountCents:money,paymentMethod:name,
  designationId:id.optional(),designationName:name.optional(),allocations:z.array(allocation).optional(),
  pledgeId:id.nullable(),campaignId:id.optional(),campaignName:name.optional()
 }).refine(row=>(row.campaignId===undefined)===(row.campaignName===undefined)&&
  (row.allocations===undefined?row.designationId!==undefined&&row.designationName!==undefined:
   row.designationId===undefined&&row.designationName===undefined&&row.pledgeId===null&&
   validAllocations(row.allocations,row.amountCents,2)&&
   row.allocations.every((a,i,all)=>i===0||all[i-1].designationId<a.designationId)))),
 designations:z.array(allocation),
 pledges:z.array(z.object({pledgeId:id,name,beforeCents:money,afterCents:z.number().int().nonnegative()}))
});
function header(row){
 const count=Number(row.count),totalCents=Number(row.total_cents);
 if(!Number.isInteger(count)||count<1||count>100||!Number.isSafeInteger(totalCents)||totalCents<1||
    !/^[A-Z]{3}$/.test(row.currency))incomplete();
 return {batchId:row.batch_id,createdAt:new Date(row.created_at).toISOString(),count,currency:row.currency,totalCents};
}

export async function listGiftImports(db,{tenantId,limit=10,offset=0,batchId=null}){
 if(!Number.isInteger(limit)||limit<1||limit>25||!Number.isInteger(offset)||offset<0||offset>100000)invalid();
 if(batchId!==null)batchId=assertUuid(batchId,'Batch ID');
 const {rows}=await db.query(`/*gift-history:list*/ SELECT batch_id,created_at,summary->>'count' AS count,
   summary->>'currency' AS currency,summary->>'totalCents' AS total_cents
  FROM fundraising_gift_imports WHERE tenant_id=$1 AND ($2::uuid IS NULL OR batch_id=$2)
  ORDER BY created_at DESC,batch_id DESC LIMIT $3 OFFSET $4`,[tenantId,batchId,limit+1,offset]);
 return {batches:rows.slice(0,limit).map(header),hasMore:rows.length>limit};
}

// Only the batch itself is immutable. Use one statement snapshot for everything
// that may have changed since posting, including receipts and other pledge gifts.
// Separate receipt and allocation projections avoid multiplying a gift's value.
const snapshot=`/*gift-history:current*/ WITH live AS (
 SELECT g.gift_id,g.external_ref,g.party_id,p.display_name AS donor_name,g.gift_date::text AS gift_date,
  g.amount_cents,g.currency,g.gift_type,g.gift_kind,g.payment_method,g.campaign_id,c.name AS campaign_name,g.status,g.pledge_id,
  (SELECT jsonb_agg(jsonb_build_object('designationId',a.designation_id,'name',d.name,'amountCents',a.amount_cents)
    ORDER BY a.designation_id)
   FROM fundraising_gift_allocations a JOIN fundraising_designations d USING(tenant_id,designation_id)
   WHERE a.tenant_id=g.tenant_id AND a.gift_id=g.gift_id AND a.currency=g.currency) AS allocations
 FROM fundraising_gifts g JOIN parties p USING(tenant_id,party_id)
 LEFT JOIN fundraising_campaigns c ON c.tenant_id=g.tenant_id AND c.campaign_id=g.campaign_id
 WHERE g.tenant_id=$1 AND g.gift_id=ANY($2::uuid[])
), linked AS (
 SELECT unnest($3::uuid[]) AS pledge_id UNION SELECT pledge_id FROM live WHERE pledge_id IS NOT NULL
), balances AS (
 SELECT p.pledge_id,p.name,p.amount_cents-coalesce(sum(g.amount_cents),0) AS outstanding
 FROM linked JOIN fundraising_pledges p USING(pledge_id)
 LEFT JOIN fundraising_gifts g ON g.tenant_id=p.tenant_id AND g.pledge_id=p.pledge_id AND g.status='posted'
 WHERE p.tenant_id=$1 AND p.currency=$4 GROUP BY p.tenant_id,p.pledge_id
), trail AS (
 SELECT r.gift_id,'individual' AS kind,r.receipt_id,r.status,r.receipt_number,r.issue_date,r.created_at
 FROM fundraising_receipts r WHERE r.tenant_id=$1 AND r.gift_id=ANY($2::uuid[])
 UNION ALL
 SELECT a.gift_id,'annual',r.annual_receipt_id,r.status,r.receipt_number,r.issue_date,r.created_at
 FROM fundraising_annual_receipt_gifts a JOIN fundraising_annual_receipts r USING(tenant_id,annual_receipt_id)
 WHERE a.tenant_id=$1 AND a.gift_id=ANY($2::uuid[])
 LIMIT 10001
)
SELECT
 (SELECT jsonb_agg(to_jsonb(l)) FROM live l) AS gifts,
 (SELECT jsonb_agg(jsonb_build_object('pledgeId',pledge_id,'name',name,'outstandingCents',outstanding)
   ORDER BY pledge_id) FROM balances) AS balances,
 (SELECT jsonb_agg(jsonb_build_object('giftId',gift_id,'kind',kind,'receiptId',receipt_id,'status',status,
   'receiptNumber',receipt_number,'issueDate',issue_date) ORDER BY created_at DESC,kind,receipt_id DESC) FROM trail) AS receipts`;

function changed(row,source){
 return row.status!=='posted'||row.party_id!==source.partyId||row.amount_cents!==source.amountCents||
  row.gift_date!==source.giftDate||row.payment_method!==source.paymentMethod||row.external_ref!==source.externalRef||
  row.pledge_id!==source.pledgeId||row.gift_type!=='cash'||row.campaign_id!==(source.campaignId??null)||
  row.gift_kind!==(source.pledgeId?'pledge_payment':'one_time')||
  row.allocations.length!==originalAllocations(source).length||
  originalAllocations(source).some(a=>!row.allocations.some(b=>a.designationId===b.designationId&&a.amountCents===b.amountCents));
}

export async function reconcileGiftImport(db,{tenantId,batchId}){
 const {rows:[batch]}=await db.query(`/*gift-history:original*/ SELECT batch_id,created_at,summary
  FROM fundraising_gift_imports WHERE tenant_id=$1 AND batch_id=$2`,[tenantId,assertUuid(batchId,'Batch ID')]);
 if(!batch)persistenceFail(codes.NOT_FOUND,'Gift import batch was not found.');
 const {summary}=batch;
 const meta=header({...batch,count:summary.count,total_cents:summary.totalCents,currency:summary.currency});
 const parsed=originalSchema.safeParse(summary);
 if(!parsed.success)incomplete();
 const original=parsed.data;
 if(original.rows.length!==meta.count||original.giftIds.length!==meta.count||new Set(original.giftIds).size!==meta.count||
    original.rows.reduce((sum,row)=>sum+row.amountCents,0)!==meta.totalCents)incomplete();

 const originalFunds=new Map();
 for(const row of original.rows)for(const a of originalAllocations(row)){
  const prev=originalFunds.get(a.designationId);
  if(prev&&prev.name!==a.name)incomplete();
  originalFunds.set(a.designationId,{name:a.name,amountCents:(prev?.amountCents??0)+a.amountCents});
 }
 if(original.designations.length!==originalFunds.size)incomplete();
 for(const a of original.designations){
  const fund=originalFunds.get(a.designationId);
  if(!fund||fund.name!==a.name||fund.amountCents!==a.amountCents)incomplete();
  originalFunds.delete(a.designationId);
 }
 const linked=new Set(original.rows.map(item=>item.pledgeId).filter(Boolean));
 const {rows:[facts]}=await db.query(snapshot,[tenantId,original.giftIds,[...linked],meta.currency]);
 if(!facts?.gifts||facts.gifts.length!==meta.count)incomplete();
 if(facts.receipts?.length>10000)persistenceFail(codes.CONFLICT,'This batch exceeds the 10,000 receipt link review limit.');
 const gifts=new Map(facts.gifts.map(row=>[row.gift_id,row]));
 const trails=new Map();
 for(const {giftId,kind,receiptId,status,receiptNumber,issueDate} of facts.receipts??[]){
  if(!gifts.has(giftId))incomplete();
  if(!trails.has(giftId))trails.set(giftId,[]);
  trails.get(giftId).push({kind,receiptId,status,receiptNumber,issueDate});
 }

 const funds=new Map();
 let postedCount=0,postedCents=0;
 const rows=original.giftIds.map((giftId,index)=>{
  const row=gifts.get(giftId);
  if(!row||row.currency!==meta.currency||!Number.isSafeInteger(row.amount_cents)||row.amount_cents<1||
     !validAllocations(row.allocations,row.amount_cents))incomplete();
  if(row.pledge_id)linked.add(row.pledge_id);
  if(row.status==='posted'){
   postedCount++;
   postedCents+=row.amount_cents;
   for(const {designationId,name,amountCents} of row.allocations){
    const prior=funds.get(designationId)?.amountCents??0;
    funds.set(designationId,{designationId,name,amountCents:prior+amountCents});
   }
  }
  return {giftId,externalRef:row.external_ref,partyId:row.party_id,donorName:row.donor_name,
   giftDate:row.gift_date,amountCents:row.amount_cents,paymentMethod:row.payment_method,status:row.status,
   giftType:row.gift_type,giftKind:row.gift_kind,campaignId:row.campaign_id,campaignName:row.campaign_name??null,
   pledgeId:row.pledge_id,allocations:row.allocations,receipts:trails.get(giftId)??[],changed:changed(row,original.rows[index])};
 });
 const pledges=facts.balances??[];
 for(const pledge of pledges){
  if(!linked.delete(pledge.pledgeId)||!Number.isSafeInteger(pledge.outstandingCents)||pledge.outstandingCents<0)incomplete();
 }
 if(linked.size||!Number.isSafeInteger(postedCents))incomplete();
 const designations=[...funds.values()].sort((a,b)=>a.designationId.localeCompare(b.designationId));
 return {...meta,original,current:{postedCount,postedCents,rows,designations,pledges}};
}
