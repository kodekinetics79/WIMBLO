import {PERSISTENCE_CODES,persistenceFail,sha256} from '../persistence/contract.js';
import {refuse} from './fundraisingRules.js';
import {csvFromRows} from './crmReportingService.js';
import {fiscalStartSql} from './fundraisingSummary.js';
import {statementIsStale,statementPeriod,yearGifts} from './fundraisingStatements.js';

// The reconciliation export: one row per gift in the period, showing how it is counted and receipted, plus every
// mismatch found. All facts come from one read-only snapshot. Party ids only, no names.
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ROLES=new Set(['owner','admin']);
const MAX_ROWS=10000;
const COLUMNS=['record_type','gift_id','party_id','statement_id','gift_date','gift_type','gift_status','currency','amount_cents','counted_as','receipted_by','receipt_number','exception'];
const TOO_LARGE='This period has too many records for one export. Choose a single month.';

const invalid=message=>persistenceFail(PERSISTENCE_CODES.INVALID,message);
const uuid=(value,label)=>typeof value==='string'&&UUID.test(value)?value.toLowerCase():invalid(`${label} must be a UUID.`);
const cents=value=>{
  const out=Number(value);
  if(!Number.isSafeInteger(out)||out<0)persistenceFail(PERSISTENCE_CODES.VERIFICATION,'An amount is not a safe integer.');
  return out;
};

