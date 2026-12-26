import {randomUUID} from 'node:crypto';
import {PERSISTENCE_CODES,persistenceFail,canonicalJson,sha256} from '../persistence/contract.js';
import {refuse,fiscalYearRange} from './fundraisingRules.js';
import {fiscalStartSql} from './fundraisingSummary.js';
import {inGroup} from './partyGroup.js';
import {NO_POLICY_MESSAGE,policyInForce,takeTenantGate} from './fundraisingReceiptPolicy.js';

// Giving statements (migration 79): a donor's posted gifts for one calendar or fiscal year. A statement is not a receipt,
// states no deductibility and no value for in-kind gifts, and is frozen once issued.

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const READ_ROLES=new Set(['owner','admin','staff','viewer']);
const ISSUE_ROLES=new Set(['owner','admin','staff']);
const BASES=new Set(['calendar','fiscal']);
const VOID_REASONS=new Set(['gift_changed','recipient_error','wording_error','other']);
const MAX_GIFTS=2000,SNAPSHOT_LIMIT_BYTES=1_000_000,PAGE=25;
const SEMANTICS='A summary of recorded gifts. In-kind gifts are described without a value and fee payments are excluded.';
export const STALE_PREVIEW_MESSAGE='The gifts or wording changed since this preview. Preview the statement again.';
const BLOCKERS=Object.freeze({
  NO_POLICY:NO_POLICY_MESSAGE,
  NO_PROFILE:'An administrator must approve the organization receipt profile first.',
  PARTY_MERGED:'This donor record was merged. Select the surviving record.',
  NO_ELIGIBLE_GIFTS:'There are no posted gifts to list for this year.',
  TOO_MANY_GIFTS:'This donor has too many gifts in this year for one statement.',
  ALREADY_ISSUED:'A statement for this donor and year is already issued. Open it to void or reissue it.',
  EARLIER_ISSUED:'An earlier record of this person already has a statement for this year. Void the earlier statement first.'
});

const invalid=message=>persistenceFail(PERSISTENCE_CODES.INVALID,message);
const conflict=message=>persistenceFail(PERSISTENCE_CODES.CONFLICT,message);
const uuid=(value,label)=>{
  if(typeof value!=='string'||!UUID.test(value))invalid(`${label} must be a UUID.`);
  return value.toLowerCase();
};
const digest=value=>sha256(canonicalJson(value));
const cents=value=>{
  const out=Number(value);
  if(!Number.isSafeInteger(out)||out<0)persistenceFail(PERSISTENCE_CODES.VERIFICATION,'A gift amount is not a safe integer.');
  return out;
};
const by=(...keys)=>(a,b)=>{for(const key of keys)if(a[key]!==b[key])return a[key]<b[key]?-1:1;return 0;};

export function statementPeriod(basis,year,startMonth){
  if(basis==='calendar'||startMonth===1)return {start:`${year}-01-01`,end:`${year}-12-31`,label:String(year)};
  const {start,end,label}=fiscalYearRange(`${year}-${String(startMonth).padStart(2,'0')}-01`,startMonth);
  return {start,end,label};
}

