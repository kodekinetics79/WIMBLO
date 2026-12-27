import {randomUUID} from 'node:crypto';
import {STALE_POLICY_MESSAGE,POLICY_COLUMNS,mapPolicy,normalizePolicyInput,policyInForce,requirePolicyInForce,receiptPolicyFacts,takeTenantGate,policyPdfWarnings} from './fundraisingReceiptPolicy.js';
import {PDF_SIZES,pdfWarnings} from './fundraisingPdf.js';
import {refuse} from './fundraisingRules.js';
import {PERSISTENCE_CODES,persistenceFail,canonicalJson,sha256} from '../persistence/contract.js';
import {createSensitiveAuditService} from './sensitiveAuditService.js';
import {inGroup,recordedColumns,recordedFields} from './partyGroup.js';

// Fundraising receipts: profile approval, prepare, issue, void, reissue, list and get.
// Rules are ported from the legacy register (server/receipts.js) onto the typed tables of the fundraising pack plan.

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const READ_ROLES=new Set(['owner','admin','staff','viewer']);
const WRITE_ROLES=new Set(['owner','admin','staff']);
const PROFILE_ROLES=new Set(['owner','admin']);
const POLICY_ROLES=new Set(['owner']);
const RECEIPT_STATUSES=new Set(['prepared','issued','voided']);
const BENEFIT_ASSESSMENTS=new Set(['None provided','Provided']);
const REVENUE_CLASSIFICATIONS=new Set(['Contribution','Exchange payment']);
const MAX_CENTS=1e12;
const SNAPSHOT_LIMIT_BYTES=1_000_000;
const NUMBER_WIDTH=8;
const SEMANTICS='Recorded monetary receipts; staff-reviewed benefits disclosed separately. No deductible amount or fair value is inferred.';
const NONCASH_SEMANTICS='Noncash description only. No assigned tax value or deductible amount.';
const CASH_CLASSIFICATION='Staff-approved contribution classification; not a legal determination';

const invalid=message=>persistenceFail(PERSISTENCE_CODES.INVALID,message);
const conflict=message=>persistenceFail(PERSISTENCE_CODES.CONFLICT,message);
const notFound=message=>persistenceFail(PERSISTENCE_CODES.NOT_FOUND,message);
const refused=message=>persistenceFail(PERSISTENCE_CODES.ISOLATION,message);

const uuid=(value,label)=>{
  if(typeof value!=='string'||!UUID.test(value))invalid(`${label} must be a UUID.`);
  return value.toLowerCase();
};
const text=(value,label,max)=>{
  const out=typeof value==='string'?value.trim():'';
  if(!out||out.length>max||out.includes('\u0000'))invalid(`${label} must contain between 1 and ${max} characters.`);
  return out;
};
const optionalText=(value,label,max)=>value===undefined||value===null?null:text(value,label,max);
const looseText=(value,label,max)=>{
  if(typeof value!=='string'||value.length>max||value.includes('\u0000'))invalid(`${label} must be text of at most ${max} characters.`);
  return value;
};
const positiveInt=(value,label)=>{
  if(!Number.isSafeInteger(value)||value<1)invalid(`${label} must be a positive integer.`);
  return value;
};
const optionalCents=(value,label)=>{
  if(value===undefined||value===null)return null;
  if(!Number.isSafeInteger(value)||value<0||value>MAX_CENTS)invalid(`${label} must be exact non-negative integer cents.`);
  return value;
};
const isoDay=(value,label)=>{
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value)||new Date(`${value}T00:00:00Z`).toISOString().slice(0,10)!==value)invalid(`${label} must be an actual calendar date.`);
  return value;
};
const dbCents=(value,label)=>{
  const out=Number(value);
  if(!Number.isSafeInteger(out)||out<0)persistenceFail(PERSISTENCE_CODES.INVALID,`${label} is not a safe integer cent amount.`);
  return out;
};
const instant=value=>value instanceof Date?value.toISOString():typeof value==='string'?new Date(value).toISOString():value;
const dateText=value=>value instanceof Date?value.toISOString().slice(0,10):value??null;
const isUniqueViolation=error=>error?.code==='23505'||error?.detail?.pgCode==='23505';

export const formatReceiptNumber=(prefix,number)=>`${prefix}${String(number).padStart(NUMBER_WIDTH,'0')}`;
export const receiptSnapshotSha256=snapshot=>sha256(canonicalJson(snapshot));

