// Merge people and keep their history: migrations 81 to 83. The fixture is the one in production-crm-merge-postgres.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {MIGRATIONS,applyMigrations,applicationRoleGrants,assertRowLevelSecurityEffective,createPostgresPool,createPostgresRepository,createTenantBackup,readBackupManifest} from '../../server/persistence/index.js';
import {createCrmRepository} from '../../server/production/crmRepository.js';
import {createCrmMergeService} from '../../server/production/crmMergeService.js';
import {createFundraisingRepository} from '../../server/production/fundraisingRepository.js';
import {createModuleService} from '../../server/production/moduleService.js';
import {createSensitiveAuditService} from '../../server/production/sensitiveAuditService.js';
import {resolveParty} from '../../server/production/partyGroup.js';
import {runWithAuditSession} from '../../server/production/auditContext.js';

const baseValue=process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation';
const identifier=value=>{assert.match(value,/^[a-z_][a-z0-9_]{0,62}$/);return `"${value}"`;};
const reason='Reviewed these accidental duplicate records and confirmed the survivor';
const tables=['crm_party_profiles','parties','people','organizations','contact_points','relationships','crm_subjects','crm_tasks','crm_document_scans','object_metadata','fundraising_pledges','grant_applications','crm_party_merges','party_events','wimblo_platform.sensitive_audit'];
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};

// Grants on objects an earlier version does not have yet.
const SINCE_86=/party_contact_holds|wimblo_crm_held_parties/;
const SINCE_87=/wimblo_crm_payment_(due|status)/;
const SINCE_88=/payment_offline_events|wimblo_crm_workspace_today/;
const SINCE_89=/event_registration_credits/;
const SINCE_90=/event_gift_links/;
const SINCE_94=/giving_(accounts|pages?\b|account_tenant)|online_donation/;
const SINCE_95=/giving_page_account|online_monthly_gifts/;
const SINCE_96=/accounting_export_/;
const SINCE_97=/crm_household/;
const SINCE_98=/marketing_sends|marketing_deliveries|wimblo_crm_giving_match|wimblo_crm_unsubscribe_proof/;
const SINCE_100=/event_public_pages|event_online|wimblo_crm_event_(page|paid_online)/;
const SINCE_101=/donor_(portal|sign_ins|sessions|party|email|proof)/;
const SINCE_102=/crm_automation_/;
const SINCE_105=/grant_expenditures|grant_outcomes|grant_outcome_results/;
const SINCE_107=/opportunity_gift_links/;
const SINCE_108=/workspace_operator_actions/;
const SINCE_109=/volunteer_application|wimblo_crm_volunteer_page/;
const SINCE_112=/\bai_(settings|usage)\b/;
const SINCE_113=/\bsms_|wimblo_crm_sms_/;
const SINCE_114=/quickbooks_/;
const SINCE_115=/crm_api_|crm_webhook/;
async function fixture(t,{upTo}={}){
 const base=new URL(baseValue);assert.equal(base.hostname,'127.0.0.1');assert.equal(base.port,'57733');assert.equal(base.search,'');
 const stamp=`${process.pid}_${randomBytes(6).toString('hex')}`,ownerRole=`history_o_${stamp}`,runtimeRole=`history_t_${stamp}`;
 const databases=[`history_source_${stamp}`,`history_restore_${stamp}`],password=randomBytes(24).toString('hex');
 const admin=createPostgresPool({connectionString:base.toString(),max:1,acquireAttempts:1}),pools=[],roles=[],created=[];
 t.after(async()=>{
  const errors=[],attempt=async fn=>{try{await fn();}catch(error){errors.push(error);}};
  for(const pool of pools.reverse())await attempt(()=>pool.end());
  for(const database of created.reverse())await attempt(()=>admin.withAdminSession(s=>s.query(`DROP DATABASE ${identifier(database)} WITH (FORCE)`)));
  for(const role of roles.reverse())await attempt(()=>admin.withAdminSession(s=>s.query(`DROP ROLE ${identifier(role)}`)));
  await attempt(()=>admin.end());if(errors.length)throw new AggregateError(errors,'Merge history fixture cleanup failed');
 });
 await admin.withAdminSession(async s=>{
  for(const [role,rls] of [[ownerRole,'BYPASSRLS'],[runtimeRole,'NOBYPASSRLS']]){
   await s.query(`CREATE ROLE ${identifier(role)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE ${rls} PASSWORD '${password}'`);roles.push(role);
  }
  for(const database of databases){await s.query(`CREATE DATABASE ${identifier(database)} OWNER ${identifier(ownerRole)}`);created.push(database);}
 });
 const poolFor=(database,role)=>{const url=new URL(base);url.pathname=`/${database}`;url.username=role;url.password=password;
  const pool=createPostgresPool({connectionString:url.toString(),max:4,acquireAttempts:1});pools.push(pool);return pool;};
 const [owner,restoreOwner]=databases.map(database=>poolFor(database,ownerRole));
 for(const pool of [owner,restoreOwner])await pool.withAdminSession(async s=>{await applyMigrations(s,upTo?{list:MIGRATIONS.filter(m=>m.version<=upTo)}:{});for(const grant of applicationRoleGrants(runtimeRole))if(!upTo||!NEW_FUNCTIONS.test(grant)&&!SINCE_86.test(grant)&&!SINCE_87.test(grant)&&!SINCE_88.test(grant)&&!SINCE_89.test(grant)&&!SINCE_90.test(grant)&&!SINCE_94.test(grant)&&!SINCE_95.test(grant)&&!SINCE_96.test(grant)&&!SINCE_97.test(grant)&&!SINCE_98.test(grant)&&!SINCE_100.test(grant)&&!SINCE_101.test(grant)&&!SINCE_102.test(grant)&&!SINCE_105.test(grant)&&!SINCE_107.test(grant)&&!SINCE_108.test(grant)&&!SINCE_109.test(grant)&&!/giving_paypal_apps|wimblo_crm_giving_page_paypal/.test(grant)&&!SINCE_112.test(grant)&&!SINCE_113.test(grant)&&!SINCE_114.test(grant)&&!SINCE_115.test(grant))await s.query(grant);});
 const tenantPool=poolFor(databases[0],runtimeRole),restoreTenantPool=poolFor(databases[1],runtimeRole);
 let instant=Date.now();const clock=()=>new Date(instant),auditService=createSensitiveAuditService({tenantPool,clock});
 const moduleService=createModuleService({tenantPool}),repository=createCrmRepository({tenantPool,auditService,clock});
 const reviewSecret=randomBytes(48).toString('hex'),service=createCrmMergeService({tenantPool,moduleService,auditService,reviewSecret,clock});
 const world=async()=>{
  const tenantId=randomUUID(),identityId=randomUUID(),otherId=randomUUID(),viewerId=randomUUID();
  await owner.withAdminSession(async s=>{
   await s.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'Merge fixture','north-america','us-east-1','us-east-1')",[tenantId]);
   for(const [id,role] of [[identityId,'owner'],[otherId,'owner'],[viewerId,'viewer']]){
    await s.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Merge actor','fixture')",[id,`${id}@example.invalid`]);
    await s.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,$4,'active')",[randomUUID(),tenantId,id,role]);
   }
  });
  const context=(actor=identityId,role='owner')=>({tenantId,identityId:actor,tenant:{status:'active'},membership:{status:'active',role,version:1}});
  const input=(actor=identityId,role='owner')=>({tenantId,actorIdentityId:actor,actorRole:role,auditSession:context(actor,role)});
  const run=(fn,actor=identityId,role='owner')=>runWithAuditSession(context(actor,role),fn);
  await run(()=>moduleService.enable({tenantId,code:'core',expectedVersion:0,reason:'Verify typed duplicate and merge behavior',actorIdentityId:identityId}));
  const person=(name='Merge Person')=>run(()=>repository.createPerson({...input(),displayName:name,firstName:'Merge',lastName:'Person'}));
  const organization=(name='Merge Organization')=>run(()=>repository.createOrganization({...input(),displayName:name,legalName:name}));
  const pair=async()=>{const source=await person(),target=await person();return {source,target};};
  const preview=({source,target},extra={})=>run(()=>service.preview({...input(),sourcePartyId:source.partyId,targetPartyId:target.partyId,sourceVersion:source.version,targetVersion:target.version,...extra}));
  const commit=(review,idempotencyKey=randomUUID(),extra={})=>run(()=>service.commit({...input(),reviewedToken:review.reviewedToken,reason,idempotencyKey,...extra}));
  // A merge as it was made before the history merge was switched on: the older database functions, under the older policy.
  const oldMerge=({source,target})=>run(()=>tenantPool.withTransaction(tenantId,async s=>{const merge=randomUUID();
   await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true),set_config('wimblo.audit_transaction_key',$2,true)",[identityId,merge]);
   await s.query('SELECT public.wimblo_crm_merge_commit($1,public.wimblo_crm_merge_review($2,$3),$4,$5,$6,$6)',[merge,source.partyId,target.partyId,reason,merge,H]);}));
  return {tenantId,identityId,otherId,viewerId,context,input,run,person,organization,pair,preview,commit,oldMerge};
 };
 // A login that holds no grant at all.
 let bare;
 const bareRole=async()=>bare??=await (async()=>{const role=`history_n_${stamp}`;await admin.withAdminSession(s=>s.query(`CREATE ROLE ${identifier(role)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${password}'`));roles.push(role);return poolFor(databases[0],role);})();
 const snapshot=tenantId=>owner.withAdminSession(async s=>{const result={};for(const table of tables)result[table]=(await s.query(`SELECT to_jsonb(r) AS row FROM ${table} r WHERE tenant_id=$1 ORDER BY to_jsonb(r)::text`,[tenantId])).rows.map(row=>row.row);return result;});
 const waitBlocked=async fragment=>{
  const until=Date.now()+5000;
  while(Date.now()<until){
   const {rows:[row]}=await admin.withAdminSession(s=>s.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=$1 AND usename=$2 AND position($3 in query)>0 AND cardinality(pg_blocking_pids(pid))>0) AS waiting",[databases[0],runtimeRole,fragment]));
   if(row.waiting)return;await new Promise(resolve=>setTimeout(resolve,20));
  }
  assert.fail(`No actual PostgreSQL lock wait observed for ${fragment}`);
 };
 return {owner,restoreOwner,tenantPool,restoreTenantPool,moduleService,repository,service,auditService,reviewSecret,clock,world,bareRole,snapshot,waitBlocked};
}