// Pure: the same facts give the same snapshot and digests. `gifts` are the donor's posted gifts of the year.
export function buildStatement({profile,policy,party,basis,year,startMonth,currency,gifts}){
  const fees=gifts.filter(gift=>gift.giftType==='fee_payment');
  const listable=gifts.filter(gift=>gift.giftType!=='fee_payment');
  const included=(policy.includeReceiptedGifts?listable:listable.filter(gift=>gift.receiptNumber===null)).slice().sort(by('giftDate','giftId'));
  let total=0n;
  const lines=included.map(gift=>{
    const inKind=gift.giftType==='in_kind';
    if(!inKind)total+=BigInt(gift.amountCents);
    return {
      giftId:gift.giftId,giftDate:gift.giftDate,giftType:gift.giftType,amountCents:inKind?null:gift.amountCents,receiptNumber:gift.receiptNumber,
      allocations:gift.allocations.slice().sort(by('designationId')).map(a=>({designationId:a.designationId,name:a.name,amountCents:inKind?null:a.amountCents}))
    };
  });
  const cashCents=Number(total);
  if(!Number.isSafeInteger(cashCents))persistenceFail(PERSISTENCE_CODES.VERIFICATION,'Statement total is not a safe integer.');
  const snapshot={
    kind:'GivingStatement',title:policy.statementTitle,
    policy:{version:policy.policyVersion,jurisdictionCode:policy.jurisdictionCode,wording:policy.statementWording,effectiveFrom:policy.effectiveFrom,approvalReference:policy.approvalReference},
    includeReceiptedGifts:policy.includeReceiptedGifts,
    profile:{profileVersion:profile.profileVersion,organizationName:profile.organizationName,address:profile.address,taxIdentifier:profile.taxIdentifier,signatureLabel:profile.signatureLabel,customFooter:profile.customFooter},
    recipient:{partyId:party.partyId,displayName:party.displayName,partyType:party.partyType},
    basis,year,fiscalStartMonth:startMonth,period:statementPeriod(basis,year,startMonth),currency,
    cashCents,giftCount:lines.length,lines,
    excluded:{feePayments:fees.length,receiptedGifts:listable.length-included.length},
    semantics:SEMANTICS,taxDeductibility:'Not determined'
  };
  // What makes an issued statement out of date: the listed gifts, their receipt numbers and the counts of gifts left out,
  // not designation names.
  const giftsSha256=digest({gifts:included.slice().sort(by('giftId')).map(gift=>[gift.giftId,gift.giftDate,gift.giftType,gift.amountCents,
    gift.allocations.slice().sort(by('designationId')).map(a=>[a.designationId,a.amountCents]),gift.receiptNumber]),excluded:snapshot.excluded});
  return {snapshot,giftsSha256,included};
}

const COLUMNS=`statement_id,party_id,basis,year,fiscal_start_month,currency,policy_version,profile_version,snapshot_sha256,gifts_sha256,cash_cents::text AS cash_cents,gift_count,status,
  request_sha256,prior_statement_id,issued_by_identity_id,issued_at,issued_at::text AS issued_at_text,voided_by_identity_id,voided_at,void_reason_code,void_note`;
const instant=value=>value?new Date(value).toISOString():null;
const mapRow=row=>({
  statementId:row.statement_id,partyId:row.party_id,partyName:row.party_name??null,basis:row.basis,year:Number(row.year),currency:row.currency,status:row.status,
  cashCents:cents(row.cash_cents),giftCount:Number(row.gift_count),policyVersion:Number(row.policy_version),profileVersion:Number(row.profile_version),
  snapshotSha256:row.snapshot_sha256,priorStatementId:row.prior_statement_id??null,issuedAt:instant(row.issued_at),voidedAt:instant(row.voided_at),
  voidReasonCode:row.void_reason_code??null,voidNote:row.void_note??null
});
const verified=row=>{
  const snapshot=typeof row.snapshot==='string'?JSON.parse(row.snapshot):row.snapshot;
  if(digest(snapshot)!==row.snapshot_sha256)persistenceFail(PERSISTENCE_CODES.UNAVAILABLE,'Statement integrity check failed.');
  return {...mapRow({...row,party_name:snapshot.recipient.displayName}),snapshot};
};
const encodeCursor=row=>Buffer.from(JSON.stringify([row.issued_at_text,row.statement_id])).toString('base64url');
function decodeCursor(value){
  if(value===undefined||value===null)return [null,null];
  try{
    const [at,id]=JSON.parse(Buffer.from(value,'base64url').toString('utf8'));
    if(typeof at==='string'&&/^\d{4}-\d{2}-\d{2} [0-9:.+-]+$/.test(at)&&typeof id==='string'&&UUID.test(id))return [at,id];
  }catch{/* refused below */}
  return invalid('Statement cursor is invalid.');
}