// Normalised request: every optional key present, absent values explicit null, so the stored snapshot is deterministic.
function normalizeRequest(input){
  const assessment=input.benefitsAssessment??null,classification=input.revenueClassification??null;
  if(assessment!==null&&!BENEFIT_ASSESSMENTS.has(assessment))invalid('Benefits assessment is invalid.');
  if(classification!==null&&!REVENUE_CLASSIFICATIONS.has(classification))invalid('Revenue classification is invalid.');
  return {
    giftId:uuid(input.giftId,'Gift ID'),
    profileVersion:positiveInt(input.profileVersion,'Profile version'),
    noncashDescription:optionalText(input.noncashDescription,'Noncash description',2000),
    benefitsDescription:optionalText(input.benefitsDescription,'Benefits description',2000),
    benefitValueCents:optionalCents(input.benefitValueCents,'Benefit value'),
    benefitsAssessment:assessment,
    revenueClassification:classification
  };
}

// Port of the legacy per-type rules: in-kind needs a description and no value, sponsorship needs disclosed benefits
// (an explicit zero is allowed), cash needs a reviewed goods/services assessment, every other type takes no extras.
function classify(gift,request){
  const hasAssessment=request.benefitsAssessment!==null||request.revenueClassification!==null;
  if(gift.giftType==='in_kind'){
    if(hasAssessment)invalid('Cash classification and benefit assessments apply only to cash receipts.');
    if(!request.noncashDescription||request.benefitsDescription!==null||request.benefitValueCents!==null)invalid('Noncash receipts require a description and do not assign a tax value.');
    return {monetaryCents:0,noncashDescription:request.noncashDescription,benefits:null,semantics:NONCASH_SEMANTICS};
  }
  if(gift.giftType==='sponsorship'){
    if(hasAssessment)invalid('Cash classification and benefit assessments apply only to cash receipts.');
    if(request.noncashDescription!==null||!request.benefitsDescription||request.benefitValueCents===null)invalid('Sponsorship receipts require a disclosed benefits description and benefitValueCents, including an explicit zero if no benefits.');
    return {monetaryCents:gift.amountCents,noncashDescription:null,benefits:{description:request.benefitsDescription,valueCents:request.benefitValueCents},semantics:SEMANTICS};
  }
  if(gift.giftType==='cash'){
    if(request.noncashDescription!==null)invalid('Cash receipts cannot contain noncash property descriptions.');
    if(!request.benefitsAssessment||!request.revenueClassification)invalid('Review and classify this cash payment and its goods/services assessment before preparing a receipt.');
    if(request.revenueClassification!=='Contribution')refuse('Staff classified this as an exchange payment. A contribution receipt cannot be prepared; reconcile the payment using its business record.');
    if(request.benefitsAssessment==='Provided'){
      if(!request.benefitsDescription||request.benefitValueCents===null)invalid('Goods/services provided requires an approved description and explicit value. No value is inferred.');
    }else if(request.benefitsDescription!==null||request.benefitValueCents!==null)invalid('The no-goods assessment cannot include a goods description or value.');
    const provided=request.benefitsAssessment==='Provided';
    return {
      monetaryCents:gift.amountCents,noncashDescription:null,semantics:SEMANTICS,
      benefits:{assessment:request.benefitsAssessment,reviewed:true,classification:CASH_CLASSIFICATION,description:provided?request.benefitsDescription:'No goods or services were provided in exchange for this contribution.',valueCents:provided?request.benefitValueCents:0}
    };
  }
  if(request.noncashDescription!==null||request.benefitsDescription!==null||request.benefitValueCents!==null||hasAssessment)invalid('Descriptions and benefit values apply only to noncash, sponsorship or cash sources.');
  return {monetaryCents:gift.amountCents,noncashDescription:null,benefits:null,semantics:SEMANTICS};
}

