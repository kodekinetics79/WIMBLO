// Accounting export: posted gifts as balanced journal lines any accounting package can import. The rules are written
// down in docs/operations/accounting-export.md. Nothing that has been sent is ever edited: each export compares what
// the gifts say now with what earlier batches carried, and sends only the difference as new entries.
import {randomUUID} from 'node:crypto';
import {PERSISTENCE_CODES,persistenceFail,sha256} from '../persistence/contract.js';
import {refuse} from './fundraisingRules.js';
import {csvFromRows} from './crmReportingService.js';

const ROLES=new Set(['owner','admin']);
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_ENTRIES=5000; // Two lines each, which is the CSV writer's row limit. A gift is never split between batches.
const COLUMNS=['Batch','Journal no','Date','Account','Debit','Credit','Currency','Description','Reference','Entry type','Payment method','Gift date','Fund','Gift ID'];
const DESCRIPTIONS={gift:'Gift',reversal:'Reversal',adjustment:'Adjusted gift'};

const fail=message=>persistenceFail(PERSISTENCE_CODES.INVALID,message);
const safe=value=>{
 const number=Number(value);
 if(!Number.isSafeInteger(number))persistenceFail(PERSISTENCE_CODES.VERIFICATION,'An amount is not a safe integer.');
 return number;
};
const decimal=cents=>`${Math.floor(cents/100)}.${String(cents%100).padStart(2,'0')}`;
const filename=number=>`accounting-export-batch-${String(number).padStart(4,'0')}.csv`;
const isDate=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&!Number.isNaN(Date.parse(value))&&new Date(value).toISOString().startsWith(value);

// What earlier batches have sent for each gift, fund and gift date, against what the gift says today. Only posted money
// counts: voided, refunded and in-kind gifts want nothing. $2 keeps gifts from before the start date out, unless they
// were already sent, in which case their changes must still follow. home_realm is the QuickBooks company the gift's first
// entry went to, or null when it went into a file: every later change follows that original.
const PENDING_SQL=`/*accounting:pending*/ WITH sent AS (
  SELECT gift_id,designation_id,gift_date,SUM(amount_cents) AS cents FROM accounting_export_entries WHERE tenant_id=$1 GROUP BY 1,2,3
 ), exported AS (SELECT DISTINCT gift_id FROM sent
 ), wanted AS (
  SELECT g.gift_id,a.designation_id,g.gift_date,a.amount_cents AS cents
  FROM fundraising_gifts g JOIN fundraising_gift_allocations a ON a.tenant_id=g.tenant_id AND a.gift_id=g.gift_id
  WHERE g.tenant_id=$1 AND g.status='posted' AND g.gift_type<>'in_kind'
   AND ($2::date IS NULL OR g.gift_date>=$2::date OR g.gift_id IN (SELECT gift_id FROM exported))
 )
 SELECT gift_id,designation_id,coalesce(s.gift_date,w.gift_date)::text AS gift_date,coalesce(s.cents,0)::text AS sent,coalesce(w.cents,0)::text AS wanted,
   (x.gift_id IS NOT NULL) AS exported,g.currency,g.payment_method,g.external_ref,d.name AS fund,d.account_code,
   last.fund_account_code AS sent_fund_code,last.cash_account_code AS sent_cash_code,changed.on_date::text AS changed_on,home.realm_id AS home_realm
 FROM sent s FULL JOIN wanted w USING (gift_id,designation_id,gift_date)
 JOIN fundraising_gifts g USING (gift_id) JOIN fundraising_designations d USING (designation_id)
 LEFT JOIN exported x USING (gift_id)
 LEFT JOIN LATERAL (SELECT e.fund_account_code,e.cash_account_code FROM accounting_export_entries e
   JOIN accounting_export_batches b ON b.tenant_id=e.tenant_id AND b.batch_id=e.batch_id
   WHERE e.tenant_id=$1 AND e.gift_id=g.gift_id AND e.designation_id=d.designation_id AND e.amount_cents>0
   ORDER BY b.batch_number DESC,e.entry_number DESC LIMIT 1) last ON true
 LEFT JOIN LATERAL (SELECT q.realm_id FROM accounting_export_entries e
   JOIN accounting_export_batches b ON b.tenant_id=e.tenant_id AND b.batch_id=e.batch_id
   LEFT JOIN quickbooks_postings q ON q.tenant_id=e.tenant_id AND q.batch_id=e.batch_id AND q.entry_number=e.entry_number
   WHERE e.tenant_id=$1 AND e.gift_id=g.gift_id ORDER BY b.batch_number,e.entry_number LIMIT 1) home ON x.gift_id IS NOT NULL
 LEFT JOIN LATERAL (SELECT CASE WHEN j.kind='refund' THEN j.effective_date ELSE (j.created_at AT TIME ZONE $3)::date END AS on_date
   FROM fundraising_gift_adjustments j WHERE j.tenant_id=$1 AND j.gift_id=g.gift_id
    AND (j.kind<>'correction' OR (j.before_facts->'giftDate',j.before_facts->'allocations',j.before_facts->'giftType')
      IS DISTINCT FROM (j.after_facts->'giftDate',j.after_facts->'allocations',j.after_facts->'giftType'))
   ORDER BY j.created_at DESC,j.adjustment_id DESC LIMIT 1) changed ON x.gift_id IS NOT NULL
 WHERE g.tenant_id=$1 AND d.tenant_id=$1 AND coalesce(s.cents,0)<>coalesce(w.cents,0)`;

