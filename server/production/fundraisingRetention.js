import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
import {fiscalStartSql,GIFT_FILTER,PEOPLE} from './fundraisingSummary.js';
import {statementPeriod} from './fundraisingStatements.js';

// Donor retention: one year against the year before. The rules are written down in docs/operations/donor-retention.md (decisions on voids, refunds, credit, currency, years, merges and anonymous gifts).
// Which gifts count and who a donor is are the giving summary's own SQL fragments, so the two cannot drift apart.
const READ_ROLES=new Set(['owner','admin','staff','viewer']);
const CATEGORIES=['retained','new','reactivated','lapsed'];
const fail=message=>persistenceFail(PERSISTENCE_CODES.INVALID,message);
const safe=value=>{
 const number=Number(value);
 if(!Number.isSafeInteger(number)||number<0)persistenceFail(PERSISTENCE_CODES.VERIFICATION,'A retention figure is not a safe integer.');
 return number;
};
const SETTINGS_SQL='/*fundraising:settings*/ SELECT base_currency, fiscal_year_start_month FROM fundraising_settings WHERE tenant_id=$1';
const ZONE_SQL=`/*fr-workspace:zone*/ SELECT config->>'displayTimezone' AS zone FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key='core'`;

// $1-$5 are the giving summary's gift filter (no date range, fees excluded), $6 the chosen year, $7 the fiscal start month.
// Gift dates are plain calendar dates, so no time zone moves a gift between years. Gifts after the chosen year are ignored.
const donors=yearSql=>`WITH counted AS MATERIALIZED (
  SELECT COALESCE(merged.person_id,g.party_id) AS person_id, ${yearSql} AS gift_year, g.gift_date, g.gift_type, g.amount_cents
  FROM fundraising_gifts g ${PEOPLE} WHERE ${GIFT_FILTER}
 ), donors AS (
  SELECT person_id,
   COALESCE(SUM(amount_cents) FILTER (WHERE gift_year=$6::int-1 AND gift_type<>'in_kind'),0) AS prior_cash,
   COALESCE(SUM(amount_cents) FILTER (WHERE gift_year=$6::int-1 AND gift_type='in_kind'),0) AS prior_noncash,
   COALESCE(SUM(amount_cents) FILTER (WHERE gift_year=$6::int AND gift_type<>'in_kind'),0) AS cash,
   COALESCE(SUM(amount_cents) FILTER (WHERE gift_year=$6::int AND gift_type='in_kind'),0) AS noncash,
   MAX(gift_date) FILTER (WHERE gift_year=$6::int-1) AS last_gift_date,
   CASE WHEN bool_or(gift_year=$6::int) THEN
     CASE WHEN bool_or(gift_year=$6::int-1) THEN 'retained' WHEN bool_or(gift_year<$6::int-1) THEN 'reactivated' ELSE 'new' END
    ELSE 'lapsed' END AS category
  FROM counted WHERE gift_year<=$6::int GROUP BY person_id HAVING bool_or(gift_year>=$6::int-1)
 )`;
const template=(yearSql,extra)=>({
 extra,
 groups:`${donors(yearSql)} SELECT category, COUNT(*)::text AS donors, SUM(prior_cash)::text AS prior_cash, SUM(prior_noncash)::text AS prior_noncash,
  SUM(cash)::text AS cash, SUM(noncash)::text AS noncash FROM donors GROUP BY category`,
 lapsed:`${donors(yearSql)} SELECT d.person_id, p.display_name, d.last_gift_date::text AS last_gift_date, d.prior_cash::text AS prior_cash, d.prior_noncash::text AS prior_noncash
  FROM donors d JOIN parties p ON p.tenant_id=$1 AND p.party_id=d.person_id WHERE d.category='lapsed'
  ORDER BY d.prior_cash+d.prior_noncash DESC, p.display_name, d.person_id LIMIT $${7+extra} OFFSET $${8+extra}`
});
const TEMPLATES=Object.freeze({
 calendar:template('EXTRACT(YEAR FROM g.gift_date)::int',0),
 fiscal:template(fiscalStartSql('$7'),1)
});

