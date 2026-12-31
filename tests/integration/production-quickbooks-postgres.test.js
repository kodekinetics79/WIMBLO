// QuickBooks sync against real PostgreSQL and a stand-in for Intuit: each gift is booked once, however often it is tried.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {applyMigrations,applicationRoleGrants,createPostgresPool} from '../../server/persistence/index.js';
import {createCrmRepository} from '../../server/production/crmRepository.js';
import {createFundraisingRepository} from '../../server/production/fundraisingRepository.js';
import {createFundraisingService} from '../../server/production/fundraisingService.js';
import {createAccountingExport} from '../../server/production/accountingExport.js';
import {createQuickBooksClient} from '../../server/production/quickbooks/quickbooksClient.js';
import {createQuickBooksSync} from '../../server/production/quickbooks/quickbooksService.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createSensitiveAuditService} from '../../server/production/sensitiveAuditService.js';
import {runWithAuditSession} from '../../server/production/auditContext.js';
import {createPostgresRepository} from '../../server/persistence/postgresRepository.js';
import {createTenantBackup,readBackupManifest} from '../../server/persistence/backupRestore.js';
import {createFakeQuickBooks,FAKE_CLIENT} from '../helpers/fake-quickbooks.mjs';

const baseValue=process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation';
const identifier=value=>{assert.match(value,/^[a-z_][a-z0-9_]{0,62}$/);return `"${value}"`;};
const allow={authorize:async()=>({allowed:true,state:'enabled'})};