const H='a'.repeat(64),H2='b'.repeat(64);
const NEW_FUNCTIONS=/wimblo_crm_(party_group|same_person|party_survivors|merge_review_v2|merge_commit_v2)/;
const MONEY=['fundraising_gifts','fundraising_pledges','fundraising_annual_receipts','fundraising_annual_receipt_gifts','fundraising_giving_statements','fundraising_giving_statement_gifts','fundraising_gift_allocations'];
const code=(expected,constraint)=>error=>(error.detail?.pgCode??error.code)===expected&&(!constraint||error.detail?.constraint===constraint);
const TERMINAL=code('23505','crm_merge_terminal_reference');
const COMMIT='SELECT public.wimblo_crm_merge_commit_v2($1,$2::jsonb,$3,$4,$5,$6) m';

// Runtime-role access to one tenant world, with the money records a merge must leave alone.
function ledger(f,w){
 const T=w.tenantId,A=w.identityId;
 const tx=fn=>f.tenantPool.withTransaction(T,async s=>{await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[A]);return fn(s);});
 const q=(sql,v=[])=>tx(async s=>(await s.query(sql,v)).rows);
 const des=randomUUID();
 const setup=async()=>{
  await q("INSERT INTO fundraising_settings(tenant_id,base_currency) VALUES($1,'USD')",[T]);
  await q("INSERT INTO fundraising_designations(tenant_id,designation_id,name,department,account_code) VALUES($1,$2,'General','Dev','4000')",[T,des]);
  await q("INSERT INTO fundraising_receipt_profiles(tenant_id,profile_version,organization_name,address,tax_identifier,signature_label,approved_by_identity_id) VALUES($1,1,'Org','Addr','12-3','Sig',$2)",[T,A]);
  await q("INSERT INTO fundraising_receipt_policies(tenant_id,policy_version,jurisdiction_code,receipt_wording,statement_wording,statement_title,include_receipted_gifts,effective_from,approval_reference,approved_by_identity_id,approved_at) VALUES($1,1,'US','w','w','t',true,'2020-01-01','ref',$2,now())",[T,A]);
  await f.owner.withAdminSession(s=>s.query("INSERT INTO wimblo_platform.tenant_modules(tenant_id,module_key,state) VALUES($1,'fundraising','enabled') ON CONFLICT DO NOTHING",[T]));
 };
 const gift=(party,amount,o={})=>tx(async s=>{const id=randomUUID();await s.query("INSERT INTO fundraising_gifts(tenant_id,gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,pledge_id,recorded_by_identity_id) VALUES($1,$2,$3,$4,$5,'USD',$6,$7,$8,$9)",[T,id,party,o.date||'2025-03-01',amount,o.type||'cash',o.method||'check',o.pledge||null,A]);await s.query("INSERT INTO fundraising_gift_allocations VALUES($1,$2,$3,$4,'USD')",[T,id,des,amount]);return id;});
 const pledge=(party,amount)=>{const id=randomUUID();return q("INSERT INTO fundraising_pledges(tenant_id,pledge_id,party_id,name,amount_cents,currency,start_date,installments,frequency,created_by_identity_id) VALUES($1,$2,$3,'P',$4,'USD','2025-01-01',1,'annual',$5)",[T,id,party,amount,A]).then(()=>id);};
 const statement=(party,gifts)=>tx(async s=>{const id=randomUUID();await s.query("INSERT INTO fundraising_giving_statements(tenant_id,statement_id,party_id,basis,year,fiscal_start_month,currency,policy_version,profile_version,snapshot,snapshot_sha256,gifts_sha256,cash_cents,gift_count,request_id,request_sha256,issued_by_identity_id,issued_at) VALUES($1,$2,$3,'calendar',2025,1,'USD',1,1,'{\"policy\":{\"version\":1}}',$4,$4,$5,$6,$7,$4,$8,now())",[T,id,party,H,gifts.reduce((n,g)=>n+g[1],0),gifts.length,randomUUID(),A]);for(const [g,c] of gifts)await s.query("INSERT INTO fundraising_giving_statement_gifts VALUES($1,$2,$3,$4,'USD')",[T,id,g,c]);return id;});
 // Backups replay a table in value order and a replacement must follow what it replaces, so callers choose those two IDs.
 const annual=(party,gifts,prior=null,id=randomUUID())=>tx(async s=>{await s.query("INSERT INTO fundraising_annual_receipts(tenant_id,annual_receipt_id,party_id,calendar_year,currency,profile_version,snapshot,snapshot_sha256,monetary_cents,gift_count,prepared_by_identity_id,prior_receipt_id,reissue_reason) VALUES($1,$2,$3,2025,'USD',1,'{\"policy\":{\"version\":1}}',$4,$5,$6,$7,$8,$9)",[T,id,party,H,gifts.reduce((n,g)=>n+g[1],0),gifts.length,A,prior,prior?'fix':null]);for(const [g,c] of gifts)await s.query("INSERT INTO fundraising_annual_receipt_gifts VALUES($1,$2,$3,$4,'USD')",[T,id,g,c]);return id;});
 const contact=(party,email)=>{const id=randomUUID();return q("INSERT INTO contact_points(tenant_id,contact_id,party_id,type,normalized_value,display_value) VALUES($1,$2,$3,'email',$4,$4)",[T,id,party,email]).then(()=>id);};
 const profile=(party,tags=[],lists=[])=>q("INSERT INTO crm_party_profiles(tenant_id,party_id,field_values,tags,lists,updated_by_identity_id) VALUES($1,$2,'{}',$3,$4,$5)",[T,party,tags,lists,A]);
 const group=id=>q('SELECT public.wimblo_crm_party_group($1) g',[id]).then(rows=>rows[0].g);
 const person=name=>w.person(name).then(p=>p.partyId);
 const money=()=>f.owner.withAdminSession(async s=>{const o={};for(const x of MONEY)o[x]=(await s.query(`SELECT to_jsonb(r) r FROM ${x} r WHERE tenant_id=$1 ORDER BY to_jsonb(r)::text`,[T])).rows;return o;});
 const review=(a,b)=>q('SELECT public.wimblo_crm_merge_review_v2($1,$2) r',[a,b]).then(rows=>rows[0].r);
 const commit=(r,key=randomUUID(),mergeReason=reason)=>q(COMMIT,[randomUUID(),JSON.stringify(r),mergeReason,key,H,H2]).then(rows=>rows[0].m);
 const merge=async(a,b,key=randomUUID())=>{const r=await review(a,b);assert.deepEqual(r.blockers,[],JSON.stringify(r.blockers));return commit(r,key);};
 return {T,A,des,tx,q,setup,gift,pledge,statement,annual,contact,profile,group,person,money,review,commit,merge};
}
const runtimeName=async f=>(await f.tenantPool.withAdminSession(s=>s.query('SELECT current_user u'))).rows[0].u;
const MERGE_V2='public.wimblo_crm_merge_review_v2(uuid,uuid),public.wimblo_crm_merge_commit_v2(uuid,jsonb,text,text,text,text)';
const startup=f=>f.tenantPool.withAdminSession(assertRowLevelSecurityEffective);
// Writes a row the guard would refuse, to stand in for damaged or injected data.
const inject=(f,tenantId,tables,fn)=>f.owner.withTransaction(tenantId,async s=>{
 for(const table of tables)await s.query(`ALTER TABLE ${table} DISABLE TRIGGER crm_merge_reference_guard`);
 await fn(s);await s.query('SET CONSTRAINTS ALL IMMEDIATE');
 for(const table of tables)await s.query(`ALTER TABLE ${table} ENABLE TRIGGER crm_merge_reference_guard`);
});
async function backup(f,tenantId){
 const source=await createPostgresRepository({pool:f.tenantPool,tenantId,ensureTenant:false}),key=randomBytes(32).toString('hex');
 const {dump}=readBackupManifest({archive:(await createTenantBackup({repository:source,encryptionKey:key})).archive,encryptionKey:key});
 const control=await f.owner.withAdminSession(async s=>({tenants:(await s.query('SELECT * FROM tenants WHERE tenant_id=$1',[tenantId])).rows,m:(await s.query('SELECT * FROM wimblo_platform.memberships WHERE tenant_id=$1',[tenantId])).rows,i:(await s.query('SELECT * FROM wimblo_platform.global_identities WHERE identity_id IN (SELECT identity_id FROM wimblo_platform.memberships WHERE tenant_id=$1)',[tenantId])).rows}));
 await f.restoreOwner.withAdminSession(async s=>{for(const [table,rows] of [['tenants',control.tenants],['wimblo_platform.global_identities',control.i],['wimblo_platform.memberships',control.m]])for(const row of rows){const k=Object.keys(row);await s.query(`INSERT INTO ${table}(${k.map(identifier).join(',')}) VALUES(${k.map((_,i)=>`$${i+1}`).join(',')})`,k.map(n=>row[n]));}});
 const target=await createPostgresRepository({pool:f.restoreOwner,tenantId,ensureTenant:false,requireRowLevelSecurity:false,allowOwnerRestore:true});
 return {dump,target};
}
const restoresEqual=async({dump,target})=>{await target.importTenant(dump);const out=await target.exportTenant();for(const x of Object.keys(dump.tenantData))assert.deepEqual(out.tenantData[x],dump.tenantData[x],x);};

