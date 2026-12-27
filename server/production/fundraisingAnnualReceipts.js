import {randomUUID} from 'node:crypto';
import {NO_POLICY_MESSAGE,STALE_POLICY_MESSAGE,policyInForce,requirePolicyInForce,receiptPolicyFacts,takeTenantGate} from './fundraisingReceiptPolicy.js';
import {refuse} from './fundraisingRules.js';
import {PERSISTENCE_CODES,persistenceFail,sha256} from '../persistence/contract.js';
import {formatReceiptNumber,receiptSnapshotSha256} from './fundraisingReceipts.js';
import {createSensitiveAuditService} from './sensitiveAuditService.js';
import {inGroup,mergedInto} from './partyGroup.js';

// Annual employee receipts (docs/superpowers/plans/2026-12-11-annual-employee-receipts.md): one receipt per party, calendar year and currency,
// covering the posted payroll employee gifts of that year. Same lifecycle as the individual receipts of fundraisingReceipts.js (profile approval,
// snapshot plus sha256, shared gapless numbering, print and hand-sign issue, void, reissue). Every statement names tenant_id=$1 and carries a
// /*fr-annual:...*/ marker. Nothing is emailed or sent anywhere.

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const READ_ROLES=new Set(['owner','admin','staff','viewer']);
const WRITE_ROLES=new Set(['owner','admin','staff']);
const STATUSES=new Set(['prepared','issued','voided']);
const MIN_YEAR=1900,MAX_YEAR=9998,MAX_GIFTS=10_000,MAX_CENTS=1e12,SNAPSHOT_LIMIT_BYTES=1_040_384;
// The snapshot CHECK is octet_length(snapshot::text) <= 1048576 and jsonb text puts a space after every ':' and ',', so measure that form (8 KB margin).
const jsonbText=value=>Array.isArray(value)?`[${value.map(jsonbText).join(', ')}]`:value&&typeof value==='object'?`{${Object.entries(value).map(([key,item])=>`${JSON.stringify(key)}: ${jsonbText(item)}`).join(', ')}}`:JSON.stringify(value);
const KIND='annual_employee';
const TARGET='receipt';

const invalid=message=>persistenceFail(PERSISTENCE_CODES.INVALID,message);
const conflict=message=>persistenceFail(PERSISTENCE_CODES.CONFLICT,message);
const notFound=message=>persistenceFail(PERSISTENCE_CODES.NOT_FOUND,message);
const refused=message=>persistenceFail(PERSISTENCE_CODES.ISOLATION,message);