async function fixture(t){
 const base=new URL(baseValue);assert.equal(base.hostname,'127.0.0.1');assert.equal(base.port,'57733');
 const stamp=`${process.pid}_${randomBytes(6).toString('hex')}`,ownerRole=`qbo_o_${stamp}`,runtimeRole=`qbo_t_${stamp}`,database=`qbo_${stamp}`,password=randomBytes(24).toString('hex');
 const admin=createPostgresPool({connectionString:base.toString(),max:1,acquireAttempts:1}),pools=[];
 t.after(async()=>{
  for(const pool of pools)await pool.end().catch(()=>{});
  await admin.withAdminSession(async s=>{
   await s.query(`DROP DATABASE IF EXISTS ${identifier(database)} WITH (FORCE)`);
   await s.query(`DROP ROLE IF EXISTS ${identifier(runtimeRole)}`);await s.query(`DROP ROLE IF EXISTS ${identifier(ownerRole)}`);
  });
  await admin.end();
 });
 await admin.withAdminSession(async s=>{
  for(const [role,rls] of [[ownerRole,'BYPASSRLS'],[runtimeRole,'NOBYPASSRLS']])await s.query(`CREATE ROLE ${identifier(role)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE ${rls} PASSWORD '${password}'`);
  await s.query(`CREATE DATABASE ${identifier(database)} OWNER ${identifier(ownerRole)}`);
 });
 const poolFor=role=>{const url=new URL(base);url.pathname=`/${database}`;url.username=role;url.password=password;
  const pool=createPostgresPool({connectionString:url.toString(),max:6,acquireAttempts:1});pools.push(pool);return pool;};
 const owner=poolFor(ownerRole);
 await owner.withAdminSession(async s=>{await applyMigrations(s);for(const grant of applicationRoleGrants(runtimeRole))await s.query(grant);});
 const tenantPool=poolFor(runtimeRole),auditService=createSensitiveAuditService({tenantPool}),moduleService=createModuleService({tenantPool});
 const crm=createCrmRepository({tenantPool,auditService}),statements=[];
 const fundraising=createFundraisingService({repository:createFundraisingRepository({tenantPool}),moduleService:allow});
 const exporter=createAccountingExport({tenantPool,moduleService:allow,clock:()=>new Date()});
 const intuit=createFakeQuickBooks(),clock={offset:0};
 const quickbooks=createQuickBooksSync({tenantPool,moduleService:allow,appOrigin:'https://crm.example.test',tokenKey:randomBytes(32),
  client:createQuickBooksClient({...FAKE_CLIENT,fetchImpl:intuit.fetch}),clock:()=>new Date(Date.now()+clock.offset)});
 const world=async()=>{
  const T=randomUUID(),A=randomUUID(),des=randomUUID(),building=randomUUID();
  const context={tenantId:T,identityId:A,tenant:{status:'active'},membership:{status:'active',role:'owner',version:1}};
  const run=fn=>runWithAuditSession(context,fn);
  const input={tenantId:T,actorIdentityId:A,actorRole:'owner',auditSession:context};
  const tx=fn=>tenantPool.withTransaction(T,async s=>{await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[A]);return fn(s);});
  const q=(sql,v=[])=>tx(async s=>(await s.query(sql,v)).rows);
  await owner.withAdminSession(async s=>{
   await s.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Export fixture','north-america','us-east-1','us-east-1')",[T]);
   await s.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Actor','fixture')",[A,`${A}@example.invalid`]);
   await s.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,'owner','active')",[randomUUID(),T,A]);
  });
  await run(()=>moduleService.enable({tenantId:T,code:'core',expectedVersion:0,reason:'Verify accounting export',actorIdentityId:A}));
  await owner.withAdminSession(s=>s.query("INSERT INTO wimblo_platform.tenant_modules(tenant_id,module_key,state) VALUES($1,'fundraising','enabled') ON CONFLICT DO NOTHING",[T]));
  await q("INSERT INTO fundraising_settings(tenant_id,base_currency,fiscal_year_start_month) VALUES($1,'USD',7)",[T]);
  await q("INSERT INTO fundraising_designations(tenant_id,designation_id,name,department,account_code) VALUES($1,$2,'General','Dev','4000')",[T,des]);
  await q("INSERT INTO fundraising_designations(tenant_id,designation_id,name) VALUES($1,$2,'=Building, \"new\"')",[T,building]);
  const person=async name=>(await run(()=>crm.createPerson({...input,displayName:name,firstName:'Retention',lastName:'Person'}))).partyId;
  const gift=(party,date,amount,type='cash',fund=des)=>run(()=>tx(async s=>{const id=randomUUID();
   await s.query("INSERT INTO fundraising_gifts(tenant_id,gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,recorded_by_identity_id) VALUES($1,$2,$3,$4,$5,'USD',$6,$7,$8)",[T,id,party,date,amount,type,type==='in_kind'?'in_kind':'check',A]);
   await s.query("INSERT INTO fundraising_gift_allocations VALUES($1,$2,$3,$4,'USD')",[T,id,fund,amount]);return id;}));
  const merge=async(source,target)=>{const [{r}]=await q('SELECT public.wimblo_crm_merge_review_v2($1,$2) r',[source,target]);assert.deepEqual(r.blockers,[],JSON.stringify(r.blockers));
   await q('SELECT public.wimblo_crm_merge_commit_v2($1,$2::jsonb,$3,$4,$5,$6)',[randomUUID(),JSON.stringify(r),'Reviewed these accidental duplicate records and confirmed the survivor',randomUUID(),'a'.repeat(64),'b'.repeat(64)]);};
  return {T,A,des,building,input,run,q,person,gift,merge};
 };
 return {fundraising,exporter,quickbooks,intuit,clock,world,owner,tenantPool};
}


// Connects, maps the funds and returns a helper that previews, records and sends until nothing moves.
async function connect(f,w,{fromDate=null,funds}={}){
 const actor={...w.input,actorName:'Pat Bookkeeper'},qb=f.quickbooks;
 const {url}=await qb.connect(actor);
 const state=new URL(url).searchParams.get('state'),answer=f.intuit.authorize();
 await qb.complete({...actor,...answer,state});
 await qb.saveMappings({...actor,depositAccountId:'35',fromDate,fundAccounts:funds??[{designationId:w.des,accountId:'79'},{designationId:w.building,accountId:'80'}]});
 const drain=async()=>{let result,posted=0,failed=0;do{result=await qb.send(actor);posted+=result.posted;failed+=result.failed;}while(result.more);return {...result,posted,failed};};
 const sync=async()=>{const {preview}=await qb.status(actor);await qb.sync({...actor,previewHash:preview.hash});return drain();};
 return {actor,qb,answer,state,drain,sync};
}
const balanced=totals=>{assert.equal(totals.difference,0,JSON.stringify(totals));return totals;};