// Turns the differences into entries, grouped by gift: first take back what was sent, then post what is true now.
function plan(rows,{cashAccountCode,today}){
 const gifts=new Map(),unmapped=new Set();
 for(const row of rows){
  const sent=safe(row.sent),wanted=safe(row.wanted),date=row.exported?row.changed_on??today:row.gift_date;
  const base={giftId:row.gift_id,designationId:row.designation_id,giftDate:row.gift_date,date,currency:row.currency,paymentMethod:row.payment_method,
   reference:row.external_ref??row.gift_id,fund:row.fund,homeRealm:row.home_realm??null,fromQuickBooks:row.fromQuickBooks===true};
  const found=gifts.get(row.gift_id)??[];
  if(sent)found.push({...base,type:'reversal',cents:-sent,fundCode:row.sent_fund_code,cashCode:row.sent_cash_code});
  if(wanted){
   if(row.account_code===null)unmapped.add(row.fund);
   found.push({...base,type:row.exported?'adjustment':'gift',cents:wanted,fundCode:row.account_code,cashCode:cashAccountCode});
  }
  gifts.set(row.gift_id,found);
 }
 const order=list=>`${list[0].date} ${list[0].giftDate} ${list[0].giftId}`;
 const groups=[...gifts.values()].sort((a,b)=>order(a)<order(b)?-1:1);
 for(const group of groups)group.sort((a,b)=>(a.type==='reversal'?0:1)-(b.type==='reversal'?0:1)||(a.designationId<b.designationId?-1:1));
 return {groups,unmappedFunds:[...unmapped].sort()};
}
export const totals=entries=>({gifts:new Set(entries.map(entry=>entry.giftId)).size,entries:entries.length,totalCents:safe(entries.reduce((sum,entry)=>sum+Math.abs(entry.cents),0))});

// Each entry is two lines that balance: a gift debits the deposit account and credits the fund; a reversal swaps them.
function lines(batchNumber,entries){
 return entries.flatMap((entry,index)=>{
  const amount=decimal(Math.abs(entry.cents)),reversed=entry.cents<0;
  const line=(account,debit)=>({Batch:batchNumber,'Journal no':`${batchNumber}-${index+1}`,Date:entry.date,Account:account,Debit:debit?amount:'',Credit:debit?'':amount,
   Currency:entry.currency,Description:`${DESCRIPTIONS[entry.type]} - ${entry.fund}${entry.fromQuickBooks?' (changes a gift sent to QuickBooks)':''}`,Reference:entry.reference,'Entry type':entry.type,'Payment method':entry.paymentMethod,
   'Gift date':entry.giftDate,Fund:entry.fund,'Gift ID':entry.giftId});
  return [line(entry.cashCode,!reversed),line(entry.fundCode,reversed)];
 });
}