const emptyGroups=()=>Object.fromEntries(CATEGORIES.map(key=>[key,{donors:0,priorCashCents:0,priorNoncashCents:0,cashCents:0,noncashCents:0}]));
const basisText=currency=>`Posted gifts as of now in ${currency}; refunded and voided gifts and fee payments excluded; in-kind gifts reported separately from cash.`;

export function createFundraisingRetention({tenantPool,moduleService,clock=()=>new Date()}={}){
 if(!tenantPool||typeof tenantPool.withTransaction!=='function'||!moduleService||typeof moduleService.authorize!=='function')fail('Donor retention dependencies are required.');

 async function report({tenantId,actorRole,basis,year,limit=25,offset=0}){
  if(!READ_ROLES.has(actorRole))persistenceFail(PERSISTENCE_CODES.ISOLATION,'An authorized reporting role is required.');
  for(const code of ['fundraising','core']){
   if(!(await moduleService.authorize({tenantId,code,action:'read'}))?.allowed)persistenceFail(PERSISTENCE_CODES.ISOLATION,'Fundraising capability is unavailable.');
  }
  if(!Object.hasOwn(TEMPLATES,basis))fail('Retention basis must be calendar or fiscal.');
  if(year!==undefined&&year!==null&&(!Number.isSafeInteger(year)||year<1901||year>9998))fail('Year must be a four-digit year.');
  if(!Number.isSafeInteger(limit)||limit<1||limit>100)fail('Retention limit must be from 1 to 100.');
  if(!Number.isSafeInteger(offset)||offset<0)fail('Retention offset is invalid.');

  // One snapshot, so the counts and the lapsed list cannot disagree.
  return tenantPool.withTransaction(tenantId,async session=>{
   const {rows:[settings]}=await session.query(SETTINGS_SQL,[tenantId]);
   const {rows:[core]}=await session.query(ZONE_SQL,[tenantId]);
   const startMonth=settings?Number(settings.fiscal_year_start_month):1;
   const today=new Intl.DateTimeFormat('en-CA',{timeZone:core?.zone||'UTC',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(clock()));
   const [thisYear,month]=today.split('-').map(Number);
   const currentYear=basis==='fiscal'&&month<startMonth?thisYear-1:thisYear,chosen=year??currentYear;
   if(chosen>currentYear)fail('That year has not started yet.');
   const period=statementPeriod(basis,chosen,startMonth);
   const out={basis,year:chosen,yearLabel:period.label,priorYearLabel:statementPeriod(basis,chosen-1,startMonth).label,inProgress:today<=period.end};
   if(!settings)return {...out,currency:null,priorDonors:0,retentionRatePercent:null,groups:emptyGroups(),lapsed:{total:0,limit,offset,rows:[]},basisText:'No fundraising settings exist for this tenant yet.'};

   const sql=TEMPLATES[basis],values=[tenantId,settings.base_currency,false,null,null,chosen,...(sql.extra?[startMonth]:[])];
   const {rows:counted}=await session.query(sql.groups,values);
   const {rows}=await session.query(sql.lapsed,[...values,limit,offset]);
   const groups=emptyGroups();
   for(const row of counted)groups[row.category]={donors:safe(row.donors),priorCashCents:safe(row.prior_cash),priorNoncashCents:safe(row.prior_noncash),cashCents:safe(row.cash),noncashCents:safe(row.noncash)};
   const priorDonors=groups.retained.donors+groups.lapsed.donors;
   return {...out,currency:settings.base_currency,priorDonors,
    retentionRatePercent:priorDonors?Math.round(groups.retained.donors*1000/priorDonors)/10:null,
    groups,
    lapsed:{total:groups.lapsed.donors,limit,offset,rows:rows.map(row=>({partyId:row.person_id,displayName:row.display_name,lastGiftDate:row.last_gift_date,
     priorCashCents:safe(row.prior_cash),priorNoncashCents:safe(row.prior_noncash)}))},
    basisText:basisText(settings.base_currency)};
  },{readOnlySnapshot:true});
 }
 return Object.freeze({report});
}