test('connect checks the state once, keeps tokens encrypted and rotates them; disconnect forgets and revokes',async t=>{
 const f=await fixture(t),w=await f.world(),other=await f.world();
 const actor=w.input,qb=f.quickbooks;
 await assert.rejects(qb.status({...actor,actorRole:'staff'}),/owner or admin/i);
 const {url}=await qb.connect(actor);
 const parsed=new URL(url);assert.equal(parsed.origin,'https://appcenter.intuit.com');assert.equal(parsed.searchParams.get('redirect_uri'),'https://crm.example.test/quickbooks/callback');
 const state=parsed.searchParams.get('state'),answer=f.intuit.authorize();
 await assert.rejects(qb.complete({...actor,...answer,state:'x'.repeat(43)}),error=>/expired or was already used/.test(error.detail.refusal));
 await assert.rejects(qb.complete({...other.input,...answer,state}),error=>/expired or was already used/.test(error.detail.refusal));
 assert.equal((await qb.complete({...actor,...answer,state})).companyName,'Sandbox Company_US_1');
 await assert.rejects(qb.complete({...actor,...answer,state}),error=>/expired or was already used/.test(error.detail.refusal));
 const [first]=await w.q('SELECT token_cipher FROM quickbooks_connections');
 assert.match(first.token_cipher,/^v1\./);for(const token of [...f.intuit.state.refresh,...f.intuit.state.access])assert.ok(!first.token_cipher.includes(token));
 assert.equal((await other.q('SELECT * FROM quickbooks_connections WHERE realm_id IS NOT NULL')).length,0);

 // The access token has run out: the next call refreshes and stores the new refresh token.
 f.clock.offset=2*3_600_000;
 const [old]=[...f.intuit.state.refresh];
 assert.equal((await qb.accounts(actor)).deposit.length,2);
 assert.ok(!f.intuit.state.refresh.has(old));assert.equal(f.intuit.state.refresh.size,1);
 // Intuit no longer accepts the refresh token: the connection asks to be made again.
 f.clock.offset=4*3_600_000;f.intuit.state.refresh.clear();
 await assert.rejects(qb.accounts(actor),error=>/Connect again/.test(error.detail.refusal));
 assert.equal((await qb.status(actor)).connection.status,'reauthorize');
 assert.equal((await w.q('SELECT token_cipher FROM quickbooks_connections'))[0].token_cipher,null);

 f.clock.offset=0;
 const again=await qb.connect(actor);await qb.complete({...actor,...f.intuit.authorize(),state:new URL(again.url).searchParams.get('state')});
 assert.deepEqual(await qb.disconnect(actor),{disconnected:true,revoked:true});
 assert.equal(f.intuit.state.revoked.length,1);
 const after=await qb.status(actor);assert.equal(after.connection.status,'disconnected');assert.equal(after.connection.companyName,'Sandbox Company_US_1');
 assert.deepEqual((await w.q("SELECT action FROM fundraising_events WHERE target_type='quickbooks' ORDER BY at,action")).map(row=>row.action),
  ['quickbooks.connected','quickbooks.connected','quickbooks.disconnected']);
});