// Pure and deterministic: identical inputs give identical canonical JSON and therefore an identical SHA-256.
export function buildReceiptSnapshot({profile,party,gift,allocations,request,policy=null}){
  const normalized=normalizeRequest(request);
  if(gift.giftType==='fee_payment')refuse('Receipts require posted non-fee source gifts. Voids and fees are excluded.');
  if(!Number.isSafeInteger(gift.amountCents)||gift.amountCents<=0)invalid('Gift value must be positive safe integer cents.');
  isoDay(gift.giftDate,'Gift date');
  if((gift.giftType==='in_kind')!==(gift.paymentMethod==='in_kind'))invalid('In-kind gift type and method must agree.');
  if(!Array.isArray(allocations)||!allocations.length||allocations.some(a=>!Number.isSafeInteger(a.amountCents)||a.amountCents<=0)||allocations.reduce((sum,a)=>sum+BigInt(a.amountCents),0n)!==BigInt(gift.amountCents))invalid('Gift allocations must reconcile to the source value.');
  const outcome=classify(gift,normalized);
  const snapshot={
    kind:'Individual',
    profile:{
      profileVersion:profile.profileVersion,organizationName:profile.organizationName,address:profile.address,taxIdentifier:profile.taxIdentifier,
      signatureLabel:profile.signatureLabel,customFooter:profile.customFooter,approvedByIdentityId:profile.approvedByIdentityId,approvedAt:profile.approvedAt
    },
    recipient:{partyId:party.partyId,displayName:party.displayName,partyType:party.partyType},
    gift:{
      giftId:gift.giftId,giftDate:gift.giftDate,giftType:gift.giftType,paymentMethod:gift.paymentMethod,externalRef:gift.externalRef??null,amountCents:gift.amountCents,
      allocations:[...allocations].map(a=>({designationId:a.designationId,amountCents:a.amountCents})).sort((a,b)=>a.designationId<b.designationId?-1:a.designationId>b.designationId?1:0)
    },
    monetaryCents:outcome.monetaryCents,
    currency:gift.currency,
    noncashDescription:outcome.noncashDescription,
    benefits:outcome.benefits,
    request:normalized,
    semantics:outcome.semantics,
    // Where the organization's approved wording applies, that is what the receipt says; nothing fixed is added beside it.
    ...(policy?{policy:receiptPolicyFacts(policy)}:{taxDeductibility:'Not determined'})
  };
  if(Buffer.byteLength(JSON.stringify(snapshot),'utf8')>SNAPSHOT_LIMIT_BYTES)persistenceFail(PERSISTENCE_CODES.INVALID,'Receipt exceeds the storage limit.');
  return snapshot;
}

const RECEIPT_COLUMNS=`tenant_id,receipt_id,gift_id,party_id,status,receipt_number,profile_version,snapshot,snapshot_sha256,monetary_cents,currency,
  issue_date::text AS issue_date,issue_channel,prior_receipt_id,void_reason,version,created_at`;

const mapProfile=row=>row?{
  profileVersion:Number(row.profile_version),organizationName:row.organization_name,address:row.address,taxIdentifier:row.tax_identifier,
  signatureLabel:row.signature_label,customFooter:row.custom_footer,approvedByIdentityId:row.approved_by_identity_id,approvedAt:instant(row.approved_at)
}:null;
const mapGift=row=>({
  giftId:row.gift_id,partyId:row.party_id,giftDate:dateText(row.gift_date),amountCents:dbCents(row.amount_cents,'Gift amount'),currency:row.currency,
  giftType:row.gift_type,paymentMethod:row.payment_method,status:row.status,externalRef:row.external_ref??null
});
const parseSnapshot=value=>typeof value==='string'?JSON.parse(value):value;
const verifiedSnapshot=row=>{
  const snapshot=parseSnapshot(row.snapshot);
  if(receiptSnapshotSha256(snapshot)!==row.snapshot_sha256)persistenceFail(PERSISTENCE_CODES.UNAVAILABLE,'Receipt integrity check failed.');
  return snapshot;
};
const mapReceipt=row=>({
  receiptId:row.receipt_id,giftId:row.gift_id,partyId:row.party_id,status:row.status,receiptNumber:row.receipt_number??null,profileVersion:Number(row.profile_version),
  snapshot:verifiedSnapshot(row),snapshotSha256:row.snapshot_sha256,monetaryCents:dbCents(row.monetary_cents,'Receipt value'),currency:row.currency,
  issueDate:dateText(row.issue_date),channel:row.issue_channel??null,priorReceiptId:row.prior_receipt_id??null,voidReason:row.void_reason??null,
  version:Number(row.version),createdAt:instant(row.created_at),
  ...recordedFields(row)
});