test('merge with history keeps every record in PostgreSQL',async t=>{
 const f=await fixture(t);
 const survivorsOf=tenantId=>f.owner.withTransaction(tenantId,async s=>(await s.query('SELECT party_id,survivor_party_id FROM public.wimblo_crm_party_survivors()')).rows);
 const runtime=await runtimeName(f);
 const w=await f.world(),other=await f.world(),L=ledger(f,w),O=ledger(f,other);
 const {T,A,tx,q,gift,pledge,statement,annual,contact,profile,group,person,money,review,commit,merge}=L;

 await t.test('only the application role may run the new merge',async()=>{
  const p=await w.pair(),bare=await f.bareRole();
  await review(p.source.partyId,p.target.partyId);
  await assert.rejects(()=>bare.withAdminSession(x=>x.query('SELECT public.wimblo_crm_merge_review_v2(gen_random_uuid(),gen_random_uuid())')),error=>(error.detail?.pgCode??error.code)==='42501'&&/permission denied for function/.test(error.message));
  await assert.rejects(()=>q('SELECT public.wimblo_crm_merge_unready($1::uuid[])',[[p.source.partyId]]),code('42501'));
 });
 await t.test('a role without the grant may not run the three group functions',async()=>{
  const bare=await f.bareRole();
  for(const sql of ['SELECT public.wimblo_crm_party_group(gen_random_uuid())','SELECT public.wimblo_crm_same_person(gen_random_uuid(),gen_random_uuid())','SELECT * FROM public.wimblo_crm_party_survivors()'])
   await assert.rejects(()=>bare.withAdminSession(s=>s.query(sql)),error=>(error.detail?.pgCode??error.code)==='42501'&&/permission denied for function/.test(error.message),sql);
 });
 const v=await f.world(),V=ledger(f,v);await V.setup();
 const pair=await v.pair(),gone=pair.source.partyId,kept=pair.target.partyId,bystander=await V.person('Bystander');
 await v.oldMerge(pair);await V.profile(bystander,['Kept']);
 await t.test('a workspace with an old merge restores; a profile on a person merged without history is refused',async()=>{
  const restore=await backup(f,V.T);
  for(const [kind,damage] of [
   ['profile on an old merge',d=>d.crm_party_profiles.push({...d.crm_party_profiles[0],party_id:gone})],
   ['profile on a merged person with no receipt',d=>{d.parties.find(x=>x.party_id===bystander).status='merged';}]]){
   const d=structuredClone(restore.dump);damage(d.tenantData);
   await assert.rejects(()=>restore.target.importTenant(d),/Restored merged person cannot have a profile/,kind);
  }
  await restoresEqual(restore);
 });
 await t.test('a person merged under the old policy stays fully refused',async()=>{
  const object=randomUUID(),scan=party=>V.q("INSERT INTO crm_document_scans(tenant_id,scan_id,subject_id,object_id,object_revision,file_name,status,sha256,engine,actor_identity_id) VALUES($1,$2,$3,$4,1,'a.pdf','clean',$5,'test',$6)",[V.T,randomUUID(),party,object,H,V.A]);
  await V.q("INSERT INTO object_metadata(tenant_id,object_id,revision,object_key,provider,bucket,namespace,region,residency_profile,custody,content_type,size_bytes,sha256,ciphertext_sha256,encryption_algorithm,encryption_key_id,state) VALUES($1,$2,1,$3,'memory','private','crm','us-east-1','north-america','provider-managed-key','application/pdf',10,$4,$4,'AES-256-GCM','boundary','active')",[V.T,object,`tenants/${V.T}/crm/${object}`,H]);
  await assert.rejects(()=>scan(gone),TERMINAL,'scan');
  const held=randomUUID(),lead=randomUUID(),pipeline=randomUUID(),stage=randomUUID();
  await V.q("INSERT INTO pipelines(tenant_id,pipeline_id,name) VALUES($1,$2,'Sales')",[V.T,pipeline]);
  await V.q("INSERT INTO pipeline_stages(tenant_id,stage_id,pipeline_id,name,kind,position,probability) VALUES($1,$2,$3,'Open','open',1,10)",[V.T,stage,pipeline]);
  await inject(f,V.T,['fundraising_gifts','fundraising_gift_allocations','leads','crm_subjects'],async s=>{
   await s.query("INSERT INTO fundraising_gifts(tenant_id,gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,recorded_by_identity_id) VALUES($1,$2,$3,'2025-03-01',10,'USD','cash','check',$4)",[V.T,held,gone,V.A]);
   await s.query("INSERT INTO fundraising_gift_allocations VALUES($1,$2,$3,10,'USD')",[V.T,held,V.des]);
   await s.query("INSERT INTO leads(tenant_id,lead_id,party_id,pipeline_id,stage_id,source,expected_value_cents,currency,probability,expected_close_date) VALUES($1,$2,$3,$4,$5,'web',1,'USD',10,'2030-01-01')",[V.T,lead,gone,pipeline,stage]);
   await s.query("INSERT INTO crm_subjects(tenant_id,subject_id,subject_type,lead_id) VALUES($1,$2,'lead',$2)",[V.T,lead]);
  });
  await assert.rejects(()=>V.q("INSERT INTO fundraising_receipts(tenant_id,receipt_id,gift_id,party_id,profile_version,snapshot,snapshot_sha256,monetary_cents,currency,prepared_by_identity_id) VALUES($1,$2,$3,$4,1,'{\"policy\":{\"version\":1}}',$5,10,'USD',$6)",[V.T,randomUUID(),held,gone,H,V.A]),TERMINAL,'receipt');
  await assert.rejects(()=>V.q("INSERT INTO crm_tasks(tenant_id,task_id,subject_id,title,owner_identity_id) VALUES($1,$2,$3,'Call',$4)",[V.T,randomUUID(),lead,V.A]),TERMINAL,'task on a retained lead');
  await assert.rejects(()=>V.q('UPDATE leads SET expected_value_cents=2 WHERE lead_id=$1',[lead]),TERMINAL,'retained lead');
  await scan(kept);
 });
 await t.test('startup refuses a runtime role that may not run the new merge',async()=>{
  await startup(f);
  await f.owner.withAdminSession(x=>x.query(`REVOKE EXECUTE ON FUNCTION ${MERGE_V2} FROM ${identifier(runtime)}`));
  await assert.rejects(()=>startup(f),/wimblo_crm_merge_review_v2[^]*wimblo_crm_merge_commit_v2[^]*required execute missing/);
  await f.owner.withAdminSession(x=>x.query(`GRANT EXECUTE ON FUNCTION ${MERGE_V2} TO ${identifier(runtime)}`));
  await startup(f);
 });
 await L.setup();
 const [a,b,c,stranger]=[await person('A'),await person('B'),await person('C'),await person('Stranger')];
 const ctx={};

 await t.test('two donors with money merge; no money row changes',async()=>{
  ctx.pa=await pledge(a,1000);ctx.ga=await gift(a,400,{pledge:ctx.pa});ctx.gb=await gift(b,300);ctx.ea=await gift(a,70,{type:'employee_giving',method:'payroll'});ctx.eb=await gift(b,80,{type:'employee_giving',method:'payroll'});
  ctx.ra=await annual(a,[[ctx.ea,70]],null,'00000000-0000-4000-8000-000000000001');ctx.sa=await statement(a,[[ctx.ga,400]]);ctx.sb=await statement(b,[[ctx.gb,300]]);
  ctx.contact=await contact(a,'a@example.invalid');
  ctx.task=randomUUID();await q("INSERT INTO crm_tasks(tenant_id,task_id,subject_id,title,owner_identity_id) VALUES($1,$2,$3,'Call',$4)",[T,ctx.task,a,A]);
  ctx.relationship=randomUUID();await q("INSERT INTO relationships(tenant_id,relationship_id,from_party_id,to_party_id,type,effective_from) VALUES($1,$2,$3,$4,'other','2025-01-01')",[T,ctx.relationship,a,stranger]);
  await q("UPDATE relationships SET status='ended',effective_to='2025-02-01',version=version+1 WHERE relationship_id=$1",[ctx.relationship]);
  await profile(a,['Major','Board'],['News']);await profile(b,['board']);
  const before=await money(),key=randomUUID(),m=await merge(a,b,key);
  assert.deepEqual(await money(),before);ctx.key=key;ctx.m=m;
  assert.equal(m.policy_version,'history-v2');
  assert.deepEqual((await q('SELECT tags,lists,version FROM crm_party_profiles WHERE party_id=$1',[b]))[0],{tags:['board','Major'],lists:['News'],version:2});
  assert.deepEqual(await group(a),[b,a]);
 });
 await t.test('a survivor gift counts against the retained pledge; a stranger and one cent too much are refused',async()=>{
  await gift(b,500,{pledge:ctx.pa});
  await assert.rejects(()=>gift(stranger,10,{pledge:ctx.pa}),code('23514'));
  await assert.rejects(()=>gift(b,101,{pledge:ctx.pa}),code('23514'));
  await gift(b,100,{pledge:ctx.pa});
 });
 await t.test('a voided or refunded gift cannot name another donor\'s pledge',async()=>{
  const PLEDGE=code('23514','fundraising_gift_pledge_capacity');
  const closed=(status,pledgeId)=>tx(async s=>{const id=randomUUID();await s.query("INSERT INTO fundraising_gifts(tenant_id,gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,pledge_id,status,status_reason,refund_date,recorded_by_identity_id) VALUES($1,$2,$3,'2025-03-01',10,'USD','cash','check',$4,$5,'x',$6,$7)",[T,id,stranger,pledgeId,status,status==='refunded'?'2025-04-01':null,A]);await s.query("INSERT INTO fundraising_gift_allocations VALUES($1,$2,$3,10,'USD')",[T,id,L.des]);return id;});
  for(const status of ['voided','refunded']){
   await assert.rejects(()=>closed(status,ctx.pa),PLEDGE,`${status} insert`);
   const id=await closed(status,null);
   await assert.rejects(()=>q('UPDATE fundraising_gifts SET pledge_id=$2,version=version+1 WHERE gift_id=$1',[id,ctx.pa]),PLEDGE,`${status} update`);
  }
 });
 await t.test('new work on the retained person is refused and existing records continue',async()=>{
  await assert.rejects(()=>gift(a,10),TERMINAL);await assert.rejects(()=>pledge(a,10),TERMINAL);
  await assert.rejects(()=>contact(a,'n@example.invalid'),TERMINAL);
  await assert.rejects(()=>q("INSERT INTO relationships(tenant_id,relationship_id,from_party_id,to_party_id,type,effective_from) VALUES($1,$2,$3,$4,'other','2025-03-01')",[T,randomUUID(),a,c]),TERMINAL);
  await assert.rejects(()=>q("UPDATE relationships SET status='active',effective_to=NULL,version=version+1 WHERE relationship_id=$1",[ctx.relationship]),TERMINAL);
  await assert.rejects(()=>q("INSERT INTO crm_tasks(tenant_id,task_id,subject_id,title,owner_identity_id) VALUES($1,$2,$3,'New',$4)",[T,randomUUID(),a,A]),TERMINAL);
  await assert.rejects(()=>q("INSERT INTO crm_notes(tenant_id,note_id,subject_id,title) VALUES($1,$2,$3,'New')",[T,randomUUID(),a]),TERMINAL);
  await assert.rejects(()=>q("UPDATE people SET first_name='X' WHERE party_id=$1",[a]),TERMINAL);
  await assert.rejects(()=>q('DELETE FROM people WHERE party_id=$1',[a]));
  await assert.rejects(()=>q("UPDATE crm_party_profiles SET tags='{x}',version=version+1,updated_by_identity_id=$2 WHERE party_id=$1",[a,A]),TERMINAL);
  await assert.rejects(()=>q("UPDATE parties SET display_name='X' WHERE party_id=$1",[a]),TERMINAL);
  await assert.rejects(()=>q('UPDATE crm_subjects SET version=version+1 WHERE party_id=$1',[a]),TERMINAL);
  // Moving any row onto the retained person. The survivor's row names no retained person before the change.
  const theirs=await contact(b,'b@example.invalid');
  await assert.rejects(()=>q('UPDATE contact_points SET party_id=$2,version=version+1 WHERE contact_id=$1',[theirs,a]),TERMINAL);
  await q("UPDATE contact_points SET display_value='A@example.invalid',version=version+1 WHERE contact_id=$1",[ctx.contact]);
  // Nothing moves away from a retained person either.
  await assert.rejects(()=>q('UPDATE fundraising_gifts SET party_id=$2,pledge_id=NULL,version=version+1 WHERE gift_id=$1',[ctx.ea,b]),TERMINAL,'gift moved away');
  await assert.rejects(()=>q('UPDATE contact_points SET party_id=$2,version=version+1 WHERE contact_id=$1',[ctx.contact,b]),TERMINAL,'contact moved away');
  await assert.rejects(()=>q('UPDATE crm_tasks SET subject_id=$2,version=version+1 WHERE task_id=$1',[ctx.task,b]),TERMINAL,'task moved away');
  await q("UPDATE crm_tasks SET title='Called',version=version+1 WHERE task_id=$1",[ctx.task]);
  await q("INSERT INTO crm_task_events(tenant_id,event_id,task_id,subject_id,action,actor_identity_id,details,occurred_at) VALUES($1,$2,$3,$4,'updated',$5,'{}',now())",[T,randomUUID(),ctx.task,a,A]);
  await q("INSERT INTO party_events(tenant_id,event_id,target_type,target_id,action,actor_identity_id,details,at) VALUES($1,$2,'contact',$3,'contact.updated',$4,'{}',now())",[T,randomUUID(),ctx.contact,A]);
  await assert.rejects(()=>q("INSERT INTO party_events(tenant_id,event_id,target_type,target_id,action,actor_identity_id,details,at) VALUES($1,$2,'party',$3,'party.updated',$4,'{}',now())",[T,randomUUID(),a,A]),TERMINAL);
  await q("UPDATE fundraising_pledges SET status='paused',version=version+1 WHERE pledge_id=$1",[ctx.pa]);
  await q("INSERT INTO fundraising_events(tenant_id,event_id,target_type,target_id,action,actor_identity_id,details,at) VALUES($1,$2,'pledge',$3,'pledge.updated',$4,'{}',now())",[T,randomUUID(),ctx.pa,A]);
 });
 await t.test('new tasks and notes continue on a retained lead',async()=>{
  const [s,d]=[await person('Lead source'),await person('Lead target')],pipeline=randomUUID(),stage=randomUUID(),lead=randomUUID();
  await q("INSERT INTO pipelines(tenant_id,pipeline_id,name) VALUES($1,$2,'Sales')",[T,pipeline]);
  await q("INSERT INTO pipeline_stages(tenant_id,stage_id,pipeline_id,name,kind,position,probability) VALUES($1,$2,$3,'Open','open',1,10)",[T,stage,pipeline]);
  await q("INSERT INTO leads(tenant_id,lead_id,party_id,pipeline_id,stage_id,source,expected_value_cents,currency,probability,expected_close_date) VALUES($1,$2,$3,$4,$5,'web',1,'USD',10,'2030-01-01')",[T,lead,s,pipeline,stage]);
  await q("INSERT INTO crm_subjects(tenant_id,subject_id,subject_type,lead_id) VALUES($1,$2,'lead',$2)",[T,lead]);
  await merge(s,d);
  await q("INSERT INTO crm_tasks(tenant_id,task_id,subject_id,title,owner_identity_id) VALUES($1,$2,$3,'Follow up',$4)",[T,randomUUID(),lead,A]);
  await q("INSERT INTO crm_notes(tenant_id,note_id,subject_id,title) VALUES($1,$2,$3,'Note')",[T,randomUUID(),lead]);
  await assert.rejects(()=>q('UPDATE leads SET party_id=$2 WHERE lead_id=$1',[lead,a]),TERMINAL);
  await assert.rejects(()=>q('UPDATE leads SET party_id=$2 WHERE lead_id=$1',[lead,d]),TERMINAL,'lead moved away');
 });
 await t.test('annual receipts: the survivor covers the group; the retained person only by replacement',async()=>{
  await assert.rejects(()=>annual(a,[[ctx.ea,70]]),TERMINAL);
  await annual(a,[[ctx.ea,70]],ctx.ra,'ffffffff-ffff-4fff-8fff-ffffffffffff');
  await annual(b,[[ctx.eb,80],[ctx.ea,70]]);
  const x=await gift(stranger,5,{type:'employee_giving',method:'payroll'});
  await assert.rejects(()=>annual(b,[[x,5]]),code('23514'));
 });
 await t.test('statements: an earlier record\'s statement must be voided first',async()=>{
  await assert.rejects(()=>statement(a,[[ctx.ga,400]]),TERMINAL);
  const voided=id=>q("UPDATE fundraising_giving_statements SET status='voided',voided_by_identity_id=$2,voided_at=now(),void_reason_code='other',void_note='x' WHERE statement_id=$1",[id,A]);
  await voided(ctx.sb);
  await assert.rejects(()=>statement(b,[[ctx.ga,400],[ctx.gb,300]]),code('23505','giving_statement_group_issued'));
  await voided(ctx.sa);await statement(b,[[ctx.ga,400],[ctx.gb,300]]);
  await assert.rejects(()=>statement(stranger,[[ctx.ga,400]]),code('23514'));
 });
 await t.test('a retained person\'s receipt can be voided and the gift refunded',async()=>{
  const [s,d]=[await person('Refund source'),await person('Refund target')],g=await gift(s,900),receipt=randomUUID();
  await q("INSERT INTO fundraising_receipts(tenant_id,receipt_id,gift_id,party_id,profile_version,snapshot,snapshot_sha256,monetary_cents,currency,prepared_by_identity_id) VALUES($1,$2,$3,$4,1,'{\"policy\":{\"version\":1}}',$5,900,'USD',$6)",[T,receipt,g,s,H,A]);
  await q("UPDATE fundraising_receipts SET status='issued',receipt_number='R-1',issue_date='2025-03-02',issue_channel='print',printed=true,hand_signed=true,issued_by_identity_id=$2,version=version+1 WHERE receipt_id=$1",[receipt,A]);
  await merge(s,d);
  await q("UPDATE fundraising_receipts SET status='voided',void_reason='wrong',voided_by_identity_id=$2,version=version+1 WHERE receipt_id=$1",[receipt,A]);
  const repository=createFundraisingRepository({tenantPool:f.tenantPool});
  const version=(await q('SELECT version FROM fundraising_gifts WHERE gift_id=$1',[g]))[0].version;
  await repository.refundGift({tenantId:T,actorIdentityId:A,giftId:g,expectedVersion:version,reason:'Refunded after the merge',refundDate:'2025-04-01'});
  assert.deepEqual((await q('SELECT party_id,status,amount_cents::int FROM fundraising_gifts WHERE gift_id=$1',[g]))[0],{party_id:s,status:'refunded',amount_cents:900});
  assert.equal((await q('SELECT count(*)::int n FROM fundraising_gift_adjustments WHERE gift_id=$1',[g]))[0].n,1);
 });
 await t.test('a grant accepts a survivor gift when its funder was merged',async()=>{
  const [s,d,x]=[(await w.organization('Funder')).partyId,(await w.organization('Funder again')).partyId,(await w.organization('Unrelated')).partyId],grant=randomUUID();
  await q("INSERT INTO grant_applications(tenant_id,grant_id,funder_party_id,name,currency,requested_cents,application_deadline,created_by_identity_id) VALUES($1,$2,$3,'Grant','USD',1000,'2030-01-01',$4)",[T,grant,s,A]);
  const earlier=await gift(s,40,{type:'grant'});await merge(s,d);
  const link=(g,amount)=>q("INSERT INTO grant_gift_links(tenant_id,link_id,grant_id,currency,gift_id,amount_cents_at_link,gift_date_at_link,linked_by_identity_id) VALUES($1,$2,$3,'USD',$4,$5,'2025-03-01',$6)",[T,randomUUID(),grant,g,amount,A]);
  await link(await gift(d,50,{type:'grant'}),50);await link(earlier,40);
  const unrelated=await gift(x,60,{type:'grant'});
  await assert.rejects(()=>link(unrelated,60),code('23514','grant_gift_snapshot_current'));
 });
 await t.test('blockers: relationship across groups, deceased, self, foreign person, merged person',async()=>{
  const rel=randomUUID();await q("INSERT INTO relationships(tenant_id,relationship_id,from_party_id,to_party_id,type,effective_from) VALUES($1,$2,$3,$4,'partner','2025-01-01')",[T,rel,b,c]);
  assert.deepEqual((await review(b,c)).blockers,['RELATIONSHIP_ACTIVE']);
  await q("UPDATE relationships SET status='ended',effective_to='2025-02-01',version=version+1 WHERE relationship_id=$1",[rel]);
  await q('UPDATE people SET is_deceased=true WHERE party_id=$1',[stranger]);assert.deepEqual((await review(stranger,c)).blockers,['DECEASED_MISMATCH']);
  assert.equal((await review(c,c)).eligible,false);
  const foreign=await O.person('Foreign'),crossed=await review(c,foreign);assert.equal(crossed.eligible,false);assert.equal(crossed.target_snapshot,null);
  assert.ok((await review(a,c)).blockers.includes('NOT_ACTIVE'));
 });
 await t.test('more than 50 combined tags or lists block the merge',async()=>{
  for(const kind of ['tags','lists']){
   const [s,d]=[await person('Full source'),await person('Full target')],names=prefix=>Array.from({length:30},(_,i)=>`${prefix}${i}`);
   await profile(s,kind==='tags'?names('s'):[],kind==='lists'?names('s'):[]);await profile(d,kind==='tags'?names('d'):[],kind==='lists'?names('d'):[]);
   const r=await review(s,d);assert.deepEqual(r.blockers,['PROFILE_LIMIT']);
   await assert.rejects(()=>commit(r),code('23505','crm_merge_stale_review'));
  }
 });
 await t.test('replay, reused key, forged and stale reviews, forged SQL and tenant isolation',async()=>{
  const replay=await commit({},ctx.key);assert.equal(replay.merge_id,ctx.m.merge_id);
  await assert.rejects(()=>q(COMMIT,[randomUUID(),'{}',reason,ctx.key,H2,H2]),code('23505'));
  const r=await review(b,c);
  await assert.rejects(()=>commit({...r,source_snapshot:{...r.source_snapshot,party:{...r.source_snapshot.party,display_name:'forged'}}}),code('23505','crm_merge_stale_review'));
  await q("UPDATE people SET first_name='Changed' WHERE party_id=$1",[c]);
  await assert.rejects(()=>commit(r),code('23505','crm_merge_stale_review'));
  await assert.rejects(()=>q('INSERT INTO crm_party_merges SELECT * FROM crm_party_merges'),code('42501'));
  await assert.rejects(()=>q("UPDATE parties SET status='merged',version=version+1 WHERE party_id=$1",[stranger]),code('23514'));
  await merge(b,c);
  assert.deepEqual(await group(a),[c,b,a]);assert.deepEqual(await group(c),[c,b,a]);
  await assert.rejects(()=>merge(c,a),/NOT_ACTIVE/);
  assert.deepEqual(await O.group(a),[a]);
  await assert.rejects(()=>q('SELECT * FROM public.wimblo_crm_party_survivors()'),code('42501'));
  assert.equal((await survivorsOf(other.tenantId)).length,0);
  assert.deepEqual((await survivorsOf(T)).filter(x=>[a,b].includes(x.party_id)).map(x=>x.survivor_party_id),[c,c]);
  await merge(await person('Replayed later'),c);
  ctx.gc=await gift(c,1);
  await assert.rejects(()=>gift(b,1),TERMINAL);
  assert.deepEqual((await q('SELECT count(*)::int n,sum(amount_cents)::int total FROM fundraising_gifts WHERE party_id=ANY(public.wimblo_crm_party_group($1))',[a]))[0],{n:7,total:400+300+70+80+500+100+1});
 });
 await t.test('a gift waiting behind a merge is refused and leaves nothing behind',async()=>{
  const [x,y]=[await person('X'),await person('Y')],r=await review(x,y),go=deferred(),held=deferred();
  const merging=tx(async s=>{await s.query(COMMIT,[randomUUID(),JSON.stringify(r),reason,randomUUID(),H,H2]);held.resolve();await go.promise;});
  await held.promise;const waiting=gift(x,55).then(()=>null,error=>error);
  try{await f.waitBlocked('');}finally{go.resolve();}
  await merging;assert.ok(TERMINAL(await waiting));
  assert.equal((await q('SELECT count(*)::int n FROM fundraising_gifts WHERE party_id=$1',[x]))[0].n,0);
 });
 await t.test('a gift that takes the lock before the merge stays with the retained person',async()=>{
  const [x,y]=[await person('Early'),await person('Late')],r=await review(x,y),go=deferred(),held=deferred(),id=randomUUID();
  const giving=tx(async s=>{await s.query("INSERT INTO fundraising_gifts(tenant_id,gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,recorded_by_identity_id) VALUES($1,$2,$3,'2025-03-01',33,'USD','cash','check',$4)",[T,id,x,A]);await s.query("INSERT INTO fundraising_gift_allocations VALUES($1,$2,$3,33,'USD')",[T,id,L.des]);held.resolve();await go.promise;});
  await held.promise;const merging=commit(r);
  // Tenant writes queue at the write gate, so the merge waits there rather than on a row.
  try{await f.waitBlocked('');}finally{go.resolve();}
  await giving;await merging;
  assert.equal((await q('SELECT party_id FROM fundraising_gifts WHERE gift_id=$1',[id]))[0].party_id,x);
  assert.deepEqual(await group(x),[y,x]);
 });
 await t.test('merging into an inactive person is refused',async()=>{
  const [x,y]=[await person('Into source'),await person('Into inactive')];
  await q("UPDATE parties SET status='inactive',version=version+1 WHERE party_id=$1",[y]);
  const r=await review(x,y);assert.deepEqual(r.blockers,['NOT_ACTIVE']);assert.equal(r.eligible,false);
  await assert.rejects(()=>commit(r),code('23505','crm_merge_stale_review'));
 });
 await t.test('a different audit record already under the merge key stops the merge',async()=>{
  const world=await f.world(),R=ledger(f,world),[s,d]=[await R.person('Forged source'),await R.person('Forged target')];
  const r=await R.review(s,d),mergeId=randomUUID();
  await R.q("SELECT wimblo_platform.append_sensitive_audit($1,'party.merge.committed','party',$2,'{\"reason\":\"not what happened\"}')",[mergeId,s]);
  const before=await f.snapshot(R.T);
  await assert.rejects(()=>R.q(COMMIT,[mergeId,JSON.stringify(r),reason,randomUUID(),H,H2]),code('23505','crm_merge_audit_conflict'));
  assert.deepEqual(await f.snapshot(R.T),before);
 });
 await t.test('opposite merges have one winner; A into B racing B into C has one winner and then chains or refuses',async()=>{
  const [p,o]=[await person('P'),await person('O')],forward=await review(p,o),reverse=await review(o,p);
  const both=await Promise.allSettled([commit(forward),commit(reverse)]);assert.equal(both.filter(v=>v.status==='fulfilled').length,1);
  const [x,y,z]=[await person('X1'),await person('Y1'),await person('Z1')],first=await review(x,y),second=await review(y,z);
  const race=await Promise.allSettled([commit(first),commit(second)]);
  assert.equal(race.filter(v=>v.status==='fulfilled').length,1,race.map(v=>v.reason?.message).join(' / '));
  assert.ok(code('23505','crm_merge_stale_review')(race.find(v=>v.status==='rejected').reason));
  if(race[0].status==='fulfilled'){await merge(y,z);assert.deepEqual(await group(x),[z,y,x]);}
  else{assert.deepEqual((await review(x,y)).blockers,['NOT_ACTIVE']);assert.deepEqual(await group(x),[x]);assert.deepEqual(await group(y),[z,y]);}
 });
 await t.test('an annual receipt racing a merge: no deadlock and one valid order',async()=>{
  const race=async mergeFirst=>{
   const [s,d]=[await person('Receipt source'),await person('Receipt target')],g=await gift(s,15,{type:'employee_giving',method:'payroll'}),r=await review(s,d);
   const issue=()=>annual(s,[[g,15]]),run=()=>commit(r);
   const outcomes=await Promise.allSettled(mergeFirst?[run(),issue()]:[issue(),run()]);
   const [receipt,merged]=mergeFirst?[outcomes[1],outcomes[0]]:outcomes;
   assert.equal(merged.status,'fulfilled',merged.reason?.message);
   if(receipt.status==='rejected')assert.ok(TERMINAL(receipt.reason),receipt.reason.message);
   const rows=await q('SELECT count(*)::int n FROM fundraising_annual_receipts WHERE party_id=$1',[s]);
   assert.equal(rows[0].n,receipt.status==='fulfilled'?1:0);
  };
  for(const mergeFirst of [true,false,true,false])await race(mergeFirst);
  // The other order, held open: the receipt waits behind the merge and is refused whole.
  const [s,d]=[await person('Held source'),await person('Held target')],g=await gift(s,15,{type:'employee_giving',method:'payroll'}),r=await review(s,d),go=deferred(),held=deferred();
  const merging=tx(async session=>{await session.query(COMMIT,[randomUUID(),JSON.stringify(r),reason,randomUUID(),H,H2]);held.resolve();await go.promise;});
  await held.promise;const waiting=annual(s,[[g,15]]).then(()=>null,error=>error);
  try{await f.waitBlocked('');}finally{go.resolve();}
  await merging;assert.ok(TERMINAL(await waiting));
  assert.equal((await q('SELECT count(*)::int n FROM fundraising_annual_receipt_gifts WHERE gift_id=$1',[g]))[0].n,0);
 });
 await t.test('recognition: no soft credit to the giver, no second credit for one person, withdrawal works',async()=>{
  const [m1,n1]=[await person('M'),await person('N')];
  const version=(await q('SELECT version FROM fundraising_gifts WHERE gift_id=$1',[ctx.gc]))[0].version;
  const recognise=(revision,id,action,party,kind,g=ctx.gc,expected=version)=>q('INSERT INTO fundraising_recognition_events(tenant_id,gift_id,revision,recognition_id,request_id,actor_identity_id,action,party_id,kind,reason,expected_gift_version) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',[T,g,revision,id,randomUUID(),A,action,party,kind,action==='withdraw'?'x':null,expected]);
  const id=randomUUID();await recognise(1,id,'grant',m1,'soft_credit');await merge(m1,n1);
  await assert.rejects(()=>recognise(2,randomUUID(),'grant',n1,'soft_credit'),code('23505'));
  await assert.rejects(()=>recognise(2,randomUUID(),'grant',m1,'in_honor'),error=>code('23514')(error)&&/eligible gift and party/.test(error.message));
  await recognise(2,id,'withdraw',m1,'soft_credit');await recognise(3,randomUUID(),'grant',n1,'soft_credit');
  const own=await gift(n1,5);await merge(n1,c);
  await assert.rejects(()=>recognise(1,randomUUID(),'grant',c,'soft_credit',own,1),code('23514'));
  // The row stays after the merge made it point at the giver; a later slice counts it once.
  assert.equal((await q("SELECT count(*)::int n FROM fundraising_recognition_events e JOIN fundraising_gifts g USING(tenant_id,gift_id) WHERE e.party_id=$1 AND e.kind='soft_credit' AND public.wimblo_crm_same_person(e.party_id,g.party_id)",[n1]))[0].n,1);
 });
 await t.test('a person marked merged without a ledger row stays fully refused',async()=>{
  const [s,d]=[await person('Legacy'),await person('Real')],held=await contact(s,'legacy@example.invalid');await merge(await person('Other'),d);
  await f.owner.withTransaction(T,async session=>{
   await session.query('ALTER TABLE parties DISABLE TRIGGER crm_merge_party_guard');
   await session.query("UPDATE parties SET status='merged',version=version+1 WHERE tenant_id=$1 AND party_id=$2",[T,s]);
   await session.query('ALTER TABLE parties ENABLE TRIGGER crm_merge_party_guard');
  });
  await assert.rejects(()=>q("UPDATE contact_points SET display_value='X@example.invalid',version=version+1 WHERE contact_id=$1",[held]),TERMINAL);
  // Undo, so the backup below holds only merges with receipts.
  await f.owner.withTransaction(T,async session=>{
   await session.query('ALTER TABLE parties DISABLE TRIGGER crm_merge_party_guard');
   await session.query("UPDATE parties SET status='active' WHERE tenant_id=$1 AND party_id=$2",[T,s]);
   await session.query('ALTER TABLE parties ENABLE TRIGGER crm_merge_party_guard');
  });
 });
 await t.test('resolveParty and the database group agree on random chains',async()=>{
  const world=await f.world(),R=ledger(f,world),people=[];for(let i=0;i<9;i++)people.push(await R.person(`Random ${i}`));
  let seed=Number(process.env.MERGE_SEED||20261226);const next=n=>(seed=(seed*48271)%2147483647)%n;
  const active=[...people];
  for(let step=0;step<7;step++){
   const source=active.splice(next(active.length),1)[0];await R.merge(source,active[next(active.length)]);
   await R.tx(async s=>{for(const id of people){
    const found=await resolveParty(s,R.T,id),{rows:[{g}]}=await s.query('SELECT public.wimblo_crm_party_group($1) g',[id]);
    assert.equal(found.survivorId,g[0]);assert.deepEqual([...found.ids].sort(),[...g].sort());
   }});
  }
  const survivors=await survivorsOf(R.T);assert.equal(survivors.length,7);
  for(const row of survivors)assert.equal(row.survivor_party_id,(await R.group(row.party_id))[0]);
 });
 await t.test('an audit failure rolls back everything',async()=>{
  const world=await f.world(),R=ledger(f,world),[s,d]=[await R.person('Audit source'),await R.person('Audit target')];
  await R.profile(s,['One']);await R.profile(d,['Two']);
  const r=await R.review(s,d),before=await f.snapshot(R.T);
  await f.owner.withAdminSession(async session=>{
   await session.query("CREATE FUNCTION merge_test_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Synthetic merge audit unavailable'; END $$");
   await session.query('CREATE TRIGGER merge_test_audit_failure BEFORE INSERT ON wimblo_platform.sensitive_audit FOR EACH ROW EXECUTE FUNCTION merge_test_audit_failure()');
  });
  try{await assert.rejects(()=>R.commit(r),/Synthetic merge audit unavailable/);assert.deepEqual(await f.snapshot(R.T),before);}
  finally{await f.owner.withAdminSession(async session=>{await session.query('DROP TRIGGER merge_test_audit_failure ON wimblo_platform.sensitive_audit');await session.query('DROP FUNCTION merge_test_audit_failure()');});}
 });
 await t.test('a revoked actor, a viewer and a suspended Core workspace are refused',async()=>{
  for(const scenario of ['revoked','viewer','suspended-core']){
   const world=await f.world(),R=ledger(f,world),[s,d]=[await R.person('Refused source'),await R.person('Refused target')],r=await R.review(s,d);
   let actor=R;
   if(scenario==='revoked')await f.owner.withAdminSession(session=>session.query("UPDATE wimblo_platform.memberships SET status='suspended',version=version+1 WHERE tenant_id=$1 AND identity_id=$2",[R.T,R.A]));
   if(scenario==='viewer')actor=ledger(f,{...world,identityId:world.viewerId});
   if(scenario==='suspended-core')await f.owner.withTransaction(R.T,session=>session.query("UPDATE wimblo_platform.tenant_modules SET state='suspended',version=version+1 WHERE tenant_id=$1 AND module_key='core'",[R.T]));
   const before=await f.snapshot(R.T);
   await assert.rejects(()=>actor.review(s,d),error=>error.status===403,`${scenario} review`);
   await assert.rejects(()=>actor.commit(r),error=>error.status===403,`${scenario} commit`);
   assert.deepEqual(await f.snapshot(R.T),before);
  }
 });
 await t.test('a damaged lineage loop raises',async()=>{
  const [l1,l2]=[await person('L1'),await person('L2')];
  await f.owner.withAdminSession(async s=>{await s.query('BEGIN');try{
   await s.query("SELECT set_config('wimblo.tenant_id',$1,true)",[T]);
   const insert=(x,y)=>s.query("INSERT INTO crm_party_merges SELECT (jsonb_populate_record(NULL::crm_party_merges,to_jsonb(m)||jsonb_build_object('merge_id',gen_random_uuid(),'source_party_id',$1::text,'target_party_id',$2::text,'idempotency_key',gen_random_uuid()))).* FROM crm_party_merges m WHERE tenant_id=$3 LIMIT 1",[x,y,T]);
   await insert(l1,l2);await insert(l2,l1);
   await assert.rejects(()=>s.query('SELECT public.wimblo_crm_party_group($1)',[l1]),error=>/lineage contains a loop/.test(error.message));
  }finally{await s.query('ROLLBACK');}});
 });
 await t.test('a group read of gifts uses the person index',async()=>{
  const plan=await tx(async s=>{await s.query('SET LOCAL enable_seqscan=off');return (await s.query('EXPLAIN SELECT * FROM fundraising_gifts WHERE tenant_id=$1 AND party_id=ANY($2::uuid[])',[T,[a,b,c]])).rows.map(r=>r['QUERY PLAN']).join('\n');});
  assert.match(plan,/fundraising_gifts_party/);
 });
 await t.test('the whole history restores equal, with old and new merges; damaged backups are refused',async()=>{
  // One merge under the old policy, later merged again under the new one. The survivor c has received several people.
  const old=await w.pair(),next=await person('After old');
  await w.oldMerge(old);await merge(old.target.partyId,next);await merge(next,c);
  const policies=(await q('SELECT policy_version p,count(*)::int n FROM crm_party_merges GROUP BY 1 ORDER BY 1'));
  assert.equal(policies.find(x=>x.p==='unreferenced-v1').n,1);
  assert.ok((await q('SELECT count(*)::int n FROM crm_party_merges WHERE target_party_id=$1',[c]))[0].n>=4);
  const restore=await backup(f,T),{dump,target}=restore;
  for(const [kind,expected] of [['cycle',/identities or versions/],['source-version',/identities or versions/],['profile',/profile changed/],['drop-middle',/no matching receipt/],['pledge-donor',/A pledge gift must match donor/]]){
   const d=structuredClone(dump),list=d.tenantData.crm_party_merges,ab=list.find(x=>x.source_party_id===a),bc=list.find(x=>x.source_party_id===b);
   if(kind==='cycle')ab.created_at=bc.created_at;
   if(kind==='source-version')d.tenantData.parties.find(x=>x.party_id===a).display_name='tampered';
   if(kind==='profile')d.tenantData.crm_party_profiles.find(x=>x.party_id===a).tags=['tampered'];
   if(kind==='drop-middle')d.tenantData.crm_party_merges=list.filter(x=>x!==bc);
   if(kind==='pledge-donor')d.tenantData.fundraising_gifts.find(x=>x.status==='refunded'&&x.party_id!==stranger).pledge_id=ctx.pa;
   await assert.rejects(()=>target.importTenant(d),expected,kind);
  }
  await restoresEqual(restore);
 });
 await t.test('an annual receipt across a merged pair can be issued',async()=>{
  const world=await f.world(),R=ledger(f,world);await R.setup();
  const [s,d]=[await R.person('Issue source'),await R.person('Issue target')],payroll={type:'employee_giving',method:'payroll'},early=await R.gift(s,70,payroll),late=await R.gift(d,80,payroll);
  await R.merge(s,d);
  const across=await R.annual(d,[[late,80],[early,70]]);
  await R.q("UPDATE fundraising_annual_receipts SET status='issued',receipt_number='R-PAIR',issue_date='2026-01-15',issue_channel='print',printed=true,hand_signed=true,issued_by_identity_id=$2,version=version+1 WHERE annual_receipt_id=$1",[across,R.A]);
  assert.equal((await R.q('SELECT status FROM fundraising_annual_receipts WHERE annual_receipt_id=$1',[across]))[0].status,'issued');
 });
});