// The posted gifts of one or many donors in one statement year. A single donor is read one past the statement limit.
export async function yearGifts(session,tenant,{partyIds,basis,year,startMonth,currency,lock=false}){
  const inYear=basis==='calendar'
    ?`g.gift_date>=make_date($4,1,1) AND g.gift_date<=make_date($4,12,31) AND $5::int IS NOT NULL`
    :`${fiscalStartSql('$5')}=$4`;
  const {rows}=await session.query(
    `WITH RECURSIVE tree(root,id) AS (
       SELECT u.id,u.id FROM unnest($2::uuid[]) u(id)
       UNION SELECT tree.root,m.source_party_id FROM crm_party_merges m JOIN tree ON m.target_party_id=tree.id WHERE m.tenant_id=$1
     ) SELECT g.gift_id,tree.root AS party_id,g.gift_date::text AS gift_date,g.gift_type,g.amount_cents::text AS amount_cents FROM fundraising_gifts g
     JOIN tree ON tree.id=g.party_id
     WHERE g.tenant_id=$1 AND g.status='posted' AND g.currency=$3 AND ${inYear}
     ORDER BY g.gift_id${partyIds.length===1?` LIMIT ${MAX_GIFTS+1}`:''}${lock?' FOR SHARE OF g':''}`,[tenant,partyIds,currency,year,startMonth]);
  const ids=rows.map(row=>row.gift_id);
  const {rows:allocations}=await session.query(
    `SELECT a.gift_id,a.designation_id,d.name,a.amount_cents::text AS amount_cents FROM fundraising_gift_allocations a
     JOIN fundraising_designations d ON d.tenant_id=a.tenant_id AND d.designation_id=a.designation_id WHERE a.tenant_id=$1 AND a.gift_id=ANY($2::uuid[])`,[tenant,ids]);
  // A gift is receipted either on its own or inside an annual receipt.
  const {rows:receipts}=await session.query(
    `SELECT gift_id,receipt_number FROM fundraising_receipts WHERE tenant_id=$1 AND gift_id=ANY($2::uuid[]) AND status='issued'
     UNION ALL
     SELECT l.gift_id,r.receipt_number FROM fundraising_annual_receipt_gifts l
     JOIN fundraising_annual_receipts r ON r.tenant_id=l.tenant_id AND r.annual_receipt_id=l.annual_receipt_id AND r.status='issued'
     WHERE l.tenant_id=$1 AND l.gift_id=ANY($2::uuid[])`,[tenant,ids]);
  const numbers=new Map(receipts.map(row=>[row.gift_id,row.receipt_number]));
  const split=new Map(ids.map(id=>[id,[]]));
  for(const row of allocations)split.get(row.gift_id).push({designationId:row.designation_id,name:row.name,amountCents:cents(row.amount_cents)});
  return rows.map(row=>({giftId:row.gift_id,partyId:row.party_id,giftDate:row.gift_date,giftType:row.gift_type,amountCents:cents(row.amount_cents),allocations:split.get(row.gift_id),receiptNumber:numbers.get(row.gift_id)??null}));
}

// Whether an issued statement still lists what the books say. `gifts` are the donor's posted gifts for its year, read with
// the fiscal start month the statement was issued with, so a later settings change alone is not a gift change.
export function statementIsStale(row,snapshot,gifts){
  return buildStatement({profile:snapshot.profile,policy:{...snapshot.policy,statementWording:snapshot.policy.wording,statementTitle:snapshot.title,policyVersion:snapshot.policy.version,includeReceiptedGifts:snapshot.includeReceiptedGifts},
    party:snapshot.recipient,basis:row.basis,year:Number(row.year),startMonth:Number(row.fiscal_start_month),currency:row.currency,gifts}).giftsSha256!==row.gifts_sha256;
}