export function createFundraisingReceiptService({tenantPool,moduleService,auditService=null,clock=()=>new Date()}={}){
  if(!tenantPool||typeof tenantPool.withTenantSession!=='function'||typeof tenantPool.withTransaction!=='function')persistenceFail(PERSISTENCE_CODES.INVALID,'A tenant PostgreSQL pool is required.');
  if(!moduleService||typeof moduleService.authorize!=='function')persistenceFail(PERSISTENCE_CODES.INVALID,'A module service is required.');
  if(typeof clock!=='function')persistenceFail(PERSISTENCE_CODES.INVALID,'A clock function is required.');
  const audit=auditService??null;
  const now=()=>new Date(clock()).toISOString();

  async function authorize(input,{action,roles}){
    const tenantId=uuid(input?.tenantId,'Tenant ID');
    if(!roles.has(input.actorRole))refused('An authorized fundraising role is required.');
    for(const code of ['fundraising','core']){
      const result=await moduleService.authorize({tenantId,code,action});
      if(!result?.allowed)refused('Capability is unavailable for this action.');
    }
    return tenantId;
  }
  const writeActor=input=>uuid(input.actorIdentityId,'Actor identity ID');

  async function requireActiveMembership(session,tenant,identity,auditSession=null){
    if(audit)await audit.assertActor(session,tenant,identity,auditSession);
    const {rows:[row]}=await session.query('/*membership:active*/ SELECT wimblo_platform.active_membership($1,$2) AS active',[tenant,identity]);
    if(!row?.active)refused('Active tenant membership is required.');
  }

  async function appendEvent(session,{tenant,targetType='receipt',targetId,action,actor,details}){
    await session.query(
      `/*event:insert*/ INSERT INTO fundraising_events(tenant_id,event_id,target_type,target_id,action,actor_identity_id,details,at)
       VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::timestamptz)`,
      [tenant,randomUUID(),targetType,targetId,action,actor,JSON.stringify(details),now()]
    );
  }

  async function latestProfile(session,tenant){
    const {rows:[row]}=await session.query(
      `/*profile:latest*/ SELECT profile_version,organization_name,address,tax_identifier,signature_label,custom_footer,approved_by_identity_id,approved_at
       FROM fundraising_receipt_profiles WHERE tenant_id=$1 ORDER BY profile_version DESC LIMIT 1`,
      [tenant]
    );
    return mapProfile(row);
  }
  async function requireCurrentProfile(session,tenant,version){
    const profile=await latestProfile(session,tenant);
    if(!profile)refuse('An administrator must configure and approve the organization receipt profile first.');
    if(profile.profileVersion!==version)conflict('Receipt profile changed. Reload the approved version.');
    return profile;
  }
  async function lockGift(session,tenant,giftId,mode){
    const {rows:[row]}=await session.query(
      `/*gift:lock*/ SELECT gift_id,party_id,gift_date::text AS gift_date,amount_cents,currency,gift_type,payment_method,status,external_ref
       FROM fundraising_gifts WHERE tenant_id=$1 AND gift_id=$2 FOR ${mode==='update'?'UPDATE':'SHARE'}`,
      [tenant,giftId]
    );
    if(!row)notFound('Gift was not found.');
    return mapGift(row);
  }
  // A gift inside a prepared or issued annual receipt is receipted there; the individual flow refuses it so one gift is never receipted twice.
  async function refuseIfInAnnualReceipt(session,tenant,giftId){
    const {rows:[covered]}=await session.query(
      `/*receipt:annual-for-gift*/ SELECT annual_receipt_id FROM fundraising_annual_receipts
       WHERE tenant_id=$1 AND status IN ('prepared','issued') AND annual_receipt_id IN (SELECT annual_receipt_id FROM fundraising_annual_receipt_gifts WHERE tenant_id=$1 AND gift_id=$2) LIMIT 1`,
      [tenant,giftId]
    );
    if(covered)refuse('This gift is part of an annual receipt. Void that annual receipt before receipting the gift individually.');
  }
  // Everything after the profile and gift lock: eligibility and the deterministic snapshot.
  async function deriveSnapshot(session,tenant,{request,gift,profile,policy}){
    if(gift.status!=='posted'||gift.giftType==='fee_payment')refuse('Receipts require posted non-fee source gifts. Voids and fees are excluded.');
    const {rows:allocationRows}=await session.query(
      `/*allocation:list*/ SELECT designation_id,amount_cents FROM fundraising_gift_allocations WHERE tenant_id=$1 AND gift_id=$2 ORDER BY designation_id`,
      [tenant,gift.giftId]
    );
    const {rows:[partyRow]}=await session.query(
      `/*party:get*/ SELECT party_id,display_name,party_type,status FROM parties WHERE tenant_id=$1 AND party_id=$2`,
      [tenant,gift.partyId]
    );
    if(!partyRow)notFound('Party was not found.');
    const allocations=allocationRows.map(r=>({designationId:r.designation_id,amountCents:dbCents(r.amount_cents,'Allocation amount')}));
    return buildReceiptSnapshot({profile,party:{partyId:partyRow.party_id,displayName:partyRow.display_name,partyType:partyRow.party_type},gift,allocations,request,policy});
  }
  async function insertPrepared(session,tenant,{snapshot,gift,actor,priorReceiptId=null,reissueReason=null}){
    const hash=receiptSnapshotSha256(snapshot);
    const {rows:[row]}=await session.query(
      `/*receipt:insert*/ INSERT INTO fundraising_receipts(tenant_id,receipt_id,gift_id,party_id,status,profile_version,snapshot,snapshot_sha256,monetary_cents,currency,prior_receipt_id,reissue_reason,prepared_by_identity_id,created_at)
       VALUES($1,$2,$3,$4,'prepared',$5,$6::jsonb,$7,$8,$9,$10,$11,$12,$13::timestamptz)
       RETURNING ${RECEIPT_COLUMNS}`,
      [tenant,randomUUID(),gift.giftId,gift.partyId,snapshot.profile.profileVersion,JSON.stringify(snapshot),hash,snapshot.monetaryCents,snapshot.currency,priorReceiptId,reissueReason,actor,now()]
    );
    return mapReceipt(row);
  }
  async function readReceiptRow(session,tenant,receiptId,{tag='receipt:get',lock=false}={}){
    const {rows:[row]}=await session.query(
      `/*${tag}*/ SELECT ${RECEIPT_COLUMNS} FROM fundraising_receipts WHERE tenant_id=$1 AND receipt_id=$2${lock?' FOR UPDATE':''}`,
      [tenant,receiptId]
    );
    if(!row)notFound('Receipt was not found.');
    return row;
  }

  async function getReceiptProfile(input){
    const tenant=await authorize(input,{action:'read',roles:READ_ROLES});
    return tenantPool.withTenantSession(tenant,session=>latestProfile(session,tenant));
  }

  async function approveReceiptProfile(input){
    const tenant=await authorize(input,{action:'write',roles:PROFILE_ROLES}),actor=writeActor(input);
    if(input.approved!==true)invalid('The receipt profile must be explicitly approved.');
    if(!Number.isSafeInteger(input.expectedProfileVersion)||input.expectedProfileVersion<0)invalid('Expected profile version must be zero or a positive integer.');
    const organizationName=text(input.organizationName,'Organization name',250),address=text(input.address,'Address',2000),taxIdentifier=text(input.taxIdentifier,'Tax identifier',100);
    const signatureLabel=text(input.signatureLabel,'Signature label',250),customFooter=looseText(input.customFooter,'Custom footer',4000);
    return tenantPool.withTransaction(tenant,async session=>{
      await requireActiveMembership(session,tenant,actor,input.auditSession);
      const current=await latestProfile(session,tenant);
      if((current?.profileVersion??0)!==input.expectedProfileVersion)conflict('Receipt profile changed. Reload before saving.');
      const version=input.expectedProfileVersion+1;
      let row;
      try{
        ({rows:[row]}=await session.query(
          `/*profile:insert*/ INSERT INTO fundraising_receipt_profiles(tenant_id,profile_version,organization_name,address,tax_identifier,signature_label,custom_footer,approved_by_identity_id,approved_at)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz)
           RETURNING profile_version,organization_name,address,tax_identifier,signature_label,custom_footer,approved_by_identity_id,approved_at`,
          [tenant,version,organizationName,address,taxIdentifier,signatureLabel,customFooter,actor,now()]
        ));
      }catch(error){
        if(isUniqueViolation(error))conflict('Receipt profile changed. Reload before saving.');
        throw error;
      }
      await appendEvent(session,{tenant,targetType:'settings',targetId:tenant,action:'receipt_profile.approved',actor,details:{profileVersion:version}});
      // Every profile field the PDF draws, as it draws it.
      return {...mapProfile(row),warnings:pdfWarnings([['Organization name',organizationName,PDF_SIZES.heading],['Address',address],['Tax identifier',`Tax identifier: ${taxIdentifier}`],
        ['Signature label',signatureLabel],['Receipt footer',customFooter]])};
    });
  }

  async function getReceiptPolicy(input){
    const tenant=await authorize(input,{action:'read',roles:READ_ROLES});
    return tenantPool.withTenantSession(tenant,async session=>{
      const {rows}=await session.query(`/*policy:history*/ SELECT ${POLICY_COLUMNS} FROM fundraising_receipt_policies WHERE tenant_id=$1 ORDER BY policy_version DESC LIMIT 50`,[tenant]);
      return {policy:await policyInForce(session,tenant),history:rows.map(mapPolicy)};
    });
  }

  async function approveReceiptPolicy(input){
    const tenant=await authorize(input,{action:'write',roles:POLICY_ROLES}),actor=writeActor(input);
    const policy=normalizePolicyInput(input);
    return tenantPool.withTransaction(tenant,async session=>{
      await requireActiveMembership(session,tenant,actor,input.auditSession);
      await takeTenantGate(session);
      const {rows:[latest]}=await session.query(`/*policy:latest*/ SELECT COALESCE(max(policy_version),0)::int AS version FROM fundraising_receipt_policies WHERE tenant_id=$1`,[tenant]);
      if(Number(latest.version)!==policy.expectedVersion)conflict('Receipt policy changed. Reload before saving.');
      const version=policy.expectedVersion+1;
      const {rows:[row]}=await session.query(
        `/*policy:insert*/ INSERT INTO fundraising_receipt_policies(tenant_id,policy_version,jurisdiction_code,receipt_wording,statement_wording,statement_title,include_receipted_gifts,effective_from,approval_reference,approved_by_identity_id,approved_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8::date,$9,$10,$11::timestamptz) RETURNING ${POLICY_COLUMNS}`,
        [tenant,version,policy.jurisdictionCode,policy.receiptWording,policy.statementWording,policy.statementTitle,policy.includeReceiptedGifts,policy.effectiveFrom,policy.approvalReference,actor,now()]);
      await appendEvent(session,{tenant,targetType:'receipt_policy',targetId:tenant,action:'receipt_policy.approved',actor,details:{policyVersion:version}});
      return {...mapPolicy(row),warnings:policyPdfWarnings(policy)};
    });
  }

  async function listReceipts(input){
    const tenant=await authorize(input,{action:'read',roles:READ_ROLES});
    const status=input.status===undefined||input.status===null?null:RECEIPT_STATUSES.has(input.status)?input.status:invalid('Receipt status is invalid.');
    const partyId=input.partyId===undefined||input.partyId===null?null:uuid(input.partyId,'Party ID');
    const giftId=input.giftId===undefined||input.giftId===null?null:uuid(input.giftId,'Gift ID');
    const limit=input.limit===undefined?50:input.limit;
    if(!Number.isSafeInteger(limit)||limit<1||limit>100)invalid('Limit must be between 1 and 100.');
    const {rows}=await tenantPool.withTenantSession(tenant,session=>session.query(
      `/*receipt:list*/ SELECT ${RECEIPT_COLUMNS},${recordedColumns('fundraising_receipts')} FROM fundraising_receipts
       WHERE tenant_id=$1 AND ($2::text IS NULL OR status=$2) AND ($3::uuid IS NULL OR ${inGroup('party_id',3)}) AND ($4::uuid IS NULL OR gift_id=$4)
       ORDER BY created_at DESC,receipt_id DESC LIMIT $5`,
      [tenant,status,partyId,giftId,limit]
    ));
    return rows.map(mapReceipt);
  }

  async function getReceipt(input){
    const tenant=await authorize(input,{action:'read',roles:READ_ROLES});
    const receiptId=uuid(input.receiptId,'Receipt ID');
    return tenantPool.withTenantSession(tenant,async session=>mapReceipt(await readReceiptRow(session,tenant,receiptId)));
  }

  async function prepareReceipt(input){
    const tenant=await authorize(input,{action:'write',roles:WRITE_ROLES}),actor=writeActor(input);
    const request=normalizeRequest(input);
    return tenantPool.withTransaction(tenant,async session=>{
      await requireActiveMembership(session,tenant,actor,input.auditSession);
      await takeTenantGate(session);
      const profile=await requireCurrentProfile(session,tenant,request.profileVersion);
      const policy=await requirePolicyInForce(session,tenant);
      const gift=await lockGift(session,tenant,request.giftId,'share');
      await refuseIfInAnnualReceipt(session,tenant,gift.giftId);
      const snapshot=await deriveSnapshot(session,tenant,{request,gift,profile,policy});
      const receipt=await insertPrepared(session,tenant,{snapshot,gift,actor});
      await appendEvent(session,{tenant,targetId:receipt.receiptId,action:'receipt.prepared',actor,details:{giftId:gift.giftId,profileVersion:profile.profileVersion,monetaryCents:snapshot.monetaryCents,snapshotSha256:receipt.snapshotSha256}});
      return receipt;
    });
  }

  async function issueReceipt(input){
    const tenant=await authorize(input,{action:'write',roles:WRITE_ROLES}),actor=writeActor(input);
    const receiptId=uuid(input.receiptId,'Receipt ID');
    positiveInt(input.expectedVersion,'Expected version');
    if(typeof input.snapshotSha256!=='string'||!/^[a-f0-9]{64}$/.test(input.snapshotSha256))invalid('Snapshot digest must be a lowercase SHA-256.');
    const issueDate=isoDay(input.issueDate,'Issue date');
    if(issueDate>now().slice(0,10))invalid('Issue date must be an actual nonfuture date.');
    if(input.channel!=='print')invalid('Receipts are issued by print only.');
    if(input.printed!==true||input.handSigned!==true)invalid('Printing and hand-signing must both be confirmed by staff.');
    return tenantPool.withTransaction(tenant,async session=>{
      await requireActiveMembership(session,tenant,actor,input.auditSession);
      await takeTenantGate(session);
      // Lock order gift then receipt, matching gift-side code that locks the gift first.
      const unlocked=await readReceiptRow(session,tenant,receiptId);
      const gift=await lockGift(session,tenant,unlocked.gift_id,'update');
      const row=await readReceiptRow(session,tenant,receiptId,{tag:'receipt:lock',lock:true});
      if(row.status!=='prepared')refuse('Receipt was already issued. Repeated issue is not permitted.');
      if(Number(row.version)!==input.expectedVersion)conflict('Receipt changed. Refresh before issuing.');
      if(row.snapshot_sha256!==input.snapshotSha256)conflict('Receipt snapshot changed. Reopen the prepared receipt.');
      const stored=verifiedSnapshot(row);
      if(issueDate<gift.giftDate)invalid('Issue date must be on or after the source gift date.');
      const profile=await requireCurrentProfile(session,tenant,Number(row.profile_version));
      const policy=await requirePolicyInForce(session,tenant);
      if(stored.policy?.version!==policy.policyVersion)refuse(STALE_POLICY_MESSAGE);
      const current=await deriveSnapshot(session,tenant,{request:stored.request,gift,profile,policy});
      // A draft reviewed while every receipt carried a fixed tax line issues exactly as it was reviewed.
      if(stored.taxDeductibility)current.taxDeductibility=stored.taxDeductibility;
      if(receiptSnapshotSha256(current)!==row.snapshot_sha256)refuse('Profile or source records changed. Prepare and review a new receipt.');
      if(row.prior_receipt_id){
        const prior=await readReceiptRow(session,tenant,row.prior_receipt_id,{tag:'receipt:lock-prior',lock:true});
        if(prior.status!=='voided')refuse('Void the previous issued receipt before issuing its replacement.');
        const {rows:[taken]}=await session.query(
          `/*receipt:issued-replacement*/ SELECT receipt_id FROM fundraising_receipts WHERE tenant_id=$1 AND prior_receipt_id=$2 AND status='issued' LIMIT 1`,
          [tenant,row.prior_receipt_id]
        );
        if(taken)refuse('The previous receipt already has an issued replacement.');
      }
      const {rows:[active]}=await session.query(
        `/*receipt:active-for-gift*/ SELECT receipt_id,receipt_number FROM fundraising_receipts WHERE tenant_id=$1 AND gift_id=$2 AND status='issued' LIMIT 1`,
        [tenant,row.gift_id]
      );
      if(active)refuse('This gift already has an active issued receipt. Void it before issuing another.');
      await refuseIfInAnnualReceipt(session,tenant,row.gift_id);
      // Numbering: created on first use inside this transaction; the increment commits or rolls back with the issue.
      await session.query(
        `/*counter:ensure*/ INSERT INTO fundraising_receipt_counters(tenant_id,prefix,next_number) VALUES($1,'R-',1) ON CONFLICT (tenant_id) DO NOTHING`,
        [tenant]
      );
      const {rows:[counter]}=await session.query(
        `/*counter:next*/ UPDATE fundraising_receipt_counters SET next_number=next_number+1 WHERE tenant_id=$1 RETURNING prefix,next_number-1 AS assigned_number`,
        [tenant]
      );
      const assigned=Number(counter?.assigned_number);
      if(!counter||!Number.isSafeInteger(assigned)||assigned<1)persistenceFail(PERSISTENCE_CODES.UNAVAILABLE,'Receipt numbering is unavailable.');
      const receiptNumber=formatReceiptNumber(counter.prefix,assigned);
      let issued;
      try{
        ({rows:[issued]}=await session.query(
          `/*receipt:issue*/ UPDATE fundraising_receipts
           SET status='issued',receipt_number=$4,issue_date=$5::date,issue_channel='print',printed=true,hand_signed=true,issued_by_identity_id=$6,version=version+1
           WHERE tenant_id=$1 AND receipt_id=$2 AND version=$3 AND status='prepared'
           RETURNING ${RECEIPT_COLUMNS}`,
          [tenant,receiptId,input.expectedVersion,receiptNumber,issueDate,actor]
        ));
      }catch(error){
        if(isUniqueViolation(error))refuse('This gift already has an active issued receipt, or the replacement was already issued.');
        throw error;
      }
      if(!issued)conflict('Receipt changed. Refresh before issuing.');
      await appendEvent(session,{tenant,targetId:receiptId,action:'receipt.issued',actor,details:{
        giftId:row.gift_id,receiptNumber,issueDate,profileVersion:Number(row.profile_version),monetaryCents:dbCents(row.monetary_cents,'Receipt value'),
        priorReceiptId:row.prior_receipt_id??null,channel:'print',staffConfirmed:true,snapshotSha256:row.snapshot_sha256
      }});
      return mapReceipt(issued);
    });
  }

  async function voidReceipt(input){
    const tenant=await authorize(input,{action:'write',roles:WRITE_ROLES}),actor=writeActor(input);
    const receiptId=uuid(input.receiptId,'Receipt ID'),expected=positiveInt(input.expectedVersion,'Expected version'),reason=text(input.reason,'Void reason',2000);
    return tenantPool.withTransaction(tenant,async session=>{
      await requireActiveMembership(session,tenant,actor,input.auditSession);
      await takeTenantGate(session);
      const row=await readReceiptRow(session,tenant,receiptId,{tag:'receipt:lock',lock:true});
      if(row.status!=='issued')refuse('Only an active issued receipt can be voided.');
      if(Number(row.version)!==expected)conflict('Receipt changed. Refresh before voiding.');
      const {rows:[voided]}=await session.query(
        `/*receipt:void*/ UPDATE fundraising_receipts SET status='voided',void_reason=$4,voided_by_identity_id=$5,version=version+1
         WHERE tenant_id=$1 AND receipt_id=$2 AND version=$3 AND status='issued'
         RETURNING ${RECEIPT_COLUMNS}`,
        [tenant,receiptId,expected,reason,actor]
      );
      if(!voided)conflict('Receipt changed. Refresh before voiding.');
      await appendEvent(session,{tenant,targetId:receiptId,action:'receipt.voided',actor,details:{giftId:row.gift_id,receiptNumber:row.receipt_number,reason}});
      return mapReceipt(voided);
    });
  }

  async function reissueReceipt(input){
    const tenant=await authorize(input,{action:'write',roles:WRITE_ROLES}),actor=writeActor(input);
    const receiptId=uuid(input.receiptId,'Receipt ID'),reason=text(input.reason,'Reissue reason',2000);
    normalizeRequest({...input,giftId:receiptId});
    return tenantPool.withTransaction(tenant,async session=>{
      await requireActiveMembership(session,tenant,actor,input.auditSession);
      await takeTenantGate(session);
      // Lock order gift then receipt, the same as issue, so reissue and issue never deadlock.
      const unlocked=await readReceiptRow(session,tenant,receiptId);
      const gift=await lockGift(session,tenant,unlocked.gift_id,'share');
      const prior=await readReceiptRow(session,tenant,receiptId,{tag:'receipt:lock',lock:true});
      if(prior.status!=='voided')refuse('Void the issued original receipt before preparing a replacement.');
      await refuseIfInAnnualReceipt(session,tenant,gift.giftId);
      const {rows:[taken]}=await session.query(
        `/*receipt:issued-replacement*/ SELECT receipt_id FROM fundraising_receipts WHERE tenant_id=$1 AND prior_receipt_id=$2 AND status='issued' LIMIT 1`,
        [tenant,receiptId]
      );
      if(taken)refuse('Original already has an issued replacement; use that receipt for later correction.');
      // The replacement is re-reviewed: only the gift is carried over, benefit and classification inputs must be supplied again.
      const request=normalizeRequest({...input,giftId:prior.gift_id});
      const profile=await requireCurrentProfile(session,tenant,request.profileVersion);
      const snapshot=await deriveSnapshot(session,tenant,{request,gift,profile,policy:await requirePolicyInForce(session,tenant)});
      const receipt=await insertPrepared(session,tenant,{snapshot,gift,actor,priorReceiptId:receiptId,reissueReason:reason});
      await appendEvent(session,{tenant,targetId:receipt.receiptId,action:'receipt.reissue_prepared',actor,details:{giftId:gift.giftId,priorReceiptId:receiptId,reason,profileVersion:profile.profileVersion,snapshotSha256:receipt.snapshotSha256}});
      return receipt;
    });
  }

  return Object.freeze({getReceiptProfile,approveReceiptProfile,getReceiptPolicy,approveReceiptPolicy,listReceipts,getReceipt,prepareReceipt,issueReceipt,voidReceipt,reissueReceipt});
}
