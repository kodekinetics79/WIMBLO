import {randomUUID} from 'node:crypto';
import {refuse} from './fundraisingRules.js';
import {PERSISTENCE_CODES as codes,persistenceFail,sha256} from '../persistence/contract.js';
import {giftRequestHash} from './fundraisingRules.js';

const conflict=refuse;
const duplicate=()=>conflict('An external reference has already been recorded.');
const mismatch=()=>conflict('The imported gifts could not be reconciled. No gifts were posted.');
const key=gift=>'gift-import:'+sha256(gift.externalRef);
const unique=ids=>[...new Set(ids)];

// Advisory only, so it stays outside the reviewed facts: the same donor, date and money as a posted gift or
// another row of this file. Exact external references are refused earlier, not warned about.
export async function findLikelyDuplicates(db,{tenantId,gifts}){
 const {rows}=await db.query(`/*gift-import:likely-duplicates*/ WITH file AS (
   SELECT *,count(*) OVER (PARTITION BY party_id,gift_date,amount_cents) AS copies
   FROM unnest($2::uuid[],$3::date[],$4::bigint[],$5::text[]) WITH ORDINALITY AS t(party_id,gift_date,amount_cents,external_ref,position))
  SELECT position::int+1 AS row,external_ref,gift_id,count(*) OVER()::int AS matches,max(row_number) OVER()::int AS total FROM (SELECT *,dense_rank() OVER (ORDER BY position) AS row_number FROM (
   SELECT f.position,f.external_ref,g.gift_id FROM file f JOIN fundraising_gifts g ON g.tenant_id=$1
    AND g.party_id=ANY(public.wimblo_crm_party_group(f.party_id)) AND g.gift_date=f.gift_date AND g.amount_cents=f.amount_cents AND g.currency=$6
    AND g.status='posted' AND g.external_ref IS DISTINCT FROM f.external_ref
   UNION ALL SELECT position,external_ref,NULL FROM file WHERE copies>1
  ) found) ranked ORDER BY position,gift_id LIMIT 100`,
  [tenantId,gifts.map(g=>g.partyId),gifts.map(g=>g.giftDate),gifts.map(g=>g.amountCents),gifts.map(g=>g.externalRef),gifts[0].currency]);
 // total counts file rows with at least one match; one row can match several posted gifts.
 return {total:rows[0]?.total??0,matches:rows[0]?.matches??0,items:rows.map(r=>({row:r.row,externalRef:r.external_ref,existingGiftId:r.gift_id}))};
}