export function createFundraisingStatementService({tenantPool,moduleService,auditService=null,clock=()=>new Date()}={}){
  if(!tenantPool||typeof tenantPool.withTransaction!=='function')invalid('A tenant PostgreSQL pool is required.');
  if(!moduleService||typeof moduleService.authorize!=='function')invalid('A module service is required.');
  const now=()=>new Date(clock()).toISOString();

  async function authorize(input,action,roles){
    const tenantId=uuid(input?.tenantId,'Tenant ID');
    if(!roles.has(input.actorRole))persistenceFail(PERSISTENCE_CODES.ISOLATION,'An authorized fundraising role is required.');
    for(const code of ['fundraising','core']){
      if(!(await moduleService.authorize({tenantId,code,action}))?.allowed)persistenceFail(PERSISTENCE_CODES.ISOLATION,'Capability is unavailable for this action.');
    }
    return tenantId;
  }
  async function write(input,work){
    const tenant=await authorize(input,'write',ISSUE_ROLES),actor=uuid(input.actorIdentityId,'Actor identity ID');
    return tenantPool.withTransaction(tenant,async session=>{
      if(auditService)await auditService.assertActor(session,tenant,actor,input.auditSession);
      const {rows:[membership]}=await session.query('SELECT wimblo_platform.active_membership($1,$2) AS active',[tenant,actor]);
      if(!membership?.active)persistenceFail(PERSISTENCE_CODES.ISOLATION,'Active tenant membership is required.');
      await takeTenantGate(session);
      return work(session,tenant,actor);
    });
  }
  // Reads run on one database snapshot, so a gift posted mid-read cannot make lines and totals disagree.
  async function read(input,work){
    const tenant=await authorize(input,'read',READ_ROLES);
    return tenantPool.withTransaction(tenant,session=>work(session,tenant),{readOnlySnapshot:true});
  }

  const appendEvent=(session,{tenant,statementId,action,actor,details})=>session.query(
    `INSERT INTO fundraising_events(tenant_id,event_id,target_type,target_id,action,actor_identity_id,details,at) VALUES($1,$2,'statement',$3,$4,$5,$6::jsonb,$7::timestamptz)`,
    [tenant,randomUUID(),statementId,action,actor,JSON.stringify(details),now()]);

  function request(input){
    if(!BASES.has(input.basis))invalid('Statement basis must be calendar or fiscal.');
    if(!Number.isSafeInteger(input.year)||input.year<1900||input.year>9998)invalid('Year must be a four-digit year.');
    return {partyId:uuid(input.partyId,'Party ID'),basis:input.basis,year:input.year};
  }

  // Everything the preview shows and the issue re-checks. `replacing` is the statement a reissue is about to void.
  async function prepare(session,tenant,{partyId,basis,year},{lock=false,replacing=null}={}){
    const {rows:[party]}=await session.query(
      `SELECT party_id,display_name,party_type,status FROM parties WHERE tenant_id=$1 AND party_id=$2${lock?' FOR NO KEY UPDATE':''}`,[tenant,partyId]);
    if(!party)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Donor was not found.');
    const policy=await policyInForce(session,tenant);
    const {rows:[profile]}=await session.query(
      `SELECT profile_version,organization_name,address,tax_identifier,signature_label,custom_footer FROM fundraising_receipt_profiles WHERE tenant_id=$1 ORDER BY profile_version DESC LIMIT 1`,[tenant]);
    const {rows:[settings]}=await session.query('SELECT base_currency,fiscal_year_start_month FROM fundraising_settings WHERE tenant_id=$1',[tenant]);
    const codes=[];
    if(!policy)codes.push('NO_POLICY');
    if(!profile)codes.push('NO_PROFILE');
    if(party.status==='merged')codes.push('PARTY_MERGED');
    let built=null;
    if(policy&&profile&&settings){
      const startMonth=Number(settings.fiscal_year_start_month),currency=settings.base_currency;
      const gifts=await yearGifts(session,tenant,{partyIds:[partyId],basis,year,startMonth,currency,lock});
      built=buildStatement({
        profile:{profileVersion:Number(profile.profile_version),organizationName:profile.organization_name,address:profile.address,taxIdentifier:profile.tax_identifier,signatureLabel:profile.signature_label,customFooter:profile.custom_footer},
        policy,party:{partyId:party.party_id,displayName:party.display_name,partyType:party.party_type},basis,year,startMonth,currency,gifts});
      if(!built.included.length)codes.push('NO_ELIGIBLE_GIFTS');
      if(gifts.length>MAX_GIFTS||Buffer.byteLength(canonicalJson(built.snapshot),'utf8')>SNAPSHOT_LIMIT_BYTES){codes.push('TOO_MANY_GIFTS');built=null;}
      // After a merge each record may hold its own statement. Another record's is reported first: replacing one's own cannot clear it.
      const {rows:issued}=await session.query(
        `SELECT statement_id,party_id FROM fundraising_giving_statements WHERE tenant_id=$1 AND ${inGroup('party_id',2)} AND basis=$3 AND year=$4 AND currency=$5 AND status='issued'`,[tenant,partyId,basis,year,currency]);
      if(party.status!=='merged'){
        const open=issued.filter(row=>row.statement_id!==replacing),own=row=>(row.party_id??partyId)===partyId;
        if(open.some(row=>!own(row)))codes.push('EARLIER_ISSUED');
        if(open.some(own))codes.push('ALREADY_ISSUED');
      }
    }else if(!settings&&policy&&profile)codes.push('NO_ELIGIBLE_GIFTS');
    return {built,blockers:codes.map(code=>({code,message:BLOCKERS[code]}))};
  }

  async function previewStatement(input){
    const wanted=request(input);
    return read(input,async(session,tenant)=>{
      const {built,blockers}=await prepare(session,tenant,wanted);
      return {snapshot:built?.snapshot??null,previewSha256:built?digest(built.snapshot):null,blockers};
    });
  }

  async function readRow(session,tenant,statementId,{lock=false}={}){
    const {rows:[row]}=await session.query(
      `SELECT ${COLUMNS},snapshot FROM fundraising_giving_statements WHERE tenant_id=$1 AND statement_id=$2${lock?' FOR UPDATE':''}`,[tenant,statementId]);
    if(!row)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Statement was not found.');
    return row;
  }

  async function getStatement(input){
    const statementId=uuid(input.statementId,'Statement ID');
    return read(input,async(session,tenant)=>{
      const row=await readRow(session,tenant,statementId),statement=verified(row);
      let stale=false;
      if(row.status==='issued'){
        const gifts=await yearGifts(session,tenant,{partyIds:[row.party_id],basis:row.basis,year:Number(row.year),startMonth:Number(row.fiscal_start_month),currency:row.currency});
        stale=statementIsStale(row,statement.snapshot,gifts);
      }
      return {statement,stale};
    });
  }

  async function listStatements(input){
    const partyId=input.partyId===undefined?null:uuid(input.partyId,'Party ID');
    const status=input.status===undefined?null:['issued','voided'].includes(input.status)?input.status:invalid('Statement status is invalid.');
    const year=input.year??null,[at,after]=decodeCursor(input.cursor);
    return read(input,async(session,tenant)=>{
      const {rows}=await session.query(
        `SELECT ${COLUMNS},snapshot->'recipient'->>'displayName' AS party_name FROM fundraising_giving_statements
         WHERE tenant_id=$1 AND ($2::uuid IS NULL OR ${inGroup('party_id',2)}) AND ($3::int IS NULL OR year=$3) AND ($4::text IS NULL OR status=$4)
          AND ($5::timestamptz IS NULL OR (issued_at,statement_id)<($5::timestamptz,$6::uuid))
         ORDER BY issued_at DESC,statement_id DESC LIMIT ${PAGE+1}`,[tenant,partyId,year,status,at,after]);
      const page=rows.slice(0,PAGE);
      return {statements:page.map(mapRow),nextCursor:rows.length>PAGE?encodeCursor(page.at(-1)):null};
    });
  }

  const reasonOf=input=>{
    if(!VOID_REASONS.has(input.reasonCode))invalid('Choose why the statement is being voided.');
    const note=input.note===undefined||input.note===null?null:String(input.note).trim()||null;
    if(note&&(note.length>500||note.includes('\u0000')))invalid('The note must be at most 500 characters.');
    return {reasonCode:input.reasonCode,note};
  };

  async function markVoided(session,tenant,actor,statementId,{reasonCode,note}){
    const row=await readRow(session,tenant,statementId,{lock:true});
    if(row.status!=='issued')refuse('This statement is already voided.');
    await session.query(
      `UPDATE fundraising_giving_statements SET status='voided',voided_by_identity_id=$3,voided_at=$4::timestamptz,void_reason_code=$5,void_note=$6 WHERE tenant_id=$1 AND statement_id=$2`,
      [tenant,statementId,actor,now(),reasonCode,note]);
  }

  async function issue(session,tenant,actor,{wanted,requestId,previewSha256,requestSha256,prior=null}){
    const {built,blockers}=await prepare(session,tenant,wanted,{lock:true,replacing:prior?.statementId??null});
    if(blockers.length)refuse(blockers[0].message);
    if(digest(built.snapshot)!==previewSha256)refuse(STALE_PREVIEW_MESSAGE);
    if(prior)await markVoided(session,tenant,actor,prior.statementId,prior);
    const {snapshot,giftsSha256,included}=built,statementId=randomUUID();
    const {rows:[row]}=await session.query(
      `INSERT INTO fundraising_giving_statements(tenant_id,statement_id,party_id,basis,year,fiscal_start_month,currency,policy_version,profile_version,snapshot,snapshot_sha256,gifts_sha256,cash_cents,gift_count,request_id,request_sha256,prior_statement_id,issued_by_identity_id,issued_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13,$14,$15,$16,$17,$18,$19::timestamptz) RETURNING ${COLUMNS},snapshot`,
      [tenant,statementId,wanted.partyId,wanted.basis,wanted.year,snapshot.fiscalStartMonth,snapshot.currency,snapshot.policy.version,snapshot.profile.profileVersion,
        JSON.stringify(snapshot),previewSha256,giftsSha256,snapshot.cashCents,snapshot.giftCount,requestId,requestSha256,prior?.statementId??null,actor,now()]);
    await session.query(
      `INSERT INTO fundraising_giving_statement_gifts(tenant_id,statement_id,gift_id,amount_cents,currency)
       SELECT $1,$2,gift_id,amount_cents,$3 FROM unnest($4::uuid[],$5::bigint[]) AS line(gift_id,amount_cents)`,
      [tenant,statementId,snapshot.currency,included.map(gift=>gift.giftId),included.map(gift=>gift.amountCents)]);
    await appendEvent(session,{tenant,statementId,actor,action:prior?'statement.reissued':'statement.issued',details:{
      policyVersion:snapshot.policy.version,profileVersion:snapshot.profile.profileVersion,giftCount:snapshot.giftCount,snapshotSha256:previewSha256,
      ...(prior?{priorStatementId:prior.statementId,reasonCode:prior.reasonCode}:{})}});
    return verified(row);
  }

  // One request id is one statement: repeating it returns that statement, reusing it for something else is refused.
  async function replayOr(session,tenant,requestId,requestSha256,work){
    const {rows:[earlier]}=await session.query(
      `SELECT ${COLUMNS},snapshot FROM fundraising_giving_statements WHERE tenant_id=$1 AND request_id=$2`,[tenant,requestId]);
    if(!earlier)return {statement:await work(),replayed:false};
    if(earlier.request_sha256!==requestSha256)conflict('This request was already used for a different statement.');
    return {statement:verified(earlier),replayed:true};
  }
  const issueRequest=input=>{
    const wanted=request(input),requestId=uuid(input.requestId,'Request ID');
    if(typeof input.previewSha256!=='string'||!/^[a-f0-9]{64}$/.test(input.previewSha256))invalid('Preview digest must be a lowercase SHA-256.');
    return {wanted,requestId,previewSha256:input.previewSha256};
  };

  async function issueStatement(input){
    const issuing=issueRequest(input);
    const requestSha256=digest({...issuing.wanted,previewSha256:issuing.previewSha256});
    return write(input,(session,tenant,actor)=>replayOr(session,tenant,issuing.requestId,requestSha256,()=>issue(session,tenant,actor,{...issuing,requestSha256})));
  }

  async function reissueStatement(input){
    const statementId=uuid(input.statementId,'Statement ID'),issuing=issueRequest(input),reason=reasonOf(input);
    const requestSha256=digest({...issuing.wanted,previewSha256:issuing.previewSha256,priorStatementId:statementId,...reason});
    return write(input,(session,tenant,actor)=>replayOr(session,tenant,issuing.requestId,requestSha256,async()=>{
      const row=await readRow(session,tenant,statementId);
      if(row.status!=='issued')refuse('This statement is already voided.');
      if(row.party_id!==issuing.wanted.partyId||row.basis!==issuing.wanted.basis||Number(row.year)!==issuing.wanted.year)invalid('A replacement is for the same donor and year.');
      return issue(session,tenant,actor,{...issuing,requestSha256,prior:{statementId,...reason}});
    }));
  }

  async function voidStatement(input){
    const statementId=uuid(input.statementId,'Statement ID'),reason=reasonOf(input);
    return write(input,async(session,tenant,actor)=>{
      await markVoided(session,tenant,actor,statementId,reason);
      await appendEvent(session,{tenant,statementId,actor,action:'statement.voided',details:{reasonCode:reason.reasonCode}});
      return verified(await readRow(session,tenant,statementId));
    });
  }

  return Object.freeze({previewStatement,listStatements,getStatement,issueStatement,reissueStatement,voidStatement});
}
