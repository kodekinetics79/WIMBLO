import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
import {refuse} from './fundraisingRules.js';
import {canDrawInPdf} from './fundraisingPdf.js';

// The owner-approved receipt policy (migration 78). Receipts, annual receipts and giving statements all bind the version
// in force; "in force" is decided by the database date, the same clock the issue trigger uses.
export const NO_POLICY_MESSAGE='An owner must approve a receipt policy that is in force before anything can be issued.';
export const STALE_POLICY_MESSAGE='The receipt policy changed since this was prepared. Prepare it again.';

const invalid=message=>persistenceFail(PERSISTENCE_CODES.INVALID,message);
const field=(value,label,max)=>{
  if(typeof value!=='string'||!value.trim()||value.trim().length>max)invalid(`${label} must be between 1 and ${max} characters.`);
  return value.trim();
};

// Wording is printed on every later PDF, so what the PDF cannot draw is refused here, while it can still be changed.
const printed=(value,label,max,options)=>{
  const text=field(value,label,max);
  if(!canDrawInPdf(text,options))invalid(`${label} cannot be printed in a PDF. Remove emoji and invisible characters. Hebrew, Chinese and other scripts outside Latin, Greek, Cyrillic and Arabic are not supported, `
    +`and an Arabic-script line must fit on one line without numbers or Latin letters.`);
  return text;
};

export function normalizePolicyInput(input){
  if(input.approved!==true)invalid('The receipt policy must be explicitly approved.');
  if(!Number.isSafeInteger(input.expectedVersion)||input.expectedVersion<0)invalid('Expected policy version must be zero or a positive integer.');
  if(typeof input.jurisdictionCode!=='string'||!/^[A-Z]{2}(-[A-Z0-9]{1,3})?$/.test(input.jurisdictionCode))invalid('Jurisdiction must be a country code such as US, or a country and region such as US-CA.');
  if(typeof input.includeReceiptedGifts!=='boolean')invalid('State whether statements list gifts that already have a receipt.');
  const day=input.effectiveFrom;
  if(typeof day!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(day)||Number.isNaN(Date.parse(`${day}T00:00:00Z`))||new Date(`${day}T00:00:00Z`).toISOString().slice(0,10)!==day)invalid('Effective date must be an actual calendar date.');
  return {
    expectedVersion:input.expectedVersion,jurisdictionCode:input.jurisdictionCode,receiptWording:printed(input.receiptWording,'Receipt wording',4000),
    statementWording:printed(input.statementWording,'Statement wording',4000),statementTitle:printed(input.statementTitle,'Statement title',120,{title:true}),
    includeReceiptedGifts:input.includeReceiptedGifts,effectiveFrom:day,approvalReference:field(input.approvalReference,'Approval reference',200)
  };
}

export const POLICY_COLUMNS=`policy_version,jurisdiction_code,receipt_wording,statement_wording,statement_title,include_receipted_gifts,effective_from::text AS effective_from,
  approval_reference,approved_by_identity_id,approved_at`;
export const mapPolicy=row=>row?{
  policyVersion:Number(row.policy_version),jurisdictionCode:row.jurisdiction_code,receiptWording:row.receipt_wording,statementWording:row.statement_wording,
  statementTitle:row.statement_title,includeReceiptedGifts:row.include_receipted_gifts===true,effectiveFrom:String(row.effective_from).slice(0,10),
  approvalReference:row.approval_reference,approvedByIdentityId:row.approved_by_identity_id,approvedAt:new Date(row.approved_at).toISOString()
}:null;

export async function policyInForce(session,tenant){
  const {rows:[row]}=await session.query(
    `/*policy:in-force*/ SELECT ${POLICY_COLUMNS} FROM fundraising_receipt_policies WHERE tenant_id=$1 AND effective_from<=current_date ORDER BY policy_version DESC LIMIT 1`,[tenant]);
  return mapPolicy(row);
}
export async function requirePolicyInForce(session,tenant){
  const policy=await policyInForce(session,tenant);
  if(!policy)refuse(NO_POLICY_MESSAGE);
  return policy;
}
// The tenant advisory gate every fundraising write takes. Taken before any row lock, so writers queue instead of deadlocking
// and a policy cannot be approved between a receipt's check and its commit.
export const takeTenantGate=session=>session.query('/*gate:tenant*/ SELECT public.wimblo_crm_write_gate()');
// What a receipt freezes into its snapshot.
export const receiptPolicyFacts=policy=>({
  version:policy.policyVersion,jurisdictionCode:policy.jurisdictionCode,wording:policy.receiptWording,effectiveFrom:policy.effectiveFrom,approvalReference:policy.approvalReference
});