// Both preview and commit inspect the complete normalized batch in the caller's
// tenant transaction. Keep the reference locks until the batch record is stored.
export async function inspectGiftImport(db,{tenantId,gifts}){
 const {rows:[settings]}=await db.query(`/*gift-import:settings*/ SELECT base_currency
  FROM fundraising_settings WHERE tenant_id=$1 FOR SHARE`,[tenantId]);
 if(!settings)conflict('Save fundraising settings before importing gifts.');
 if(gifts.some(gift=>gift.currency!==settings.base_currency))
  persistenceFail(codes.INVALID,'Gift currency must match the tenant currency.');
 const refs=gifts.map(gift=>gift.externalRef);
 if(unique(refs).length!==gifts.length)duplicate();
 // A correction may change external_ref. The original import key remains stable.
 const prior=await db.query(`/*gift-import:duplicates*/ SELECT 1 FROM fundraising_gifts
  WHERE tenant_id=$1 AND (external_ref=ANY($2::text[]) OR idempotency_key=ANY($3::text[])) LIMIT 1`,
  [tenantId,refs,gifts.map(key)]);
 if(prior.rows.length)duplicate();

 const parties=unique(gifts.map(gift=>gift.partyId));
 const {rows:donors}=await db.query(`/*gift-import:donors*/ SELECT party_id,display_name FROM parties
  WHERE tenant_id=$1 AND party_id=ANY($2::uuid[]) AND status='active'
  ORDER BY party_id FOR SHARE`,[tenantId,parties]);
 if(donors.length!==parties.length)conflict('Every gift needs an active donor.');
 const names=new Map(donors.map(row=>[row.party_id,row.display_name]));

 const ids=unique(gifts.flatMap(gift=>gift.allocations.map(a=>a.designationId)));
 const {rows:funds}=await db.query(`/*gift-import:designations*/ SELECT designation_id,name FROM fundraising_designations
  WHERE tenant_id=$1 AND designation_id=ANY($2::uuid[]) AND status='active'
  ORDER BY designation_id FOR SHARE`,[tenantId,ids]);
 const totals=new Map(funds.map(({designation_id:designationId,name})=>[designationId,{designationId,name,amountCents:0}]));
 if(funds.length!==ids.length||totals.size!==ids.length||ids.some(id=>!totals.has(id)))conflict('Every gift needs an active designation.');

 const campaignIds=unique(gifts.map(gift=>gift.campaignId).filter(Boolean));
 const campaigns=new Map();
 if(campaignIds.length){
  // Historical gifts may reference closed campaigns; existence in this tenant is required.
  const {rows:found}=await db.query(`/*gift-import:campaigns*/ SELECT campaign_id,name FROM fundraising_campaigns
   WHERE tenant_id=$1 AND campaign_id=ANY($2::uuid[])
   ORDER BY campaign_id FOR SHARE`,[tenantId,campaignIds]);
  for(const row of found)campaigns.set(row.campaign_id,row.name);
  if(found.length!==campaignIds.length||campaigns.size!==campaignIds.length||campaignIds.some(id=>!campaigns.has(id)))
   conflict('A linked campaign is unavailable.');
 }
 const pledgeIds=unique(gifts.map(gift=>gift.pledgeId).filter(Boolean));
 const commitments=new Map(),balances=new Map();
 if(pledgeIds.length){
  const {rows:pledges}=await db.query(`/*gift-import:pledges*/ SELECT pledge_id,name,party_id,currency,designation_id,amount_cents,public.wimblo_crm_party_group(party_id) AS donor_ids
   FROM fundraising_pledges WHERE tenant_id=$1 AND pledge_id=ANY($2::uuid[]) AND status='active'
   ORDER BY pledge_id FOR UPDATE`,[tenantId,pledgeIds]);
  if(pledges.length!==pledgeIds.length)conflict('A linked pledge is unavailable or inactive.');
  // Separate statement after acquiring all pledge locks so we see any writer
  // whose transaction held a lock while the first statement waited.
  const {rows:received}=await db.query(`/*gift-import:received*/ SELECT pledge_id,sum(amount_cents)::text AS received
   FROM fundraising_gifts WHERE tenant_id=$1 AND pledge_id=ANY($2::uuid[]) AND status='posted'
   GROUP BY pledge_id`,[tenantId,pledgeIds]);
  const posted=new Map(received.map(row=>[row.pledge_id,Number(row.received)]));
  for(const pledge of pledges){
   const {pledge_id:pledgeId,name}=pledge;
   const beforeCents=Number(pledge.amount_cents)-(posted.get(pledgeId)??0);
   commitments.set(pledgeId,pledge);
   balances.set(pledgeId,{pledgeId,name,beforeCents,afterCents:beforeCents});
  }
 }

 const rows=gifts.map(({externalRef,partyId,giftDate,amountCents,currency,paymentMethod,allocations,pledgeId,campaignId})=>{
  const reviewed=allocations.map(a=>{
   const fund=totals.get(a.designationId);
   fund.amountCents+=a.amountCents;
   return {...a,name:fund.name};
  });
  const [single]=reviewed;
  if(pledgeId){
   const pledge=commitments.get(pledgeId),balance=balances.get(pledgeId);
   if(!(pledge.donor_ids??[pledge.party_id]).includes(partyId)||pledge.currency!==currency||
      allocations.length!==1||(pledge.designation_id&&pledge.designation_id!==single.designationId))
    conflict('The gift does not match the donor, currency or designation of its pledge.');
   balance.afterCents-=amountCents;
   if(balance.afterCents<0)conflict('The gifts exceed the remaining pledge balance.');
  }
  return {externalRef,partyId,donorName:names.get(partyId),giftDate,amountCents,paymentMethod,pledgeId,
   ...(reviewed.length===1?{designationId:single.designationId,designationName:single.name}:{allocations:reviewed}),
   ...(campaignId?{campaignId,campaignName:campaigns.get(campaignId)}:{})};
 });
 return {rows,designations:[...totals.values()],pledges:[...balances.values()]};
}

async function reconcile(db,tenantId,entries,batchId,identityId){
 const {rows}=await db.query(`/*gift-import:verify*/ SELECT g.gift_id,g.party_id,g.gift_date::text AS gift_date,
  g.amount_cents,g.currency,g.payment_method,g.pledge_id,g.campaign_id,g.external_ref,a.designation_id,a.amount_cents AS allocated,
  (SELECT count(*) FROM fundraising_receipts r WHERE r.tenant_id=g.tenant_id AND r.gift_id=g.gift_id)
   +(SELECT count(*) FROM fundraising_annual_receipt_gifts r WHERE r.tenant_id=g.tenant_id AND r.gift_id=g.gift_id) AS receipt_count
  FROM fundraising_gifts g JOIN fundraising_gift_allocations a USING (tenant_id,gift_id,currency)
  JOIN wimblo_platform.sensitive_audit s ON s.tenant_id=g.tenant_id AND s.transaction_key=$3
   AND s.actor_identity_id=$4 AND s.target_id=g.gift_id::text AND s.target_type='gift' AND s.action='financial.gift.imported'
  WHERE g.tenant_id=$1 AND g.gift_id=ANY($2::uuid[]) AND g.status='posted' AND g.gift_type='cash'
   AND g.acknowledged_on IS NULL AND g.version=1`,[tenantId,entries.map(row=>row.gift_id),batchId,identityId]);
 const actual=new Map();
 for(const row of rows){
  if(!actual.has(row.gift_id))actual.set(row.gift_id,[]);
  actual.get(row.gift_id).push(row);
 }
 if(actual.size!==entries.length||rows.length!==entries.reduce((sum,e)=>sum+e.allocations.length,0))mismatch();
 let total=0;
 for(const expected of entries){
  const savedRows=actual.get(expected.gift_id);
  if(!savedRows||savedRows.length!==expected.allocations.length)mismatch();
  const amounts=new Map(expected.allocations.map(a=>[a.designationId,a.amountCents]));
  let allocated=0;
  for(const saved of savedRows){
   if(Number(saved.receipt_count)!==0||Number(saved.amount_cents)!==expected.amount_cents||
      !amounts.has(saved.designation_id)||Number(saved.allocated)!==amounts.get(saved.designation_id)||
      saved.party_id!==expected.party_id||saved.pledge_id!==expected.pledge_id||saved.campaign_id!==expected.campaign_id||
      saved.external_ref!==expected.external_ref||
      saved.currency!==expected.currency||saved.gift_date!==expected.gift_date||saved.payment_method!==expected.payment_method)mismatch();
   allocated+=Number(saved.allocated);
   amounts.delete(saved.designation_id);
  }
  if(amounts.size||allocated!==expected.amount_cents)mismatch();
  total+=allocated;
 }
 if(total!==entries.reduce((sum,row)=>sum+row.amount_cents,0))mismatch();
}

