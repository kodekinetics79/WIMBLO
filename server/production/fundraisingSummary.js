import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';

// Giving summary (fundraising pack v1, plan section 3/5). Fixed parameterised SQL only; every table carries tenant_id=$1.
// Gift dates are SQL dates compared and bucketed as plain dates, so the database session time zone never changes a total.
const READ_ROLES=new Set(['owner','admin','staff','viewer']);
const GROUP_BY=new Set(['campaign','designation','fiscal_year','month']);
const MAX_GROUPS=1000;
const DEFAULT_START_MONTH=7;
const fail=message=>persistenceFail(PERSISTENCE_CODES.INVALID,message);
const isoDate=value=>{
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))return false;
 const parsed=new Date(`${value}T00:00:00Z`);
 return !Number.isNaN(parsed.getTime())&&parsed.toISOString().slice(0,10)===value;
};

// Same label format as the legacy src/lib.js fiscalYear: "2025–2026", or just "2026" when the fiscal year starts in January.
const labelFromStartYear=(startYear,startMonth)=>startMonth===1?String(startYear):`${startYear}–${startYear+1}`;
export function fiscalYearLabel(date,startMonth=DEFAULT_START_MONTH){
 const [year,month]=String(date).split('-').map(Number);
 return labelFromStartYear(startMonth===1||month>=startMonth?year:year-1,startMonth);
}

// SQL sums and counts arrive as text (bigint/numeric); anything that is not an exact non-negative safe integer is refused rather than rounded.
function cents(value,label){
 const text=value===null||value===undefined?'':String(value),number=/^\d+$/.test(text)?Number(text):NaN;
 if(!Number.isSafeInteger(number))persistenceFail(PERSISTENCE_CODES.VERIFICATION,`Summary ${label} is not a safe integer amount.`);
 return number;
}
const money=(cash,noncash)=>{const total=cash+noncash;if(!Number.isSafeInteger(total))persistenceFail(PERSISTENCE_CODES.VERIFICATION,'Summary total cents is not a safe integer amount.');return total;};
const measures=row=>{
 const cashCents=cents(row.cash_cents,'cash cents'),noncashCents=cents(row.noncash_cents,'in-kind cents');
 return {giftCount:cents(row.gift_count,'gift count'),donorCount:cents(row.donor_count,'donor count'),cashCents,noncashCents,totalCents:money(cashCents,noncashCents)};
};

// Posted gifts only; fee payments only when asked for; one currency per tenant (the base currency).
export const GIFT_FILTER=`g.tenant_id=$1 AND g.status='posted' AND g.currency=$2 AND ($3::boolean OR g.gift_type<>'fee_payment') AND ($4::date IS NULL OR g.gift_date>=$4::date) AND ($5::date IS NULL OR g.gift_date<=$5::date)`;
const GIFT_MEASURES=`COUNT(*)::text AS gift_count, COUNT(DISTINCT COALESCE(merged.person_id,g.party_id))::text AS donor_count, COALESCE(SUM(g.amount_cents) FILTER (WHERE g.gift_type<>'in_kind'),0)::text AS cash_cents, COALESCE(SUM(g.amount_cents) FILTER (WHERE g.gift_type='in_kind'),0)::text AS noncash_cents`;
// Designation rows add each allocation's amount, so one gift split across designations counts once per designation it touches.
const ALLOCATION_MEASURES=`COUNT(DISTINCT g.gift_id)::text AS gift_count, COUNT(DISTINCT COALESCE(merged.person_id,g.party_id))::text AS donor_count, COALESCE(SUM(a.amount_cents) FILTER (WHERE g.gift_type<>'in_kind'),0)::text AS cash_cents, COALESCE(SUM(a.amount_cents) FILTER (WHERE g.gift_type='in_kind'),0)::text AS noncash_cents`;
// The fiscal year a gift counts in: its latest reviewed assignment, otherwise derived from the gift date and the start month parameter.
export const fiscalStartSql=month=>`COALESCE((SELECT fa.fiscal_start_year FROM fundraising_fiscal_assignments fa WHERE fa.tenant_id=g.tenant_id AND fa.gift_id=g.gift_id ORDER BY fa.assignment_version DESC LIMIT 1),(EXTRACT(YEAR FROM g.gift_date)::int - CASE WHEN ${month}::int=1 OR EXTRACT(MONTH FROM g.gift_date)::int>=${month}::int THEN 0 ELSE 1 END))`;
// Merged records count as one donor. A source is merged once, so this join never repeats a gift.
export const PEOPLE=`LEFT JOIN (SELECT m.source_party_id,(public.wimblo_crm_party_group(m.source_party_id))[1] AS person_id FROM crm_party_merges m WHERE m.tenant_id=$1) merged ON merged.source_party_id=g.party_id`;
const FISCAL_START=fiscalStartSql('$6');