export function createFundraisingReconciliationService({tenantPool,moduleService,auditService=null}={}){
  if(!tenantPool||typeof tenantPool.withTransaction!=='function')invalid('A tenant PostgreSQL pool is required.');
  if(!moduleService||typeof moduleService.authorize!=='function')invalid('A module service is required.');

  async function collect(session,tenant,{basis,year,month}){
    const {rows:[settings]}=await session.query('SELECT base_currency,fiscal_year_start_month FROM fundraising_settings WHERE tenant_id=$1',[tenant]);
    if(!settings)refuse('Set up fundraising before exporting a reconciliation.');
    const currency=settings.base_currency,startMonth=Number(settings.fiscal_year_start_month),period=statementPeriod(basis,year,startMonth);
    const inPeriod=basis==='calendar'
      ?`g.gift_date>=make_date($3,1,1) AND g.gift_date<=make_date($3,12,31) AND $5::int IS NOT NULL`
      :`${fiscalStartSql('$5')}=$3`;
    const {rows:gifts}=await session.query(
      `SELECT g.gift_id,g.party_id,g.gift_date::text AS gift_date,g.gift_type,g.status,g.amount_cents::text AS amount_cents,
         own.receipt_number AS own_number,own.monetary_cents::text AS own_cents,yearly.receipt_number AS annual_number,yearly.amount_cents::text AS annual_cents
       FROM fundraising_gifts g
       LEFT JOIN fundraising_receipts own ON own.tenant_id=g.tenant_id AND own.gift_id=g.gift_id AND own.status='issued'
       LEFT JOIN LATERAL (SELECT r.receipt_number,l.amount_cents FROM fundraising_annual_receipt_gifts l
          JOIN fundraising_annual_receipts r ON r.tenant_id=l.tenant_id AND r.annual_receipt_id=l.annual_receipt_id AND r.status='issued'
          WHERE l.tenant_id=g.tenant_id AND l.gift_id=g.gift_id ORDER BY r.receipt_number LIMIT 1) yearly ON true
       WHERE g.tenant_id=$1 AND g.currency=$2 AND ${inPeriod} AND ($4::int IS NULL OR EXTRACT(MONTH FROM g.gift_date)::int=$4)
         AND (g.status='posted' OR own.receipt_number IS NOT NULL OR yearly.receipt_number IS NOT NULL)
       ORDER BY g.gift_date,g.gift_id LIMIT ${MAX_ROWS+1}`,[tenant,currency,year,month,startMonth]);
    if(gifts.length>MAX_ROWS)refuse(TOO_LARGE);

    const totals={giftCount:0,postedCashCents:0n,individuallyReceiptedCents:0n,annuallyReceiptedCents:0n,unreceiptedCents:0n,inKindCents:0n,feeCents:0n};
    const exceptions=[];
    const rows=gifts.map(gift=>{
      const amount=cents(gift.amount_cents),posted=gift.status==='posted',found=[];
      const counted=!posted?'not_counted':gift.gift_type==='fee_payment'?'fee':gift.gift_type==='in_kind'?'in_kind':'posted_cash';
      const receiptedBy=gift.own_number!==null?'individual':gift.annual_number!==null?'annual':'none';
      if(receiptedBy!=='none'&&!posted)found.push('receipt_on_unposted_gift');
      const own=gift.own_number!==null&&gift.gift_type!=='in_kind'&&cents(gift.own_cents)!==amount;
      if(own||(gift.annual_number!==null&&cents(gift.annual_cents)!==amount))found.push('receipt_amount_differs');
      if(gift.own_number!==null&&gift.annual_number!==null)found.push('gift_receipted_twice');
      if(posted)totals.giftCount++;
      if(counted==='fee')totals.feeCents+=BigInt(amount);
      if(counted==='in_kind')totals.inKindCents+=BigInt(amount);
      if(counted==='posted_cash'){
        totals.postedCashCents+=BigInt(amount);
        totals[receiptedBy==='individual'?'individuallyReceiptedCents':receiptedBy==='annual'?'annuallyReceiptedCents':'unreceiptedCents']+=BigInt(amount);
      }
      for(const code of found)exceptions.push({code,giftId:gift.gift_id});
      return {record_type:'gift',gift_id:gift.gift_id,party_id:gift.party_id,statement_id:'',gift_date:gift.gift_date,gift_type:gift.gift_type,gift_status:gift.status,currency,
        amount_cents:amount,counted_as:counted,receipted_by:receiptedBy,receipt_number:gift.own_number??gift.annual_number??'',exception:found.join(';')};
    });

    // Issued statements that cover any of this period, or list any gift in it, recomputed against the same snapshot.
    const {rows:issued}=await session.query(
      `SELECT s.statement_id,s.party_id,s.basis,s.year,s.fiscal_start_month,s.currency,s.gifts_sha256,s.snapshot FROM fundraising_giving_statements s
       WHERE s.tenant_id=$1 AND s.status='issued' AND s.currency=$2 AND (
         ((s.snapshot->'period'->>'start')<=$4 AND (s.snapshot->'period'->>'end')>=$3)
         OR EXISTS(SELECT 1 FROM fundraising_giving_statement_gifts l WHERE l.tenant_id=s.tenant_id AND l.statement_id=s.statement_id AND l.gift_id=ANY($5::uuid[])))
       ORDER BY s.statement_id LIMIT ${MAX_ROWS+1}`,[tenant,currency,period.start,period.end,gifts.map(gift=>gift.gift_id)]);
    if(issued.length>MAX_ROWS)refuse(TOO_LARGE);
    const years=new Map();
    for(const row of issued){
      const key=`${row.basis}:${row.year}:${row.fiscal_start_month}`;
      years.set(key,[...(years.get(key)??[]),row]);
    }
    const stale=[];
    for(const group of years.values()){
      const [{basis:statementBasis,year:statementYear,fiscal_start_month:statementMonth}]=group;
      const theirs=await yearGifts(session,tenant,{partyIds:group.map(row=>row.party_id),basis:statementBasis,year:Number(statementYear),startMonth:Number(statementMonth),currency});
      const byParty=Map.groupBy(theirs,gift=>gift.partyId);
      for(const row of group)if(statementIsStale(row,row.snapshot,byParty.get(row.party_id)??[]))stale.push(row);
    }
    for(const row of stale.sort((a,b)=>a.statement_id<b.statement_id?-1:1)){
      exceptions.push({code:'statement_out_of_date',statementId:row.statement_id});
      rows.push({record_type:'statement',gift_id:'',party_id:row.party_id,statement_id:row.statement_id,gift_date:'',gift_type:'',gift_status:'',currency,
        amount_cents:'',counted_as:'',receipted_by:'',receipt_number:'',exception:'statement_out_of_date'});
    }
    if(rows.length>MAX_ROWS)refuse(TOO_LARGE);
    const exact=Object.fromEntries(Object.entries(totals).map(([key,value])=>[key,cents(value)]));
    // The same question asked a second way: the database's own total must equal the sum of the listed rows.
    const {rows:[check]}=await session.query(
      `SELECT COALESCE(SUM(g.amount_cents),0)::text AS cash FROM fundraising_gifts g
       WHERE g.tenant_id=$1 AND g.currency=$2 AND g.status='posted' AND g.gift_type NOT IN ('in_kind','fee_payment') AND ${inPeriod} AND ($4::int IS NULL OR EXTRACT(MONTH FROM g.gift_date)::int=$4)`,
      [tenant,currency,year,month,startMonth]);
    if(cents(check.cash)!==exact.postedCashCents||exact.postedCashCents!==exact.individuallyReceiptedCents+exact.annuallyReceiptedCents+exact.unreceiptedCents)
      exceptions.push({code:'totals_do_not_match'});
    return {currency,period,rows,totals:exact,exceptions};
  }

  async function exportReconciliation(input){
    const tenantId=uuid(input?.tenantId,'Tenant ID'),actor=uuid(input.actorIdentityId,'Actor identity ID');
    if(!ROLES.has(input.actorRole))persistenceFail(PERSISTENCE_CODES.ISOLATION,'Only an owner or admin can export a reconciliation.');
    if(!['calendar','fiscal'].includes(input.basis))invalid('Basis must be calendar or fiscal.');
    if(!Number.isSafeInteger(input.year)||input.year<1900||input.year>9998)invalid('Year must be a four-digit year.');
    const month=input.month??null;
    if(month!==null&&!(Number.isSafeInteger(month)&&month>=1&&month<=12))invalid('Month must be from 1 to 12.');
    for(const code of ['fundraising','core']){
      if(!(await moduleService.authorize({tenantId,code,action:'export'}))?.allowed)persistenceFail(PERSISTENCE_CODES.ISOLATION,'Capability is unavailable for this action.');
    }
    const wanted={basis:input.basis,year:input.year,month};
    const found=await tenantPool.withTransaction(tenantId,session=>collect(session,tenantId,wanted),{readOnlySnapshot:true});
    const {csv,rowCount}=csvFromRows(found.rows,COLUMNS,{maxRows:MAX_ROWS});
    const manifest={status:found.exceptions.length?'exceptions':'matched',...wanted,period:found.period,currency:found.currency,totals:found.totals,
      exceptions:found.exceptions,rowCount,csvSha256:sha256(csv)};
    // The file is handed out only after the export is on the audit record.
    if(auditService)await tenantPool.withTransaction(tenantId,session=>auditService.recordInTransaction(session,{tenantId,actorIdentityId:actor,auditSession:input.auditSession,
      action:'export.reconciliation.generated',targetType:'fundraising_reconciliation',targetId:`${input.basis}-${input.year}${month?`-${month}`:''}`,
      details:{basis:input.basis,year:input.year,month,status:manifest.status,rowCount,exceptionCount:found.exceptions.length,csvSha256:manifest.csvSha256}}));
    return {csv,filename:`reconciliation-${input.basis}-${input.year}${month?`-${String(month).padStart(2,'0')}`:''}.csv`,manifest};
  }
  return Object.freeze({exportReconciliation});
}
