import {randomUUID} from 'node:crypto';
import {madeWithKey} from './auditContext.js';
import {PERSISTENCE_CODES,persistenceFail,canonicalJson,sha256} from '../persistence/contract.js';
import * as rules from './fundraisingRules.js';
import {refuse} from './fundraisingRules.js';
import {createSensitiveAuditService} from './sensitiveAuditService.js';
import {inGroup,recordedColumns,recordedFields} from './partyGroup.js';
import {money} from './fundraisingPdf.js';

// Fundraising core persistence. Every statement names tenant_id explicitly and binds it as $1: row-level security is
// the second line of defence, never the only one. Dates are cast to text and bigint money to text in SQL so the driver
// never turns them into Date objects or lossy numbers. Statement markers (/*fr-...*/) identify statements in tests.

const fail=message=>persistenceFail(PERSISTENCE_CODES.INVALID,message);
const conflict=message=>persistenceFail(PERSISTENCE_CODES.CONFLICT,message);
const notFound=message=>persistenceFail(PERSISTENCE_CODES.NOT_FOUND,message);
const {assertUuid,optionalUuid}=rules;

const GIFT_COLUMNS=`gift_id,party_id,gift_date::text AS gift_date,amount_cents::text AS amount_cents,currency,gift_type,payment_method,gift_kind,status,status_reason,
  refund_date::text AS refund_date,campaign_id,pledge_id,external_ref,notes,acknowledged_on::text AS acknowledged_on,acknowledgement_channel,acknowledgement_notes,
  recorded_by_identity_id,version,created_at,updated_at`;
const ADJUSTMENT_COLUMNS='adjustment_id,gift_id,kind,effective_date::text AS effective_date,amount_cents::text AS amount_cents,currency,before_facts,after_facts,reason,actor_identity_id,created_at';
const PLEDGE_COLUMNS=`pledge_id,party_id,name,amount_cents::text AS amount_cents,currency,start_date::text AS start_date,installments,frequency,designation_id,campaign_id,
  status,notes,created_by_identity_id,version`;
const PLEDGE_PROVENANCE_COLUMNS=`import_source_sha256,import_external_ref,import_idempotency_key,pledge_request_sha256`;
const PLEDGE_VIEW_COLUMNS=`${PLEDGE_COLUMNS},${PLEDGE_PROVENANCE_COLUMNS}`;
const CAMPAIGN_COLUMNS=`campaign_id,name,campaign_type,goal_cents::text AS goal_cents,currency,start_date::text AS start_date,end_date::text AS end_date,status,description,version`;
const DESIGNATION_COLUMNS='designation_id,name,department,parent_designation_id,account_code,description,status,version';
const SETTINGS_COLUMNS='base_currency,fiscal_year_start_month,acknowledgement_task_enabled,version,created_at,updated_at';

const safe=(value,label)=>{const number=Number(value);if(!Number.isSafeInteger(number))fail(`${label} is not a safe integer.`);return number;};
const count=(value,label,max)=>{if(!Number.isSafeInteger(value)||value<1||value>max)fail(`${label} must be between 1 and ${max}.`);return value;};
const offsetOf=value=>{if(!Number.isSafeInteger(value)||value<0)fail('Offset must be zero or a positive integer.');return value;};
const enumOrNull=(value,allowed,label)=>value===undefined||value===null?null:allowed.includes(value)?value:fail(`${label} is invalid.`);
const dateOrNull=(value,label)=>value===undefined||value===null?null:rules.assertIsoDate(value,label);
const pick=(input,keys)=>Object.fromEntries(keys.filter(key=>input[key]!==undefined).map(key=>[key,input[key]]));
const refuseKeys=(input,keys)=>{for(const key of keys)if(input[key]!==undefined)fail(`${key} cannot be changed.`);};
const idempotencyKey=value=>{
  const key=typeof value==='string'?value.trim():'';
  if(!key||key.length>200||/[\u0000-\u001f\u007f]/.test(key))fail('An idempotency key of 1 to 200 printable characters is required.');
  return key;
};

const historicalPledgeRequestHash=pledge=>sha256(canonicalJson({request:'fundraising.pledge.import',version:1,pledge:{
  partyId:pledge.partyId,name:pledge.name,amountCents:pledge.amountCents,currency:pledge.currency,startDate:pledge.startDate,
  installments:pledge.installments,frequency:pledge.frequency,designationId:pledge.designationId,campaignId:pledge.campaignId,
  status:pledge.status,notes:pledge.notes,externalRef:pledge.externalRef,importSourceSha256:pledge.importSourceSha256}}));

const mapSettings=row=>row?{configured:true,baseCurrency:row.base_currency,fiscalYearStartMonth:Number(row.fiscal_year_start_month),
  acknowledgementTaskEnabled:row.acknowledgement_task_enabled===true,version:Number(row.version),createdAt:row.created_at,updatedAt:row.updated_at}
  :{configured:false,baseCurrency:null,fiscalYearStartMonth:7,acknowledgementTaskEnabled:false,version:0,createdAt:null,updatedAt:null};
const mapCampaign=row=>({campaignId:row.campaign_id,name:row.name,campaignType:row.campaign_type,goalCents:safe(row.goal_cents,'Goal'),currency:row.currency,
  startDate:row.start_date??null,endDate:row.end_date??null,status:row.status,description:row.description??null,version:Number(row.version)});
const mapDesignation=row=>({designationId:row.designation_id,name:row.name,department:row.department??null,parentDesignationId:row.parent_designation_id??null,
  accountCode:row.account_code??null,description:row.description??null,status:row.status,version:Number(row.version)});
const mapPledgeStored=row=>({pledgeId:row.pledge_id,partyId:row.party_id,name:row.name,amountCents:safe(row.amount_cents,'Pledge amount'),currency:row.currency,
  startDate:row.start_date,installments:Number(row.installments),frequency:row.frequency,designationId:row.designation_id??null,campaignId:row.campaign_id??null,
  status:row.status,notes:row.notes??null,createdByIdentityId:row.created_by_identity_id??null,version:Number(row.version),
  ...recordedFields(row),
  ...(row.import_source_sha256?{importSourceSha256:row.import_source_sha256,externalRef:row.import_external_ref,importIdempotencyKey:row.import_idempotency_key,requestSha256:row.pledge_request_sha256}: {})});
const mapGift=(row,allocations=[],activeReceipt=null)=>({
  giftId:row.gift_id,partyId:row.party_id,giftDate:row.gift_date,amountCents:safe(row.amount_cents,'Gift amount'),currency:row.currency,giftType:row.gift_type,
  paymentMethod:row.payment_method,giftKind:row.gift_kind,status:row.status,statusReason:row.status_reason??null,refundDate:row.refund_date??null,
  campaignId:row.campaign_id??null,pledgeId:row.pledge_id??null,externalRef:row.external_ref??null,notes:row.notes??null,
  acknowledgement:row.acknowledged_on?{acknowledgedOn:row.acknowledged_on,channel:row.acknowledgement_channel??null,notes:row.acknowledgement_notes??null}:null,
  allocations:allocations.map(item=>({designationId:item.designation_id,amountCents:safe(item.amount_cents,'Allocation amount'),currency:item.currency})),
  activeReceipt:activeReceipt?{receiptId:activeReceipt.receipt_id,receiptNumber:activeReceipt.receipt_number??null}:null,
  recordedByIdentityId:row.recorded_by_identity_id,version:Number(row.version),createdAt:row.created_at,updatedAt:row.updated_at,
  ...recordedFields(row)
});
const mapFiscalAssignment=row=>row?{assignmentId:row.assignment_id,giftId:row.gift_id,assignmentVersion:Number(row.assignment_version),fiscalStartYear:Number(row.fiscal_start_year),
  fiscalStartMonth:Number(row.fiscal_start_month),fiscalYearLabel:rules.fiscalYearRange(`${String(row.fiscal_start_year).padStart(4,'0')}-${String(row.fiscal_start_month).padStart(2,'0')}-01`,Number(row.fiscal_start_month)).label,
  previousAssignmentId:row.previous_assignment_id??null,reason:row.reason,assignedByIdentityId:row.assigned_by_identity_id,assignedAt:row.assigned_at}:null;
const mapAdjustment=row=>({adjustmentId:row.adjustment_id,giftId:row.gift_id,kind:row.kind,effectiveDate:row.effective_date,amountCents:safe(row.amount_cents,'Adjustment amount'),currency:row.currency,
  beforeFacts:row.before_facts,afterFacts:row.after_facts,reason:row.reason,actorIdentityId:row.actor_identity_id,createdAt:row.created_at});
const mapEvent=row=>({eventId:row.event_id,targetType:row.target_type,targetId:row.target_id,action:row.action,actorIdentityId:row.actor_identity_id??null,details:row.details??{},at:row.at});
const mapReceipt=row=>({receiptId:row.receipt_id,giftId:row.gift_id,partyId:row.party_id,status:row.status,receiptNumber:row.receipt_number??null,profileVersion:Number(row.profile_version),
  snapshot:row.snapshot??null,snapshotSha256:row.snapshot_sha256??null,monetaryCents:safe(row.monetary_cents??0,'Receipt amount'),currency:row.currency,issueDate:row.issue_date??null,
  channel:row.issue_channel??null,priorReceiptId:row.prior_receipt_id??null,voidReason:row.void_reason??null,version:Number(row.version),createdAt:row.created_at});

