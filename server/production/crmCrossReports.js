import {z} from 'zod';
import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';
import {REPORT_DATASETS,REPORT_RANGE_MESSAGE,csvFromRows,reportRangeTooLong,requireDataset} from './crmReportingService.js';

// Five fixed reports across two modules (design sections 1.4 to 1.7). Each names its sources as dataset keys, so the
// roles, module gates and recent sign-in are the dataset registry's and are written nowhere else. If any source is
// closed to the reader the whole report is refused: a partial report looks complete.
// Each side is added up per person before the two are joined, so two visits and three gifts are never six gifts.
// Days are UTC. A merged person is counted under the record they were merged into.

const REFUSAL="You can't open one of the records this report uses.";
const SCREEN_CAP={export:1000,view:100},FILE_CAP=10000,EVENT_CHOICES=500;

const day=z.iso.date().refine(value=>!value.startsWith('0000'));
const dates={from:day,to:day};
const ordered=schema=>schema.refine(value=>value.from<=value.to);

// The survivor of each merged record, following a chain to its end.
const MERGED=`WITH RECURSIVE chain(source_id,person_id,path) AS (
  SELECT source_party_id,target_party_id,ARRAY[source_party_id,target_party_id] FROM crm_party_merges WHERE tenant_id=$1
  UNION ALL SELECT c.source_id,m.target_party_id,c.path||m.target_party_id FROM chain c
   JOIN crm_party_merges m ON m.tenant_id=$1 AND m.source_party_id=c.person_id WHERE NOT m.target_party_id=ANY(c.path)
 ), merged AS (SELECT DISTINCT ON (source_id) source_id,person_id FROM chain ORDER BY source_id,cardinality(path) DESC)`;
const SURVIVOR=table=>`LEFT JOIN merged m ON m.source_id=${table}.party_id`;
const PERSON=table=>`COALESCE(m.person_id,${table}.party_id) AS person_id`;
const utcDay=column=>`(${column} AT TIME ZONE 'UTC')::date`;

// Gifts that count, by the rule of fundraisingSummary.js: posted only and never a fee payment, so a void or a refund
// removes the gift on the next run. Amounts are stored as hundredths.
// Gifts in kind are a value and not cash, so they are added up apart, as that summary does.
const giftSide=window=>`SELECT ${PERSON('g')},g.currency,count(*) AS gift_count,
   COALESCE(sum(g.amount_cents) FILTER (WHERE g.gift_type<>'in_kind'),0) AS cash,
   COALESCE(sum(g.amount_cents) FILTER (WHERE g.gift_type='in_kind'),0) AS in_kind
  FROM fundraising_gifts g ${SURVIVOR('g')}
  WHERE g.tenant_id=$1 AND g.status='posted' AND g.gift_type<>'fee_payment' AND ${window}
  GROUP BY 1,2`;
const GIFTS_IN_PERIOD='g.gift_date BETWEEN $2::date AND $3::date';
const withGifts=(facts,columns,window)=>`${MERGED}, facts AS (${facts}), given AS (${giftSide(window)})
 SELECT p.display_name AS person_name,facts.person_id,${columns},given.gift_count,
   given.currency||' '||(given.cash*0.01)::text AS cash_total_text,given.cash AS cash_total_minor,
   given.currency||' '||(given.in_kind*0.01)::text AS in_kind_text,given.in_kind AS in_kind_minor,given.currency,2 AS currency_scale
 FROM facts JOIN given ON given.person_id=facts.person_id
 JOIN parties p ON p.tenant_id=$1 AND p.party_id=facts.person_id
 ORDER BY p.display_name,facts.person_id,given.currency`;

const GIFT_COLUMNS=['giftCount','cashTotalText','cashTotalMinor','inKindText','inKindMinor','currency','currencyScale'];
const exactText=(currency,minor,scale)=>`${currency}||' '||(CASE ${scale} WHEN 0 THEN ${minor}::numeric WHEN 2 THEN ${minor}*0.01 WHEN 3 THEN ${minor}*0.001 END)::text`;
const report=(sources,columns,sql,extra={})=>Object.freeze({sources:Object.freeze(sources),columns:Object.freeze(['personName','personId',...columns]),sql,
 schema:ordered(z.object({...dates,...extra}).strict()),params:Object.keys(extra)});

