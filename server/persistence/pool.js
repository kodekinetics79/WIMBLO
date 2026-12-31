// PostgreSQL connection pooling and defined failure behaviour.
//
// The point of this module is that "the database is unavailable" has exactly
// one outcome — a refused request — and never a half-written one. Specifically:
//
//   * Every connection, statement and transaction has a bounded timeout.
//   * Acquiring a connection may be retried a bounded number of times, with
//     backoff, and only for errors that prove no statement ran.
//   * A statement or transaction is NEVER retried once it may have reached the
//     server. A COMMIT whose outcome is unknown raises AMBIGUOUS_COMMIT and the
//     connection is destroyed rather than returned to the pool.
//   * Consecutive connection failures open a circuit breaker so the process
//     fails fast and closed instead of queueing work behind a dead database.
//   * Every tenant-scoped session sets wimblo.tenant_id. Row-level security
//     policies (migration 5) depend on it, and the setting function raises when
//     it is missing, so an unscoped query errors rather than reading everything.

import pg from 'pg';
import {PERSISTENCE_CODES,PersistenceError,persistenceFail,assertTenantId} from './contract.js';
import {parsePostgresConnectionUrl} from './databaseUrl.js';

const DEFAULTS=Object.freeze({
 max:10,
 min:0,
 connectionTimeoutMs:5000,
 idleTimeoutMs:30000,
 statementTimeoutMs:15000,
 transactionTimeoutMs:30000,
 acquireAttempts:3,
 retryBaseDelayMs:50,
 retryMaxDelayMs:500,
 circuitFailureThreshold:5,
 circuitOpenMs:5000,
 clientTimeoutGraceMs:2000
});

// Postgres class-08 (connection exception), 57P01-03 (admin shutdown / crash),
// 53300 (too many connections) and Node socket errors describe a connection
// that did not carry a statement to completion.
const RETRYABLE_CODES=new Set(['08000','08003','08006','08001','08004','08007','08P01','53300','57P01','57P02','57P03']);
const RETRYABLE_SYSCALL=new Set(['ECONNREFUSED','ECONNRESET','ENOTFOUND','EHOSTUNREACH','ENETUNREACH','EPIPE','ETIMEDOUT']);
const TIMEOUT_CODES=new Set(['57014','55P03']);
const SERIALIZATION_CODES=new Set(['40P01','40001']);

