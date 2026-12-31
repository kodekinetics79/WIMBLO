// One-way sync from Wimblo to QuickBooks Online (sandbox). What is sent is the accounting export's ledger: a sync writes
// the next export batch and then delivers each of its entries as a balanced journal entry, so a gift is never booked
// both through a file and through QuickBooks. The rules are in docs/operations/quickbooks.md.
import {createCipheriv,createDecipheriv,randomBytes,randomUUID} from 'node:crypto';
import {PERSISTENCE_CODES,persistenceFail,sha256} from '../../persistence/contract.js';
import {refuse} from '../fundraisingRules.js';
import {lockAccountingLedger,pendingPlan,totals,writeBatch} from '../accountingExport.js';
import {QuickBooksError,RECONNECT_MESSAGE} from './quickbooksClient.js';

const ROLES=new Set(['owner','admin']);
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEPOSIT_TYPES=new Set(['Bank','Other Current Asset']);
const FUND_TYPES=new Set(['Income','Other Income','Other Current Liability','Long Term Liability','Equity']);
const LEASE_MS=90_000,SEND_LIMIT=10,SEND_BUDGET_MS=15_000,STATE_MS=600_000,PREVIEW_ROWS=100;
const LABELS={gift:'Gift',reversal:'Reversal',adjustment:'Adjusted gift'};
const OPEN=['queued','sending','failed'];
const BY_FILE='The original gift was exported as a file, so this change was not sent to QuickBooks. Enter it by hand where that file was imported.';
const OTHER_COMPANY='The original was sent to another QuickBooks company. Enter this change there by hand.';
const fail=message=>persistenceFail(PERSISTENCE_CODES.INVALID,message);
const short=(value,max)=>String(value??'').replace(/[\p{Cc}]+/gu,' ').trim().slice(0,max);

// Tokens are bound to the organization and the company they were issued for.
export function createTokenProtector(key){
 const aad=(tenantId,realmId)=>Buffer.from(`wimblo/quickbooks/v1:${tenantId}:${realmId}`);
 return Object.freeze({
  seal(tokens,tenantId,realmId){
   const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);cipher.setAAD(aad(tenantId,realmId));
   const data=Buffer.concat([cipher.update(JSON.stringify(tokens),'utf8'),cipher.final()]);
   return ['v1',...[iv,cipher.getAuthTag(),data].map(part=>part.toString('base64'))].join('.');
  },
  open(value,tenantId,realmId){
   const [version,iv,tag,data]=String(value).split('.');
   if(version!=='v1')throw new Error('Unknown token format.');
   const decipher=createDecipheriv('aes-256-gcm',key,Buffer.from(iv,'base64'),{authTagLength:16});decipher.setAAD(aad(tenantId,realmId));decipher.setAuthTag(Buffer.from(tag,'base64'));
   return JSON.parse(Buffer.concat([decipher.update(Buffer.from(data,'base64')),decipher.final()]).toString('utf8'));
  }
 });
}

// A customer name QuickBooks accepts: no colon, tab or line break, at most 100 characters.
export const customerName=value=>short(String(value??'').replaceAll(':','-').replace(/\s+/g,' '),100).trim()||'Donor';

export function journalEntry(job,customerId){
 const cents=Number(job.amount_cents),amount=Math.abs(cents)/100,reversed=cents<0;
 const description=short(`${LABELS[job.entry_type]} - ${job.fund}`,4000);
 const line=(account,debit)=>({DetailType:'JournalEntryLineDetail',Amount:amount,Description:description,JournalEntryLineDetail:{PostingType:debit?'Debit':'Credit',
  AccountRef:{value:account},Entity:{Type:'Customer',EntityRef:{value:customerId}}}});
 return {DocNumber:journalNumber(job),TxnDate:job.entry_date,
  PrivateNote:short(`${marker(job)} ${description} - ${job.external_ref??job.gift_id}`,4000),
  Line:[line(job.deposit_account_id,!reversed),line(job.fund_account_id,reversed)]};
}

const journalNumber=job=>`W${job.batch_number}-${job.entry_number}`;
const marker=job=>`Wimblo ${job.batch_id}#${job.entry_number}:`;
const ourJournal=(found,job)=>found.find(entry=>String(entry.PrivateNote??'').startsWith(marker(job)));

// Tried, and never refused or answered: QuickBooks may have it.
const unconfirmed=item=>OPEN.includes(item.status)&&item.attempts>0&&!item.rejected;
const SENT_AFTER_MARKED='QuickBooks has this entry. It was also marked as entered by hand while it was being sent: check QuickBooks and remove your own entry if it is there twice.';
const UNCHECKED='Marked as entered by hand. Wimblo did not check QuickBooks.';