export const CROSS_REPORTS=Object.freeze({
 // A member in the period is someone whose membership covers a day of it. As checkMembershipOverlap has it, the day of
 // cancellation is not covered and a membership cancelled before it begins never covered anyone.
 members_giving:report(['memberships','gifts'],['plans','memberSince','membershipEnds',...GIFT_COLUMNS],
  datasets=>{
   const lastDay='LEAST(memberships.ends_on,memberships.cancelled_on-1)';
   return withGifts(`SELECT ${PERSON('memberships')},string_agg(DISTINCT memberships.plan_name,'; ' ORDER BY memberships.plan_name) AS plans,
     to_char(min(memberships.starts_on),'YYYY-MM-DD') AS member_since,to_char(max(${lastDay}),'YYYY-MM-DD') AS membership_ends
    FROM ${datasets.memberships.source} ${SURVIVOR('memberships')}
    WHERE memberships.starts_on<=$3::date AND ${lastDay}>=memberships.starts_on AND ${lastDay}>=$2::date GROUP BY 1`,
    'facts.plans,facts.member_since,facts.membership_ends',GIFTS_IN_PERIOD);
  }),
 // Gifts from the day of the event to N days after it, and inside the chosen dates.
 event_then_giving:report(['event_registrations','gifts'],['eventName','eventStartsAt','checkedInAt',...GIFT_COLUMNS],
  datasets=>{
   const eventDay=`(SELECT ${utcDay('starts_at')} FROM event_sessions WHERE tenant_id=$1 AND event_id=$4::uuid)`;
   return withGifts(`SELECT ${PERSON('event_registrations')},min(event_registrations.event_name) AS event_name,
      min(event_registrations.event_starts_at) AS event_starts_at,min(event_registrations.checked_in_at) AS checked_in_at
     FROM ${datasets.event_registrations.source} ${SURVIVOR('event_registrations')}
     WHERE event_registrations.event_id=$4::uuid AND event_registrations.status='checked_in' GROUP BY 1`,
    'facts.event_name,facts.event_starts_at,facts.checked_in_at',`${GIFTS_IN_PERIOD} AND g.gift_date BETWEEN ${eventDay} AND ${eventDay}+$5::int`);
  },{eventId:z.uuid(),withinDays:z.number().int().min(1).max(366)}),
 volunteers_giving:report(['volunteer_hours','gifts'],['approvedMinutes','approvedShifts',...GIFT_COLUMNS],
  datasets=>withGifts(`SELECT ${PERSON('volunteer_hours')},sum(volunteer_hours.minutes) AS approved_minutes,count(*) AS approved_shifts
    FROM ${datasets.volunteer_hours.source} ${SURVIVOR('volunteer_hours')}
    WHERE volunteer_hours.status='approved' AND ${utcDay('volunteer_hours.starts_at')} BETWEEN $2::date AND $3::date GROUP BY 1`,
   'facts.approved_minutes,facts.approved_shifts',GIFTS_IN_PERIOD)),
 // One row per dues record. Settled: a settlement whose latest source event links it to this term and which is posted.
 // A link counts only while it is current, as paymentSources.js decides: it names the latest version of the dues and the
 // membership has not been cancelled. Assessed and net settled stand side by side; no balance is worked out, because no
 // rule for fees exists. A posted settlement never changes, so refunds and losses made after posting come off its net
 // here; its net already leaves out earlier ones. A settlement with an open dispute is not settled and is left out.
 // Money recorded by hand stands in its own rows: it belongs to the term, so it shows against whichever version of the
 // dues is current, and stays listed after a cancellation for as long as some of it is held.
 dues_settled:report(['membership_dues','settlements','offline_payments'],['enrollmentId','termVersion','assessedAt','assessedText','assessedMinor','netSettledText','netSettledMinor',
   'currency','currencyScale','settlementSource','recordType','settlementStatus'],
  datasets=>`${MERGED}, settled AS (
    SELECT e.enrollment_id,e.term_version,e.source_version,s.currency,s.currency_scale,sum(s.net_minor-later.returned) AS net
    FROM (SELECT DISTINCT ON (settlement_id) settlement_id,kind,linked,enrollment_id,term_version,source_version
      FROM payment_source_events WHERE tenant_id=$1 ORDER BY settlement_id,version DESC) e
    JOIN (SELECT DISTINCT ON (settlement_id) settlement_id,status,currency,currency_scale,net_minor
      FROM payment_settlements WHERE tenant_id=$1 ORDER BY settlement_id,version DESC) s USING (settlement_id)
    CROSS JOIN LATERAL (SELECT
       COALESCE(sum(v.amount_minor) FILTER (WHERE v.type IN ('refund','loss') AND v.intent_version>p.intent_version),0) AS returned,
       COALESCE(sum(CASE WHEN v.type='dispute' THEN v.amount_minor WHEN v.type IN ('release','loss') THEN -v.amount_minor ELSE 0 END),0) AS disputed
      FROM payment_postings p JOIN payment_events v ON v.tenant_id=$1 AND v.intent_id=p.intent_id
      WHERE p.tenant_id=$1 AND p.settlement_id=s.settlement_id) later
    WHERE e.kind='dues' AND e.linked AND s.status='posted' AND later.disputed=0
     AND NOT EXISTS(SELECT 1 FROM membership_terms c WHERE c.tenant_id=$1 AND c.enrollment_id=e.enrollment_id AND c.action='cancel')
    GROUP BY 1,2,3,4,5
   ), by_hand AS (
    SELECT offline_payments.enrollment_id,offline_payments.term_version,offline_payments.currency,offline_payments.currency_scale,
      sum(offline_payments.net_minor) AS net
    FROM ${datasets.offline_payments.source}
    WHERE offline_payments.status='Received' GROUP BY 1,2,3,4 HAVING sum(offline_payments.net_minor)>0
   ), found AS (
    SELECT enrollment_id,term_version,source_version AS dues_version,currency,currency_scale,net,
      'Settlements entered by staff' AS settlement_source,'Test only' AS record_type,'Posted, test only, no money moved' AS settlement_status FROM settled
    UNION ALL SELECT enrollment_id,term_version,NULL,currency,currency_scale,net,
      'Payments recorded by hand','Recorded by hand','Received, entered by staff' FROM by_hand
   )
   SELECT p.display_name AS person_name,p.party_id AS person_id,a.enrollment_id,r.term_version,membership_dues.assessed_at,
     membership_dues.amount_text AS assessed_text,membership_dues.amount_minor AS assessed_minor,
     ${exactText('a.currency','a.net','a.currency_scale')} AS net_settled_text,a.net AS net_settled_minor,
     a.currency,a.currency_scale,a.settlement_source,a.record_type,a.settlement_status
   FROM ${datasets.membership_dues.source}
   JOIN membership_dues r ON r.tenant_id=$1 AND r.request_id=membership_dues.request_id
   JOIN found a ON a.enrollment_id=r.enrollment_id AND a.term_version=r.term_version AND (a.dues_version IS NULL OR a.dues_version=r.version)
     AND a.currency=r.currency AND a.currency_scale=r.currency_scale
   JOIN membership_terms t ON t.tenant_id=$1 AND t.enrollment_id=r.enrollment_id AND t.version=r.term_version
   ${SURVIVOR('t')}
   JOIN parties p ON p.tenant_id=$1 AND p.party_id=COALESCE(m.person_id,t.party_id)
   WHERE membership_dues.status='assessed' AND ${utcDay('membership_dues.assessed_at')} BETWEEN $2::date AND $3::date
   ORDER BY p.display_name,p.party_id,a.enrollment_id,r.term_version,a.currency,a.settlement_source`),
 // One row per priced registration that owes something or holds money, by registration date. Payments are added up per
 // registration and currency before the join, so two payments are one row and currencies never meet. A void payment
 // holds nothing. Owed and held stand side by side; no total or balance is worked out.
 tickets_paid:report(['event_registrations','offline_payments'],['eventName','ticketName','registrationStatus','priceText','priceMinor',
   'creditText','creditMinor','dueText','dueMinor','heldText','heldMinor','currency','currencyScale','recordType'],
  datasets=>`${MERGED}, held AS (
    SELECT offline_payments.event_id,offline_payments.registration_id,offline_payments.currency,offline_payments.currency_scale,
      sum(offline_payments.net_minor) AS net
    FROM ${datasets.offline_payments.source}
    WHERE offline_payments.status='Received' AND offline_payments.registration_id IS NOT NULL GROUP BY 1,2,3,4
   )
   SELECT p.display_name AS person_name,p.party_id AS person_id,event_registrations.event_name,event_registrations.ticket_name,
     event_registrations.status AS registration_status,event_registrations.price_text,event_registrations.price_minor,
     event_registrations.credit_text,event_registrations.credit_minor,event_registrations.due_text,event_registrations.due_minor,
     ${exactText('event_registrations.currency','COALESCE(held.net,0)','event_registrations.currency_scale')} AS held_text,
     COALESCE(held.net,0) AS held_minor,event_registrations.currency,event_registrations.currency_scale,'Recorded by hand' AS record_type
   FROM ${datasets.event_registrations.source}
   LEFT JOIN held ON held.event_id=event_registrations.event_id AND held.registration_id=event_registrations.registration_id
     AND held.currency=event_registrations.currency AND held.currency_scale=event_registrations.currency_scale
   ${SURVIVOR('event_registrations')}
   JOIN parties p ON p.tenant_id=$1 AND p.party_id=COALESCE(m.person_id,event_registrations.party_id)
   WHERE event_registrations.price_minor>0 AND (event_registrations.due_minor>0 OR held.net>0)
     AND ${utcDay('event_registrations.created_at')} BETWEEN $2::date AND $3::date
   ORDER BY event_registrations.created_at,p.display_name,event_registrations.registration_id`)
});