const BATCH_FIELDS=`batch_id,batch_number,created_at,created_by_name,from_date::text AS from_date,cash_account_code,currency,gift_count,entry_count,total_cents::text AS total_cents,csv_sha256`;
const batchOf=row=>({batchId:row.batch_id,batchNumber:Number(row.batch_number),createdAt:new Date(row.created_at).toISOString(),createdByName:row.created_by_name,
 fromDate:row.from_date,cashAccountCode:row.cash_account_code,currency:row.currency,giftCount:Number(row.gift_count),entryCount:Number(row.entry_count),
 totalCents:safe(row.total_cents),sha256:row.csv_sha256,...(row.quickbooks?{sentToQuickBooks:true}:{})});

// One export or sync at a time per organization. Read committed, so the next one sees this batch once it has the lock.
export const lockAccountingLedger=(session,tenantId)=>session.query(`SELECT pg_advisory_xact_lock(hashtextextended('accounting-export:'||$1::text,0))`,[tenantId]);

// What has not been sent yet. `adjust` may rewrite a row's fund code before it is planned: the QuickBooks sync uses it
// to treat a fund as mapped when it has a QuickBooks account. `keep` leaves rows to the other channel.
export async function pendingPlan(session,{tenantId,fromDate,cashAccountCode,clock,adjust=row=>row,keep=()=>true}){
 const {rows:[core]}=await session.query(`SELECT config->>'displayTimezone' AS zone FROM wimblo_platform.tenant_modules WHERE tenant_id=$1 AND module_key='core'`,[tenantId]);
 const zone=core?.zone||'UTC';
 const today=new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(clock()));
 const {rows}=await session.query(PENDING_SQL,[tenantId,fromDate,zone]);
 const held=new Set(rows.filter(row=>!keep(row)).map(row=>row.gift_id)).size;
 return {...plan(rows.filter(keep).map(adjust),{cashAccountCode,today}),held};
}

// Writes the next batch of the ledger, with its file, from planned groups. The caller holds the ledger lock.
export async function writeBatch(session,{tenantId,actor,name,cashAccountCode,fromDate,groups,clock}){
 const entries=[];
 for(const group of groups){
  if(entries.length&&entries.length+group.length>MAX_ENTRIES)break;
  entries.push(...group);
 }
 const {rows:[previous]}=await session.query('SELECT coalesce(max(batch_number),0)::int AS number FROM accounting_export_batches WHERE tenant_id=$1',[tenantId]);
 const summary=totals(entries),batchId=randomUUID(),batchNumber=previous.number+1,currency=entries[0].currency;
 const {csv}=csvFromRows(lines(batchNumber,entries),COLUMNS,{maxRows:MAX_ENTRIES*2});
 const {rows:[row]}=await session.query(
  `INSERT INTO accounting_export_batches(tenant_id,batch_id,batch_number,cash_account_code,from_date,currency,gift_count,entry_count,total_cents,csv,csv_sha256,created_by_identity_id,created_by_name,created_at)
   VALUES($1,$2,$3,$4,$5::date,$6,$7,$8,$9,$10,$11,$12,$13,$14::timestamptz) RETURNING ${BATCH_FIELDS}`,
  [tenantId,batchId,batchNumber,cashAccountCode,fromDate,currency,summary.gifts,summary.entries,summary.totalCents,csv,sha256(csv),actor,name,new Date(clock()).toISOString()]);
 await session.query(
  `INSERT INTO accounting_export_entries(tenant_id,batch_id,entry_number,entry_type,gift_id,designation_id,gift_date,entry_date,amount_cents,fund_account_code,cash_account_code)
   SELECT $1,$2,item.n,e.type,e."giftId",e."designationId",e."giftDate",e.date,e.cents,e."fundCode",e."cashCode"
   FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY AS item(value,n),
    LATERAL jsonb_to_record(item.value) AS e(type text,"giftId" uuid,"designationId" uuid,"giftDate" date,date date,cents bigint,"fundCode" text,"cashCode" text)`,
  [tenantId,batchId,JSON.stringify(entries)]);
 return {batch:batchOf(row),batchId,batchNumber,currency,summary,entries,csv,remaining:totals(groups.flat().slice(entries.length))};
}