export async function postGiftImport(db,{tenantId,identityId,gifts,batchId,stamp}){
 const entries=gifts.map(gift=>({
  gift_id:randomUUID(),event_id:randomUUID(),party_id:gift.partyId,gift_date:gift.giftDate,amount_cents:gift.amountCents,
  currency:gift.currency,payment_method:gift.paymentMethod,gift_kind:gift.giftKind,pledge_id:gift.pledgeId,
  campaign_id:gift.campaignId??null,
  allocations:gift.allocations,external_ref:gift.externalRef,idempotency_key:key(gift),
  request_sha256:sha256('fundraising.gift.import:'+giftRequestHash(gift))
 }));
 const payload=JSON.stringify(entries);
 // Unique constraints cover references and original import keys, including
 // competing ordinary writes after inspection. A partial insert must roll back.
 const inserted=await db.query(`/*gift-import:insert*/ INSERT INTO fundraising_gifts
  (tenant_id,gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,gift_kind,status,pledge_id,campaign_id,
   external_ref,idempotency_key,request_sha256,recorded_by_identity_id,created_at,updated_at)
  SELECT $1,gift_id,party_id,gift_date,amount_cents,currency,'cash',payment_method,gift_kind,'posted',pledge_id,campaign_id,
   external_ref,idempotency_key,request_sha256,$3,$4::timestamptz,$4::timestamptz
  FROM jsonb_to_recordset($2::jsonb) AS input(gift_id uuid,party_id uuid,gift_date date,amount_cents bigint,
   currency text,payment_method text,gift_kind text,pledge_id uuid,campaign_id uuid,external_ref text,idempotency_key text,request_sha256 text)
  ON CONFLICT DO NOTHING`,[tenantId,payload,identityId,stamp]);
 if(inserted.rowCount!==entries.length)duplicate();
 const allocationRows=entries.flatMap(e=>e.allocations.map(a=>({gift_id:e.gift_id,designation_id:a.designationId,amount_cents:a.amountCents,currency:e.currency})));
 const allocated=await db.query(`/*gift-import:allocations*/ INSERT INTO fundraising_gift_allocations
  (tenant_id,gift_id,designation_id,amount_cents,currency)
  SELECT $1,gift_id,designation_id,amount_cents,currency FROM jsonb_to_recordset($2::jsonb)
   AS input(gift_id uuid,designation_id uuid,amount_cents bigint,currency text)`,[tenantId,JSON.stringify(allocationRows)]);
 if(allocated.rowCount!==allocationRows.length)mismatch();
 await db.query('/*gift-import:settle*/ SET CONSTRAINTS ALL IMMEDIATE');
 // The route bound the trusted actor in this transaction. Migration 29 mirrors
 // each domain event to sensitive_audit. Share the batch key and verify the
 // mirrored rows on readback instead of emitting a second set of gift audits.
 await db.query("/*gift-import:link*/ SELECT set_config('wimblo.audit_transaction_key',$1,true)",[batchId]);
 const events=await db.query(`/*gift-import:events*/ INSERT INTO fundraising_events
  (tenant_id,event_id,target_type,target_id,action,actor_identity_id,details,at)
  SELECT $1,event_id,'gift',gift_id,'gift.imported',$3,
   jsonb_build_object('batchId',$4::uuid,'amountCents',amount_cents,'currency',currency),$5::timestamptz
  FROM jsonb_to_recordset($2::jsonb) AS input(event_id uuid,gift_id uuid,amount_cents bigint,currency text)`,
  [tenantId,payload,identityId,batchId,stamp]);
 if(events.rowCount!==entries.length)mismatch();
 await reconcile(db,tenantId,entries,batchId,identityId);
 return entries.map(row=>row.gift_id);
}