const reportFor=key=>Object.hasOwn(CROSS_REPORTS,key)?CROSS_REPORTS[key]:persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Report was not found.');
export function parseCrossReport(key,body){
 const parsed=reportFor(key).schema.safeParse(body);
 if(!parsed.success)persistenceFail(PERSISTENCE_CODES.INVALID,'Request body is invalid.');
 if(reportRangeTooLong(parsed.data.from,parsed.data.to))persistenceFail(PERSISTENCE_CODES.INVALID,REPORT_RANGE_MESSAGE);
 return parsed.data;
}
export const crossReportNeedsRecentSignIn=key=>reportFor(key).sources.some(source=>REPORT_DATASETS[source].recentAuth);

const INTEGERS=new Set(['giftCount','cashTotalMinor','inKindMinor','currencyScale','approvedMinutes','approvedShifts','termVersion','assessedMinor','netSettledMinor','priceMinor','creditMinor','dueMinor','heldMinor']);
const snake=name=>name.replace(/[A-Z]/g,letter=>'_'+letter.toLowerCase());
const integer=value=>{
 const number=Number(value);
 if(!Number.isSafeInteger(number))persistenceFail(PERSISTENCE_CODES.VERIFICATION,'A report amount is too large to show exactly.');
 return number;
};
const mapRow=columns=>row=>Object.fromEntries(columns.map(name=>{const value=row[snake(name)]??null;return [name,INTEGERS.has(name)&&value!==null?integer(value):value];}));
const tooLarge=()=>persistenceFail(PERSISTENCE_CODES.INVALID,'The report is too large to export.',{tooLarge:true});