test('gifts, refunds, voids and corrections are booked once each, and totals reconcile',async t=>{
 const f=await fixture(t),w=await f.world();
 const donor=await w.person('Ada Donor'),twin=await w.person('Ada Donor');
 await w.q("INSERT INTO contact_points(tenant_id,contact_id,party_id,type,normalized_value,display_value,status,is_primary) VALUES($1,$2,$3,'email','ada@example.invalid','ada@example.invalid','active',true)",[w.T,randomUUID(),donor]);
 const plain=await w.gift(donor,'2025-03-01',12345),refunded=await w.gift(donor,'2025-03-02',10000),voided=await w.gift(donor,'2025-03-03',500);
 await w.gift(twin,'2025-03-04',700,'cash',w.building);await w.gift(donor,'2025-03-05',999,'in_kind');
 // Unmapped funds stop the sync; the fund with an account code of its own is no exception.
 const c=await connect(f,w,{funds:[{designationId:w.des,accountId:'79'}]});
 let view=await c.qb.status(c.actor);
 assert.deepEqual(view.preview.unmappedFunds,['=Building, "new"']);
 await assert.rejects(c.qb.sync({...c.actor,previewHash:view.preview.hash}),error=>/Choose a QuickBooks account/.test(error.detail.refusal));
 const {suggestions}=await c.qb.accounts(c.actor);assert.equal(suggestions[w.des],'79');assert.equal(suggestions[w.building],null);
 await c.qb.saveMappings({...c.actor,depositAccountId:'35',fromDate:'2025-01-01',fundAccounts:[{designationId:w.building,accountId:'80'}]});
 await assert.rejects(c.qb.saveMappings({...c.actor,depositAccountId:'84',fromDate:null,fundAccounts:[]}),error=>/deposit account/.test(error.detail.refusal));
 view=await c.qb.status(c.actor);
 assert.equal(view.preview.gifts,4);assert.equal(view.preview.totalCents,23545);assert.equal(f.intuit.state.journals.length,0);
 assert.equal(balanced(view.totals).notSent,23545);
 await assert.rejects(c.qb.sync({...c.actor,previewHash:'0'.repeat(64)}),error=>/changed since this preview/.test(error.detail.refusal));
 assert.equal((await c.sync()).posted,4);
 // Two donors with one name are two customers, each used again for later gifts.
 assert.equal(f.intuit.state.customers.length,2);
 assert.deepEqual(f.intuit.state.customers.map(row=>row.DisplayName),['Ada Donor',`Ada Donor (${twin.slice(0,8)})`]);
 assert.deepEqual(f.intuit.balances(),{35:23545,79:-22845,80:-700});

 await w.run(()=>f.fundraising.refundGift({...w.input,giftId:refunded,expectedVersion:1,reason:'Part returned',refundDate:'2025-04-10',requestId:randomUUID(),amountCents:3000,
  allocations:[{designationId:w.des,amountCents:7000}]}));
 await w.run(()=>f.fundraising.voidGift({...w.input,giftId:voided,expectedVersion:1,reason:'Entered twice'}));
 // The part refund is the old entry taken back and the new amount; the void is one reversal.
 assert.equal((await c.sync()).posted,3);
 assert.deepEqual(f.intuit.balances(),{35:20045,79:-19345,80:-700});
 assert.equal(f.intuit.state.journals.length,7);assert.equal(f.intuit.state.customers.length,2);
 assert.ok(f.intuit.state.journals.every(row=>row.DocNumber.length<=21&&row.PrivateNote.startsWith('Wimblo ')));
 view=await c.qb.status(c.actor);
 assert.equal(view.preview.entries,0);assert.equal(balanced(view.totals).posted,20045);assert.equal(view.totals.wimblo,20045);
 assert.ok(view.log.every(item=>item.status==='posted'&&item.quickbooksId));
 // The export file does not carry them again, and its batch list says where they went.
 const file=await f.exporter.status(w.input);
 assert.equal(file.pending.entries,0);assert.ok(file.batches.every(batch=>batch.sentToQuickBooks));assert.equal(file.cashAccountCode,'');
 assert.ok(plain);
});

test('a lost answer, a refusal and a closed period never book twice and can be retried',async t=>{
 const f=await fixture(t),w=await f.world();
 const donor=await w.person('Grace Donor');
 await w.gift(donor,'2025-03-01',100);const second=await w.gift(donor,'2025-03-02',200);await w.gift(donor,'2025-03-03',400);
 const c=await connect(f,w,{fromDate:'2025-01-01'});
 // QuickBooks records the first entry, but the answer never arrives.
 f.intuit.fail(call=>call.path.endsWith('/journalentry'),{network:true,after:true});
 let sent=await c.sync();
 assert.equal(sent.failed,1);assert.equal(sent.posted,0);assert.match(sent.stopped,/did not answer/);assert.equal(f.intuit.state.journals.length,1);
 let view=await c.qb.status(c.actor);
 assert.equal(balanced(view.totals).failed,100);assert.equal(view.totals.waiting,600);
 assert.deepEqual(await c.qb.retry(c.actor),{queued:1});
 f.intuit.fail(call=>call.path.endsWith('/journalentry'),{status:429,code:'3001',message:'Throttled'});
 sent=await c.drain();
 assert.equal(sent.posted,1,'the entry already there is found, not sent again');assert.match(sent.stopped,/slow down/);
 assert.equal(f.intuit.state.journals.length,1);
 f.intuit.fail(call=>call.path.endsWith('/journalentry'),{status:400,code:'6200',message:'Account period closed'});
 sent=await c.drain();
 assert.equal(sent.failed,1);assert.equal(sent.posted,1);assert.equal(sent.stopped,null);
 view=await c.qb.status(c.actor);
 const closed=view.log.find(item=>item.status==='failed');assert.match(closed.error,/closed the books/);
 // A later change to that gift waits for the original.
 await w.run(()=>f.fundraising.voidGift({...w.input,giftId:second,expectedVersion:1,reason:'Entered twice'}));
 sent=await c.sync();assert.equal(sent.posted,0);assert.equal(sent.waiting,1);assert.equal(sent.more,false);
 await c.qb.markManual({...c.actor,batchId:closed.batchId,entryNumber:closed.entryNumber});
 sent=await c.drain();assert.equal(sent.posted,1);
 view=await c.qb.status(c.actor);
 assert.equal(balanced(view.totals).manual,200);assert.equal(view.totals.posted,300);assert.equal(f.intuit.state.journals.length,3);
 await assert.rejects(c.qb.markManual({...c.actor,batchId:closed.batchId,entryNumber:closed.entryNumber}),error=>/failed/.test(error.detail.refusal));
});

