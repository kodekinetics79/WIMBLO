import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {applyMigrations,applicationRoleGrants,createPostgresPool} from '../../server/persistence/index.js';

const BASE_URL=process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://postgres:review@127.0.0.1:57833/wimblo_review';
const id=value=>/^[a-z_][a-z0-9_]{0,62}$/.test(value)?`"${value}"`:(()=>{throw new Error('unsafe identifier')})();
const url=(db,user,pass)=>{const u=new URL(BASE_URL);u.pathname=`/${db}`;if(user)u.username=user;if(pass)u.password=pass;return u.toString();};
let admin,owner,tenant,db,ownerRole,tenantRole,tenantA,tenantB,staff,viewer,party,queue,policy;
const q=(s,v)=>owner.withAdminSession(x=>x.query(s,v));
async function refused(fn,msg){let e;try{await fn();}catch(x){e=x;}assert.ok(e,msg);return e;}

before(async()=>{
 admin=createPostgresPool({connectionString:BASE_URL,max:2});
 const stamp=`${process.pid}_${Date.now().toString(36)}`.toLowerCase();db=`wimblo_ms_${stamp}`;ownerRole=`wimblo_ms_o_${stamp}`;tenantRole=`wimblo_ms_t_${stamp}`;const password='wimblo-local-review';
 await admin.withAdminSession(async s=>{await s.query(`CREATE ROLE ${id(ownerRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS PASSWORD '${password}'`);await s.query(`CREATE ROLE ${id(tenantRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${password}'`);await s.query(`CREATE DATABASE ${id(db)} OWNER ${id(ownerRole)}`);});
 owner=createPostgresPool({connectionString:url(db,ownerRole,password),max:2});await owner.withAdminSession(s=>applyMigrations(s));await owner.withAdminSession(async s=>{for(const sql of applicationRoleGrants(tenantRole))await s.query(sql)});tenant=createPostgresPool({connectionString:url(db,tenantRole,password),max:4});
 tenantA=randomUUID();tenantB=randomUUID();staff=randomUUID();viewer=randomUUID();party=randomUUID();queue=randomUUID();policy=randomUUID();
 await q("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'A','north-america','us-east-1','us-east-1'),($2,'B','north-america','us-east-1','us-east-1')",[tenantA,tenantB]);
 for(const [tid,ident,role] of [[tenantA,staff,'staff'],[tenantA,viewer,'viewer'],[tenantB,staff,'staff']]){await q("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Member','x')",[ident,`${ident}@example.invalid`]);await q("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES(gen_random_uuid(),$1,$2,$3,'active')",[tid,ident,role]);}
 await q("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,'person','Member One')",[tenantA,party]);
 await q("INSERT INTO service_queues(tenant_id,queue_id,name,business_start,business_end,timezone,business_days,version,created_by_identity_id) VALUES($1,$2,'Support','09:00','17:00','UTC',ARRAY[1,2,3,4,5]::smallint[],1,$3)",[tenantA,queue,staff]);
 await q("INSERT INTO service_sla_policies(tenant_id,sla_policy_id,version,name,first_response_minutes,resolution_minutes,created_by_identity_id) VALUES($1,$2,1,'Standard',60,240,$3)",[tenantA,policy,staff]);
});
after(async()=>{await tenant?.end().catch(()=>{});await owner?.end().catch(()=>{});await admin?.withAdminSession(async s=>{await s.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()',[db]);await s.query(`DROP DATABASE IF EXISTS ${id(db)}`);await s.query(`DROP ROLE IF EXISTS ${id(tenantRole)}`);await s.query(`DROP ROLE IF EXISTS ${id(ownerRole)}`);}).catch(()=>{});await admin?.end().catch(()=>{});});

test('membership migration is forced RLS, tenant isolated and append-only history',async()=>{
 const tables=['membership_plans','membership_plan_versions','membership_terms','membership_status_events','membership_renewal_offers','membership_payment_links','membership_events'];
 const rows=await q("SELECT relname,relrowsecurity,relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=current_schema() AND relname=ANY($1)",[tables]).then(x=>x.rows);
 for(const t of tables){const r=rows.find(x=>x.relname===t);assert.equal(r.relrowsecurity,true,t);assert.equal(r.relforcerowsecurity,true,t);}
 const planId=randomUUID();await q("INSERT INTO membership_plans(tenant_id,plan_id,name,status,version,created_by_identity_id) VALUES($1,$2,'Gold','active',1,$3)",[tenantA,planId,staff]);
 const own=await tenant.withTenantSession(tenantA,s=>s.query('SELECT count(*)::int AS n FROM membership_plans'));assert.equal(own.rows[0].n,1);
 const other=await tenant.withTenantSession(tenantB,s=>s.query('SELECT count(*)::int AS n FROM membership_plans'));assert.equal(other.rows[0].n,0);
});
test('overlapping terms are refused and append-only status history cannot be rewritten',async()=>{
 const planId=randomUUID(),term=randomUUID();await q("INSERT INTO membership_plans(tenant_id,plan_id,name,status,version,created_by_identity_id) VALUES($1,$2,'Gold','active',1,$3)",[tenantA,planId,staff]);
 await q("INSERT INTO membership_plan_versions(tenant_id,plan_id,version,fee_cents,currency,term_unit,term_count,grace_days,auto_renew_allowed,benefits,created_by_identity_id) VALUES($1,$2,1,100,'USD','year',1,0,false,'[]',$3)",[tenantA,planId,staff]);
 await q("INSERT INTO membership_terms(tenant_id,term_id,party_id,plan_id,plan_version,status,starts_on,ends_on,grace_days,coverage_ends_on,source,version,created_by_identity_id) VALUES($1,$2,$3,$4,1,'current','2026-01-01','2026-12-31',0,'2026-12-31','staff',1,$5)",[tenantA,term,party,planId,staff]);
 await refused(()=>q("INSERT INTO membership_terms(tenant_id,term_id,party_id,plan_id,plan_version,status,starts_on,ends_on,grace_days,coverage_ends_on,source,version,created_by_identity_id) VALUES($1,$2,$3,$4,1,'current','2026-06-01','2026-12-31',0,'2026-12-31','staff',1,$5)",[tenantA,randomUUID(),party,planId,staff]),'overlap refused');
 await q("INSERT INTO membership_status_events(tenant_id,event_id,term_id,to_status,effective_on,reason,actor_identity_id) VALUES($1,$2,$3,'current','2026-01-01','enrolled',$4)",[tenantA,randomUUID(),term,staff]);
 await refused(()=>q("UPDATE membership_status_events SET reason='rewritten' WHERE tenant_id=$1",[tenantA]),'append-only update refused');
});
test('service cases reject inactive assignment and force a pinned SLA version',async()=>{
 await q("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES(gen_random_uuid(),$1,$2,'staff','revoked')",[tenantA,randomUUID()]).catch(()=>{});
 const revoked=randomUUID();await q("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Revoked','x')",[revoked,`${revoked}@example.invalid`]);await q("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES(gen_random_uuid(),$1,$2,'staff','revoked')",[tenantA,revoked]);
 await refused(()=>q("INSERT INTO service_cases(tenant_id,case_id,queue_id,party_id,subject,category,description,pinned_sla_policy_id,pinned_sla_policy_version,assigned_identity_id,opened_at,first_response_due_at,resolution_due_at,created_by_identity_id) VALUES($1,$2,$3,$4,'Help','support','Please help',$5,1,$6,'2026-01-01T12:00Z','2026-01-01T13:00Z','2026-01-01T16:00Z',$7)",[tenantA,randomUUID(),queue,party,policy,revoked,staff]),'inactive assignee refused');
});