export function createCrmCrossReports({tenantPool,moduleService,auditService,clock=()=>new Date(),datasets=REPORT_DATASETS}={}){
 if(typeof tenantPool?.withTransaction!=='function'||typeof moduleService?.authorize!=='function'||typeof auditService?.run!=='function')
  persistenceFail(PERSISTENCE_CODES.INVALID,'Cross-module report dependencies are required.');
 // The same datasets without the sign-in rule, so that "closed to you" and "sign in again" get different answers.
 const open=Object.fromEntries(Object.entries(datasets).map(([key,spec])=>[key,{...spec,recentAuth:false}]));
 const asker=(tenantId,session,states={})=>{
  const answers=new Map();
  return async(code,action)=>{
   const key=`${code}:${action}`;
   if(!answers.has(key)){const answer=await moduleService.authorize({tenantId,code,action},session);answers.set(key,answer?.allowed===true);states[code]=answer?.state;}
   return answers.get(key);
  };
 };
 const passes=async(input,sources,action,rules,allows)=>{
  try{for(const source of sources)await requireDataset(input,source,action,{datasets:rules,clock,allows});return true;}
  catch(error){if(error.code!==PERSISTENCE_CODES.ISOLATION)throw error;return false;}
 };
 const moduleCodes=sources=>[...new Set(['core',...sources.map(source=>datasets[source].module).filter(Boolean)])].sort();

 // Inside one transaction: check every source and read. An export also holds the module rows, in module-key order, while
 // it writes its audit row. A run reads one snapshot and holds nothing, so saving goes on while it runs.
 async function read(session,input,key,values,action,limit){
  const definition=reportFor(key),codes=moduleCodes(definition.sources),states={};
  if(action==='export')await session.query('/*cross:modules*/ SELECT module_key FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key=ANY($2::text[]) ORDER BY module_key FOR SHARE',[input.tenantId,codes]);
  const allows=asker(input.tenantId,session,states);
  if(!await passes(input,definition.sources,action,open,allows))persistenceFail(PERSISTENCE_CODES.ISOLATION,REFUSAL);
  for(const source of definition.sources)await requireDataset(input,source,action,{datasets,clock,allows});
  // The planner cannot estimate how many people a dataset source yields. Expecting one, it loops and adds up every gift
  // again for each person, which outlasts the statement timeout. This lasts to the end of this transaction only.
  await session.query('/*cross:plan*/ SET LOCAL enable_nestloop=off');
  // Both: without nested loops the planner's cost rises far enough to start JIT, which adds far more time than it saves.
  await session.query('/*cross:plan*/ SET LOCAL jit=off');
  const args=[input.tenantId,values.from,values.to,...definition.params.map(name=>values[name])];
  const {rows}=await session.query(`/*cross:report*/ ${definition.sql(datasets)} LIMIT $${args.length+1}`,[...args,limit]);
  return {rows:rows.map(mapRow(definition.columns)),sourceStates:Object.fromEntries(codes.map(code=>[code,states[code]])),columns:definition.columns};
 }

 async function list(input){
  const states={},allows=asker(input.tenantId,null,states),reports=[];
  for(const [key,{sources}] of Object.entries(CROSS_REPORTS)){
   if(!await passes(input,sources,'read',open,allows))continue;
   reports.push({key,sourceStates:Object.fromEntries(moduleCodes(sources).map(code=>[code,states[code]])),
    signInNeeded:!await passes(input,sources,'read',datasets,allows),canExport:await passes(input,sources,'export',open,allows)});
  }
  let events=[],eventsTruncated=false;
  if(reports.some(item=>item.key==='event_then_giving')){
   const {rows}=await tenantPool.withTenantSession(input.tenantId,session=>session.query(
    `/*cross:events*/ SELECT event_id,name,starts_at FROM event_sessions WHERE tenant_id=$1 ORDER BY starts_at DESC,event_id LIMIT ${EVENT_CHOICES+1}`,[input.tenantId]));
   eventsTruncated=rows.length>EVENT_CHOICES;
   events=rows.slice(0,EVENT_CHOICES).map(row=>({eventId:row.event_id,name:row.name,startsAt:row.starts_at}));
  }
  return {reports,events,eventsTruncated};
 }

 async function run(input){
  const values=parseCrossReport(input.key,input.body);
  const cap=reportFor(input.key).sources.every(source=>datasets[source].exportRoles.includes(input.actorRole))?SCREEN_CAP.export:SCREEN_CAP.view;
  const {rows,sourceStates}=await tenantPool.withTransaction(input.tenantId,session=>read(session,input,input.key,values,'read',cap+1),{readOnlySnapshot:true});
  return {report:input.key,rows:rows.slice(0,cap),truncated:rows.length>cap,sourceStates};
 }

 async function exportCsv(input){
  const {key,tenantId,actorIdentityId,auditSession}=input,values=parseCrossReport(key,input.body);
  const {result}=await auditService.run({tenantId,actorIdentityId,auditSession,action:'export.report.generated',targetType:'cross_report',targetId:key,
   details:file=>({report:key,...values,rowCount:file.rowCount}),
   write:async session=>{
    const {rows,columns}=await read(session,input,key,values,'export',FILE_CAP+1);
    if(rows.length>FILE_CAP)tooLarge();
    let file;
    // The row count is checked above, so what is left for the helper to refuse is the size in bytes.
    try{file=csvFromRows(rows,columns,{maxRows:FILE_CAP});}catch(error){if(error.code!==PERSISTENCE_CODES.INVALID)throw error;tooLarge();}
    return {...file,filename:`wimblo-${key}.csv`};
   }});
  return result;
 }
 return Object.freeze({list,run,exportCsv});
}