export function createFundraisingRepository({tenantPool,jobRepository=null,auditService=null,clock=()=>new Date()}={}){
  if(!tenantPool||typeof tenantPool.withTenantSession!=='function'||typeof tenantPool.withTransaction!=='function')fail('A tenant PostgreSQL pool is required.');
  if(typeof clock!=='function')fail('A clock function is required.');
  const audit=auditService;
  const now=()=>{const value=new Date(clock());if(Number.isNaN(value.getTime()))fail('Clock value is invalid.');return value.toISOString();};
  const today=()=>now().slice(0,10);
  const asOfOf=value=>value===undefined||value===null?today():rules.assertIsoDate(value,'As-of date');

  async function requireActiveMembership(session,tenant,identity,auditSession=null){
    if(audit)await audit.assertActor(session,tenant,identity,auditSession);
    const {rows:[row]}=await session.query('/*membership:active*/ SELECT wimblo_platform.active_membership(requested.tenant_id,$2::uuid) AS active FROM (SELECT $1::uuid AS tenant_id) AS requested',[tenant,identity]);
    if(!row?.active)persistenceFail(PERSISTENCE_CODES.ISOLATION,'Active tenant membership is required.');
  }
  async function appendEvent(session,{tenant,targetType,targetId,action,actor,details={}}){
    await session.query(
      `/*fr-event:insert*/ INSERT INTO fundraising_events(tenant_id,event_id,target_type,target_id,action,actor_identity_id,details,at)
       VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::timestamptz)`,[tenant,randomUUID(),targetType,targetId,action,actor,JSON.stringify(madeWithKey(details)),now()]);
  }
  async function appendAdjustment(session,{tenant,giftId,kind,effectiveDate,amountCents,currency,beforeFacts,afterFacts,reason,actor}){
    const {rows:[row]}=await session.query(`/*fr-adjustment:insert*/ INSERT INTO fundraising_gift_adjustments(tenant_id,adjustment_id,gift_id,kind,effective_date,amount_cents,currency,before_facts,after_facts,reason,actor_identity_id,created_at)
      VALUES($1,$2,$3,$4,$5::date,$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12::timestamptz)
      RETURNING ${ADJUSTMENT_COLUMNS}`,
      [tenant,randomUUID(),giftId,kind,effectiveDate,amountCents,currency,JSON.stringify(beforeFacts),JSON.stringify(afterFacts),reason,actor,now()]);
    return row?mapAdjustment(row):null;
  }
  const ids=input=>({tenant:assertUuid(input?.tenantId,'Tenant ID'),actor:assertUuid(input?.actorIdentityId,'Actor identity ID'),auditSession:input?.auditSession??null});

  async function readSettings(session,tenant,mode='read'){
    const marker={read:'get',update:'lock',share:'share'}[mode],lock={read:'',update:' FOR UPDATE',share:' FOR SHARE'}[mode];
    const {rows:[row]}=await session.query(`/*fr-settings:${marker}*/ SELECT ${SETTINGS_COLUMNS} FROM fundraising_settings WHERE tenant_id=$1${lock}`,[tenant]);
    return row?mapSettings(row):null;
  }
  async function requireSettings(session,tenant,mode='read'){
    const settings=await readSettings(session,tenant,mode);
    if(!settings)refuse('Fundraising settings must be saved before records can be created.');
    return settings;
  }
  async function requireParty(session,tenant,partyId){
    const {rows}=await session.query('/*fr-party:exists*/ SELECT 1 AS ok FROM parties WHERE tenant_id=$1 AND party_id=$2',[tenant,partyId]);
    if(!rows.length)fail('The donor was not found.');
  }
  async function requireCampaign(session,tenant,campaignId){
    if(!campaignId)return;
    const {rows}=await session.query('/*fr-campaign:exists*/ SELECT 1 AS ok FROM fundraising_campaigns WHERE tenant_id=$1 AND campaign_id=$2',[tenant,campaignId]);
    if(!rows.length)fail('The campaign was not found.');
  }
  async function requireDesignation(session,tenant,designationId){
    if(!designationId)return;
    const {rows}=await session.query('/*fr-designation:exists*/ SELECT 1 AS ok FROM fundraising_designations WHERE tenant_id=$1 AND designation_id=$2',[tenant,designationId]);
    if(!rows.length)fail('The designation was not found.');
  }
  async function requireUsableDesignations(session,tenant,designationIds){
    if(!designationIds.length)return;
    const {rows}=await session.query('/*fr-designation:usable*/ SELECT designation_id,status FROM fundraising_designations WHERE tenant_id=$1 AND designation_id=ANY($2::uuid[])',[tenant,designationIds]);
    const byId=new Map(rows.map(row=>[row.designation_id,row.status]));
    for(const id of designationIds){if(!byId.has(id))fail('A designation on this gift was not found.');if(byId.get(id)!=='active')fail('An inactive designation cannot receive gifts.');}
  }

  // ---- gifts: shared helpers ----------------------------------------------

  async function loadAllocations(session,tenant,giftIds){
    const {rows}=await session.query(
      `/*fr-gift:allocations*/ SELECT gift_id,designation_id,amount_cents::text AS amount_cents,currency FROM fundraising_gift_allocations
       WHERE tenant_id=$1 AND gift_id=ANY($2::uuid[]) ORDER BY gift_id,designation_id`,[tenant,giftIds]);
    return rows;
  }
  async function hydrate(session,tenant,rows){
    if(!rows.length)return [];
    const giftIds=rows.map(row=>row.gift_id),allocations=await loadAllocations(session,tenant,giftIds);
    const {rows:receipts}=await session.query(
      `/*fr-gift:active-receipts*/ SELECT gift_id,receipt_id,receipt_number FROM fundraising_receipts WHERE tenant_id=$1 AND gift_id=ANY($2::uuid[]) AND status='issued'`,[tenant,giftIds]);
    const fiscal=await latestFiscalAssignments(session,tenant,giftIds);
    return rows.map(row=>withFiscal(mapGift(row,allocations.filter(item=>item.gift_id===row.gift_id),receipts.find(item=>item.gift_id===row.gift_id)??null),fiscal.get(row.gift_id)));
  }
  async function lockGift(session,tenant,giftId,expected){
    const {rows:[row]}=await session.query(`/*fr-gift:lock*/ SELECT ${GIFT_COLUMNS} FROM fundraising_gifts WHERE tenant_id=$1 AND gift_id=$2 FOR UPDATE`,[tenant,giftId]);
    if(!row)notFound('Gift was not found.');
    if(expected!==undefined)requireVersion(row,expected);
    return row;
  }
  function requireVersion(row,expected){if(Number(row.version)!==expected)conflict('Gift version conflict. Reload before retrying.');}
  async function insertAllocations(session,tenant,giftId,currency,allocations){
    await session.query(
      `/*fr-allocation:insert*/ INSERT INTO fundraising_gift_allocations(tenant_id,gift_id,designation_id,amount_cents,currency)
       SELECT $1::uuid,$2::uuid,t.designation_id,t.amount_cents,$5::char(3) FROM unnest($3::uuid[],$4::bigint[]) AS t(designation_id,amount_cents)`,
      [tenant,giftId,allocations.map(item=>item.designationId),allocations.map(item=>item.amountCents),currency]);
  }
  // Locks the pledge row, then refuses a gift that would take posted receipts past the pledge amount. The lock is what makes the race safe.
  async function checkPledgeCapacity(session,tenant,{pledgeId,partyId,currency,amountCents,excludeGiftId=null}){
    const {rows:[pledge]}=await session.query(`/*fr-pledge:lock*/ SELECT ${PLEDGE_COLUMNS},public.wimblo_crm_party_group(party_id) AS donor_ids FROM fundraising_pledges WHERE tenant_id=$1 AND pledge_id=$2 FOR UPDATE`,[tenant,pledgeId]);
    if(!pledge)fail('The pledge was not found.');
    if(!(pledge.donor_ids??[pledge.party_id]).includes(partyId))fail('A gift can only be applied to a pledge from the same donor.');
    if(pledge.currency!==currency)fail('The gift currency must match the pledge currency.');
    const {rows:[sum]}=await session.query(
      `/*fr-pledge:received*/ SELECT COALESCE(SUM(amount_cents),0)::text AS received_cents FROM fundraising_gifts
       WHERE tenant_id=$1 AND pledge_id=$2 AND status='posted' AND ($3::uuid IS NULL OR gift_id<>$3)`,[tenant,pledgeId,excludeGiftId]);
    if(safe(sum.received_cents,'Received total')+amountCents>safe(pledge.amount_cents,'Pledge amount'))refuse('This gift would take the pledge past its pledged amount.');
  }
  async function findByKey(session,tenant,key,hash){
    const {rows:[row]}=await session.query(
      `/*fr-gift:idempotent*/ SELECT ${GIFT_COLUMNS},request_sha256 FROM fundraising_gifts WHERE tenant_id=$1 AND idempotency_key=$2`,[tenant,key]);
    if(!row)return null;
    if(row.request_sha256!==hash)conflict('This idempotency key was already used for a different gift request.');
    return (await hydrate(session,tenant,[row]))[0];
  }

  // ---- gifts: create ------------------------------------------------------

  // The allocation-sum constraint trigger is DEFERRABLE INITIALLY DEFERRED. A failure at COMMIT is reported by the pool as an ambiguous commit and drops the connection,
  // so force the check inside the transaction where it surfaces as a normal INVALID error.
  const settleDeferredChecks=session=>session.query('/*fr-constraints:immediate*/ SET CONSTRAINTS ALL IMMEDIATE');

  async function createGift(input){
    const {tenant,actor,auditSession}=ids(input),key=idempotencyKey(input.idempotencyKey),gift=rules.normalizeGiftInput(input),hash=rules.giftRequestHash(gift),giftId=randomUUID();
    return tenantPool.withTransaction(tenant,async session=>{
      if(audit)await audit.assertActor(session,tenant,actor,auditSession);else await requireActiveMembership(session,tenant,actor,auditSession);
      const settings=await requireSettings(session,tenant,'share');
      if(gift.currency!==settings.baseCurrency)fail('Gift currency must match the tenant currency.');
      const replay=await findByKey(session,tenant,key,hash);
      if(replay)return {gift:replay,created:false};
      await requireParty(session,tenant,gift.partyId);await requireCampaign(session,tenant,gift.campaignId);
      await requireUsableDesignations(session,tenant,gift.allocations.map(item=>item.designationId));
      if(gift.pledgeId)await checkPledgeCapacity(session,tenant,{pledgeId:gift.pledgeId,partyId:gift.partyId,currency:gift.currency,amountCents:gift.amountCents});
      const stamp=now();
      const {rows:[row]}=await session.query(
        `/*fr-gift:insert*/ INSERT INTO fundraising_gifts(tenant_id,gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,gift_kind,status,campaign_id,pledge_id,
           external_ref,notes,idempotency_key,request_sha256,recorded_by_identity_id,created_at,updated_at)
         VALUES($1,$2,$3,$4::date,$5,$6,$7,$8,$9,'posted',$10,$11,$12,$13,$14,$15,$16,$17::timestamptz,$17::timestamptz)
         ON CONFLICT (tenant_id,idempotency_key) DO NOTHING RETURNING ${GIFT_COLUMNS}`,
        [tenant,giftId,gift.partyId,gift.giftDate,gift.amountCents,gift.currency,gift.giftType,gift.paymentMethod,gift.giftKind,gift.campaignId,gift.pledgeId,gift.externalRef,gift.notes,key,hash,actor,stamp]);
      if(!row){
        // Another request with this key committed between the lookup and the insert.
        const winner=await findByKey(session,tenant,key,hash);
        if(!winner)conflict('The gift could not be recorded. Retry the request.');
        return {gift:winner,created:false};
      }
      const createdId=row.gift_id;
      const transactionKey=randomUUID();
      await insertAllocations(session,tenant,createdId,gift.currency,gift.allocations);
      await settleDeferredChecks(session);
      if(audit)await audit.recordInTransaction(session,{tenantId:tenant,actorIdentityId:actor,action:'financial.gift.created',targetType:'gift',targetId:createdId,details:{amountCents:gift.amountCents,currency:gift.currency},transactionKey});
      await appendEvent(session,{tenant,targetType:'gift',targetId:createdId,action:'gift.created',actor,
        details:{partyId:gift.partyId,amountCents:gift.amountCents,currency:gift.currency,giftType:gift.giftType,campaignId:gift.campaignId,pledgeId:gift.pledgeId}});
      if(settings.acknowledgementTaskEnabled){
        if(!jobRepository||typeof jobRepository.enqueueInTransaction!=='function')fail('Acknowledgement tasks require the durable job repository.');
        await jobRepository.enqueueInTransaction(session,{tenantId:tenant,kind:'fundraising.acknowledgement_task',idempotencyKey:`fundraising.ack-task:${createdId}`,
          payload:{giftId:createdId,partyId:gift.partyId,giftVersion:Number(row.version)}});
      }
      return {gift:(await hydrate(session,tenant,[row]))[0],created:true};
    });
  }

  // ---- gifts: correct, void, refund, acknowledge ----------------------------

  const currentOf=(row,allocations)=>({
    partyId:row.party_id,giftDate:row.gift_date,amountCents:safe(row.amount_cents,'Gift amount'),currency:row.currency,giftType:row.gift_type,paymentMethod:row.payment_method,
    giftKind:row.gift_kind,campaignId:row.campaign_id??null,pledgeId:row.pledge_id??null,externalRef:row.external_ref??null,notes:row.notes??null,
    allocations:allocations.map(item=>({designationId:item.designation_id,amountCents:safe(item.amount_cents,'Allocation amount')})),acknowledgedOn:row.acknowledged_on??null
  });

  // PostgreSQL refuses removing a fund line of a gift held by a merged record. Say so before writing anything.
  async function refuseChangingMergedFunds(session,tenant,row,held,wanted){
    if(held.length===wanted.length&&wanted.every(item=>held.some(old=>old.designationId===item.designationId)))return;
    const {rows}=await session.query(`/*fr-gift:merged-donor*/ SELECT 1 AS ok FROM parties WHERE tenant_id=$1 AND party_id=$2 AND status='merged'`,[tenant,row.party_id]);
    if(rows.length)refuse('This gift belongs to a record that was merged, so the funds it is split between cannot be changed.');
  }

  async function correctGift(input){
    const {tenant,actor,auditSession}=ids(input),giftId=assertUuid(input.giftId,'Gift ID'),expected=rules.expectedVersion(input.expectedVersion);
    refuseKeys(input,['currency','status']);
    const patch=pick(input,[...rules.CORRECTABLE_GIFT_FIELDS,'reason']);
    return tenantPool.withTransaction(tenant,async session=>{
      if(audit)await audit.assertActor(session,tenant,actor,auditSession);else await requireActiveMembership(session,tenant,actor,auditSession);
      const row=await lockGift(session,tenant,giftId,expected);
      if(row.status!=='posted')refuse('Only posted gifts can be corrected.');
      await refuseIfReceipted(session,tenant,giftId);
      const allocations=await loadAllocations(session,tenant,[giftId]),current=currentOf(row,allocations),plan=rules.planCorrection(current,patch);
      const {after,changedFields}=plan,changed=name=>changedFields.includes(name);
      if(changed('partyId'))await requireParty(session,tenant,after.partyId);
      if(changed('campaignId'))await requireCampaign(session,tenant,after.campaignId);
      const before=new Set(current.allocations.map(item=>item.designationId));
      if(changed('allocations'))await requireUsableDesignations(session,tenant,after.allocations.map(item=>item.designationId).filter(id=>!before.has(id)));
      // A new amount must not undo a refund or move under a link that counts the old one. A typing mistake below
      // what the refunds left can still be put right. Each refund leaves less than the one before, so the smallest is the
      // limit; the recorded times come from server clocks and can disagree.
      if(after.amountCents>current.amountCents){
        const {rows:[refund]}=await session.query(`/*fr-gift:refunded*/ SELECT after_facts->>'amountCents' AS amount_cents FROM fundraising_gift_adjustments
          WHERE tenant_id=$1 AND gift_id=$2 AND kind='refund' ORDER BY (after_facts->>'amountCents')::bigint LIMIT 1`,[tenant,giftId]);
        const left=refund?safe(refund.amount_cents,'Refunded gift amount'):null;
        if(left!==null&&after.amountCents>left)refuse(`Part of this gift was refunded, so its amount cannot be more than ${money(left,current.currency)}. Record a new gift instead.`);
      }
      if(after.amountCents!==current.amountCents)await refuseIfLinked(session,tenant,giftId,'correct the amount');
      // Only a change that adds to the pledge is capacity checked, so a gift on an over-filled pledge can still be reduced.
      if(after.pledgeId&&(changed('pledgeId')||changed('partyId')||after.amountCents>current.amountCents))
        await checkPledgeCapacity(session,tenant,{pledgeId:after.pledgeId,partyId:after.partyId,currency:after.currency,amountCents:after.amountCents,excludeGiftId:giftId});
      if(changed('allocations'))await refuseChangingMergedFunds(session,tenant,row,current.allocations,after.allocations);
      const {rows:[updated]}=await session.query(
        `/*fr-gift:update*/ UPDATE fundraising_gifts SET party_id=$3,gift_date=$4::date,amount_cents=$5,gift_type=$6,payment_method=$7,gift_kind=$8,campaign_id=$9,pledge_id=$10,
           external_ref=$11,notes=$12,version=version+1,updated_at=$13::timestamptz
         WHERE tenant_id=$1 AND gift_id=$2 AND version=$14 RETURNING ${GIFT_COLUMNS}`,
        [tenant,giftId,after.partyId,after.giftDate,after.amountCents,after.giftType,after.paymentMethod,after.giftKind,after.campaignId,after.pledgeId,after.externalRef,after.notes,now(),expected]);
      if(!updated)conflict('Gift version conflict. Reload before retrying.');
      if(changed('allocations')){
        await session.query('/*fr-allocation:delete*/ DELETE FROM fundraising_gift_allocations WHERE tenant_id=$1 AND gift_id=$2',[tenant,giftId]);
        await insertAllocations(session,tenant,giftId,after.currency,after.allocations);
      }
      await settleDeferredChecks(session);
      await appendEvent(session,{tenant,targetType:'gift',targetId:giftId,action:'gift.corrected',actor,
        details:{reason:plan.reason,changedFields,financialFields:plan.financialFields,before:plan.before,after:plan.afterSnapshot,fromVersion:expected,toVersion:Number(updated.version)}});
      const adjustment=await appendAdjustment(session,{tenant,giftId,kind:'correction',effectiveDate:after.giftDate,amountCents:after.amountCents,currency:after.currency,
        beforeFacts:plan.before,afterFacts:plan.afterSnapshot,reason:plan.reason,actor});
      return {gift:(await hydrate(session,tenant,[updated]))[0],adjustment};
    });
  }

  // Void, refund and acknowledgement share one guarded UPDATE shape: lock, check, write with the version guard, then record the event.
  // A receipted gift is frozen: correcting, voiding or refunding it would silently change what the donor was told.
  async function refuseIfReceipted(session,tenant,giftId){
    const {rows:issued}=await session.query(`/*fr-receipt:issued*/ SELECT 1 AS ok FROM fundraising_receipts WHERE tenant_id=$1 AND gift_id=$2 AND status='issued' LIMIT 1`,[tenant,giftId]);
    if(issued.length)refuse('This gift has an issued receipt. Void the receipt before correcting, voiding or refunding it.');
    const {rows:annual}=await session.query(
      `/*fr-annual-receipt:issued*/ SELECT 1 AS ok FROM fundraising_annual_receipts WHERE tenant_id=$1 AND status='issued' AND annual_receipt_id IN (SELECT annual_receipt_id FROM fundraising_annual_receipt_gifts WHERE tenant_id=$1 AND gift_id=$2) LIMIT 1`,
      [tenant,giftId]);
    if(annual.length)refuse('This gift is part of an issued annual receipt. Void the annual receipt first.');
  }
  // "Today" for refunds and acknowledgements is the workspace's calendar day.
  async function workspaceToday(session,tenant){
    const {rows:[core]}=await session.query(`/*fr-workspace:zone*/ SELECT config->>'displayTimezone' AS zone FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key='core'`,[tenant]);
    return new Intl.DateTimeFormat('en-CA',{timeZone:core?.zone||'UTC',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(now()));
  }
  // A linked grant or sponsorship counts the amount it was linked at, so the gift cannot shrink under it.
  async function refuseIfLinked(session,tenant,giftId,then){
    const {rows:grant}=await session.query('/*fr-gift:grant-link*/ SELECT 1 AS ok FROM grant_gift_links WHERE tenant_id=$1 AND gift_id=$2 AND unlinked_at IS NULL LIMIT 1',[tenant,giftId]);
    if(grant.length)refuse(`This gift is linked to a grant. Remove the grant link first, then ${then}.`);
    const {rows:[sponsorship]}=await session.query('/*fr-gift:sponsorship-link*/ SELECT public.wimblo_crm_event_gift_in_use(gift_id) AS used FROM fundraising_gifts WHERE tenant_id=$1 AND gift_id=$2',[tenant,giftId]);
    if(sponsorship?.used)refuse(`This gift is linked to an event sponsorship. Remove the sponsorship link first, then ${then}.`);
  }
  // The same request from the same person returns what it saved the first time. The gift row is already locked,
  // so a twin request waits here until the first one has committed its event.
  async function replayedRefund(session,{tenant,giftId,actor,requestId,requestSha256,row}){
    const {rows:[event]}=await session.query(
      `/*fr-refund:replay*/ SELECT actor_identity_id,details FROM fundraising_events WHERE tenant_id=$1 AND target_type='gift' AND target_id=$2 AND action='gift.refunded' AND details->>'requestId'=$3`,[tenant,giftId,requestId]);
    if(!event)return null;
    if(event.actor_identity_id!==actor||event.details.requestSha256!==requestSha256)conflict('This refund request ID was already used for a different request.');
    const {rows:[saved]}=await session.query(
      `/*fr-refund:adjustment*/ SELECT ${ADJUSTMENT_COLUMNS} FROM fundraising_gift_adjustments WHERE tenant_id=$1 AND gift_id=$2 AND adjustment_id=$3`,[tenant,giftId,event.details.adjustmentId]);
    return {gift:(await hydrate(session,tenant,[row]))[0],adjustment:mapAdjustment(saved)};
  }

  async function changeStatus(input,{action,transition}){
    const {tenant,actor,auditSession}=ids(input),giftId=assertUuid(input.giftId,'Gift ID'),expected=rules.expectedVersion(input.expectedVersion);
    const reason=rules.requireReason(input.reason),refunding=transition==='refunded';
    const refundDate=refunding?rules.assertIsoDate(input.refundDate,'Refund date'):null;
    const requestId=refunding&&input.requestId!==undefined?assertUuid(input.requestId,'Request ID'):null;
    const amountCents=refunding?input.amountCents:undefined,allocations=refunding?input.allocations:undefined;
    const requestSha256=requestId&&sha256(canonicalJson({request:'fundraising.gift.refund',version:1,giftId,expectedVersion:expected,refundDate,reason,amountCents:amountCents??null,
      allocations:allocations?[...allocations].sort((a,b)=>String(a.designationId).localeCompare(String(b.designationId))):null}));
    return tenantPool.withTransaction(tenant,async session=>{
      if(audit)await audit.assertActor(session,tenant,actor,auditSession);else await requireActiveMembership(session,tenant,actor,auditSession);
      const row=await lockGift(session,tenant,giftId);
      if(requestId){const replay=await replayedRefund(session,{tenant,giftId,actor,requestId,requestSha256,row});if(replay)return replay;}
      requireVersion(row,expected);
      rules.assertGiftTransition(row.status,transition);
      await refuseIfReceipted(session,tenant,giftId);
      const held=currentOf(row,await loadAllocations(session,tenant,[giftId]));
      if(amountCents!==undefined&&amountCents!==held.amountCents)
        return partialRefund(session,{tenant,actor,giftId,expected,row,current:held,reason,refundDate,requestId,requestSha256,amountCents,allocations});
      if(allocations!==undefined)fail('A full refund leaves no allocations. Enter the amount for a part refund.');
      if(refunding)rules.assertRefundDate(refundDate,row.gift_date,await workspaceToday(session,tenant));
      const stamp=now(),{rows:[updated]}=await session.query(
        `/*fr-gift:status*/ UPDATE fundraising_gifts SET status=$3,status_reason=$4,status_changed_at=$5::timestamptz,refund_date=$6::date,version=version+1,updated_at=$5::timestamptz
         WHERE tenant_id=$1 AND gift_id=$2 AND version=$7 AND status='posted' RETURNING ${GIFT_COLUMNS}`,
        [tenant,giftId,transition,reason,stamp,refundDate,expected]);
      if(!updated)conflict('Gift version conflict. Reload before retrying.');
      const adjustment=await appendAdjustment(session,{tenant,giftId,kind:refunding?'refund':'void',effectiveDate:refundDate??await workspaceToday(session,tenant),amountCents:held.amountCents,
        currency:held.currency,beforeFacts:held,afterFacts:{...held,status:transition},reason,actor});
      await appendEvent(session,{tenant,targetType:'gift',targetId:giftId,action,actor,details:{reason,fromStatus:row.status,toStatus:transition,fromVersion:expected,toVersion:Number(updated.version),
        ...(refunding?{refundDate,refundedCents:held.amountCents,remainingCents:0}:{}),...(requestId?{requestId,requestSha256,adjustmentId:adjustment.adjustmentId}:{})}});
      return {gift:(await hydrate(session,tenant,[updated]))[0],adjustment};
    });
  }
  // The gift stays posted at what remains, so every total that sums posted gifts subtracts the refund once.
  async function partialRefund(session,{tenant,actor,giftId,expected,row,current,reason,refundDate,requestId,requestSha256,amountCents,allocations}){
    if(!requestId)fail('A part refund requires a request ID.');
    const plan=rules.planPartialRefund(current,{amountCents,allocations});
    rules.assertRefundDate(refundDate,row.gift_date,await workspaceToday(session,tenant));
    await refuseIfLinked(session,tenant,giftId,'record the refund');
    await refuseChangingMergedFunds(session,tenant,row,current.allocations,plan.allocations);
    const {rows:[updated]}=await session.query(
      `/*fr-gift:update*/ UPDATE fundraising_gifts SET amount_cents=$3,version=version+1,updated_at=$4::timestamptz
       WHERE tenant_id=$1 AND gift_id=$2 AND version=$5 AND status='posted' RETURNING ${GIFT_COLUMNS}`,[tenant,giftId,plan.remainingCents,now(),expected]);
    if(!updated)conflict('Gift version conflict. Reload before retrying.');
    // PostgreSQL refuses removing a line of a gift held by a merged record, so lines are changed in place unless one drops to nothing.
    if(plan.allocations.length===current.allocations.length){
      for(const {designationId,amountCents:kept} of plan.allocations){
        if(current.allocations.some(item=>item.designationId===designationId&&item.amountCents===kept))continue;
        await session.query('/*fr-allocation:update*/ UPDATE fundraising_gift_allocations SET amount_cents=$4 WHERE tenant_id=$1 AND gift_id=$2 AND designation_id=$3',[tenant,giftId,designationId,kept]);
      }
    }else{
      await session.query('/*fr-allocation:delete*/ DELETE FROM fundraising_gift_allocations WHERE tenant_id=$1 AND gift_id=$2',[tenant,giftId]);
      await insertAllocations(session,tenant,giftId,current.currency,plan.allocations);
    }
    await settleDeferredChecks(session);
    const adjustment=await appendAdjustment(session,{tenant,giftId,kind:'refund',effectiveDate:refundDate,amountCents:plan.refundedCents,currency:current.currency,
      beforeFacts:current,afterFacts:{...current,amountCents:plan.remainingCents,allocations:plan.allocations,status:'posted'},reason,actor});
    await appendEvent(session,{tenant,targetType:'gift',targetId:giftId,action:'gift.refunded',actor,details:{reason,refundDate,refundedCents:plan.refundedCents,remainingCents:plan.remainingCents,
      fromVersion:expected,toVersion:Number(updated.version),requestId,requestSha256,adjustmentId:adjustment.adjustmentId}});
    return {gift:(await hydrate(session,tenant,[updated]))[0],adjustment};
  }
  const voidGift=input=>changeStatus(input,{action:'gift.voided',transition:'voided'});
  const refundGift=input=>changeStatus(input,{action:'gift.refunded',transition:'refunded'});

  async function acknowledgeGift(input){
    const {tenant,actor,auditSession}=ids(input),giftId=assertUuid(input.giftId,'Gift ID'),expected=rules.expectedVersion(input.expectedVersion);
    const acknowledgedOn=rules.assertIsoDate(input.acknowledgedOn,'Acknowledgement date');
    if(!rules.ACKNOWLEDGEMENT_CHANNELS.includes(input.channel))fail('Acknowledgement channel is invalid.');
    const notes=rules.optionalText(input.notes,'Acknowledgement notes',2000);
    return tenantPool.withTransaction(tenant,async session=>{
      if(audit)await audit.assertActor(session,tenant,actor,auditSession);else await requireActiveMembership(session,tenant,actor,auditSession);
      const row=await lockGift(session,tenant,giftId,expected);
      rules.assertAcknowledgeable({status:row.status,giftType:row.gift_type,giftDate:row.gift_date,acknowledgedOn:row.acknowledged_on??null},acknowledgedOn,await workspaceToday(session,tenant));
      const {rows:[updated]}=await session.query(
        `/*fr-gift:status*/ UPDATE fundraising_gifts SET acknowledged_on=$3::date,acknowledgement_channel=$4,acknowledgement_notes=$5,version=version+1,updated_at=$6::timestamptz
         WHERE tenant_id=$1 AND gift_id=$2 AND version=$7 AND acknowledged_on IS NULL RETURNING ${GIFT_COLUMNS}`,[tenant,giftId,acknowledgedOn,input.channel,notes,now(),expected]);
      if(!updated)conflict('Gift version conflict. Reload before retrying.');
      await appendEvent(session,{tenant,targetType:'gift',targetId:giftId,action:'gift.acknowledged',actor,details:{acknowledgedOn,channel:input.channel,notes,fromVersion:expected,toVersion:Number(updated.version)}});
      return {gift:(await hydrate(session,tenant,[updated]))[0]};
    });
  }

  // ---- gifts: reads -------------------------------------------------------

  const filterKey=filter=>sha256(JSON.stringify([filter.partyId,filter.campaignId,filter.status,filter.from,filter.to]));
  const validInstant=value=>typeof value==='string'&&!Number.isNaN(Date.parse(value))&&new Date(value).toISOString()===value;
  function decodeCursor(value,tenant,filter){
    if(value===undefined||value===null)return null;
    try{
      if(typeof value!=='string'||value.length>1000)throw new Error('cursor');
      const decoded=Buffer.from(value,'base64url');if(decoded.toString('base64url')!==value)throw new Error('cursor');
      const parsed=JSON.parse(decoded.toString('utf8'));
      if(parsed.kind!=='gift'||parsed.tenantId!==tenant||parsed.filter!==filterKey(filter)||!validInstant(parsed.asOf)||typeof parsed.lastDate!=='string'||typeof parsed.lastId!=='string')throw new Error('cursor');
      rules.assertIsoDate(parsed.lastDate,'Cursor date');assertUuid(parsed.lastId,'Cursor ID');
      return parsed;
    }catch{fail('Gift cursor is invalid.');}
  }
  async function latestFiscalAssignments(session,tenant,giftIds){
    if(!giftIds.length)return new Map();
    const {rows}=await session.query(`/*fr-fiscal:latest*/ SELECT DISTINCT ON (gift_id) assignment_id,gift_id,assignment_version,fiscal_start_year,fiscal_start_month,previous_assignment_id,reason,assigned_by_identity_id,assigned_at
      FROM fundraising_fiscal_assignments WHERE tenant_id=$1 AND gift_id=ANY($2::uuid[]) ORDER BY gift_id,assignment_version DESC`,[tenant,giftIds]);
    return new Map(rows.map(row=>[row.gift_id,mapFiscalAssignment(row)]));
  }
  function withFiscal(gift,fiscal){return gift&&fiscal?{...gift,fiscalAssignment:fiscal}:gift;}
  async function listGifts(tenantId,options={}){
    const tenant=assertUuid(tenantId,'Tenant ID'),take=count(options.limit??50,'Limit',100);
    const filter={partyId:optionalUuid(options.partyId,'Donor'),campaignId:optionalUuid(options.campaignId,'Campaign ID'),status:enumOrNull(options.status,rules.GIFT_STATUSES,'Gift status'),
      from:dateOrNull(options.from,'From date'),to:dateOrNull(options.to,'To date')};
    const cursor=decodeCursor(options.cursor,tenant,filter),asOf=cursor?.asOf??now();
    return tenantPool.withTenantSession(tenant,async session=>{
      const {rows}=await session.query(
        `/*fr-gift:list*/ SELECT ${GIFT_COLUMNS},${recordedColumns('fundraising_gifts')} FROM fundraising_gifts
         WHERE tenant_id=$1 AND ($2::uuid IS NULL OR ${inGroup('party_id',2)}) AND ($3::uuid IS NULL OR campaign_id=$3) AND ($4::text IS NULL OR status=$4)
           AND ($5::date IS NULL OR gift_date>=$5::date) AND ($6::date IS NULL OR gift_date<=$6::date) AND created_at<=$7::timestamptz
           AND ($8::date IS NULL OR (gift_date,gift_id)<($8::date,$9::uuid))
         ORDER BY gift_date DESC,gift_id DESC LIMIT $10`,
        [tenant,filter.partyId,filter.campaignId,filter.status,filter.from,filter.to,asOf,cursor?.lastDate??null,cursor?.lastId??null,take+1]);
      const page=rows.slice(0,take),gifts=await hydrate(session,tenant,page),last=gifts.at(-1);
      const nextCursor=rows.length>take&&last?Buffer.from(JSON.stringify({kind:'gift',tenantId:tenant,asOf,lastDate:last.giftDate,lastId:last.giftId,filter:filterKey(filter)})).toString('base64url'):null;
      return {gifts,nextCursor,asOf};
    });
  }

  async function getGift(tenantId,giftId){
    const tenant=assertUuid(tenantId,'Tenant ID'),id=assertUuid(giftId,'Gift ID');
    return tenantPool.withTenantSession(tenant,async session=>{
      const {rows:[row]}=await session.query(`/*fr-gift:get*/ SELECT ${GIFT_COLUMNS},${recordedColumns('fundraising_gifts')} FROM fundraising_gifts WHERE tenant_id=$1 AND gift_id=$2`,[tenant,id]);
      if(!row)notFound('Gift was not found.');
      const [gift]=await hydrate(session,tenant,[row]);
      const {rows:events}=await session.query(
        `/*fr-gift:events*/ SELECT event_id,target_type,target_id,action,actor_identity_id,details,at FROM fundraising_events
         WHERE tenant_id=$1 AND action NOT IN ('gift.recognition_granted','gift.recognition_withdrawn')
           AND ((target_type='gift' AND target_id=$2::uuid)
           OR (target_type='receipt' AND target_id IN (SELECT receipt_id FROM fundraising_receipts WHERE tenant_id=$1 AND gift_id=$2::uuid)))
         ORDER BY at,event_id`,[tenant,id]);
      const {rows:receipts}=await session.query(
        `/*fr-gift:receipts*/ SELECT receipt_id,gift_id,party_id,status,receipt_number,profile_version,snapshot,snapshot_sha256,monetary_cents::text AS monetary_cents,currency,
           issue_date::text AS issue_date,issue_channel,prior_receipt_id,void_reason,version,created_at
         FROM fundraising_receipts WHERE tenant_id=$1 AND gift_id=$2 ORDER BY created_at,receipt_id`,[tenant,id]);
      const {rows:adjustments}=await session.query(`/*fr-gift:adjustments*/ SELECT ${ADJUSTMENT_COLUMNS}
        FROM fundraising_gift_adjustments WHERE tenant_id=$1 AND gift_id=$2 ORDER BY created_at,adjustment_id`,[tenant,id]);
      return {gift,events:events.map(mapEvent),receipts:receipts.map(mapReceipt),adjustments:adjustments.map(mapAdjustment)};
    });
  }

  // Exact shape the acknowledgement job handler relies on (plan section 4).
  async function getGiftForJob(tenantId,giftId){
    const tenant=assertUuid(tenantId,'Tenant ID'),id=assertUuid(giftId,'Gift ID');
    const {rows:[row]}=await tenantPool.withTenantSession(tenant,session=>session.query(
      `/*fr-gift:job*/ SELECT gift_id,party_id,status,(acknowledged_on IS NOT NULL) AS acknowledged,recorded_by_identity_id,amount_cents::text AS amount_cents,currency,
         gift_date::text AS gift_date,version,${recordedColumns('fundraising_gifts')} FROM fundraising_gifts WHERE tenant_id=$1 AND gift_id=$2`,[tenant,id]));
    return row?{giftId:row.gift_id,partyId:row.party_id,status:row.status,acknowledged:row.acknowledged===true,recordedByIdentityId:row.recorded_by_identity_id,
      amountCents:safe(row.amount_cents,'Gift amount'),currency:row.currency,giftDate:row.gift_date,version:Number(row.version),
      ...(row.person_party_id?{personPartyId:row.person_party_id}:{})}:null;
  }

  // ---- settings -----------------------------------------------------------

  async function getSettings(tenantId){
    const tenant=assertUuid(tenantId,'Tenant ID'),settings=await tenantPool.withTenantSession(tenant,session=>readSettings(session,tenant));
    return settings??mapSettings(null);
  }
  async function updateSettings(input){
    const {tenant,actor,auditSession}=ids(input),next=rules.normalizeSettingsInput(input);
    return tenantPool.withTransaction(tenant,async session=>{
      await requireActiveMembership(session,tenant,actor,auditSession);
      const existing=await readSettings(session,tenant,'update');
      if(next.baseCurrency!==existing?.baseCurrency)rules.twoDecimalCurrency(next.baseCurrency);
      let saved;
      if(!existing){
        if(next.expectedVersion!==null&&next.expectedVersion!==0)conflict('Settings version conflict. Reload before retrying.');
        const {rows:[row]}=await session.query(
          `/*fr-settings:insert*/ INSERT INTO fundraising_settings(tenant_id,base_currency,fiscal_year_start_month,acknowledgement_task_enabled,created_at,updated_at)
           VALUES($1,$2,$3,$4,$5::timestamptz,$5::timestamptz) ON CONFLICT (tenant_id) DO NOTHING RETURNING ${SETTINGS_COLUMNS}`,
          [tenant,next.baseCurrency,next.fiscalYearStartMonth,next.acknowledgementTaskEnabled,now()]);
        if(!row)conflict('Settings version conflict. Reload before retrying.');
        saved=mapSettings(row);
      }else{
        if(next.expectedVersion!==existing.version)conflict('Settings version conflict. Reload before retrying.');
        if(next.baseCurrency!==existing.baseCurrency){
          const {rows:[usage]}=await session.query(
            `/*fr-settings:usage*/ SELECT (EXISTS(SELECT 1 FROM fundraising_gifts WHERE tenant_id=$1) OR EXISTS(SELECT 1 FROM fundraising_campaigns WHERE tenant_id=$1)
               OR EXISTS(SELECT 1 FROM fundraising_pledges WHERE tenant_id=$1)
               OR EXISTS(SELECT 1 FROM event_sponsorships WHERE tenant_id=$1)) AS used`,[tenant]);
          if(usage?.used)refuse('The tenant currency cannot change once fundraising records exist.');
        }
        const {rows:[row]}=await session.query(
          `/*fr-settings:update*/ UPDATE fundraising_settings SET base_currency=$2,fiscal_year_start_month=$3,acknowledgement_task_enabled=$4,version=version+1,updated_at=$5::timestamptz
           WHERE tenant_id=$1 AND version=$6 RETURNING ${SETTINGS_COLUMNS}`,[tenant,next.baseCurrency,next.fiscalYearStartMonth,next.acknowledgementTaskEnabled,now(),existing.version]);
        if(!row)conflict('Settings version conflict. Reload before retrying.');
        saved=mapSettings(row);
      }
      await appendEvent(session,{tenant,targetType:'settings',targetId:tenant,action:existing?'settings.updated':'settings.created',actor,
        details:{from:existing?{baseCurrency:existing.baseCurrency,fiscalYearStartMonth:existing.fiscalYearStartMonth,acknowledgementTaskEnabled:existing.acknowledgementTaskEnabled}:null,
          to:{baseCurrency:saved.baseCurrency,fiscalYearStartMonth:saved.fiscalYearStartMonth,acknowledgementTaskEnabled:saved.acknowledgementTaskEnabled},version:saved.version}});
      return saved;
    });
  }

  // ---- campaigns ----------------------------------------------------------

  async function listCampaigns(tenantId,{status=null,limit=50,offset=0}={}){
    const tenant=assertUuid(tenantId,'Tenant ID'),take=count(limit,'Limit',100),skip=offsetOf(offset),state=enumOrNull(status,rules.CAMPAIGN_STATUSES,'Campaign status');
    const {rows}=await tenantPool.withTenantSession(tenant,session=>session.query(
      `/*fr-campaign:list*/ SELECT ${CAMPAIGN_COLUMNS} FROM fundraising_campaigns WHERE tenant_id=$1 AND ($2::text IS NULL OR status=$2)
       ORDER BY start_date DESC NULLS LAST,campaign_id LIMIT $3 OFFSET $4`,[tenant,state,take,skip]));
    return rows.map(mapCampaign);
  }
  async function createCampaign(input){
    const {tenant,actor,auditSession}=ids(input),campaignId=assertUuid(input.campaignId??randomUUID(),'Campaign ID'),campaign=rules.normalizeCampaignInput(input);
    return tenantPool.withTransaction(tenant,async session=>{
      await requireActiveMembership(session,tenant,actor,auditSession);
      const settings=await requireSettings(session,tenant);
      if(campaign.currency!==null&&campaign.currency!==settings.baseCurrency)fail('Campaign currency must match the tenant currency.');
      const {rows:[row]}=await session.query(
        `/*fr-campaign:insert*/ INSERT INTO fundraising_campaigns(tenant_id,campaign_id,name,campaign_type,goal_cents,currency,start_date,end_date,status,description)
         VALUES($1,$2,$3,$4,$5,$6,$7::date,$8::date,$9,$10) RETURNING ${CAMPAIGN_COLUMNS}`,
        [tenant,campaignId,campaign.name,campaign.campaignType,campaign.goalCents,settings.baseCurrency,campaign.startDate,campaign.endDate,campaign.status,campaign.description]);
      await appendEvent(session,{tenant,targetType:'campaign',targetId:campaignId,action:'campaign.created',actor,details:{name:campaign.name,campaignType:campaign.campaignType,goalCents:campaign.goalCents}});
      return mapCampaign(row);
    });
  }
  async function updateCampaign(input){
    const {tenant,actor,auditSession}=ids(input),campaignId=assertUuid(input.campaignId,'Campaign ID'),expected=rules.expectedVersion(input.expectedVersion);
    refuseKeys(input,['currency']);
    const patch=pick(input,['name','campaignType','goalCents','startDate','endDate','status','description']);
    return tenantPool.withTransaction(tenant,async session=>{
      await requireActiveMembership(session,tenant,actor,auditSession);
      const {rows:[existing]}=await session.query(`/*fr-campaign:lock*/ SELECT ${CAMPAIGN_COLUMNS} FROM fundraising_campaigns WHERE tenant_id=$1 AND campaign_id=$2 FOR UPDATE`,[tenant,campaignId]);
      if(!existing)notFound('Campaign was not found.');
      if(Number(existing.version)!==expected)conflict('Campaign version conflict. Reload before retrying.');
      const before=mapCampaign(existing),next=rules.normalizeCampaignInput(rules.mergePatch(before,patch,Object.keys(patch)));
      const {rows:[row]}=await session.query(
        `/*fr-campaign:update*/ UPDATE fundraising_campaigns SET name=$3,campaign_type=$4,goal_cents=$5,start_date=$6::date,end_date=$7::date,status=$8,description=$9,version=version+1,updated_at=$11::timestamptz
         WHERE tenant_id=$1 AND campaign_id=$2 AND version=$10 RETURNING ${CAMPAIGN_COLUMNS}`,
        [tenant,campaignId,next.name,next.campaignType,next.goalCents,next.startDate,next.endDate,next.status,next.description,expected,now()]);
      if(!row)conflict('Campaign version conflict. Reload before retrying.');
      await appendEvent(session,{tenant,targetType:'campaign',targetId:campaignId,action:'campaign.updated',actor,details:{changedFields:Object.keys(patch),fromVersion:expected,toVersion:Number(row.version)}});
      return mapCampaign(row);
    });
  }

  // ---- designations -------------------------------------------------------

  async function listDesignations(tenantId,{status=null,limit=50,offset=0}={}){
    const tenant=assertUuid(tenantId,'Tenant ID'),take=count(limit,'Limit',100),skip=offsetOf(offset),state=enumOrNull(status,rules.DESIGNATION_STATUSES,'Designation status');
    const {rows}=await tenantPool.withTenantSession(tenant,session=>session.query(
      `/*fr-designation:list*/ SELECT ${DESIGNATION_COLUMNS} FROM fundraising_designations WHERE tenant_id=$1 AND ($2::text IS NULL OR status=$2)
       ORDER BY name,designation_id LIMIT $3 OFFSET $4`,[tenant,state,take,skip]));
    return rows.map(mapDesignation);
  }
  async function createDesignation(input){
    const {tenant,actor,auditSession}=ids(input),designationId=assertUuid(input.designationId??randomUUID(),'Designation ID'),designation=rules.normalizeDesignationInput(input);
    return tenantPool.withTransaction(tenant,async session=>{
      await requireActiveMembership(session,tenant,actor,auditSession);
      await requireDesignation(session,tenant,designation.parentDesignationId);
      const {rows:[row]}=await session.query(
        `/*fr-designation:insert*/ INSERT INTO fundraising_designations(tenant_id,designation_id,name,department,parent_designation_id,account_code,description,status)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${DESIGNATION_COLUMNS}`,
        [tenant,designationId,designation.name,designation.department,designation.parentDesignationId,designation.accountCode,designation.description,designation.status]);
      await appendEvent(session,{tenant,targetType:'designation',targetId:designationId,action:'designation.created',actor,details:{name:designation.name,parentDesignationId:designation.parentDesignationId}});
      return mapDesignation(row);
    });
  }
  async function updateDesignation(input){
    const {tenant,actor,auditSession}=ids(input),designationId=assertUuid(input.designationId,'Designation ID'),expected=rules.expectedVersion(input.expectedVersion);
    const patch=pick(input,['name','department','parentDesignationId','accountCode','description','status']);
    return tenantPool.withTransaction(tenant,async session=>{
      await requireActiveMembership(session,tenant,actor,auditSession);
      // Re-parenting serialises on every designation row of the tenant, in id order, so two moves cannot each look safe and together form a cycle.
      if(patch.parentDesignationId!==undefined)await session.query('/*fr-designation:tree-lock*/ SELECT designation_id FROM fundraising_designations WHERE tenant_id=$1 ORDER BY designation_id FOR UPDATE',[tenant]);
      const {rows:[existing]}=await session.query(`/*fr-designation:lock*/ SELECT ${DESIGNATION_COLUMNS} FROM fundraising_designations WHERE tenant_id=$1 AND designation_id=$2 FOR UPDATE`,[tenant,designationId]);
      if(!existing)notFound('Designation was not found.');
      if(Number(existing.version)!==expected)conflict('Designation version conflict. Reload before retrying.');
      const before=mapDesignation(existing),next=rules.normalizeDesignationInput(rules.mergePatch(before,patch,Object.keys(patch)));
      if(next.parentDesignationId&&next.parentDesignationId!==before.parentDesignationId){
        if(next.parentDesignationId===designationId)fail('A designation cannot be its own parent.');
        const {rows:cycle}=await session.query(
          `/*fr-designation:ancestors*/ WITH RECURSIVE chain AS (
             SELECT designation_id,parent_designation_id,1 AS depth FROM fundraising_designations WHERE tenant_id=$1 AND designation_id=$2
             UNION ALL
             SELECT d.designation_id,d.parent_designation_id,c.depth+1 FROM fundraising_designations d
               JOIN chain c ON d.tenant_id=$1 AND d.designation_id=c.parent_designation_id WHERE c.depth<200)
           SELECT 1 AS cycle FROM chain WHERE designation_id=$3 LIMIT 1`,[tenant,next.parentDesignationId,designationId]);
        if(cycle.length)fail('That parent would make the designation hierarchy circular.');
      }
      const {rows:[row]}=await session.query(
        `/*fr-designation:update*/ UPDATE fundraising_designations SET name=$3,department=$4,parent_designation_id=$5,account_code=$6,description=$7,status=$8,version=version+1,updated_at=$10::timestamptz
         WHERE tenant_id=$1 AND designation_id=$2 AND version=$9 RETURNING ${DESIGNATION_COLUMNS}`,
        [tenant,designationId,next.name,next.department,next.parentDesignationId,next.accountCode,next.description,next.status,expected,now()]);
      if(!row)conflict('Designation version conflict. Reload before retrying.');
      await appendEvent(session,{tenant,targetType:'designation',targetId:designationId,action:'designation.updated',actor,details:{changedFields:Object.keys(patch),fromVersion:expected,toVersion:Number(row.version)}});
      return mapDesignation(row);
    });
  }

  // ---- pledges ------------------------------------------------------------

  const giftForSchedule=row=>({giftId:row.gift_id,partyId:row.party_id,pledgeId:row.pledge_id,status:row.status,giftType:row.gift_type,giftDate:row.gift_date,amountCents:safe(row.amount_cents,'Gift amount')});
  async function pledgeViews(session,tenant,rows,asOf){
    if(!rows.length)return [];
    const {rows:linked}=await session.query(
      `/*fr-pledge:gifts*/ SELECT gift_id,party_id,pledge_id,status,gift_type,gift_date::text AS gift_date,amount_cents::text AS amount_cents FROM fundraising_gifts
       WHERE tenant_id=$1 AND pledge_id=ANY($2::uuid[])`,[tenant,rows.map(row=>row.pledge_id)]);
    return rows.map(row=>{
      const stored=mapPledgeStored(row),result=rules.pledgeSchedule(stored,linked.filter(item=>item.pledge_id===row.pledge_id).map(item=>giftForSchedule({...item,party_id:row.party_id})),asOf);
      return {...stored,receivedCents:result.receivedCents,balanceCents:result.balanceCents,overdueCents:result.overdueCents,schedule:result.schedule};
    });
  }
  async function getPledge(tenantId,pledgeId,{asOf=null}={}){
    const tenant=assertUuid(tenantId,'Tenant ID'),id=assertUuid(pledgeId,'Pledge ID'),at=asOfOf(asOf);
    return tenantPool.withTenantSession(tenant,async session=>{
      const {rows:[row]}=await session.query(`/*fr-pledge:get*/ SELECT ${PLEDGE_VIEW_COLUMNS},${recordedColumns('fundraising_pledges')} FROM fundraising_pledges WHERE tenant_id=$1 AND pledge_id=$2`,[tenant,id]);
      if(!row)notFound('Pledge was not found.');
      return (await pledgeViews(session,tenant,[row],at))[0];
    });
  }
  async function listPledges(tenantId,{partyId=null,status=null,limit=50,offset=0,asOf=null}={}){
    const tenant=assertUuid(tenantId,'Tenant ID'),take=count(limit,'Limit',100),skip=offsetOf(offset),party=optionalUuid(partyId,'Donor'),state=enumOrNull(status,rules.PLEDGE_STATUSES,'Pledge status'),at=asOfOf(asOf);
    return tenantPool.withTenantSession(tenant,async session=>{
      const {rows}=await session.query(
        `/*fr-pledge:list*/ SELECT ${PLEDGE_VIEW_COLUMNS},${recordedColumns('fundraising_pledges')} FROM fundraising_pledges WHERE tenant_id=$1 AND ($2::uuid IS NULL OR ${inGroup('party_id',2)}) AND ($3::text IS NULL OR status=$3)
         ORDER BY start_date DESC,pledge_id LIMIT $4 OFFSET $5`,[tenant,party,state,take,skip]);
      return pledgeViews(session,tenant,rows,at);
    });
  }
  async function createPledge(input){
    const {tenant,actor,auditSession}=ids(input),pledgeId=assertUuid(input.pledgeId??randomUUID(),'Pledge ID'),pledge=rules.normalizePledgeInput(input),at=asOfOf(input.asOf);
    return tenantPool.withTransaction(tenant,async session=>{
      await requireActiveMembership(session,tenant,actor,auditSession);
      const settings=await requireSettings(session,tenant);
      if(pledge.currency!==null&&pledge.currency!==settings.baseCurrency)fail('Pledge currency must match the tenant currency.');
      await requireParty(session,tenant,pledge.partyId);await requireDesignation(session,tenant,pledge.designationId);await requireCampaign(session,tenant,pledge.campaignId);
      const {rows:[row]}=await session.query(
        `/*fr-pledge:insert*/ INSERT INTO fundraising_pledges(tenant_id,pledge_id,party_id,name,amount_cents,currency,start_date,installments,frequency,designation_id,campaign_id,status,notes,created_by_identity_id)
         VALUES($1,$2,$3,$4,$5,$6,$7::date,$8,$9,$10,$11,$12,$13,$14) RETURNING ${PLEDGE_COLUMNS}`,
        [tenant,pledgeId,pledge.partyId,pledge.name,pledge.amountCents,settings.baseCurrency,pledge.startDate,pledge.installments,pledge.frequency,pledge.designationId,pledge.campaignId,pledge.status,pledge.notes,actor]);
      await appendEvent(session,{tenant,targetType:'pledge',targetId:pledgeId,action:'pledge.created',actor,details:{partyId:pledge.partyId,amountCents:pledge.amountCents,installments:pledge.installments,frequency:pledge.frequency}});
      return (await pledgeViews(session,tenant,[row],at))[0];
    });
  }
  async function createHistoricalPledge(input){
    const {tenant,actor,auditSession}=ids(input),pledgeId=assertUuid(input.pledgeId??randomUUID(),'Pledge ID');
    const pledge=rules.normalizeHistoricalPledgeInput(input),at=asOfOf(input.asOf);
    const requestHash=historicalPledgeRequestHash(pledge);
    return tenantPool.withTransaction(tenant,async session=>{
      await requireActiveMembership(session,tenant,actor,auditSession);
      const settings=await requireSettings(session,tenant);
      if(pledge.currency!==null&&pledge.currency!==settings.baseCurrency)fail('Pledge currency must match the tenant currency.');
      await requireParty(session,tenant,pledge.partyId);await requireDesignation(session,tenant,pledge.designationId);await requireCampaign(session,tenant,pledge.campaignId);
      const lookup=`/*fr-pledge-import:idempotent*/ SELECT ${PLEDGE_COLUMNS},${PLEDGE_PROVENANCE_COLUMNS} FROM fundraising_pledges
        WHERE tenant_id=$1 AND (import_idempotency_key=$2 OR import_external_ref=$3) ORDER BY pledge_id LIMIT 1`;
      const exact=async existing=>{
        const stored=mapPledgeStored(existing);
        if(stored.requestSha256!==requestHash||stored.importSourceSha256!==pledge.importSourceSha256)refuse('This historical pledge reference was already imported with different terms or from a different source file.');
        return {...(await pledgeViews(session,tenant,[existing],at))[0],replayed:true};
      };
      const {rows:[existing]}=await session.query(lookup,[tenant,pledge.importIdempotencyKey,pledge.externalRef]);
      if(existing)return exact(existing);
      const {rows:[row]}=await session.query(
        `/*fr-pledge:insert*/ INSERT INTO fundraising_pledges(tenant_id,pledge_id,party_id,name,amount_cents,currency,start_date,installments,frequency,designation_id,campaign_id,status,notes,created_by_identity_id,
          import_source_sha256,import_external_ref,import_idempotency_key,pledge_request_sha256)
         VALUES($1,$2,$3,$4,$5,$6,$7::date,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
         ON CONFLICT DO NOTHING RETURNING ${PLEDGE_COLUMNS},${PLEDGE_PROVENANCE_COLUMNS}`,
        [tenant,pledgeId,pledge.partyId,pledge.name,pledge.amountCents,settings.baseCurrency,pledge.startDate,pledge.installments,pledge.frequency,
         pledge.designationId,pledge.campaignId,pledge.status,pledge.notes,actor,pledge.importSourceSha256,pledge.externalRef,pledge.importIdempotencyKey,requestHash]);
      if(!row){
        const {rows:[winner]}=await session.query(lookup,[tenant,pledge.importIdempotencyKey,pledge.externalRef]);
        if(!winner)conflict('The historical pledge import conflicted without an exact committed reference. Reload before retrying.');
        return exact(winner);
      }
      await appendEvent(session,{tenant,targetType:'pledge',targetId:pledgeId,action:'pledge.imported',actor,
        details:{partyId:pledge.partyId,amountCents:pledge.amountCents,installments:pledge.installments,frequency:pledge.frequency,
          externalRef:pledge.externalRef,sourceSha256:pledge.importSourceSha256}});
      return {...(await pledgeViews(session,tenant,[row],at))[0],replayed:false};
    });
  }

  async function updatePledge(input){
    const {tenant,actor,auditSession}=ids(input),pledgeId=assertUuid(input.pledgeId,'Pledge ID'),expected=rules.expectedVersion(input.expectedVersion),at=asOfOf(input.asOf);
    refuseKeys(input,['partyId','currency']);
    const patch=pick(input,['name','amountCents','startDate','installments','frequency','designationId','campaignId','status','notes']);
    return tenantPool.withTransaction(tenant,async session=>{
      await requireActiveMembership(session,tenant,actor,auditSession);
      const {rows:[existing]}=await session.query(`/*fr-pledge:lock*/ SELECT ${PLEDGE_COLUMNS} FROM fundraising_pledges WHERE tenant_id=$1 AND pledge_id=$2 FOR UPDATE`,[tenant,pledgeId]);
      if(!existing)notFound('Pledge was not found.');
      if(Number(existing.version)!==expected)conflict('Pledge version conflict. Reload before retrying.');
      const before=mapPledgeStored(existing),next=rules.normalizePledgeInput(rules.mergePatch(before,patch,Object.keys(patch)));
      const changedFields=Object.keys(patch).filter(key=>before[key]!==next[key]);
      // mergePatch compares the raw patch; only a difference after normalising is a change.
      if(!changedFields.length)fail('The update does not change anything.');
      // A change to the commitment itself needs a recorded reason; renaming or re-filing it does not.
      const reason=(input.reason??null)===null&&!changedFields.some(key=>['amountCents','startDate','installments','frequency','status'].includes(key))?null:rules.requireReason(input.reason);
      if(patch.designationId!==undefined)await requireDesignation(session,tenant,next.designationId);
      if(patch.campaignId!==undefined)await requireCampaign(session,tenant,next.campaignId);
      const {rows:[sum]}=await session.query(
        `/*fr-pledge:received*/ SELECT COALESCE(SUM(amount_cents),0)::text AS received_cents FROM fundraising_gifts WHERE tenant_id=$1 AND pledge_id=$2 AND status='posted'`,[tenant,pledgeId]);
      if(next.amountCents<safe(sum.received_cents,'Received total'))refuse('The pledge amount cannot drop below what has already been received.');
      const {rows:[row]}=await session.query(
        `/*fr-pledge:update*/ UPDATE fundraising_pledges SET name=$3,amount_cents=$4,start_date=$5::date,installments=$6,frequency=$7,designation_id=$8,campaign_id=$9,status=$10,notes=$11,version=version+1,updated_at=$13::timestamptz
         WHERE tenant_id=$1 AND pledge_id=$2 AND version=$12 RETURNING ${PLEDGE_COLUMNS}`,
        [tenant,pledgeId,next.name,next.amountCents,next.startDate,next.installments,next.frequency,next.designationId,next.campaignId,next.status,next.notes,expected,now()]);
      if(!row)conflict('Pledge version conflict. Reload before retrying.');
      await appendEvent(session,{tenant,targetType:'pledge',targetId:pledgeId,action:'pledge.updated',actor,
        details:{changedFields,before:Object.fromEntries(changedFields.map(key=>[key,before[key]])),after:Object.fromEntries(changedFields.map(key=>[key,next[key]])),reason,fromVersion:expected,toVersion:Number(row.version)}});
      return (await pledgeViews(session,tenant,[row],at))[0];
    });
  }

  async function assignGiftFiscalYear(input){
    const {tenant,actor,auditSession}=ids(input),giftId=assertUuid(input.giftId,'Gift ID'),expected=rules.expectedVersion(input.expectedVersion);
    const fiscalStartYear=input.fiscalStartYear;
    if(!Number.isInteger(fiscalStartYear)||fiscalStartYear<1900||fiscalStartYear>9998)fail('Fiscal start year must be between 1900 and 9998.');
    let fiscalStartMonth=null;
    const reason=rules.requireReason(input.reason);
    return tenantPool.withTransaction(tenant,async session=>{
      await requireActiveMembership(session,tenant,actor,auditSession);
      const settings=await readSettings(session,tenant,'share');
      fiscalStartMonth=settings?.fiscalYearStartMonth??7;
      const row=await lockGift(session,tenant,giftId,expected);
      const {rows:[previous]}=await session.query(`/*fr-fiscal:previous*/ SELECT assignment_id,gift_id,assignment_version,fiscal_start_year,fiscal_start_month,previous_assignment_id,reason,assigned_by_identity_id,assigned_at
        FROM fundraising_fiscal_assignments WHERE tenant_id=$1 AND gift_id=$2 ORDER BY assignment_version DESC LIMIT 1`,[tenant,giftId]);
      if(previous&&Number(previous.fiscal_start_year)===fiscalStartYear&&Number(previous.fiscal_start_month)===fiscalStartMonth)refuse('The gift already has this fiscal assignment.');
      const assignmentId=randomUUID(),version=(previous?Number(previous.assignment_version):0)+1,stamp=now();
      const {rows:[created]}=await session.query(`/*fr-fiscal:insert*/ INSERT INTO fundraising_fiscal_assignments(tenant_id,assignment_id,gift_id,assignment_version,fiscal_start_year,fiscal_start_month,previous_assignment_id,reason,assigned_by_identity_id,assigned_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::timestamptz) RETURNING assignment_id,gift_id,assignment_version,fiscal_start_year,fiscal_start_month,previous_assignment_id,reason,assigned_by_identity_id,assigned_at`,
        [tenant,assignmentId,giftId,version,fiscalStartYear,fiscalStartMonth,previous?.assignment_id??null,reason,actor,stamp]);
      const {rows:[updated]}=await session.query(`/*fr-gift:fiscal-version*/ UPDATE fundraising_gifts SET version=version+1,updated_at=$3::timestamptz WHERE tenant_id=$1 AND gift_id=$2 AND version=$4 RETURNING ${GIFT_COLUMNS}`,[tenant,giftId,stamp,expected]);
      if(!updated)conflict('Gift version conflict. Reload before retrying.');
      const assignment=mapFiscalAssignment(created);
      await appendEvent(session,{tenant,targetType:'gift',targetId:giftId,action:'gift.fiscal_year_reassigned',actor,
        details:{assignmentId,assignedFiscalYear:assignment.fiscalYearLabel,fromFiscalAssignment:previous?mapFiscalAssignment(previous):null,toFiscalAssignment:assignment,reason,fromVersion:expected,toVersion:Number(updated.version)}});
      const [gift]=await hydrate(session,tenant,[updated]);
      return {gift,assignment};
    });
  }

  // ---- donor summary ------------------------------------------------------

  async function getDonorSummary(tenantId,partyId,{asOf=null}={}){
    const tenant=assertUuid(tenantId,'Tenant ID'),party=assertUuid(partyId,'Donor'),at=asOfOf(asOf);
    return tenantPool.withTenantSession(tenant,async session=>{
      await requireParty(session,tenant,party).catch(error=>{if(error.code===PERSISTENCE_CODES.INVALID)notFound('Donor was not found.');throw error;});
      const settings=await readSettings(session,tenant),startMonth=settings?.fiscalYearStartMonth??7;
      const current=rules.fiscalYearRange(at,startMonth),previous=rules.fiscalYearRange(rules.dayBefore(current.start),startMonth);
      const {rows:[row]}=await session.query(
        `/*fr-summary:donor*/ SELECT COALESCE(SUM(gift.amount_cents),0)::text AS lifetime_cents,COUNT(*)::int AS gift_count,MIN(gift.gift_date)::text AS first_gift_date,MAX(gift.gift_date)::text AS last_gift_date,
           COALESCE(MAX(gift.amount_cents),0)::text AS largest_gift_cents,
           COALESCE(SUM(gift.amount_cents) FILTER (WHERE COALESCE(fa.fiscal_start_year,EXTRACT(YEAR FROM gift.gift_date)::int-CASE WHEN EXTRACT(MONTH FROM gift.gift_date)::int<$6::int THEN 1 ELSE 0 END)=$4::int),0)::text AS current_cents,
           COALESCE(SUM(gift.amount_cents) FILTER (WHERE COALESCE(fa.fiscal_start_year,EXTRACT(YEAR FROM gift.gift_date)::int-CASE WHEN EXTRACT(MONTH FROM gift.gift_date)::int<$6::int THEN 1 ELSE 0 END)=$5::int),0)::text AS previous_cents,
           ARRAY(SELECT earlier.display_name FROM parties earlier WHERE earlier.tenant_id=$1 AND ${inGroup('earlier.party_id',2)} AND earlier.status='merged'
             AND (EXISTS(SELECT 1 FROM fundraising_gifts own WHERE own.tenant_id=$1 AND own.party_id=earlier.party_id) OR EXISTS(SELECT 1 FROM fundraising_pledges own WHERE own.tenant_id=$1 AND own.party_id=earlier.party_id))
           ORDER BY 1) AS earlier_names
         FROM fundraising_gifts gift
         LEFT JOIN (SELECT DISTINCT ON (gift_id) gift_id,fiscal_start_year FROM fundraising_fiscal_assignments WHERE tenant_id=$1 ORDER BY gift_id,assignment_version DESC) fa
           ON fa.gift_id=gift.gift_id
         WHERE gift.tenant_id=$1 AND ${inGroup('gift.party_id',2)} AND gift.status='posted' AND gift.gift_type NOT IN ('fee_payment','in_kind') AND gift.gift_date<=$3::date`,
        [tenant,party,at,Number(current.start.slice(0,4)),Number(previous.start.slice(0,4)),startMonth]);
      const {rows:open}=await session.query(
        `/*fr-pledge:open*/ SELECT ${PLEDGE_VIEW_COLUMNS} FROM fundraising_pledges WHERE tenant_id=$1 AND ${inGroup('party_id',2)} AND status IN ('active','paused')`,[tenant,party]);
      const pledges=await pledgeViews(session,tenant,open,at);
      return {
        partyId:party,currency:settings?.baseCurrency??null,lifetimeCents:safe(row.lifetime_cents,'Lifetime total'),giftCount:Number(row.gift_count),
        firstGiftDate:row.first_gift_date??null,lastGiftDate:row.last_gift_date??null,largestGiftCents:safe(row.largest_gift_cents,'Largest gift'),
        currentFiscalYear:{label:current.label,totalCents:safe(row.current_cents,'Fiscal year total')},previousFiscalYear:{label:previous.label,totalCents:safe(row.previous_cents,'Fiscal year total')},
        openPledgeBalanceCents:pledges.reduce((total,item)=>total+item.balanceCents,0),overduePledgeCents:pledges.reduce((total,item)=>total+item.overdueCents,0),
        ...(row.earlier_names?.length?{earlierNames:row.earlier_names}:{})
      };
    });
  }

  return Object.freeze({
    getSettings,updateSettings,listCampaigns,createCampaign,updateCampaign,listDesignations,createDesignation,updateDesignation,
    listGifts,getGift,createGift,correctGift,voidGift,refundGift,acknowledgeGift,assignGiftFiscalYear,listPledges,getPledge,createPledge,createHistoricalPledge,updatePledge,getDonorSummary,getGiftForJob
  });
}
