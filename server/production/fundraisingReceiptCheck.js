import {PERSISTENCE_CODES as codes,persistenceFail} from '../persistence/contract.js';
import {refuse} from './fundraisingRules.js';

// The reference and number are unique within their respective tenant tables.
// Resolve both independently in one snapshot. Never use a number to select the
// donor or gift. A voided receipt may describe an earlier version of a gift,
// so also verify the original snapshot fields without reading tax details out.
const comparison=`SELECT s.base_currency,
 g.gift_id,g.party_id,public.wimblo_crm_party_group(g.party_id) AS donor_ids,g.gift_date::text AS gift_date,g.amount_cents,g.currency,g.gift_type,g.status AS gift_status,
 r.gift_id AS receipt_gift_id,r.party_id AS receipt_party_id,r.monetary_cents,r.currency AS receipt_currency,
 r.issue_date::text AS issue_date,r.status AS receipt_status,a.annual_receipt_id IS NOT NULL AS annual,
 (r.snapshot @> jsonb_build_object(
   'kind','Individual','recipient',jsonb_build_object('partyId',g.party_id),
   'gift',jsonb_build_object('giftId',g.gift_id,'giftDate',g.gift_date,'giftType',g.gift_type,
     'externalRef',g.external_ref,'amountCents',g.amount_cents),
   'currency',g.currency,'monetaryCents',g.amount_cents)) AS snapshot_matches
 FROM unnest($2::text[],$3::text[]) WITH ORDINALITY AS f(ref,num,ordinal)
 JOIN fundraising_settings s ON s.tenant_id=$1
 LEFT JOIN fundraising_gifts g ON g.tenant_id=s.tenant_id AND g.external_ref=f.ref
 LEFT JOIN fundraising_receipts r ON r.tenant_id=s.tenant_id AND r.receipt_number=f.num
 LEFT JOIN fundraising_annual_receipts a ON a.tenant_id=s.tenant_id AND a.receipt_number=f.num
 ORDER BY f.ordinal`;

function compare(source,saved){
 const issues=[];
 const occupied=saved.annual||(saved.receipt_gift_id&&saved.receipt_gift_id!==saved.gift_id);
 if(!saved.gift_id)return occupied?['missing_gift','number_conflict']:['missing_gift'];
 // Records merged since the receipt was written are still the same donor.
 const donor=(id,expected)=>id===expected||Boolean(saved.donor_ids?.includes(id));
 if(!donor(source.partyId,saved.party_id))issues.push('donor_mismatch');
 const terminal=source.receiptStatus==='voided'&&['voided','refunded'].includes(saved.gift_status);
 if(saved.gift_type!=='cash'||(saved.gift_status!=='posted'&&!terminal)||saved.gift_date!==source.giftDate||
    Number(saved.amount_cents)!==source.amountCents||saved.currency!==source.currency)issues.push('gift_mismatch');
 if(occupied)issues.push('number_conflict');
 else if(!saved.receipt_gift_id)issues.push('receipt_missing');
 else if(!donor(saved.receipt_party_id,source.partyId)||saved.receipt_status!==source.receiptStatus||
   saved.issue_date!==source.issueDate||saved.receipt_currency!==source.currency||
   Number(saved.monetary_cents)!==source.amountCents||saved.snapshot_matches!==true)issues.push('receipt_mismatch');
 return issues;
}

export async function checkGiftReceipts(db,{tenantId,rows}){
 // The route validates the file header, row identities, dates and control totals.
 if(!Array.isArray(rows)||!rows.length||rows.length>100)persistenceFail(codes.INVALID,'Supply 1 to 100 individual receipts.');
 const {rows:facts}=await db.query(comparison,[tenantId,rows.map(row=>row.externalRef),rows.map(row=>row.receiptNumber)]);
 if(facts.length!==rows.length)refuse('The receipt comparison is incomplete. Check fundraising settings.');
 const currency=facts[0].base_currency;
 if(rows.some(row=>row.currency!==currency))persistenceFail(codes.INVALID,'Receipt currency must match the tenant currency.');
 let totalCents=0,matchedCount=0,matchedCents=0;
 const results=rows.map((row,index)=>{
  const issues=compare(row,facts[index]);
  totalCents+=row.amountCents;
  if(!issues.length){matchedCount++;matchedCents+=row.amountCents;}
  // Return only supplied values, never the corresponding database facts.
  const {externalRef,partyId,giftDate,amountCents,receiptNumber,issueDate,receiptStatus}=row;
  return {externalRef,partyId,giftDate,amountCents,currency,receiptNumber,issueDate,receiptStatus,issues};
 });
 return {count:rows.length,totalCents,currency,matchedCount,matchedCents,rows:results};
}