test('a version 80 database with an old merge and money upgrades without rewriting a row',async t=>{
 const f=await fixture(t,{upTo:80});
 const w=await f.world(),L=ledger(f,w);await L.setup();
 const pair=await w.pair(),survivor=pair.target.partyId;
 await w.oldMerge(pair);
 const pledged=await L.pledge(survivor,1000),given=await L.gift(survivor,250,{pledge:pledged});
 await L.annual(survivor,[[await L.gift(survivor,70,{type:'employee_giving',method:'payroll'}),70]]);await L.statement(survivor,[[given,250]]);
 const rows=async()=>({...await L.money(),...await f.snapshot(L.T)});
 const before=await rows();
 await f.owner.withAdminSession(async s=>{
  assert.equal((await applyMigrations(s)).currentVersion,115);
  for(const grant of applicationRoleGrants(await runtimeName(f)))await s.query(grant);
 });
 assert.deepEqual(await rows(),before);
 assert.equal((await f.owner.withAdminSession(s=>s.query('SELECT public.wimblo_crm_merge_inventory_ok() ok'))).rows[0].ok,true);
 const constraints=(await f.owner.withAdminSession(s=>s.query("SELECT conname,convalidated FROM pg_constraint WHERE conname IN('fundraising_gifts_pledge_fkey','fundraising_gifts_tenant_id_pledge_id_party_id_fkey','fundraising_pledges_tenant_id_pledge_id_party_id_key')"))).rows;
 assert.deepEqual(constraints,[{conname:'fundraising_gifts_pledge_fkey',convalidated:true}]);
 const final=await L.person('Final survivor'),money=await L.money();
 await L.merge(survivor,final);
 assert.deepEqual(await L.money(),money);
 assert.deepEqual(await L.group(pair.source.partyId),[final,survivor,pair.source.partyId]);
 await L.gift(final,100,{pledge:pledged});
});