export function createAccountingExport({tenantPool,moduleService,clock=()=>new Date()}={}){
 if(!tenantPool||typeof tenantPool.withTransaction!=='function'||!moduleService||typeof moduleService.authorize!=='function')fail('Accounting export dependencies are required.');

 // The export capability stays available on a suspended pack, so an organization can always take its books out.
 async function gate({tenantId,actorRole,actorIdentityId}){
  if(!ROLES.has(actorRole))persistenceFail(PERSISTENCE_CODES.ISOLATION,'Only an owner or admin can use the accounting export.');
  if(!UUID.test(actorIdentityId??''))fail('An actor identity is required.');
  for(const code of ['fundraising','core']){
   if(!(await moduleService.authorize({tenantId,code,action:'export'}))?.allowed)persistenceFail(PERSISTENCE_CODES.ISOLATION,'Fundraising capability is unavailable.');
  }
 }
 async function requireMember(session,tenantId,identity){
  const {rows:[row]}=await session.query('SELECT wimblo_platform.active_membership($1::uuid,$2::uuid) AS active',[tenantId,identity]);
  if(!row?.active)persistenceFail(PERSISTENCE_CODES.ISOLATION,'Active tenant membership is required.');
 }
 const record=(session,tenantId,actor,batchId,action,details)=>session.query(
  `INSERT INTO fundraising_events(tenant_id,event_id,target_type,target_id,action,actor_identity_id,details,at) VALUES($1,$2,'accounting_export',$3,$4,$5,$6::jsonb,$7::timestamptz)`,
  [tenantId,randomUUID(),batchId,action,actor,JSON.stringify(details),new Date(clock()).toISOString()]);
 const VIA_QUICKBOOKS=`EXISTS(SELECT 1 FROM quickbooks_postings q WHERE q.tenant_id=$1 AND q.batch_id=accounting_export_batches.batch_id)`;
 const lastBatch=async(session,tenantId)=>(await session.query(
  `SELECT ${BATCH_FIELDS} FROM accounting_export_batches WHERE tenant_id=$1 ORDER BY batch_number DESC LIMIT 1`,[tenantId])).rows[0]??null;
 // Undefined keeps the start date of the last export; null means every gift.
 const startDate=(value,last)=>{
  if(value===undefined)return last?.from_date??null;
  if(value!==null&&!isDate(value))fail('The start date must be a date.');
  return value;
 };
 // Changes to gifts sent to QuickBooks follow them there. While it is disconnected nothing can send them, so the file
 // takes them, with their lines marked.
 const pending=async(session,tenantId,fromDate,cashAccountCode)=>{
  const {rows:[link]}=await session.query('SELECT status FROM quickbooks_connections WHERE tenant_id=$1',[tenantId]);
  const gone=!link||link.status==='disconnected';
  return pendingPlan(session,{tenantId,fromDate,cashAccountCode,clock,keep:row=>gone||!row.home_realm,
   adjust:row=>row.home_realm?{...row,fromQuickBooks:true}:row});
 };

 async function status(input){
  await gate(input);
  const {tenantId}=input;
  return tenantPool.withTransaction(tenantId,async session=>{
   const last=await lastBatch(session,tenantId),fromDate=startDate(input.fromDate,last);
   const {groups,unmappedFunds,held}=await pending(session,tenantId,fromDate,last?.cash_account_code??null);
   const {rows}=await session.query(`SELECT ${BATCH_FIELDS},${VIA_QUICKBOOKS} AS quickbooks FROM accounting_export_batches WHERE tenant_id=$1 ORDER BY batch_number DESC LIMIT 100`,[tenantId]);
   // The account offered next is the one last used for a file, not the name of a QuickBooks account.
   const {rows:[file]}=await session.query(`SELECT cash_account_code FROM accounting_export_batches WHERE tenant_id=$1 AND NOT ${VIA_QUICKBOOKS} ORDER BY batch_number DESC LIMIT 1`,[tenantId]);
   const {rows:[settings]}=await session.query('SELECT base_currency FROM fundraising_settings WHERE tenant_id=$1',[tenantId]);
   return {currency:settings?.base_currency??null,fromDate,cashAccountCode:file?.cash_account_code??'',pending:totals(groups.flat()),heldForQuickBooks:held,
    fromQuickBooks:new Set(groups.flat().filter(entry=>entry.fromQuickBooks).map(entry=>entry.giftId)).size,unmappedFunds,batches:rows.map(batchOf)};
  },{readOnlySnapshot:true});
 }

 async function createBatch(input){
  await gate(input);
  const {tenantId,actorIdentityId:actor}=input,cashAccountCode=typeof input.cashAccountCode==='string'?input.cashAccountCode.trim():'';
  if(!cashAccountCode||cashAccountCode.length>100||/\p{Cc}/u.test(cashAccountCode))fail('Enter the account code the gifts are deposited to (1 to 100 characters).');
  const name=String(input.actorName??'').trim().slice(0,200)||'Unnamed user';
  return tenantPool.withTransaction(tenantId,async session=>{
   await lockAccountingLedger(session,tenantId);
   await requireMember(session,tenantId,actor);
   const last=await lastBatch(session,tenantId),fromDate=startDate(input.fromDate,last);
   const {groups,unmappedFunds,held}=await pending(session,tenantId,fromDate,cashAccountCode);
   if(unmappedFunds.length)refuse(`Give these funds an account code before exporting: ${unmappedFunds.join(', ')}.`);
   if(!groups.length)refuse(`There is nothing new to export.${held?' Changes to gifts sent to QuickBooks are sent from the QuickBooks section.':''}`);
   const {batch,batchId,batchNumber,currency,summary,csv,remaining}=await writeBatch(session,{tenantId,actor,name,cashAccountCode,fromDate,groups,clock});
   await record(session,tenantId,actor,batchId,'accounting_export.created',
    {batchNumber,giftCount:summary.gifts,entryCount:summary.entries,totalCents:summary.totalCents,currency,fromDate,csvSha256:batch.sha256});
   return {batch,csv,filename:filename(batchNumber),remaining};
  });
 }

 async function download(input){
  await gate(input);
  const {tenantId,actorIdentityId:actor,batchId}=input;
  if(!UUID.test(batchId??''))fail('Batch ID must be a UUID.');
  return tenantPool.withTransaction(tenantId,async session=>{
   await requireMember(session,tenantId,actor);
   const {rows:[row]}=await session.query(`SELECT ${BATCH_FIELDS},csv FROM accounting_export_batches WHERE tenant_id=$1 AND batch_id=$2`,[tenantId,batchId]);
   if(!row)persistenceFail(PERSISTENCE_CODES.NOT_FOUND,'Export batch not found.');
   const batch=batchOf(row);
   await record(session,tenantId,actor,batchId,'accounting_export.downloaded',{batchNumber:batch.batchNumber,csvSha256:batch.sha256});
   return {batch,csv:row.csv,filename:filename(batch.batchNumber)};
  });
 }
 return Object.freeze({status,createBatch,download});
}