test('two sends at once do not overlap, and a changed company is never sent the old history',async t=>{
 const f=await fixture(t),w=await f.world();
 const donor=await w.person('Katherine Donor'),gift=await w.gift(donor,'2025-03-01',5000);
 const c=await connect(f,w,{fromDate:'2025-01-01'});
 const {preview}=await c.qb.status(c.actor);
 const both=await Promise.allSettled([c.qb.sync({...c.actor,previewHash:preview.hash}),c.qb.sync({...c.actor,previewHash:preview.hash})]);
 assert.equal(both.filter(item=>item.status==='fulfilled').length,1);
 await Promise.allSettled([c.qb.send(c.actor),c.qb.send(c.actor)]);
 await c.drain();
 assert.equal(f.intuit.state.journals.length,1);

 await c.qb.disconnect(c.actor);
 f.intuit.state.realmId='9130000000000002';f.intuit.state.accounts=[...f.intuit.state.accounts];
 const next=await connect(f,w,{fromDate:'2025-01-01'});
 await w.run(()=>f.fundraising.voidGift({...w.input,giftId:gift,expectedVersion:1,reason:'Entered twice'}));
 const sent=await next.sync();assert.equal(sent.posted,0);
 assert.equal(f.intuit.state.journals.length,1);
 const view=await next.qb.status(next.actor);
 assert.match(view.log.find(item=>item.type==='reversal').error,/another QuickBooks company/);
 assert.equal(balanced(view.totals).manual,-5000);
});

test('a company in another currency is refused before anything is recorded',async t=>{
 const f=await fixture(t),w=await f.world();
 f.intuit.state.currency='CAD';
 await w.gift(await w.person('Donor'),'2025-03-01',100);
 const c=await connect(f,w,{fromDate:'2025-01-01'});
 await assert.rejects(c.sync(),error=>/must match/.test(error.detail.refusal));
 assert.equal((await w.q('SELECT count(*)::int AS n FROM accounting_export_batches'))[0].n,0);
});

test('a backup carries the history but no QuickBooks tokens, and marks unsent entries to be looked up',async t=>{
 const f=await fixture(t),w=await f.world();
 await w.gift(await w.person('Backup Donor'),'2025-03-01',100);
 const c=await connect(f,w);
 await c.qb.sync({...c.actor,previewHash:(await c.qb.status(c.actor)).preview.hash});
 const source=await createPostgresRepository({pool:f.tenantPool,tenantId:w.T,ensureTenant:false}),key=randomBytes(32).toString('hex');
 const {dump}=readBackupManifest({archive:(await createTenantBackup({repository:source,encryptionKey:key})).archive,encryptionKey:key});
 const [connection]=dump.tenantData.quickbooks_connections;
 assert.equal(connection.status,'disconnected');assert.equal(connection.token_cipher,null);assert.equal(connection.refresh_expires_at,null);
 assert.equal(connection.company_name,'Sandbox Company_US_1');
 assert.deepEqual(dump.tenantData.quickbooks_postings.map(row=>[row.status,row.attempts]),[['queued',1]]);
 assert.equal((await c.qb.status(c.actor)).connection.status,'connected','the live connection is untouched');
});