export function classifyError(error){
 if(error instanceof PersistenceError)return error;
 const code=error?.code;
 // Database drivers may wrap a PostgreSQL error while retaining its SQLSTATE. Preserve the wire-level code
 // separately so a constraint refusal is not reported as a missing database object or an availability outage.
 const pgCode=error?.detail?.pgCode??error?.cause?.code??(typeof error?.code==='string'&&!Object.values(PERSISTENCE_CODES).includes(error.code)?error.code:undefined);
 // The violated constraint is an identifier for logs. HTTP error handlers never send detail.
 const constraint=error?.detail?.constraint??error?.constraint??error?.cause?.constraint,facts={pgCode,...(constraint?{constraint}:{})};
 // A boundary error raised by caller code inside a session keeps its meaning
 // instead of being flattened into an availability failure.
 if(typeof code==='string'&&Object.values(PERSISTENCE_CODES).includes(code))return new PersistenceError(code,error.message,{...error.detail,...facts,pgCode:pgCode??error.detail?.pgCode});
 if(TIMEOUT_CODES.has(pgCode)||/query read timeout/i.test(error?.message||''))return new PersistenceError(PERSISTENCE_CODES.TIMEOUT,`Database statement exceeded its timeout and was cancelled: ${error.message}`,facts);
 if(pgCode==='42501'||/wimblo\.tenant_id/.test(error?.message||''))return new PersistenceError(PERSISTENCE_CODES.ISOLATION,`Tenant scope was missing or refused: ${error.message}`,facts);
 if(pgCode==='23514'&&['crm_household_conflict','grant_gift_pledge_exclusive','grant_gift_snapshot_current','grant_spending_document','grant_spending_reversal','grant_spending_stage','grant_spending_period','grant_spending_limit','grant_outcome_conflict','event_sponsorship_gift_exclusive','event_sponsorship_ineligible','volunteer_scheduling_conflict','volunteer_hours_conflict','marketing_consent_conflict','marketing_definition_conflict','marketing_campaign_conflict','marketing_run_conflict','marketing_send_conflict','membership_term_conflict','service_case_conflict','fundraising_issued_gift_lock','receipt_policy_required','giving_statement_gift_mismatch','giving_statement_frozen','payment_intent_conflict','intelligence_policy_conflict','fundraising_receipt_person','party_contact_hold_conflict','event_ticket_conflict','online_giving_conflict','online_giving_daily_limit','event_online_conflict','event_online_full','event_online_daily_limit','event_page_payments','volunteer_apply_conflict','volunteer_apply_daily_limit'].includes(constraint))
  return new PersistenceError(PERSISTENCE_CODES.CONFLICT,error.message,facts);
 if(pgCode==='23505')return new PersistenceError(PERSISTENCE_CODES.CONFLICT,error.message,facts);
 // 40P01 deadlock_detected and 40001 serialization_failure: PostgreSQL has already rolled the whole
 // transaction back, so the caller may replay it. This is a conflict, not an outage; the pool itself
 // never replays a transaction, hence transactionRetryable rather than the connection-level retryable flag.
 if(SERIALIZATION_CODES.has(pgCode))return new PersistenceError(PERSISTENCE_CODES.CONFLICT,`Transaction conflicted and was rolled back by the database; it may be replayed: ${error.message}`,{...facts,transactionRetryable:true});
 if(pgCode==='23514'||pgCode==='23503'||pgCode==='23502'||pgCode==='22P02'||pgCode==='22007'||pgCode==='22003'||pgCode==='22021')return new PersistenceError(PERSISTENCE_CODES.INVALID,error.message,facts);
 if(RETRYABLE_CODES.has(pgCode)||RETRYABLE_SYSCALL.has(error?.code)||/timeout exceeded when trying to connect/i.test(error?.message||''))return new PersistenceError(PERSISTENCE_CODES.UNAVAILABLE,`Database is unavailable: ${error.message}`,{...facts,retryable:true});
 // A connection that dropped while a statement was in flight is unavailable and
 // is deliberately NOT marked retryable: the statement may have reached the server.
 if(/connection terminated|server closed the connection/i.test(error?.message||''))return new PersistenceError(PERSISTENCE_CODES.UNAVAILABLE,`Database connection was lost mid-statement; nothing is replayed: ${error.message}`,facts);
 return new PersistenceError(PERSISTENCE_CODES.UNAVAILABLE,`Database call failed: ${error?.message||error}`,facts);
}
const retryable=error=>classifyError(error).detail?.retryable===true;
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));