// Each template is complete, constant SQL; the caller binds [tenant,currency,includeFees,from,to] then the template extras (fiscal start month, row limit).
const TEMPLATES=Object.freeze({
 campaign:{extra:[],limit:6,sql:`/*fundraising:summary*/ SELECT COALESCE(g.campaign_id::text,'none') AS key, COALESCE(c.name,'No campaign') AS label, ${GIFT_MEASURES} FROM fundraising_gifts g LEFT JOIN fundraising_campaigns c ON c.tenant_id=$1 AND c.tenant_id=g.tenant_id AND c.campaign_id=g.campaign_id ${PEOPLE} WHERE ${GIFT_FILTER} GROUP BY g.campaign_id, c.name ORDER BY SUM(g.amount_cents) DESC, key LIMIT $6`},
 designation:{extra:[],limit:6,sql:`/*fundraising:summary*/ SELECT d.designation_id::text AS key, d.name AS label, ${ALLOCATION_MEASURES} FROM fundraising_gifts g JOIN fundraising_gift_allocations a ON a.tenant_id=$1 AND a.tenant_id=g.tenant_id AND a.gift_id=g.gift_id JOIN fundraising_designations d ON d.tenant_id=$1 AND d.tenant_id=a.tenant_id AND d.designation_id=a.designation_id ${PEOPLE} WHERE ${GIFT_FILTER} AND a.tenant_id=$1 AND d.tenant_id=$1 GROUP BY d.designation_id, d.name ORDER BY SUM(a.amount_cents) DESC, key LIMIT $6`},
 fiscal_year:{extra:['startMonth'],limit:7,sql:`/*fundraising:summary*/ SELECT ${FISCAL_START}::text AS key, NULL::text AS label, ${GIFT_MEASURES} FROM fundraising_gifts g ${PEOPLE} WHERE ${GIFT_FILTER} GROUP BY ${FISCAL_START} ORDER BY key LIMIT $7`},
 month:{extra:[],limit:6,sql:`/*fundraising:summary*/ SELECT to_char(g.gift_date,'YYYY-MM') AS key, NULL::text AS label, ${GIFT_MEASURES} FROM fundraising_gifts g ${PEOPLE} WHERE ${GIFT_FILTER} GROUP BY to_char(g.gift_date,'YYYY-MM') ORDER BY key LIMIT $6`}
});
const TOTALS_SQL=`/*fundraising:totals*/ SELECT ${GIFT_MEASURES} FROM fundraising_gifts g ${PEOPLE} WHERE ${GIFT_FILTER}`;
const SETTINGS_SQL='/*fundraising:settings*/ SELECT base_currency, fiscal_year_start_month FROM fundraising_settings WHERE tenant_id=$1';

const basisText=(currency,includeFees)=>`Posted gifts as of now in ${currency}; refunded and voided gifts excluded; fee payments ${includeFees?'included':'excluded'}; in-kind gifts reported separately from cash.`;
const EMPTY_TOTALS=Object.freeze({giftCount:0,donorCount:0,cashCents:0,noncashCents:0,totalCents:0});

export function createFundraisingSummary({tenantPool,moduleService,clock=()=>new Date()}={}){
 if(!tenantPool||typeof tenantPool.withTransaction!=='function'||!moduleService||typeof moduleService.authorize!=='function')fail('Fundraising summary dependencies are required.');
 void clock; // Summaries are an as-of-now view computed by the database; the clock is accepted for parity with the other services.
 async function authorize({tenantId,actorRole}){
  if(!READ_ROLES.has(actorRole))persistenceFail(PERSISTENCE_CODES.ISOLATION,'An authorized reporting role is required.');
  for(const code of ['fundraising','core']){
   const result=await moduleService.authorize({tenantId,code,action:'read'});
   if(!result?.allowed)persistenceFail(PERSISTENCE_CODES.ISOLATION,'Fundraising capability is unavailable.');
  }
 }
 function validate({groupBy,from,to,includeFees}){
  if(!GROUP_BY.has(groupBy))fail('Summary groupBy is invalid.');
  if(from!==undefined&&from!==null&&!isoDate(from))fail('Summary from date is invalid.');
  if(to!==undefined&&to!==null&&!isoDate(to))fail('Summary to date is invalid.');
  if(from&&to&&to<from)fail('Summary date range is invalid.');
  if(includeFees!==undefined&&typeof includeFees!=='boolean')fail('Summary includeFees must be a boolean.');
  return {groupBy,from:from??null,to:to??null,includeFees:includeFees===true};
 }
 async function summarize(input){
  const request=validate(input);
  await authorize(input);
  const {tenantId}=input,template=TEMPLATES[request.groupBy];
  // One snapshot, so a gift posted mid-report cannot make the groups disagree with the totals.
  const {settings,groups,totals}=await tenantPool.withTransaction(tenantId,async session=>{
   const {rows:[settings]}=await session.query(SETTINGS_SQL,[tenantId]);
   if(!settings)return {settings:null};
   const startMonth=Number(settings.fiscal_year_start_month);
   if(!Number.isInteger(startMonth)||startMonth<1||startMonth>12)persistenceFail(PERSISTENCE_CODES.VERIFICATION,'Fundraising fiscal year start month is invalid.');
   const base=[tenantId,settings.base_currency,request.includeFees,request.from,request.to];
   const {rows:groups}=await session.query(template.sql,[...base,...template.extra.map(()=>startMonth),MAX_GROUPS+1]);
   const {rows:[totals]}=await session.query(TOTALS_SQL,base);
   return {settings:{currency:settings.base_currency,startMonth},groups,totals};
  },{readOnlySnapshot:true});
  const out={groupBy:request.groupBy,from:request.from,to:request.to};
  if(!settings)return {...out,currency:null,rows:[],totals:{...EMPTY_TOTALS},basis:'No fundraising settings exist for this tenant yet.'};
  if(groups.length>MAX_GROUPS)fail('Summary has too many groups; narrow the date range or choose a coarser grouping.');
  const rows=groups.map(row=>{
   const values=measures(row);
   if(request.groupBy==='fiscal_year'){const label=labelFromStartYear(cents(row.key,'fiscal year'),settings.startMonth);return {key:label,label,...values};}
   if(request.groupBy==='month')return {key:row.key,label:row.key,...values};
   return {key:row.key,label:row.label,...values};
  });
  return {...out,currency:settings.currency,rows,totals:measures(totals),basis:basisText(settings.currency,request.includeFees)};
 }
 return Object.freeze({summarize});
}