const uuid=(value,label)=>{
  if(typeof value!=='string'||!UUID.test(value))invalid(`${label} must be a UUID.`);
  return value.toLowerCase();
};
const optionalUuid=(value,label)=>value===undefined||value===null?null:uuid(value,label);
const positiveInt=(value,label)=>{
  if(!Number.isSafeInteger(value)||value<1)invalid(`${label} must be a positive integer.`);
  return value;
};
const reasonText=(value,label)=>{
  const out=typeof value==='string'?value.trim():'';
  if(!out||out.length>2000||out.includes('\u0000'))invalid(`${label} must contain between 1 and 2000 characters.`);
  return out;
};
const isoDay=(value,label)=>{
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value)||new Date(`${value}T00:00:00Z`).toISOString().slice(0,10)!==value)invalid(`${label} must be an actual calendar date.`);
  return value;
};
const optionalCurrency=value=>{
  if(value===undefined||value===null)return null;
  if(typeof value!=='string'||!/^[A-Z]{3}$/.test(value))invalid('Currency must be a three-letter uppercase code.');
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
const isCheckViolation=error=>error?.code==='23514'||error?.detail?.pgCode==='23514';
const byId=(a,b)=>a.giftId<b.giftId?-1:a.giftId>b.giftId?1:0;

// Pure and deterministic: identical inputs give identical canonical JSON and therefore an identical SHA-256.
export function buildAnnualReceiptSnapshot({profile,party,calendarYear,currency,gifts,preparedAt,policy=null}){
  if(!Array.isArray(gifts)||!gifts.length||gifts.length>MAX_GIFTS)invalid(`An annual receipt covers between 1 and ${MAX_GIFTS.toLocaleString('en-US')} gifts.`);
  const list=gifts.map(gift=>{
    if(!Number.isSafeInteger(gift.amountCents)||gift.amountCents<1||gift.amountCents>MAX_CENTS)invalid('Gift value must be positive safe integer cents.');
    isoDay(gift.giftDate,'Gift date');
    return {giftId:gift.giftId,giftDate:gift.giftDate,amountCents:gift.amountCents};
  }).sort(byId);
  for(let index=1;index<list.length;index++)if(list[index].giftId===list[index-1].giftId)invalid('A gift can appear on an annual receipt only once.');
  const total=list.reduce((sum,gift)=>sum+BigInt(gift.amountCents),0n);
  if(total>BigInt(MAX_CENTS))invalid('The annual total is too large to receipt.');
  const snapshot={
    kind:KIND,
    profile:{
      profileVersion:profile.profileVersion,organizationName:profile.organizationName,address:profile.address,taxIdentifier:profile.taxIdentifier,
      signatureLabel:profile.signatureLabel,customFooter:profile.customFooter,approvedByIdentityId:profile.approvedByIdentityId,approvedAt:profile.approvedAt
    },
    recipient:{partyId:party.partyId,displayName:party.displayName},
    calendarYear,currency,giftCount:list.length,totalCents:Number(total),gifts:list,preparedAt,
    ...(policy?{policy:receiptPolicyFacts(policy)}:{})
  };
  if(Buffer.byteLength(jsonbText(snapshot),'utf8')>SNAPSHOT_LIMIT_BYTES)invalid('Receipt exceeds the storage limit.');
  return snapshot;
}

const COLUMNS=`tenant_id,annual_receipt_id,party_id,calendar_year,currency,status,receipt_number,profile_version,snapshot,snapshot_sha256,monetary_cents::text AS monetary_cents,gift_count,
  issue_date::text AS issue_date,issue_channel,prior_receipt_id,reissue_reason,void_reason,version,created_at,created_at::text AS created_at_text`;
const LIST_COLUMNS=`annual_receipt_id,party_id,calendar_year,currency,status,receipt_number,profile_version,snapshot_sha256,monetary_cents::text AS monetary_cents,gift_count,
  issue_date::text AS issue_date,issue_channel,prior_receipt_id,void_reason,version,created_at,created_at::text AS created_at_text,snapshot->'recipient'->>'displayName' AS party_name`;
// The one definition of "eligible": posted payroll employee gifts of one party inside a UTC calendar year ($2 party, $3 first day, $4 last day, $5 optional currency).
const ELIGIBLE=`g.tenant_id=$1 AND g.party_id=ANY(${mergedInto('$2')}) AND g.status='posted' AND g.gift_type='employee_giving' AND g.payment_method='payroll'
  AND g.gift_date>=$3::date AND g.gift_date<=$4::date AND ($5::text IS NULL OR g.currency=$5)
  AND NOT EXISTS(SELECT 1 FROM fundraising_annual_receipt_gifts held
    JOIN fundraising_annual_receipts theirs ON theirs.tenant_id=held.tenant_id AND theirs.annual_receipt_id=held.annual_receipt_id
    WHERE held.tenant_id=$1 AND held.tenant_id=g.tenant_id AND held.gift_id=g.gift_id AND theirs.status='issued' AND theirs.party_id<>$2::uuid)`;

const mapProfile=row=>row?{
  profileVersion:Number(row.profile_version),organizationName:row.organization_name,address:row.address,taxIdentifier:row.tax_identifier,
  signatureLabel:row.signature_label,customFooter:row.custom_footer,approvedByIdentityId:row.approved_by_identity_id,approvedAt:instant(row.approved_at)
}:null;
const mapGift=row=>({giftId:row.gift_id,giftDate:dateText(row.gift_date),amountCents:dbCents(row.amount_cents,'Gift amount'),currency:row.currency});
const parseSnapshot=value=>typeof value==='string'?JSON.parse(value):value;
const verifiedSnapshot=row=>{
  const snapshot=parseSnapshot(row.snapshot);
  if(receiptSnapshotSha256(snapshot)!==row.snapshot_sha256)persistenceFail(PERSISTENCE_CODES.UNAVAILABLE,'Receipt integrity check failed.');
  return snapshot;
};
const mapSummary=row=>({
  annualReceiptId:row.annual_receipt_id,partyId:row.party_id,partyName:row.party_name??null,calendarYear:Number(row.calendar_year),currency:row.currency,status:row.status,
  receiptNumber:row.receipt_number??null,profileVersion:Number(row.profile_version),snapshotSha256:row.snapshot_sha256,monetaryCents:dbCents(row.monetary_cents,'Receipt value'),
  giftCount:Number(row.gift_count),issueDate:dateText(row.issue_date),channel:row.issue_channel??null,priorReceiptId:row.prior_receipt_id??null,voidReason:row.void_reason??null,
  version:Number(row.version),createdAt:instant(row.created_at)
});
const mapReceipt=row=>{
  const snapshot=verifiedSnapshot(row);
  return {...mapSummary({...row,party_name:snapshot?.recipient?.displayName}),snapshot};
};
const mapEvent=row=>({eventId:row.event_id,targetType:row.target_type,targetId:row.target_id,action:row.action,actorIdentityId:row.actor_identity_id??null,details:row.details??{},at:instant(row.at)});
const sameGifts=(left,right)=>left.length===right.length&&left.every((gift,index)=>gift.giftId===right[index].giftId&&gift.giftDate===right[index].giftDate&&gift.amountCents===right[index].amountCents);

export function createAnnualReceiptService({tenantPool,moduleService,auditService=null,clock=()=>new Date()}={}){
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
  const calendarYear=value=>{
    if(!Number.isSafeInteger(value)||value<MIN_YEAR||value>MAX_YEAR)invalid(`Calendar year must be a whole year between ${MIN_YEAR} and ${MAX_YEAR}.`);
    if(value>Number(now().slice(0,4)))invalid('Calendar year cannot be after the current year.');
    return value;
  };
  const yearRange=year=>({from:`${String(year).padStart(4,'0')}-01-01`,to:`${String(year).padStart(4,'0')}-12-31`});

  async function requireActiveMembership(session,tenant,identity,auditSession=null){
    if(audit)await audit.assertActor(session,tenant,identity,auditSession);
    const {rows:[row]}=await session.query('/*fr-annual:membership*/ SELECT wimblo_platform.active_membership($1,$2) AS active',[tenant,identity]);
    if(!row?.active)refused('Active tenant membership is required.');
  }
  async function appendEvent(session,{tenant,targetId,action,actor,details}){
    await session.query(
      `/*fr-annual:event*/ INSERT INTO fundraising_events(tenant_id,event_id,target_type,target_id,action,actor_identity_id,details,at)
       VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::timestamptz)`,
      [tenant,randomUUID(),TARGET,targetId,action,actor,JSON.stringify({receiptKind:'annual',...details}),now()]
    );
  }
  async function requireCurrentProfile(session,tenant,version){
    const {rows:[row]}=await session.query(
      `/*fr-annual:profile*/ SELECT profile_version,organization_name,address,tax_identifier,signature_label,custom_footer,approved_by_identity_id,approved_at
       FROM fundraising_receipt_profiles WHERE tenant_id=$1 ORDER BY profile_version DESC LIMIT 1`,[tenant]);
    const profile=mapProfile(row);
    if(!profile)refuse('An administrator must configure and approve the organization receipt profile first.');
    if(profile.profileVersion!==version)conflict('Receipt profile changed. Reload the approved version.');
    return profile;
  }
  async function readParty(session,tenant,partyId,{lock=false}={}){
    const {rows:[row]}=await session.query(
      `/*fr-annual:${lock?'party-lock':'party-get'}*/ SELECT party_id,display_name,party_type,status FROM parties WHERE tenant_id=$1 AND party_id=$2${lock?' FOR NO KEY UPDATE':''}`,[tenant,partyId]);
    if(!row)notFound('Party was not found.');
    return row;
  }
  async function readReceiptRow(session,tenant,receiptId,{tag='get',lock=false}={}){
    const {rows:[row]}=await session.query(
      `/*fr-annual:${tag}*/ SELECT ${COLUMNS} FROM fundraising_annual_receipts WHERE tenant_id=$1 AND annual_receipt_id=$2${lock?' FOR UPDATE':''}`,[tenant,receiptId]);
    if(!row)notFound('Annual receipt was not found.');
    return row;
  }
  const eligibleArgs=(tenant,partyId,year,currency)=>{const {from,to}=yearRange(year);return [tenant,partyId,from,to,currency];};
  async function eligibleSummary(session,tenant,partyId,year,currency){
    const {rows}=await session.query(
      `/*fr-annual:eligible-summary*/ SELECT g.currency,count(*)::int AS gift_count,COALESCE(sum(g.amount_cents),0)::text AS total_cents FROM fundraising_gifts g
       WHERE ${ELIGIBLE} GROUP BY g.currency ORDER BY g.currency`,eligibleArgs(tenant,partyId,year,currency));
    return rows.map(row=>({currency:row.currency,giftCount:Number(row.gift_count),totalCents:dbCents(row.total_cents,'Eligible total')}));
  }
  async function eligibleGifts(session,tenant,partyId,year,currency){
    const {rows}=await session.query(
      `/*fr-annual:eligible-gifts*/ SELECT g.gift_id,g.gift_date::text AS gift_date,g.amount_cents::text AS amount_cents,g.currency FROM fundraising_gifts g
       WHERE ${ELIGIBLE} ORDER BY g.gift_id LIMIT ${MAX_GIFTS+1}`,eligibleArgs(tenant,partyId,year,currency));
    return rows.map(mapGift);
  }
  async function activeIssued(session,tenant,partyId,year,currency){
    const {rows:[row]}=await session.query(
      `/*fr-annual:issued-year*/ SELECT annual_receipt_id,receipt_number FROM fundraising_annual_receipts
       WHERE tenant_id=$1 AND party_id=$2 AND calendar_year=$3 AND currency=$4 AND status='issued' LIMIT 1`,[tenant,partyId,year,currency]);
    return row??null;
  }
  // Eligible gifts that already sit in a prepared or issued annual receipt, and eligible gifts that have an issued individual receipt.
  // A merely prepared individual receipt cannot be voided, and can no longer be issued once the annual receipt exists, so it never blocks.
  async function giftConflicts(session,tenant,partyId,year,currency){
    const args=eligibleArgs(tenant,partyId,year,currency);
    const {rows:annual}=await session.query(
      `/*fr-annual:conflicts-annual*/ SELECT r.annual_receipt_id,r.status,count(*)::int AS gift_count FROM fundraising_gifts g
       JOIN fundraising_annual_receipt_gifts a ON a.tenant_id=g.tenant_id AND a.gift_id=g.gift_id
       JOIN fundraising_annual_receipts r ON r.tenant_id=a.tenant_id AND r.annual_receipt_id=a.annual_receipt_id AND r.status IN ('prepared','issued')
       WHERE ${ELIGIBLE} GROUP BY r.annual_receipt_id,r.status`,args);
    const {rows:individual}=await session.query(
      `/*fr-annual:conflicts-individual*/ SELECT i.status,count(DISTINCT i.gift_id)::int AS gift_count FROM fundraising_gifts g
       JOIN fundraising_receipts i ON i.tenant_id=g.tenant_id AND i.gift_id=g.gift_id AND i.status='issued'
       WHERE ${ELIGIBLE} GROUP BY i.status`,args);
    return {annual:annual.reduce((sum,row)=>sum+Number(row.gift_count),0),individual:individual.reduce((sum,row)=>sum+Number(row.gift_count),0)};
  }
  const currencyList=summary=>summary.map(item=>item.currency).join(', ');
  const overCap=count=>`More than ${MAX_GIFTS.toLocaleString('en-US')} gifts are eligible (${count.toLocaleString('en-US')}). Narrow the request with a currency.`;

  async function previewAnnualReceipt(input){
    const tenant=await authorize(input,{action:'read',roles:READ_ROLES});
    const partyId=uuid(input.partyId,'Party ID'),year=calendarYear(input.calendarYear),currency=optionalCurrency(input.currency);
    return tenantPool.withTenantSession(tenant,async session=>{
      const party=await readParty(session,tenant,partyId);
      const eligible=await eligibleSummary(session,tenant,partyId,year,currency),blockers=[];
      if(party.status==='merged')blockers.push({code:'PARTY_MERGED',message:'This receipt identity was merged. Select the surviving party.'});
      if(!eligible.length)blockers.push({code:'NO_ELIGIBLE_GIFTS',message:`No posted payroll gifts were found for ${year}${currency?` in ${currency}`:''}.`});
      else if(eligible.length>1)blockers.push({code:'MULTIPLE_CURRENCIES',message:`Gifts were found in several currencies (${currencyList(eligible)}). Choose one currency; each currency gets its own receipt.`});
      else{
        const [chosen]=eligible;
        if(chosen.giftCount>MAX_GIFTS)blockers.push({code:'TOO_MANY_GIFTS',message:overCap(chosen.giftCount)});
        if(await activeIssued(session,tenant,partyId,year,chosen.currency))blockers.push({code:'ALREADY_ISSUED',message:`An annual receipt for ${year} in ${chosen.currency} is already issued. Void it first, then reissue.`});
        const conflicts=await giftConflicts(session,tenant,partyId,year,chosen.currency);
        if(conflicts.annual)blockers.push({code:'GIFTS_IN_ANNUAL_RECEIPT',message:`${conflicts.annual} of these gifts are already on a prepared or issued annual receipt.`});
        if(conflicts.individual)blockers.push({code:'GIFTS_IN_INDIVIDUAL_RECEIPT',message:`${conflicts.individual} of these gifts have an issued individual receipt.`});
      }
      if(!await policyInForce(session,tenant))blockers.push({code:'NO_POLICY',message:NO_POLICY_MESSAGE});
      return {partyId,calendarYear:year,eligible,blockers};
    });
  }

  // Shared by prepare and reissue. Runs inside the caller's transaction after the membership and profile checks.
  async function prepareInSession(session,tenant,actor,{partyId,year,currency,profile,priorReceiptId=null,reissueReason=null}){
    // Serialises annual preparation per party, so two requests cannot both pick the same gifts.
    const policy=await requirePolicyInForce(session,tenant);
    const party=await readParty(session,tenant,partyId,{lock:true});
    if(party.status==='merged'&&!priorReceiptId)refuse('This receipt identity was merged. Select the surviving party.');
    const summary=await eligibleSummary(session,tenant,partyId,year,currency);
    if(!summary.length)invalid(`No posted payroll gifts were found for ${year}${currency?` in ${currency}`:''}.`);
    if(summary.length>1)invalid(`Gifts were found in several currencies (${currencyList(summary)}). Name the currency; each currency gets its own receipt.`);
    const [chosen]=summary;
    if(chosen.giftCount>MAX_GIFTS)invalid(overCap(chosen.giftCount));
    if(await activeIssued(session,tenant,partyId,year,chosen.currency))refuse('An annual receipt for this year and currency is already issued. Void it first, then reissue.');
    const conflicts=await giftConflicts(session,tenant,partyId,year,chosen.currency);
    if(conflicts.annual)refuse('Some of these gifts are already on a prepared or issued annual receipt. Void that receipt first.');
    if(conflicts.individual)refuse('Some of these gifts have an issued individual receipt. Void that receipt first.');
    const gifts=await eligibleGifts(session,tenant,partyId,year,chosen.currency);
    const snapshot=buildAnnualReceiptSnapshot({profile,party:{partyId:party.party_id,displayName:party.display_name},calendarYear:year,currency:chosen.currency,gifts,preparedAt:now(),policy});
    const hash=receiptSnapshotSha256(snapshot),annualReceiptId=randomUUID();
    const {rows:[row]}=await session.query(
      `/*fr-annual:insert*/ INSERT INTO fundraising_annual_receipts(tenant_id,annual_receipt_id,party_id,calendar_year,currency,status,profile_version,snapshot,snapshot_sha256,monetary_cents,gift_count,
         prior_receipt_id,reissue_reason,prepared_by_identity_id,created_at)
       VALUES($1,$2,$3,$4,$5,'prepared',$6,$7::jsonb,$8,$9,$10,$11,$12,$13,$14::timestamptz)
       RETURNING ${COLUMNS}`,
      [tenant,annualReceiptId,partyId,year,chosen.currency,profile.profileVersion,JSON.stringify(snapshot),hash,snapshot.totalCents,snapshot.giftCount,priorReceiptId,reissueReason,actor,now()]);
    await session.query(
      `/*fr-annual:gifts-insert*/ INSERT INTO fundraising_annual_receipt_gifts(tenant_id,annual_receipt_id,gift_id,amount_cents,currency)
       SELECT $1::uuid,$2::uuid,t.gift_id,t.amount_cents,$5::char(3) FROM unnest($3::uuid[],$4::bigint[]) AS t(gift_id,amount_cents)`,
      [tenant,annualReceiptId,snapshot.gifts.map(gift=>gift.giftId),snapshot.gifts.map(gift=>gift.amountCents),chosen.currency]);
    await appendEvent(session,{tenant,targetId:annualReceiptId,action:priorReceiptId?'receipt.reissue_prepared':'receipt.prepared',actor,details:{
      partyId,calendarYear:year,currency:chosen.currency,giftCount:snapshot.giftCount,totalCents:snapshot.totalCents,profileVersion:profile.profileVersion,snapshotSha256:hash,
      ...(priorReceiptId?{priorReceiptId,reason:reissueReason}:{})
    }});
    return mapReceipt(row);
  }

  async function prepareAnnualReceipt(input){
    const tenant=await authorize(input,{action:'write',roles:WRITE_ROLES}),actor=writeActor(input);
    const partyId=uuid(input.partyId,'Party ID'),year=calendarYear(input.calendarYear),currency=optionalCurrency(input.currency),profileVersion=positiveInt(input.profileVersion,'Profile version');
    return tenantPool.withTransaction(tenant,async session=>{
      await requireActiveMembership(session,tenant,actor,input.auditSession);
      await takeTenantGate(session);
      const profile=await requireCurrentProfile(session,tenant,profileVersion);
      return prepareInSession(session,tenant,actor,{partyId,year,currency,profile});
    });
  }

  async function reissueAnnualReceipt(input){
    const tenant=await authorize(input,{action:'write',roles:WRITE_ROLES}),actor=writeActor(input);
    const receiptId=uuid(input.annualReceiptId,'Annual receipt ID'),expected=positiveInt(input.expectedVersion,'Expected version'),reason=reasonText(input.reason,'Reissue reason');
    const profileVersion=positiveInt(input.profileVersion,'Profile version');
    return tenantPool.withTransaction(tenant,async session=>{
      await requireActiveMembership(session,tenant,actor,input.auditSession);
      await takeTenantGate(session);
      const prior=await readReceiptRow(session,tenant,receiptId,{tag:'lock',lock:true});
      if(prior.status!=='voided')refuse('Void the annual receipt before preparing a replacement.');
      if(Number(prior.version)!==expected)conflict('Receipt changed. Refresh before reissuing.');
      const {rows:[taken]}=await session.query(
        `/*fr-annual:replacement-issued*/ SELECT annual_receipt_id FROM fundraising_annual_receipts WHERE tenant_id=$1 AND prior_receipt_id=$2 AND status='issued' LIMIT 1`,[tenant,receiptId]);
      if(taken)refuse('Original already has an issued replacement; use that receipt for later correction.');
      const profile=await requireCurrentProfile(session,tenant,profileVersion);
      return prepareInSession(session,tenant,actor,{partyId:prior.party_id,year:Number(prior.calendar_year),currency:prior.currency,profile,priorReceiptId:receiptId,reissueReason:reason});
    });
  }

  async function issueAnnualReceipt(input){
    const tenant=await authorize(input,{action:'write',roles:WRITE_ROLES}),actor=writeActor(input);
    const receiptId=uuid(input.annualReceiptId,'Annual receipt ID'),expected=positiveInt(input.expectedVersion,'Expected version');
    if(typeof input.preparationDigest!=='string'||!/^[a-f0-9]{64}$/.test(input.preparationDigest))invalid('Preparation digest must be a lowercase SHA-256.');
    const issueDate=isoDay(input.issueDate,'Issue date');
    if(issueDate>now().slice(0,10))invalid('Issue date must be an actual nonfuture date.');
    if(input.channel!=='print')invalid('Receipts are issued by print only.');
    if(input.printed!==true||input.handSigned!==true)invalid('Printing and hand-signing must both be confirmed by staff.');
    return tenantPool.withTransaction(tenant,async session=>{
      await requireActiveMembership(session,tenant,actor,input.auditSession);
      await takeTenantGate(session);
      // Lock order: the receipt, then its gifts in gift_id order. Gift corrections lock the gift first and only read the receipt tables, so they cannot deadlock with this.
      const row=await readReceiptRow(session,tenant,receiptId,{tag:'lock',lock:true});
      if(row.status!=='prepared')refuse(row.status==='issued'?'Receipt was already issued. Repeated issue is not permitted.':'A voided receipt cannot be issued. Prepare a new one.');
      if(Number(row.version)!==expected)conflict('Receipt changed. Refresh before issuing.');
      if(row.snapshot_sha256!==input.preparationDigest)conflict('Receipt snapshot changed. Reopen the prepared receipt.');
      const stored=verifiedSnapshot(row),year=Number(row.calendar_year);
      if(issueDate<stored.gifts.reduce((latest,gift)=>gift.giftDate>latest?gift.giftDate:latest,''))invalid('Issue date must be on or after the last gift date.');
      const {rows:storedRows}=await session.query(
        `/*fr-annual:gifts-lock*/ SELECT a.gift_id,a.amount_cents::text AS amount_cents FROM fundraising_annual_receipt_gifts a
         JOIN fundraising_gifts g ON g.tenant_id=a.tenant_id AND g.gift_id=a.gift_id
         WHERE a.tenant_id=$1 AND a.annual_receipt_id=$2 ORDER BY a.gift_id FOR UPDATE OF g`,[tenant,receiptId]);
      const profile=await requireCurrentProfile(session,tenant,Number(row.profile_version));
      const policy=await requirePolicyInForce(session,tenant);
      if(stored.policy?.version!==policy.policyVersion)refuse(STALE_POLICY_MESSAGE);
      const party=await readParty(session,tenant,row.party_id);
      if(party.status==='merged'&&!row.prior_receipt_id)refuse('This receipt identity was merged. Select the surviving party.');
      const current=await eligibleGifts(session,tenant,row.party_id,year,row.currency);
      const changed='Gifts changed since preparation. Void this receipt and prepare it again.';
      if(!sameGifts(current,stored.gifts)||storedRows.length!==current.length||storedRows.some((item,index)=>item.gift_id!==current[index].giftId||dbCents(item.amount_cents,'Gift amount')!==current[index].amountCents))refuse(changed);
      const rebuilt=buildAnnualReceiptSnapshot({profile,party:{partyId:party.party_id,displayName:party.display_name},calendarYear:year,currency:row.currency,gifts:current,preparedAt:stored.preparedAt,policy});
      if(receiptSnapshotSha256(rebuilt)!==row.snapshot_sha256)refuse('Profile or source records changed. Prepare and review a new receipt.');
      if(row.prior_receipt_id){
        const prior=await readReceiptRow(session,tenant,row.prior_receipt_id,{tag:'lock-prior',lock:true});
        if(prior.status!=='voided')refuse('Void the previous issued receipt before issuing its replacement.');
      }
      if(await activeIssued(session,tenant,row.party_id,year,row.currency))refuse('An annual receipt for this year and currency is already issued. Void it first, then reissue.');
      const {rows:[overlap]}=await session.query(
        `/*fr-annual:overlap-annual*/ SELECT mine.annual_receipt_id FROM fundraising_annual_receipt_gifts mine
         JOIN fundraising_annual_receipt_gifts other ON other.tenant_id=mine.tenant_id AND other.gift_id=mine.gift_id AND other.annual_receipt_id<>mine.annual_receipt_id
         JOIN fundraising_annual_receipts r ON r.tenant_id=other.tenant_id AND r.annual_receipt_id=other.annual_receipt_id AND r.status='issued'
         WHERE mine.tenant_id=$1 AND mine.annual_receipt_id=$2 LIMIT 1`,[tenant,receiptId]);
      if(overlap)refuse('A gift on this receipt is already covered by another issued annual receipt.');
      const {rows:[individual]}=await session.query(
        `/*fr-annual:overlap-individual*/ SELECT mine.gift_id FROM fundraising_annual_receipt_gifts mine
         JOIN fundraising_receipts i ON i.tenant_id=mine.tenant_id AND i.gift_id=mine.gift_id AND i.status='issued'
         WHERE mine.tenant_id=$1 AND mine.annual_receipt_id=$2 LIMIT 1`,[tenant,receiptId]);
      if(individual)refuse('A gift on this receipt already has an issued individual receipt. Void that receipt first.');
      // Numbering: the same counter and statements as individual receipts; created on first use inside this transaction and rolled back with it.
      await session.query(
        `/*fr-annual:counter-ensure*/ INSERT INTO fundraising_receipt_counters(tenant_id,prefix,next_number) VALUES($1,'R-',1) ON CONFLICT (tenant_id) DO NOTHING`,[tenant]);
      const {rows:[counter]}=await session.query(
        `/*fr-annual:counter-next*/ UPDATE fundraising_receipt_counters SET next_number=next_number+1 WHERE tenant_id=$1 RETURNING prefix,next_number-1 AS assigned_number`,[tenant]);
      const assigned=Number(counter?.assigned_number);
      if(!counter||!Number.isSafeInteger(assigned)||assigned<1)persistenceFail(PERSISTENCE_CODES.UNAVAILABLE,'Receipt numbering is unavailable.');
      const receiptNumber=formatReceiptNumber(counter.prefix,assigned);
      let issued;
      try{
        ({rows:[issued]}=await session.query(
          `/*fr-annual:issue*/ UPDATE fundraising_annual_receipts
           SET status='issued',receipt_number=$4,issue_date=$5::date,issue_channel='print',printed=true,hand_signed=true,issued_by_identity_id=$6,version=version+1
           WHERE tenant_id=$1 AND annual_receipt_id=$2 AND version=$3 AND status='prepared'
           RETURNING ${COLUMNS}`,[tenant,receiptId,expected,receiptNumber,issueDate,actor]));
      }catch(error){
        if(isUniqueViolation(error)||isCheckViolation(error))refuse('Another issued receipt now covers this year or one of these gifts. Refresh and review.');
        throw error;
      }
      if(!issued)conflict('Receipt changed. Refresh before issuing.');
      await appendEvent(session,{tenant,targetId:receiptId,action:'receipt.issued',actor,details:{
        partyId:row.party_id,calendarYear:year,currency:row.currency,giftCount:Number(row.gift_count),receiptNumber,issueDate,profileVersion:Number(row.profile_version),
        monetaryCents:dbCents(row.monetary_cents,'Receipt value'),priorReceiptId:row.prior_receipt_id??null,channel:'print',staffConfirmed:true,snapshotSha256:row.snapshot_sha256
      }});
      return mapReceipt(issued);
    });
  }

  async function voidAnnualReceipt(input){
    const tenant=await authorize(input,{action:'write',roles:WRITE_ROLES}),actor=writeActor(input);
    const receiptId=uuid(input.annualReceiptId,'Annual receipt ID'),expected=positiveInt(input.expectedVersion,'Expected version'),reason=reasonText(input.reason,'Void reason');
    return tenantPool.withTransaction(tenant,async session=>{
      await requireActiveMembership(session,tenant,actor,input.auditSession);
      await takeTenantGate(session);
      const row=await readReceiptRow(session,tenant,receiptId,{tag:'lock',lock:true});
      if(row.status!=='prepared'&&row.status!=='issued')refuse('Only a prepared or issued annual receipt can be voided.');
      if(Number(row.version)!==expected)conflict('Receipt changed. Refresh before voiding.');
      const {rows:[voided]}=await session.query(
        `/*fr-annual:void*/ UPDATE fundraising_annual_receipts SET status='voided',void_reason=$4,voided_by_identity_id=$5,version=version+1
         WHERE tenant_id=$1 AND annual_receipt_id=$2 AND version=$3 AND status IN ('prepared','issued')
         RETURNING ${COLUMNS}`,[tenant,receiptId,expected,reason,actor]);
      if(!voided)conflict('Receipt changed. Refresh before voiding.');
      await appendEvent(session,{tenant,targetId:receiptId,action:'receipt.voided',actor,details:{partyId:row.party_id,calendarYear:Number(row.calendar_year),fromStatus:row.status,receiptNumber:row.receipt_number??null,reason}});
      return mapReceipt(voided);
    });
  }

  async function getAnnualReceipt(input){
    const tenant=await authorize(input,{action:'read',roles:READ_ROLES});
    const receiptId=uuid(input.annualReceiptId,'Annual receipt ID');
    return tenantPool.withTenantSession(tenant,async session=>{
      const receipt=mapReceipt(await readReceiptRow(session,tenant,receiptId));
      const {rows:gifts}=await session.query(
        `/*fr-annual:gifts-list*/ SELECT a.gift_id,g.gift_date::text AS gift_date,a.amount_cents::text AS amount_cents,a.currency FROM fundraising_annual_receipt_gifts a
         JOIN fundraising_gifts g ON g.tenant_id=a.tenant_id AND g.gift_id=a.gift_id
         WHERE a.tenant_id=$1 AND a.annual_receipt_id=$2 ORDER BY a.gift_id`,[tenant,receiptId]);
      const {rows:events}=await session.query(
        `/*fr-annual:events*/ SELECT event_id,target_type,target_id,action,actor_identity_id,details,at FROM fundraising_events
         WHERE tenant_id=$1 AND target_type='receipt' AND target_id=$2 ORDER BY at,event_id`,[tenant,receiptId]);
      return {...receipt,gifts:gifts.map(mapGift),events:events.map(mapEvent)};
    });
  }

  const filterKey=filter=>sha256(JSON.stringify([filter.status,filter.partyId,filter.calendarYear]));
  function decodeCursor(value,tenant,filter){
    if(value===undefined||value===null)return null;
    try{
      if(typeof value!=='string'||value.length>1000)throw new Error('cursor');
      const decoded=Buffer.from(value,'base64url');if(decoded.toString('base64url')!==value)throw new Error('cursor');
      const parsed=JSON.parse(decoded.toString('utf8'));
      if(parsed.kind!=='annual-receipt'||parsed.tenantId!==tenant||parsed.filter!==filterKey(filter)||typeof parsed.lastAt!=='string'||!parsed.lastAt||parsed.lastAt.length>64)throw new Error('cursor');
      uuid(parsed.lastId,'Cursor ID');
      return parsed;
    }catch{invalid('Annual receipt cursor is invalid.');}
  }
  async function listAnnualReceipts(input){
    const tenant=await authorize(input,{action:'read',roles:READ_ROLES});
    const filter={
      status:input.status===undefined||input.status===null?null:STATUSES.has(input.status)?input.status:invalid('Receipt status is invalid.'),
      partyId:optionalUuid(input.partyId,'Party ID'),
      calendarYear:input.calendarYear===undefined||input.calendarYear===null?null:(Number.isSafeInteger(input.calendarYear)&&input.calendarYear>=MIN_YEAR&&input.calendarYear<=MAX_YEAR?input.calendarYear:invalid('Calendar year is invalid.'))
    };
    const limit=input.limit===undefined?50:input.limit;
    if(!Number.isSafeInteger(limit)||limit<1||limit>100)invalid('Limit must be between 1 and 100.');
    const cursor=decodeCursor(input.cursor,tenant,filter);
    return tenantPool.withTenantSession(tenant,async session=>{
      const {rows}=await session.query(
        `/*fr-annual:list*/ SELECT ${LIST_COLUMNS} FROM fundraising_annual_receipts
         WHERE tenant_id=$1 AND ($2::text IS NULL OR status=$2) AND ($3::uuid IS NULL OR ${inGroup('party_id',3)}) AND ($4::integer IS NULL OR calendar_year=$4)
           AND ($5::timestamptz IS NULL OR (created_at,annual_receipt_id)<($5::timestamptz,$6::uuid))
         ORDER BY created_at DESC,annual_receipt_id DESC LIMIT $7`,
        [tenant,filter.status,filter.partyId,filter.calendarYear,cursor?.lastAt??null,cursor?.lastId??null,limit+1]);
      const page=rows.slice(0,limit),last=page.at(-1);
      const nextCursor=rows.length>limit&&last?Buffer.from(JSON.stringify({kind:'annual-receipt',tenantId:tenant,filter:filterKey(filter),lastAt:last.created_at_text,lastId:last.annual_receipt_id})).toString('base64url'):null;
      return {annualReceipts:page.map(mapSummary),nextCursor};
    });
  }

  return Object.freeze({previewAnnualReceipt,prepareAnnualReceipt,listAnnualReceipts,getAnnualReceipt,issueAnnualReceipt,voidAnnualReceipt,reissueAnnualReceipt});
}