export function createPostgresPool(options={}){
 const config={...DEFAULTS,...options};
 for(const key of ['max','connectionTimeoutMs','idleTimeoutMs','statementTimeoutMs','transactionTimeoutMs','acquireAttempts','circuitFailureThreshold','circuitOpenMs','clientTimeoutGraceMs'])
  if(!Number.isSafeInteger(config[key])||config[key]<1)persistenceFail(PERSISTENCE_CODES.INVALID,`Pool option ${key} must be a positive integer.`);
 if(config.acquireAttempts>10)persistenceFail(PERSISTENCE_CODES.INVALID,'Pool retry limit must not exceed 10 attempts; unbounded retry hides an outage.');
 if(!config.connectionString&&!config.host)persistenceFail(PERSISTENCE_CODES.INVALID,'An explicit connection string or host is required; no database is discovered implicitly.');

 const pool=new (config.Pool||pg.Pool)({
  connectionString:config.connectionString,
  host:config.host,port:config.port,user:config.user,password:config.password,database:config.database,
  ssl:config.ssl,
  max:config.max,min:config.min,
  connectionTimeoutMillis:config.connectionTimeoutMs,
  idleTimeoutMillis:config.idleTimeoutMs,
  // The server-side statement timeout is authoritative so a cancelled statement
  // reports 57014 and the connection stays usable. The client-side timer is only
  // a backstop for a server that never answers at all, so it is given a margin.
  statement_timeout:config.statementTimeoutMs,
  query_timeout:config.statementTimeoutMs+config.clientTimeoutGraceMs,
  idle_in_transaction_session_timeout:config.transactionTimeoutMs,
  application_name:config.applicationName||'wimblo-persistence'
 });
 // A dropped connection must not become an unhandled 'error' event that takes
 // the process down. The pool discards the client; leases attach their own
 // listener for the window in which a client is checked out.
 pool.on('error',()=>{});

 let consecutiveFailures=0,openedAt=0,closed=false;
 const stats={acquisitions:0,acquireRetries:0,circuitRejections:0,ambiguousCommits:0,rollbacks:0};

 const circuitOpen=()=>consecutiveFailures>=config.circuitFailureThreshold&&Date.now()-openedAt<config.circuitOpenMs;

 async function acquire(){
  if(closed)persistenceFail(PERSISTENCE_CODES.UNAVAILABLE,'The persistence pool is closed.');
  if(circuitOpen()){stats.circuitRejections++;persistenceFail(PERSISTENCE_CODES.UNAVAILABLE,`Database circuit is open after ${consecutiveFailures} consecutive connection failures; requests are refused rather than queued.`,{circuitOpen:true});}
  let lastError=null;
  for(let attempt=1;attempt<=config.acquireAttempts;attempt++){
   try{
    const client=await pool.connect();
    consecutiveFailures=0;stats.acquisitions++;
    return client;
   }catch(e){
    lastError=e;
    if(!retryable(e)||attempt===config.acquireAttempts)break;
    stats.acquireRetries++;
    await delay(Math.min(config.retryBaseDelayMs*2**(attempt-1),config.retryMaxDelayMs));
   }
  }
  // Waiting too long for a free connection means the pool is busy, not that the database failed.
  if(lastError?.message!=='timeout exceeded when trying to connect'&&++consecutiveFailures>=config.circuitFailureThreshold)openedAt=Date.now();
  throw classifyError(lastError);
 }

 // A lease owns the checked-out client's lifetime, including the 'error' event
 // a server-side termination emits on it.
 async function lease(){
  const client=await acquire();
  const swallow=()=>{};
  client.on('error',swallow);
  let released=false;
  return {
   client,
   query:(text,values)=>run(client,text,values),
   release(destroy=false){
    if(released)return;
    released=true;
    client.removeListener('error',swallow);
    try{client.release(destroy);}catch{}
   }
  };
 }

 async function run(client,text,values){
  try{return await client.query(text,values);}
  catch(e){throw classifyError(e);}
 }

 // Administrative session: no tenant scope, no implicit transaction. Used only
 // by the explicit migration runner and by verification tooling.
 async function withAdminSession(fn){
  const held=await lease();
  try{return await fn({query:held.query});}
  finally{held.release();}
 }

 const scope=(held,tenantId,local)=>held.query('SELECT set_config($1,$2,$3)',['wimblo.tenant_id',tenantId,local]);

 // Tenant-scoped, non-transactional session (reads). The GUC is reset before
 // the connection returns to the pool so a later borrower cannot inherit it.
 async function withTenantSession(tenantId,fn){
  const tenant=assertTenantId(tenantId);
  const held=await lease();
  try{
   await scope(held,tenant,false);
   return await fn({query:held.query,tenantId:tenant});
  }finally{
   try{await held.query('SELECT set_config($1,$2,$3)',['wimblo.tenant_id','',false]);held.release();}
   catch{held.release(true);}
  }
 }

 // Writes for one organization queue at the database write gate while holding a connection. One organization is kept
 // to all but one of them, so its waiting writers can never take the last connection from everyone else.
 // shortcut: a pool of two or less keeps no spare; production runs ten.
 const writerLimit=Math.max(2,config.max-1),writers=new Map();
 async function writerTurn(tenant){
  const gate=writers.get(tenant)??{active:0,queue:[]};
  writers.set(tenant,gate);
  if(gate.active<writerLimit)gate.active++;
  else await new Promise((resolve,reject)=>{
   const take=()=>{clearTimeout(timer);resolve();};
   const timer=setTimeout(()=>{gate.queue.splice(gate.queue.indexOf(take),1);reject(new PersistenceError(PERSISTENCE_CODES.TIMEOUT,'Other changes for this organization are still running.'));},config.transactionTimeoutMs);
   gate.queue.push(take);
  });
  // A finished writer hands its place straight to the next one waiting.
  return ()=>{const next=gate.queue.shift();if(next)next();else if(!--gate.active)writers.delete(tenant);};
 }

 /**
  * Tenant-scoped transaction. All-or-nothing, never retried.
  *
  * If COMMIT itself fails, the outcome is unknown to this process: the server
  * may have committed before the connection dropped. That case raises
  * AMBIGUOUS_COMMIT and destroys the connection. It is never converted into a
  * retry, because a retry of a partially-applied financial write is exactly the
  * failure mode this boundary exists to prevent.
  */
 async function withTransaction(tenantId,fn,{readOnlySnapshot=false}={}){
  const tenant=assertTenantId(tenantId);
  const done=readOnlySnapshot?null:await writerTurn(tenant);
  let held;
  try{held=await lease();}catch(e){done?.();throw e;}
  let began=false,committed=false,poisoned=false;
  try{
   await held.query(readOnlySnapshot?'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY':'BEGIN');
   began=true;
   await scope(held,tenant,true);
   // Acquire the shared writer gate before caller code can take domain row locks.
   // Statement triggers also cover direct DML outside this transaction helper.
   if(!readOnlySnapshot)await held.query('/*tenant:write-gate*/ SELECT public.wimblo_crm_write_gate()');
   const result=await fn({query:held.query,tenantId:tenant});
   try{await held.query('COMMIT');committed=true;}
   catch(e){
    stats.ambiguousCommits++;poisoned=true;
    throw new PersistenceError(PERSISTENCE_CODES.AMBIGUOUS,`Commit outcome is unknown and was not retried: ${e.message}. Reconcile before any replay.`,{pgCode:e.detail?.pgCode??e.code});
   }
   return result;
  }catch(e){
   if(began&&!committed&&!poisoned){
    stats.rollbacks++;
    try{await held.query('ROLLBACK');}catch{poisoned=true;}
   }
   throw classifyError(e);
  }finally{held.release(poisoned);done?.();}
 }

 async function healthy(){
  try{await withAdminSession(session=>session.query('SELECT 1'));return true;}
  catch{return false;}
 }

 async function end(){closed=true;await pool.end();}

 return {
  kind:'postgres-pool',
  config:Object.freeze({...config,password:config.password?'[redacted]':undefined,connectionString:config.connectionString?'[redacted]':undefined}),
  withAdminSession,withTenantSession,withTransaction,healthy,end,
  get stats(){return {...stats,consecutiveFailures,circuitOpen:circuitOpen(),idle:pool.idleCount,total:pool.totalCount,waiting:pool.waitingCount};}
 };
}

function poolFromNamedEnv(env,key,applicationName,overrides={}){
 if(!env[key])persistenceFail(PERSISTENCE_CODES.INVALID,`${key} is required; the persistence boundary never guesses a database.`);
 const production=env.NODE_ENV==='production';
 parsePostgresConnectionUrl(env[key],{label:key,production,invalid:message=>persistenceFail(PERSISTENCE_CODES.INVALID,message)});
 return createPostgresPool({connectionString:env[key],applicationName,...overrides});
}

export function poolFromEnv(env=process.env,overrides={}){
 return poolFromNamedEnv(env,'DATABASE_URL','wimblo-tenant-data',overrides);
}

export function controlPoolFromEnv(env=process.env,overrides={}){
 return poolFromNamedEnv(env,'CONTROL_DATABASE_URL','wimblo-control-plane',overrides);
}