export function createQuickBooksSync({tenantPool,moduleService,client=null,tokenKey=null,appOrigin,clock=()=>new Date()}={}){
 if(!tenantPool||typeof tenantPool.withTransaction!=='function'||!moduleService||typeof moduleService.authorize!=='function')fail('QuickBooks dependencies are required.');
 const configured=Boolean(client&&tokenKey),protector=tokenKey?createTokenProtector(tokenKey):null,redirectUri=`${appOrigin}/quickbooks/callback`;
 const now=()=>new Date(clock()),iso=(offset=0)=>new Date(now().getTime()+offset).toISOString();
 const transaction=(tenantId,fn,options)=>tenantPool.withTransaction(tenantId,fn,options);

 async function gate({tenantId,actorRole,actorIdentityId},{needsClient=false}={}){
  if(!ROLES.has(actorRole))persistenceFail(PERSISTENCE_CODES.ISOLATION,'Only an owner or admin can use QuickBooks.');
  if(!UUID.test(actorIdentityId??''))fail('An actor identity is required.');
  for(const code of ['fundraising','core']){
   if(!(await moduleService.authorize({tenantId,code,action:'export'}))?.allowed)persistenceFail(PERSISTENCE_CODES.ISOLATION,'Fundraising capability is unavailable.');
  }
  if(needsClient&&!configured)refuse('QuickBooks is not set up on this server.');
 }
 async function requireMember(session,tenantId,identity){
  const {rows:[row]}=await session.query('SELECT wimblo_platform.active_membership($1::uuid,$2::uuid) AS active',[tenantId,identity]);
  if(!row?.active)persistenceFail(PERSISTENCE_CODES.ISOLATION,'Active tenant membership is required.');
 }
 const record=(session,tenantId,actor,targetId,action,details={})=>session.query(
  `INSERT INTO fundraising_events(tenant_id,event_id,target_type,target_id,action,actor_identity_id,details,at) VALUES($1,$2,'quickbooks',$3,$4,$5,$6::jsonb,$7::timestamptz)`,
  [tenantId,randomUUID(),targetId,`quickbooks.${action}`,actor,JSON.stringify(details),iso()]);
 const connectionOf=async(session,tenantId,lock=false)=>(await session.query(
  `SELECT *,from_date::text AS from_day FROM quickbooks_connections WHERE tenant_id=$1${lock?' FOR UPDATE':''}`,[tenantId])).rows[0]??null;
 const connected=row=>{if(row?.status!=='connected')refuse(row?.status==='reauthorize'?RECONNECT_MESSAGE:'QuickBooks is not connected.');return row;};
 const forget=(session,tenantId,status)=>session.query(
  `UPDATE quickbooks_connections SET status=$2,token_cipher=NULL,access_expires_at=NULL,refresh_expires_at=NULL,state_hash=NULL,state_identity_id=NULL,state_expires_at=NULL,updated_at=$3 WHERE tenant_id=$1`,
  [tenantId,status,iso()]);

 // Holds the row lock while refreshing: Intuit rotates the refresh token, so two refreshes at once would lose it.
 async function company(tenantId,{force=false}={}){
  const found=await transaction(tenantId,async session=>{
   const row=connected(await connectionOf(session,tenantId,true));
   let tokens;
   try{tokens=protector.open(row.token_cipher,tenantId,row.realm_id);}
   catch{await forget(session,tenantId,'reauthorize');return null;}
   if(!force&&new Date(row.access_expires_at).getTime()-now().getTime()>300_000)return {realmId:row.realm_id,accessToken:tokens.access};
   let fresh;
   try{fresh=await client.refresh(tokens.refresh);}
   catch(error){if(error.kind!=='grant')throw error;await forget(session,tenantId,'reauthorize');return null;}
   await session.query('UPDATE quickbooks_connections SET token_cipher=$2,access_expires_at=$3,refresh_expires_at=$4,updated_at=$5 WHERE tenant_id=$1',
    [tenantId,protector.seal({access:fresh.accessToken,refresh:fresh.refreshToken},tenantId,row.realm_id),iso(fresh.expiresIn*1000),iso(fresh.refreshExpiresIn*1000),iso()]);
   return {realmId:row.realm_id,accessToken:fresh.accessToken};
  });
  if(!found)throw new QuickBooksError('grant',RECONNECT_MESSAGE,{definitive:true});
  return {realmId:found.realmId,api:client.company(found)};
 }
 // One retry with a new access token when QuickBooks says the old one is no good.
 async function withCompany(tenantId,use){
  const first=await company(tenantId);
  try{return await use(first.api,first.realmId);}
  catch(error){if(error.kind!=='auth')throw error;const again=await company(tenantId,{force:true});return use(again.api,again.realmId);}
 }
 // For the screens: what QuickBooks said, as a refusal the person can read.
 const spoken=async work=>{try{return await work();}catch(error){if(error instanceof QuickBooksError)refuse(error.message);throw error;}};

 async function connect(input){
  await gate(input,{needsClient:true});
  const {tenantId,actorIdentityId:actor}=input,state=randomBytes(32).toString('base64url');
  await transaction(tenantId,async session=>{
   await requireMember(session,tenantId,actor);
   await session.query(
    `INSERT INTO quickbooks_connections(tenant_id,state_hash,state_identity_id,state_expires_at,updated_at) VALUES($1,$2,$3,$4,$5)
     ON CONFLICT (tenant_id) DO UPDATE SET state_hash=EXCLUDED.state_hash,state_identity_id=EXCLUDED.state_identity_id,state_expires_at=EXCLUDED.state_expires_at,updated_at=EXCLUDED.updated_at`,
    [tenantId,sha256(state),actor,iso(STATE_MS),iso()]);
  });
  return {url:client.authorizeUrl({redirectUri,state})};
 }

 async function complete(input){
  await gate(input,{needsClient:true});
  const {tenantId,actorIdentityId:actor,code,state,realmId}=input;
  if(!/^[0-9]{1,30}$/.test(realmId??'')||!code||!state)fail('The answer from QuickBooks is incomplete.');
  // The state is used up before anything else happens, so an answer works once.
  const accepted=await transaction(tenantId,async session=>{
   await requireMember(session,tenantId,actor);
   const {rowCount}=await session.query(
    `UPDATE quickbooks_connections SET state_hash=NULL,state_identity_id=NULL,state_expires_at=NULL WHERE tenant_id=$1 AND state_hash=$2 AND state_identity_id=$3 AND state_expires_at>$4`,
    [tenantId,sha256(state),actor,iso()]);
   return rowCount===1;
  });
  if(!accepted)refuse('This QuickBooks sign-in has expired or was already used. Choose Connect again.');
  let tokens,name,currency;
  try{
   tokens=await client.exchange({code,redirectUri});
   const api=client.company({realmId,accessToken:tokens.accessToken});
   name=short(await api.name(),200)||'QuickBooks company';currency=await api.homeCurrency();
  }catch(error){if(error instanceof QuickBooksError)refuse(error.kind==='grant'?'QuickBooks did not accept this sign-in. Choose Connect again.':error.message);throw error;}
  const blocked=await transaction(tenantId,async session=>{
   const row=await connectionOf(session,tenantId,true),sameCompany=row.realm_id===realmId;
   // Entries waiting for the connected company would be stranded by another one.
   if(row.realm_id&&!sameCompany){
    const {rows:[{count}]}=await session.query('SELECT count(*)::int AS count FROM quickbooks_postings WHERE tenant_id=$1 AND realm_id<>$2 AND status=ANY($3::text[])',[tenantId,realmId,OPEN]);
    if(count)return `${count===1?'1 entry is':`${count} entries are`} still waiting for ${row.company_name}. Connect that company and send them, or mark them as entered by hand, before connecting another company.`;
   }
   await session.query(
    `UPDATE quickbooks_connections SET status='connected',realm_id=$2,company_name=$3,home_currency=$4,token_cipher=$5,access_expires_at=$6,refresh_expires_at=$7,
      connected_by_identity_id=$8,connected_at=$9,updated_at=$9,
      deposit_account_id=CASE WHEN $10::boolean THEN deposit_account_id END,deposit_account_name=CASE WHEN $10::boolean THEN deposit_account_name END
     WHERE tenant_id=$1`,
    [tenantId,realmId,name,/^[A-Z]{3}$/.test(currency??'')?currency:null,protector.seal({access:tokens.accessToken,refresh:tokens.refreshToken},tenantId,realmId),
     iso(tokens.expiresIn*1000),iso(tokens.refreshExpiresIn*1000),actor,iso(),sameCompany]);
   await record(session,tenantId,actor,tenantId,'connected',{realmId,companyName:name});
   return null;
  });
  if(blocked){await client.revoke(tokens.refreshToken).catch(()=>false);refuse(blocked);}
  return {connected:true,companyName:name};
 }

 async function disconnect(input){
  await gate(input);
  const {tenantId,actorIdentityId:actor}=input;
  const token=await transaction(tenantId,async session=>{
   await requireMember(session,tenantId,actor);
   const row=await connectionOf(session,tenantId,true);
   if(!row||row.status==='disconnected')return null;
   let refresh=null;
   try{if(row.token_cipher)refresh=protector?.open(row.token_cipher,tenantId,row.realm_id).refresh??null;}catch{refresh=null;}
   await forget(session,tenantId,'disconnected');
   await record(session,tenantId,actor,tenantId,'disconnected',{realmId:row.realm_id});
   return refresh;
  });
  // Wimblo has already forgotten the tokens; telling Intuit is best effort.
  const revoked=token&&client?await client.revoke(token).catch(()=>false):false;
  return {disconnected:true,revoked};
 }

 const funds=async(session,tenantId,realmId)=>(await session.query(
  `SELECT d.designation_id,d.name,d.account_code,d.status,m.account_id,m.account_name FROM fundraising_designations d
   LEFT JOIN quickbooks_account_maps m ON m.tenant_id=d.tenant_id AND m.designation_id=d.designation_id AND m.realm_id=$2
   WHERE d.tenant_id=$1 ORDER BY d.name,d.designation_id`,[tenantId,realmId??''])).rows
  .map(row=>({designationId:row.designation_id,name:row.name,accountCode:row.account_code,active:row.status==='active',accountId:row.account_id,accountName:row.account_name}));

 async function accounts(input){
  await gate(input,{needsClient:true});
  const {tenantId}=input;
  const all=await spoken(()=>withCompany(tenantId,api=>api.accounts()));
  const view=row=>({id:String(row.Id),name:short(row.FullyQualifiedName??row.Name,100),number:row.AcctNum??null,type:row.AccountType});
  const usable=types=>all.filter(row=>row.Active!==false&&types.has(row.AccountType)).map(view);
  const deposit=usable(DEPOSIT_TYPES),income=usable(FUND_TYPES);
  const list=await transaction(tenantId,async session=>funds(session,tenantId,(await connectionOf(session,tenantId))?.realm_id),{readOnlySnapshot:true});
  const match=(...wanted)=>{for(const value of wanted){if(!value)continue;const lower=value.toLowerCase();
   const found=income.find(option=>option.number?.toLowerCase()===lower||option.name.toLowerCase()===lower);if(found)return found.id;}return null;};
  return {deposit,fund:income,suggestions:Object.fromEntries(list.map(fund=>[fund.designationId,match(fund.accountCode,fund.name)]))};
 }

 async function saveMappings(input){
  await gate(input,{needsClient:true});
  const {tenantId,actorIdentityId:actor,depositAccountId,fundAccounts=[],fromDate=null}=input;
  const all=await spoken(()=>withCompany(tenantId,async(api,realmId)=>({realmId,list:await api.accounts()})));
  const pick=(id,types,label)=>{const found=all.list.find(row=>String(row.Id)===id&&row.Active!==false&&types.has(row.AccountType));
   if(!found)refuse(`Choose ${label} from the list of QuickBooks accounts.`);return found;};
  const deposit=pick(depositAccountId,DEPOSIT_TYPES,'the deposit account');
  const chosen=fundAccounts.map(item=>({...item,account:item.accountId?pick(item.accountId,FUND_TYPES,'each fund account'):null}));
  await transaction(tenantId,async session=>{
   await requireMember(session,tenantId,actor);
   const row=connected(await connectionOf(session,tenantId,true));
   if(row.realm_id!==all.realmId)refuse('The connected QuickBooks company changed. Reload and try again.');
   const label=account=>short(account.AcctNum??account.FullyQualifiedName??account.Name,100);
   await session.query('UPDATE quickbooks_connections SET deposit_account_id=$2,deposit_account_name=$3,from_date=$4::date,updated_at=$5 WHERE tenant_id=$1',
    [tenantId,String(deposit.Id),label(deposit),fromDate,iso()]);
   for(const item of chosen){
    if(!item.account){await session.query('DELETE FROM quickbooks_account_maps WHERE tenant_id=$1 AND realm_id=$2 AND designation_id=$3',[tenantId,row.realm_id,item.designationId]);continue;}
    await session.query(
     `INSERT INTO quickbooks_account_maps(tenant_id,realm_id,designation_id,account_id,account_name) VALUES($1,$2,$3,$4,$5)
      ON CONFLICT (tenant_id,realm_id,designation_id) DO UPDATE SET account_id=EXCLUDED.account_id,account_name=EXCLUDED.account_name`,
     [tenantId,row.realm_id,item.designationId,String(item.account.Id),label(item.account)]);
   }
   await record(session,tenantId,actor,tenantId,'mappings_saved',{depositAccountId:String(deposit.Id),funds:chosen.length,fromDate});
  });
  return {saved:true};
 }

 // What a sync would send now, from Wimblo's own records; QuickBooks is not asked.
 async function plan(session,tenantId,row){
  const list=await funds(session,tenantId,row.realm_id),mapped=new Map(list.filter(fund=>fund.accountId).map(fund=>[fund.designationId,fund]));
  const {groups,unmappedFunds}=await pendingPlan(session,{tenantId,fromDate:row.from_day,cashAccountCode:row.deposit_account_name,clock,
   adjust:pending=>{
    const account=mapped.get(pending.designation_id)?.accountName;
    // A change that will be entered by hand needs no QuickBooks account.
    if(pending.exported&&pending.home_realm!==row.realm_id)return {...pending,account_code:pending.account_code??account??pending.sent_fund_code??'not mapped'};
    return {...pending,account_code:account?pending.account_code??account:null};
   }});
  const entries=groups.flat();
  const hash=sha256(JSON.stringify([row.realm_id,row.deposit_account_id,entries.map(entry=>[entry.giftId,entry.designationId,entry.cents,entry.date,entry.type,mapped.get(entry.designationId)?.accountId??null])]));
  const byHand=entry=>entry.type!=='gift'&&entry.homeRealm!==row.realm_id;
  return {groups,entries,unmappedFunds,hash,funds:list,byHand};
 }
 const donors=async(session,tenantId,giftIds)=>new Map((await session.query(
  `SELECT g.gift_id,p.display_name FROM fundraising_gifts g JOIN parties p ON p.tenant_id=g.tenant_id AND p.party_id=(public.wimblo_crm_party_group(g.party_id))[1]
   WHERE g.tenant_id=$1 AND g.gift_id=ANY($2::uuid[])`,[tenantId,giftIds])).rows.map(row=>[row.gift_id,row.display_name]));

 // Every cent of income Wimblo holds since the start date, and where each one stands.
 async function reconciliation(session,tenantId,row,pending){
  const {rows:[sums]}=await session.query(
   `SELECT coalesce(SUM(e.amount_cents) FILTER (WHERE q.status='posted'),0)::text AS posted,
      coalesce(SUM(e.amount_cents) FILTER (WHERE q.status IN ('queued','sending')),0)::text AS waiting,
      coalesce(SUM(e.amount_cents) FILTER (WHERE q.status='failed'),0)::text AS failed,
      coalesce(SUM(e.amount_cents) FILTER (WHERE q.status='manual'),0)::text AS manual,
      coalesce(SUM(e.amount_cents) FILTER (WHERE q.status IS NULL),0)::text AS file
    FROM accounting_export_entries e LEFT JOIN quickbooks_postings q ON q.tenant_id=e.tenant_id AND q.batch_id=e.batch_id AND q.entry_number=e.entry_number
    WHERE e.tenant_id=$1`,[tenantId]);
  const {rows:[wimblo]}=await session.query(
   `SELECT coalesce(SUM(a.amount_cents),0)::text AS cents FROM fundraising_gifts g JOIN fundraising_gift_allocations a ON a.tenant_id=g.tenant_id AND a.gift_id=g.gift_id
    WHERE g.tenant_id=$1 AND g.status='posted' AND g.gift_type<>'in_kind'
     AND ($2::date IS NULL OR g.gift_date>=$2::date OR g.gift_id IN (SELECT gift_id FROM accounting_export_entries WHERE tenant_id=$1))`,[tenantId,row.from_day]);
  const parts={posted:Number(sums.posted),waiting:Number(sums.waiting),failed:Number(sums.failed),manual:Number(sums.manual),sentByFile:Number(sums.file),
   notSent:pending.reduce((sum,entry)=>sum+entry.cents,0)};
  const total=Number(wimblo.cents);
  return {wimblo:total,...parts,difference:total-Object.values(parts).reduce((sum,value)=>sum+value,0)};
 }

 async function status(input){
  await gate(input);
  const {tenantId}=input;
  return transaction(tenantId,async session=>{
   const row=await connectionOf(session,tenantId);
   const {rows:[settings]}=await session.query('SELECT base_currency FROM fundraising_settings WHERE tenant_id=$1',[tenantId]);
   const stamp=value=>value?new Date(value).toISOString():null;
   const base={configured,currency:settings?.base_currency??null,
    connection:{status:row?.status??'disconnected',companyName:row?.company_name??null,homeCurrency:row?.home_currency??null,connectedAt:stamp(row?.connected_at),refreshExpiresAt:stamp(row?.refresh_expires_at)},
    fromDate:row?.from_day??null,depositAccount:row?.deposit_account_id?{id:row.deposit_account_id,name:row.deposit_account_name}:null};
   if(!row?.realm_id)return {...base,funds:[],preview:null,totals:null,log:[]};
   const next=await plan(session,tenantId,row),shown=next.entries.slice(0,PREVIEW_ROWS),names=await donors(session,tenantId,shown.map(entry=>entry.giftId));
   const {rows:log}=await session.query(
    `SELECT q.batch_id,q.entry_number,q.status,q.attempts,q.rejected,q.qbo_id,q.error,q.updated_at,b.batch_number,e.entry_type,e.amount_cents::text AS cents,e.gift_date::text AS gift_date,e.gift_id,d.name AS fund
     FROM quickbooks_postings q JOIN accounting_export_entries e ON e.tenant_id=q.tenant_id AND e.batch_id=q.batch_id AND e.entry_number=q.entry_number
     JOIN accounting_export_batches b ON b.tenant_id=q.tenant_id AND b.batch_id=q.batch_id
     JOIN fundraising_designations d ON d.tenant_id=e.tenant_id AND d.designation_id=e.designation_id
     WHERE q.tenant_id=$1 AND ((q.status IN ('manual','posted') AND q.error IS NOT NULL) OR (q.batch_id,q.entry_number) IN
       (SELECT q2.batch_id,q2.entry_number FROM quickbooks_postings q2 JOIN accounting_export_batches b2 ON b2.tenant_id=q2.tenant_id AND b2.batch_id=q2.batch_id
        WHERE q2.tenant_id=$1 ORDER BY (q2.status='failed') DESC,b2.batch_number DESC,q2.entry_number LIMIT 100))
     ORDER BY (q.status='failed') DESC,(q.status IN ('manual','posted') AND q.error IS NOT NULL) DESC,b.batch_number DESC,q.entry_number`,[tenantId]);
   const logged=await donors(session,tenantId,log.map(item=>item.gift_id));
   return {...base,funds:next.funds,
    preview:{...totals(next.entries),unmappedFunds:next.unmappedFunds,hash:next.hash,
     rows:shown.map(entry=>({date:entry.date,type:entry.type,donor:names.get(entry.giftId)??'',fund:entry.fund,cents:entry.cents,byHand:next.byHand(entry)}))},
    totals:await reconciliation(session,tenantId,row,next.entries),
    log:log.map(item=>({batchId:item.batch_id,entryNumber:item.entry_number,number:`W${item.batch_number}-${item.entry_number}`,status:item.status,type:item.entry_type,
     cents:Number(item.cents),giftDate:item.gift_date,donor:logged.get(item.gift_id)??'',fund:item.fund,quickbooksId:item.qbo_id,error:item.error,unconfirmed:unconfirmed(item),updatedAt:stamp(item.updated_at)}))};
  },{readOnlySnapshot:true});
 }

 // Records the previewed entries in the ledger and queues them. Nothing is sent here.
 async function sync(input){
  await gate(input,{needsClient:true});
  const {tenantId,actorIdentityId:actor,previewHash}=input,name=short(input.actorName,200)||'Unnamed user';
  return transaction(tenantId,async session=>{
   await lockAccountingLedger(session,tenantId);
   await requireMember(session,tenantId,actor);
   const row=connected(await connectionOf(session,tenantId,true));
   if(!row.deposit_account_id)refuse('Choose the deposit account before the first sync.');
   const {rows:[settings]}=await session.query('SELECT base_currency FROM fundraising_settings WHERE tenant_id=$1',[tenantId]);
   if(!row.home_currency||row.home_currency!==settings?.base_currency)refuse(`The QuickBooks company uses ${row.home_currency??'an unknown currency'} and Wimblo uses ${settings?.base_currency??'no currency yet'}. They must match.`);
   const next=await plan(session,tenantId,row);
   if(next.unmappedFunds.length)refuse(`Choose a QuickBooks account for these funds first: ${next.unmappedFunds.join(', ')}.`);
   if(!next.entries.length)refuse('There is nothing new to send.');
   if(next.hash!==previewHash)refuse('Gifts or accounts changed since this preview. Check the new preview and send again.');
   const written=await writeBatch(session,{tenantId,actor,name,cashAccountCode:row.deposit_account_name,fromDate:row.from_day,groups:next.groups,clock});
   // A change follows its original: one that went into a file, or to another company, is left for a person.
   const queued=written.entries.map((entry,index)=>({n:index+1,note:next.byHand(entry)?entry.homeRealm?OTHER_COMPANY:BY_FILE:null}));
   await session.query(
    `INSERT INTO quickbooks_postings(tenant_id,batch_id,entry_number,realm_id,status,error,updated_at)
     SELECT $1,$2,item.n,$3,CASE WHEN item.note IS NULL THEN 'queued' ELSE 'manual' END,item.note,$5
     FROM jsonb_to_recordset($4::jsonb) AS item(n int,note text)`,[tenantId,written.batchId,row.realm_id,JSON.stringify(queued),iso()]);
   await record(session,tenantId,actor,written.batchId,'synced',{batchNumber:written.batchNumber,entryCount:written.summary.entries,totalCents:written.summary.totalCents,previewHash});
   const byHand=queued.filter(item=>item.note).length;
   return {batchNumber:written.batchNumber,queued:written.summary.entries-byHand,byHand,remaining:written.remaining.entries};
  });
 }

 // Only an entry still in the state the caller left it is changed, so a late answer cannot overwrite a person's decision.
 const mark=(session,tenantId,job,status,{qboId=null,error=null,rejected=false,from=['sending']}={})=>session.query(
  `UPDATE quickbooks_postings SET status=$4::text,qbo_id=$5,error=$6,posted_at=CASE WHEN $4::text='posted' THEN $7::timestamptz END,updated_at=$7::timestamptz,
     rejected=rejected OR $8::boolean,revision=revision+CASE WHEN $8::boolean THEN 1 ELSE 0 END,fund_account_id=CASE WHEN $8::boolean THEN NULL ELSE fund_account_id END,deposit_account_id=CASE WHEN $8::boolean THEN NULL ELSE deposit_account_id END
   WHERE tenant_id=$1 AND batch_id=$2 AND entry_number=$3 AND status=ANY($9::text[])`,[tenantId,job.batch_id,job.entry_number,status,qboId,error&&error.slice(0,600),iso(),rejected,from]);

 // The next entry that may be sent: an entry waits until earlier entries for the same gift and fund are in QuickBooks.
 async function claim(tenantId,realmId,tried){
  return transaction(tenantId,async session=>{
   const row=await connectionOf(session,tenantId,true);
   if(row?.status!=='connected'||row.realm_id!==realmId)return null;
   const {rows:[job]}=await session.query(
    `SELECT q.batch_id,q.entry_number,q.attempts,q.revision,q.fund_account_id,q.deposit_account_id,b.batch_number,e.entry_type,e.amount_cents::text AS amount_cents,
       e.entry_date::text AS entry_date,e.gift_id,e.designation_id,d.name AS fund,g.external_ref,g.party_id
     FROM quickbooks_postings q
     JOIN accounting_export_entries e ON e.tenant_id=q.tenant_id AND e.batch_id=q.batch_id AND e.entry_number=q.entry_number
     JOIN accounting_export_batches b ON b.tenant_id=q.tenant_id AND b.batch_id=q.batch_id
     JOIN fundraising_gifts g ON g.tenant_id=e.tenant_id AND g.gift_id=e.gift_id
     JOIN fundraising_designations d ON d.tenant_id=e.tenant_id AND d.designation_id=e.designation_id
     WHERE q.tenant_id=$1 AND q.realm_id=$2 AND q.status IN ('queued','sending') AND NOT (q.batch_id::text||':'||q.entry_number=ANY($3::text[]))
      AND NOT EXISTS(SELECT 1 FROM quickbooks_postings q2
        JOIN accounting_export_entries e2 ON e2.tenant_id=q2.tenant_id AND e2.batch_id=q2.batch_id AND e2.entry_number=q2.entry_number
        JOIN accounting_export_batches b2 ON b2.tenant_id=q2.tenant_id AND b2.batch_id=q2.batch_id
        WHERE q2.tenant_id=$1 AND e2.gift_id=e.gift_id AND e2.designation_id=e.designation_id AND q2.status NOT IN ('posted','manual')
         AND (b2.batch_number,q2.entry_number)<(b.batch_number,q.entry_number))
     ORDER BY b.batch_number,q.entry_number LIMIT 1`,[tenantId,realmId,tried]);
   if(!job)return null;
   // Accounts are fixed at the first try, so a repeat sends the same entry. A reversal uses the accounts of what it takes back.
   if(!job.fund_account_id){
    let chosen=null;
    if(Number(job.amount_cents)<0){
     const {rows:[sent]}=await session.query(
      `SELECT q.fund_account_id,q.deposit_account_id FROM quickbooks_postings q
       JOIN accounting_export_entries e ON e.tenant_id=q.tenant_id AND e.batch_id=q.batch_id AND e.entry_number=q.entry_number
       JOIN accounting_export_batches b ON b.tenant_id=q.tenant_id AND b.batch_id=q.batch_id
       WHERE q.tenant_id=$1 AND q.realm_id=$2 AND e.gift_id=$3 AND e.designation_id=$4 AND e.amount_cents>0 AND q.fund_account_id IS NOT NULL
       ORDER BY b.batch_number DESC,q.entry_number DESC LIMIT 1`,[tenantId,realmId,job.gift_id,job.designation_id]);
     chosen=sent??null;
    }
    if(!chosen){
     const {rows:[map]}=await session.query('SELECT account_id FROM quickbooks_account_maps WHERE tenant_id=$1 AND realm_id=$2 AND designation_id=$3',[tenantId,realmId,job.designation_id]);
     if(map&&row.deposit_account_id)chosen={fund_account_id:map.account_id,deposit_account_id:row.deposit_account_id};
    }
    if(!chosen){
     await mark(session,tenantId,job,'failed',{error:`Choose a QuickBooks account for the fund ${job.fund}, then retry.`,from:['queued','sending']});
     return {skipped:true,job};
    }
    Object.assign(job,chosen);
   }
   await session.query(
    `UPDATE quickbooks_postings SET status='sending',rejected=false,attempts=attempts+1,fund_account_id=$4,deposit_account_id=$5,updated_at=$6 WHERE tenant_id=$1 AND batch_id=$2 AND entry_number=$3`,
    [tenantId,job.batch_id,job.entry_number,job.fund_account_id,job.deposit_account_id,iso()]);
   await session.query('UPDATE quickbooks_connections SET sending_until=$2 WHERE tenant_id=$1',[tenantId,iso(LEASE_MS)]);
   const {rows:[donor]}=await session.query(
    `SELECT p.party_id,p.display_name,(SELECT c.normalized_value FROM contact_points c WHERE c.tenant_id=p.tenant_id AND c.party_id=ANY(public.wimblo_crm_party_group(p.party_id))
        AND c.type='email' AND c.status='active' ORDER BY c.is_primary DESC,c.normalized_value LIMIT 1) AS email
     FROM parties p WHERE p.tenant_id=$1 AND p.party_id=(public.wimblo_crm_party_group($2))[1]`,[tenantId,job.party_id]);
   return {job,donor};
  });
 }

 // The donor's QuickBooks customer: the one already linked, one of the same name that can only be them, or a new one.
 async function customerFor(tenantId,realmId,api,donor,job){
  const linked=await transaction(tenantId,async session=>(await session.query(
   `SELECT customer_id FROM quickbooks_customers WHERE tenant_id=$1 AND realm_id=$2 AND party_id=ANY(public.wimblo_crm_party_group($3)) ORDER BY (party_id=$3) DESC,party_id LIMIT 1`,
   [tenantId,realmId,donor.party_id])).rows[0]);
  if(linked)return linked.customer_id;
  // False when the customer already belongs to another Wimblo record.
  const link=customer=>transaction(tenantId,async session=>(await session.query(
   `INSERT INTO quickbooks_customers(tenant_id,realm_id,party_id,customer_id,display_name) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
   [tenantId,realmId,donor.party_id,String(customer.Id),short(customer.DisplayName,500)||'Donor'])).rowCount===1);
  const base=customerName(donor.display_name);
  for(const name of [base,`${base.slice(0,89).trim()} (${donor.party_id.slice(0,8)})`]){
   const [found]=await api.customersNamed(name);
   if(found){
    const theirs=String(found.PrimaryEmailAddr?.Address??'').trim().toLowerCase(),ours=String(donor.email??'').toLowerCase();
    // A shared name proves nothing: an existing customer needs the same email. The suffixed name carries the donor's
    // ID, so that one is Wimblo's own unless the addresses differ.
    const match=theirs&&ours?theirs===ours:name!==base;
    if(match&&await link(found))return String(found.Id);
    continue;
   }
   try{
    const made=await api.createCustomer({DisplayName:name,...(donor.email?{PrimaryEmailAddr:{Address:donor.email}}:{})},
     `c-${sha256(`${tenantId}:${realmId}:${donor.party_id}:${name}:${job.revision}`).slice(0,40)}`);
    if(await link(made))return String(made.Id);
   }catch(error){if(error.code!=='6240')throw error;}
  }
  throw new QuickBooksError('rejected',`QuickBooks already uses the name ${base} for someone else. Rename that QuickBooks record, then retry.`,{definitive:true});
 }

 const deliver=(tenantId,realmId,{job,donor})=>withCompany(tenantId,async(api,current)=>{
  if(current!==realmId)throw new QuickBooksError('auth',RECONNECT_MESSAGE,{definitive:true});
  // Looked up before every send: an earlier try may have arrived unanswered, or come before a restore.
  let found;
  try{found=await api.journalsNumbered(journalNumber(job));}
  // A failed lookup says nothing about whether QuickBooks has the entry.
  catch(error){if(error instanceof QuickBooksError&&error.kind==='rejected')error.definitive=false;throw error;}
  const sent=ourJournal(found,job);
  if(sent)return String(sent.Id);
  if(found.some(entry=>String(entry.PrivateNote??'').startsWith('Wimblo ')))
   throw new QuickBooksError('rejected',`QuickBooks already has journal ${journalNumber(job)} from an earlier Wimblo export, for example from before a restore. Check it there; if it covers this entry, mark this one as entered by hand.`,{definitive:true});
  const customerId=await customerFor(tenantId,realmId,api,donor,job);
  const made=await api.createJournal(journalEntry(job,customerId),`${job.batch_id}-${job.entry_number}-${job.revision}`);
  return String(made.Id);
 });

 // Sends a few queued entries. The screen calls again while entries remain.
 async function send(input){
  await gate(input,{needsClient:true});
  const {tenantId,actorIdentityId:actor}=input;
  const realmId=await transaction(tenantId,async session=>{
   await requireMember(session,tenantId,actor);
   const row=connected(await connectionOf(session,tenantId,true));
   if(row.sending_until&&new Date(row.sending_until)>now())refuse('Entries are already being sent. Wait a minute, then try again.');
   await session.query('UPDATE quickbooks_connections SET sending_until=$2 WHERE tenant_id=$1',[tenantId,iso(LEASE_MS)]);
   return row.realm_id;
  });
  const started=Date.now(),tried=[];let posted=0,failed=0,check=0,stopped=null;
  try{
   while(tried.length<SEND_LIMIT&&Date.now()-started<SEND_BUDGET_MS){
    const next=await claim(tenantId,realmId,tried);
    if(!next)break;
    const {job}=next;tried.push(`${job.batch_id}:${job.entry_number}`);
    if(next.skipped){failed++;continue;}
    try{
     const qboId=await deliver(tenantId,realmId,next);
     const flagged=await transaction(tenantId,async session=>{
      if((await mark(session,tenantId,job,'posted',{qboId,from:OPEN})).rowCount)return false;
      if(!(await mark(session,tenantId,job,'posted',{qboId,error:SENT_AFTER_MARKED,from:['manual']})).rowCount)return false;
      await record(session,tenantId,actor,job.batch_id,'sent_after_marked',{entryNumber:job.entry_number,quickbooksId:qboId,realmId});
      return true;
     });
     if(flagged)check++;else posted++;
    }catch(error){
     if(!(error instanceof QuickBooksError))throw error;
     // Nothing is wrong with the entry itself when the connection or the rate limit stops us.
     if(['grant','auth','throttled'].includes(error.kind)){
      await transaction(tenantId,session=>mark(session,tenantId,job,'queued',{error:error.message}));stopped=error.message;break;
     }
     await transaction(tenantId,async session=>{
      await mark(session,tenantId,job,'failed',{error:error.message,rejected:error.definitive});
      // A customer that was removed in QuickBooks is matched again on the next try.
      if(['610','2500'].includes(error.code))await session.query('DELETE FROM quickbooks_customers WHERE tenant_id=$1 AND realm_id=$2 AND party_id=ANY(public.wimblo_crm_party_group($3))',[tenantId,realmId,job.party_id]);
     });
     failed++;
     if(!error.definitive){stopped=error.message;break;}
    }
   }
  }finally{
   await transaction(tenantId,session=>session.query('UPDATE quickbooks_connections SET sending_until=NULL WHERE tenant_id=$1',[tenantId]));
  }
  const waiting=await transaction(tenantId,async session=>(await session.query(
   `SELECT count(*)::int AS count FROM quickbooks_postings WHERE tenant_id=$1 AND realm_id=$2 AND status IN ('queued','sending')`,[tenantId,realmId])).rows[0].count);
  // Entries waiting behind a failed one cannot move until it is dealt with, so "more" also needs progress.
  return {posted,failed,check,waiting,more:!stopped&&tried.length>0&&waiting>0,stopped};
 }

 async function retry(input){
  await gate(input,{needsClient:true});
  const {tenantId,actorIdentityId:actor}=input;
  return transaction(tenantId,async session=>{
   await requireMember(session,tenantId,actor);
   const row=connected(await connectionOf(session,tenantId));
   const {rowCount}=await session.query(`UPDATE quickbooks_postings SET status='queued',error=NULL,updated_at=$3 WHERE tenant_id=$1 AND realm_id=$2 AND status='failed'`,[tenantId,row.realm_id,iso()]);
   if(rowCount)await record(session,tenantId,actor,tenantId,'retried',{entries:rowCount});
   return {queued:rowCount};
  });
 }

 // For an entry QuickBooks will not take, for example in a closed period: a person books it there themselves. Unless
 // it was never tried or was refused, QuickBooks is asked first whether it already has it. When it cannot be asked
 // (the company is gone, or the connection is), a person who looked there may mark it anyway; that is on the record.
 async function markManual(input){
  await gate(input);
  const {tenantId,actorIdentityId:actor,batchId,entryNumber,anyway=false}=input;
  if(!UUID.test(batchId??'')||!Number.isSafeInteger(entryNumber))fail('Choose an entry.');
  const byHand=async(session,job,unchecked=false)=>{
   const {rowCount}=await mark(session,tenantId,job,'manual',{error:unchecked?UNCHECKED:job.error,from:OPEN});
   if(!rowCount)refuse('This entry changed while it was being checked. Look at the history again.');
   await record(session,tenantId,actor,batchId,unchecked?'marked_manual_unchecked':'marked_manual',{entryNumber,...(unchecked?{realmId:job.realm_id,lastError:job.error}:{})});
   return {marked:true};
  };
  const first=await transaction(tenantId,async session=>{
   await requireMember(session,tenantId,actor);
   const row=await connectionOf(session,tenantId,true);
   const {rows:[job]}=await session.query(
    `SELECT q.batch_id,q.entry_number,q.status,q.attempts,q.rejected,q.error,q.realm_id,b.batch_number FROM quickbooks_postings q
     JOIN accounting_export_batches b ON b.tenant_id=q.tenant_id AND b.batch_id=q.batch_id WHERE q.tenant_id=$1 AND q.batch_id=$2 AND q.entry_number=$3`,[tenantId,batchId,entryNumber]);
   if(!job||!OPEN.includes(job.status))refuse('Only an entry that failed or is waiting can be marked as entered by hand.');
   if(row.sending_until&&new Date(row.sending_until)>now())refuse('Entries are being sent. Wait a minute, then try again.');
   if(!unconfirmed(job))return byHand(session,job);
   if(anyway===true)return byHand(session,job,true);
   if(!configured||row.status!=='connected'||row.realm_id!==job.realm_id)refuse(`Connect ${row.company_name} first, so Wimblo can check whether QuickBooks already has this entry.`);
   await session.query('UPDATE quickbooks_connections SET sending_until=$2 WHERE tenant_id=$1',[tenantId,iso(LEASE_MS)]);
   return {job};
  });
  if(!first.job)return first;
  const {job}=first;
  try{
   const sent=ourJournal(await spoken(()=>withCompany(tenantId,api=>api.journalsNumbered(journalNumber(job)))),job);
   return await transaction(tenantId,async session=>{
    if(!sent)return byHand(session,job);
    await mark(session,tenantId,job,'posted',{qboId:String(sent.Id),from:OPEN});
    return {marked:false,found:true};
   });
  }finally{
   await transaction(tenantId,session=>session.query('UPDATE quickbooks_connections SET sending_until=NULL WHERE tenant_id=$1',[tenantId]));
  }
 }

 return Object.freeze({status,connect,complete,disconnect,accounts,saveMappings,sync,send,retry,markManual});
}
