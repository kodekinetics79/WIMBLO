// Every column that holds a person, organization or contact ID must say what a merge does with it.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {applyMigrations,applicationRoleGrants,createPostgresPool} from '../../server/persistence/index.js';
import {PARTY_REFERENCE_RULES,PARTY_IDS_IN_JSON,WITHOUT_PARTY_IDS,COLUMNS_WITHOUT_PARTY_IDS} from '../../server/persistence/partyReferenceRules.js';

const baseValue=process.env.WIMBLO_FOUNDATION_VERIFY_PG_URL||'postgres://wimblo_admin:wimblo-foundation@127.0.0.1:57733/wimblo_foundation';
const identifier=value=>{assert.match(value,/^[a-z_][a-z0-9_]{0,62}$/);return `"${value}"`;};

// Foreign keys into the person tables, plus uuid columns named like a person or contact ID that have no key.
const REFERENCES=`WITH roots AS (SELECT unnest(ARRAY['public.parties','public.people','public.organizations','public.contact_points','public.crm_subjects'])::regclass r),
 fk AS (SELECT c.conrelid r,a.attname c FROM pg_constraint c JOIN roots ON roots.r=c.confrelid JOIN LATERAL unnest(c.conkey) k(l) ON true JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.l WHERE c.contype='f' AND a.attname<>'tenant_id'),
 named AS (SELECT a.attrelid r,a.attname c FROM pg_attribute a JOIN pg_class t ON t.oid=a.attrelid AND t.relkind IN('r','p') JOIN pg_namespace n ON n.oid=t.relnamespace WHERE n.nspname IN('public','wimblo_platform') AND a.attnum>0 AND NOT a.attisdropped AND a.atttypid='uuid'::regtype AND a.attname ~ '(^|_)(party_id|subject_id|contact_id|target_id)$|^(person|organization|contact)_target_id$')
 SELECT DISTINCT n.nspname AS schema,t.relname AS table,x.c AS column FROM (SELECT * FROM fk UNION SELECT * FROM named) x JOIN pg_class t ON t.oid=x.r JOIN pg_namespace n ON n.oid=t.relnamespace`;
const name=row=>`${row.schema&&row.schema!=='public'?`${row.schema}.`:''}${row.table}.${row.column}`;
// A person ID needs no key and no telling name: any other uuid without a foreign key, or text named like an ID, on a tenant table.
const LOOSE=`SELECT n.nspname AS schema,c.relname AS table,a.attname AS column FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid AND c.relkind IN('r','p') JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname IN('public','wimblo_platform') AND a.attnum>0 AND NOT a.attisdropped AND a.attname<>'tenant_id'
  AND EXISTS(SELECT 1 FROM pg_attribute t WHERE t.attrelid=c.oid AND t.attname='tenant_id' AND NOT t.attisdropped)
  AND ((a.atttypid='uuid'::regtype AND NOT EXISTS(SELECT 1 FROM pg_constraint k WHERE k.conrelid=c.oid AND k.contype='f' AND a.attnum=ANY(k.conkey)))
    OR (a.atttypid IN('text'::regtype,'varchar'::regtype) AND a.attname ~ '_(id|key)$'))`;
async function compare(session){
 const found=new Set((await session.query(REFERENCES)).rows.map(name)),loose=new Set((await session.query(LOOSE)).rows.map(name));
 const declared=new Set(PARTY_REFERENCE_RULES.map(name)),none=new Set(COLUMNS_WITHOUT_PARTY_IDS.map(name));
 assert.equal(none.size,COLUMNS_WITHOUT_PARTY_IDS.length,'no column is listed twice');
 assert.deepEqual([...none].filter(x=>declared.has(x)),[],'a column cannot both hold and not hold an ID');
 return {missing:[...new Set([...found,...[...loose].filter(x=>!none.has(x))])].filter(x=>!declared.has(x)).sort(),
  stale:[...[...declared].filter(x=>!found.has(x)&&!loose.has(x)),...[...none].filter(x=>!loose.has(x))].sort()};
}

// Columns that could hide an ID from the catalog query above: JSON and uuid arrays on any table that belongs to a tenant.
const OPAQUE=`SELECT n.nspname AS schema,c.relname AS table,a.attname AS column FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid AND c.relkind IN('r','p') JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname IN('public','wimblo_platform') AND a.attnum>0 AND NOT a.attisdropped AND a.atttypid IN('json'::regtype,'jsonb'::regtype,'uuid[]'::regtype)
  AND EXISTS(SELECT 1 FROM pg_attribute t WHERE t.attrelid=c.oid AND t.attname='tenant_id' AND NOT t.attisdropped)`;
async function compareOpaque(session){
 const found=new Set((await session.query(OPAQUE)).rows.map(name));
 const listed=[...PARTY_IDS_IN_JSON,...WITHOUT_PARTY_IDS].map(name),declared=new Set(listed);
 assert.equal(listed.length,declared.size,'no column is listed twice');
 return {missing:[...found].filter(x=>!declared.has(x)).sort(),stale:[...declared].filter(x=>!found.has(x)).sort()};
}

async function fixture(t){
 const base=new URL(baseValue);assert.equal(base.hostname,'127.0.0.1');assert.equal(base.port,'57733');assert.equal(base.search,'');
 const stamp=`${process.pid}_${randomBytes(6).toString('hex')}`,ownerRole=`refs_o_${stamp}`,runtimeRole=`refs_t_${stamp}`,database=`refs_${stamp}`,password=randomBytes(24).toString('hex');
 const admin=createPostgresPool({connectionString:base.toString(),max:2,acquireAttempts:1}),pools=[],roles=[];let databaseMade=false;
 t.after(async()=>{
  const errors=[],attempt=async fn=>{try{await fn();}catch(error){errors.push(error);}};
  for(const pool of pools.reverse())await attempt(()=>pool.end());
  if(databaseMade)await attempt(()=>admin.withAdminSession(s=>s.query(`DROP DATABASE ${identifier(database)} WITH (FORCE)`)));
  for(const role of roles.reverse())await attempt(()=>admin.withAdminSession(s=>s.query(`DROP ROLE ${identifier(role)}`)));
  await attempt(()=>admin.end());if(errors.length)throw new AggregateError(errors,'Reference fixture cleanup failed');
 });
 await admin.withAdminSession(async s=>{
  await s.query(`CREATE ROLE ${identifier(ownerRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS PASSWORD '${password}'`);roles.push(ownerRole);
  await s.query(`CREATE ROLE ${identifier(runtimeRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${password}'`);roles.push(runtimeRole);
  await s.query(`CREATE DATABASE ${identifier(database)} OWNER ${identifier(ownerRole)}`);databaseMade=true;
 });
 const url=new URL(base);url.pathname=`/${database}`;url.username=ownerRole;url.password=password;
 const owner=createPostgresPool({connectionString:url.toString(),max:2,acquireAttempts:1});pools.push(owner);
 await owner.withAdminSession(async s=>{await applyMigrations(s);for(const grant of applicationRoleGrants(runtimeRole))await s.query(grant);
 });
 const inside=new URL(base);inside.pathname=`/${database}`;
 const root=createPostgresPool({connectionString:inside.toString(),max:2,acquireAttempts:1});pools.push(root);
 url.username=runtimeRole;
 const runtime=createPostgresPool({connectionString:url.toString(),max:2,acquireAttempts:1});pools.push(runtime);
 return {owner,root,runtime};
}

test('every column that holds a person, organization or contact ID is declared',async t=>{
 const f=await fixture(t);
 await t.test('the declaration list is the catalog, no more and no less',async()=>{
  assert.deepEqual(await f.owner.withAdminSession(compare),{missing:[],stale:[]});
  for(const entry of COLUMNS_WITHOUT_PARTY_IDS)assert.ok(entry.reason?.length>5,name(entry));
  assert.ok(PARTY_REFERENCE_RULES.some(entry=>name(entry)==='wimblo_platform.sensitive_audit.target_id'));
  assert.equal(PARTY_REFERENCE_RULES.length,new Set(PARTY_REFERENCE_RULES.map(name)).size,'no column is declared twice');
  for(const entry of PARTY_REFERENCE_RULES){
   assert.ok(['identity','map','child','log'].includes(entry.rule),name(entry));
   assert.equal(Boolean(entry.via),entry.rule==='child',`${name(entry)}: via belongs to child entries`);
   assert.ok(!entry.module||entry.rule==='map',`${name(entry)}: only a map entry can wait for a module`);
   if(entry.via)assert.ok(PARTY_REFERENCE_RULES.some(parent=>parent.table===entry.via),`${name(entry)}: parent ${entry.via} is not declared`);
  }
 });
 await t.test('a new foreign key and a new unkeyed column are both reported',async()=>{
  const reported=await f.owner.withAdminSession(async s=>{
   await s.query('BEGIN');
   try{
    await s.query('CREATE TABLE probe_keyed(tenant_id uuid,owner_ref uuid,FOREIGN KEY (tenant_id,owner_ref) REFERENCES parties(tenant_id,party_id))');
    await s.query('CREATE TABLE probe_loose(tenant_id uuid,sponsor_party_id uuid)');
    await s.query('CREATE TABLE probe_unnamed(tenant_id uuid,who uuid,other_id text)');
    return await compare(s);
   }finally{await s.query('ROLLBACK');}
  });
  assert.deepEqual(reported,{missing:['probe_keyed.owner_ref','probe_loose.sponsor_party_id','probe_unnamed.other_id','probe_unnamed.who'],stale:[]});
 });
 await t.test('every JSON and uuid array column of a tenant table is declared, with or without IDs',async()=>{
  assert.deepEqual(await f.owner.withAdminSession(compareOpaque),{missing:[],stale:[]});
  assert.ok(PARTY_IDS_IN_JSON.some(entry=>name(entry)==='wimblo_platform.sensitive_audit.details'));
  for(const entry of WITHOUT_PARTY_IDS)assert.ok(entry.reason?.length>5,name(entry));
 });
 await t.test('a new JSON, jsonb or uuid array column is reported',async()=>{
  const reported=await f.owner.withAdminSession(async s=>{
   await s.query('BEGIN');
   try{
    await s.query('CREATE TABLE probe_opaque(tenant_id uuid,a json,b jsonb,members uuid[])');
    return await compareOpaque(s);
   }finally{await s.query('ROLLBACK');}
  });
  assert.deepEqual(reported,{missing:['probe_opaque.a','probe_opaque.b','probe_opaque.members'],stale:[]});
 });
});

// One row per `map` entry on the person to be merged. Rows with made-up parents are written with keys and triggers off: the
// merge only asks whether a row is there.
async function world(f){
 const T=randomUUID(),A=randomUUID(),helper=randomUUID(),designation=randomUUID(),pipeline=randomUUID(),stage=randomUUID();
 await f.owner.withAdminSession(async s=>{
  await s.query("INSERT INTO tenants(tenant_id,name,residency_profile,database_region,storage_region) VALUES($1,'References','north-america','us-east-1','us-east-1')",[T]);
  await s.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Reference actor','fixture')",[A,`${A}@example.invalid`]);
  await s.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,'owner','active')",[randomUUID(),T,A]);
  await s.query("INSERT INTO wimblo_platform.global_identities(identity_id,normalized_email,display_name,password_hash) VALUES($1,$2,'Reference helper','fixture')",[helper,`${helper}@example.invalid`]);
  await s.query("INSERT INTO wimblo_platform.memberships(membership_id,tenant_id,identity_id,role,status) VALUES($1,$2,$3,'helper','active')",[randomUUID(),T,helper]);
  await s.query("INSERT INTO wimblo_platform.tenant_modules(tenant_id,module_key,state) VALUES($1,'core','enabled'),($1,'fundraising','enabled'),($1,'events','enabled'),($1,'volunteer','enabled'),($1,'membership','enabled'),($1,'service','enabled'),($1,'payments','enabled'),($1,'marketing','enabled')",[T]);
 });
 const tx=fn=>f.runtime.withTransaction(T,async s=>{await s.query("SELECT set_config('wimblo.actor_identity_id',$1,true)",[A]);return fn(s);});
 const q=(sql,values=[])=>tx(async s=>(await s.query(sql,values)).rows);
 const raw=(sql,values)=>f.root.withAdminSession(async s=>{await s.query('SET session_replication_role=replica');try{await s.query(sql,values);}finally{await s.query('RESET session_replication_role');}});
 await q("INSERT INTO fundraising_settings(tenant_id,base_currency) VALUES($1,'USD')",[T]);
 await q("INSERT INTO fundraising_designations(tenant_id,designation_id,name,department,account_code) VALUES($1,$2,'General','Dev','4000')",[T,designation]);
 await q("INSERT INTO fundraising_receipt_profiles(tenant_id,profile_version,organization_name,address,tax_identifier,signature_label,approved_by_identity_id) VALUES($1,1,'Org','Addr','12-3','Sig',$2)",[T,A]);
 await q("INSERT INTO fundraising_receipt_policies(tenant_id,policy_version,jurisdiction_code,receipt_wording,statement_wording,statement_title,include_receipted_gifts,effective_from,approval_reference,approved_by_identity_id,approved_at) VALUES($1,1,'US','w','w','t',true,'2020-01-01','ref',$2,now())",[T,A]);
 await q("INSERT INTO pipelines(tenant_id,pipeline_id,name) VALUES($1,$2,'Sales')",[T,pipeline]);
 await q("INSERT INTO pipeline_stages(tenant_id,stage_id,pipeline_id,name,kind,position,probability) VALUES($1,$2,$3,'Open','open',1,10)",[T,stage,pipeline]);
 const party=(type='person')=>tx(async s=>{const id=randomUUID();
  await s.query("INSERT INTO parties(tenant_id,party_id,party_type,display_name) VALUES($1,$2,$3,'Someone')",[T,id,type]);
  if(type==='person')await s.query("INSERT INTO people(tenant_id,party_id,first_name,last_name) VALUES($1,$2,'Some','One')",[T,id]);
  else await s.query("INSERT INTO organizations(tenant_id,party_id,legal_name) VALUES($1,$2,'Some Organization')",[T,id]);
  await s.query("INSERT INTO crm_subjects(tenant_id,subject_id,subject_type,party_id) VALUES($1,$2,'party',$2)",[T,id]);return id;});
 // Open parents for the second rows, written with keys and triggers off like the first rows.
 const event=randomUUID(),ticket=randomUUID(),opportunity=randomUUID(),shift=randomUUID();
 await raw("INSERT INTO event_sessions(tenant_id,event_id,name,location,starts_at,ends_at,capacity,created_by_identity_id) VALUES($1,$2,'Gala','Hall','2030-01-01T09:00Z','2030-01-01T12:00Z',100,$3)",[T,event,A]);
 await raw("INSERT INTO event_ticket_types(tenant_id,event_id,ticket_type_id,name,capacity) VALUES($1,$2,$3,'General',100)",[T,event,ticket]);
 await raw("INSERT INTO volunteer_opportunities(tenant_id,opportunity_id,name,description,location,created_by_identity_id) VALUES($1,$2,'Food bank','Sorting','Depot',$3)",[T,opportunity,A]);
 await raw("INSERT INTO volunteer_shifts(tenant_id,opportunity_id,shift_id,name,starts_at,ends_at,capacity,created_by_identity_id) VALUES($1,$2,$3,'Morning','2030-01-02T09:00Z','2030-01-02T12:00Z',100,$4)",[T,opportunity,shift,A]);
 const plan=randomUUID(),queue=randomUUID();
 for(const [table,column,id] of [['membership_plans','plan_id',plan],['service_queues','queue_id',queue]])
  await raw(`INSERT INTO ${table}(tenant_id,${column},version,name,description,active,actor_identity_id,request_id) VALUES($1,$2,1,'Standard','For a test',true,$3,$4)`,[T,id,A,randomUUID()]);
 return {T,A,helper,plan,queue,event,ticket,opportunity,shift,designation,pipeline,stage,tx,q,raw,party};
}
function fixtures(w){
 const {T,A,helper,plan,queue,event,ticket,opportunity,shift,pipeline,stage,designation,q,tx,raw}=w,H='a'.repeat(64),uid=randomUUID;
 const gift=(party,cents=100,type='cash',method='check')=>tx(async s=>{const id=uid();await s.query("INSERT INTO fundraising_gifts(tenant_id,gift_id,party_id,gift_date,amount_cents,currency,gift_type,payment_method,recorded_by_identity_id) VALUES($1,$2,$3,'2025-03-01',$4,'USD',$5,$6,$7)",[T,id,party,cents,type,method,A]);await s.query("INSERT INTO fundraising_gift_allocations VALUES($1,$2,$3,$4,'USD')",[T,id,designation,cents]);return id;});
 const household=async()=>{const id=uid();await q("INSERT INTO crm_households(tenant_id,household_id,name,salutation,created_by_identity_id,updated_by_identity_id) VALUES($1,$2,'Home','Dear all',$3,$3)",[T,id,A]);return id;};
 const member=(id,home,p)=>q('INSERT INTO crm_household_members(tenant_id,membership_id,household_id,party_id,joined_by_identity_id) VALUES($1,$2,$3,$4,$5)',[T,id,home,p,A]);
 const receipt=async party=>{const id=uid(),g=await gift(party);await q("INSERT INTO fundraising_receipts(tenant_id,receipt_id,gift_id,party_id,profile_version,snapshot,snapshot_sha256,monetary_cents,currency,prepared_by_identity_id) VALUES($1,$2,$3,$4,1,'{\"policy\":{\"version\":1}}',$5,100,'USD',$6)",[T,id,g,party,H,A]);return id;};
 const annual=(party,g)=>tx(async s=>{const id=uid();await s.query("INSERT INTO fundraising_annual_receipts(tenant_id,annual_receipt_id,party_id,calendar_year,currency,profile_version,snapshot,snapshot_sha256,monetary_cents,gift_count,prepared_by_identity_id) VALUES($1,$2,$3,2025,'USD',1,'{\"policy\":{\"version\":1}}',$4,100,1,$5)",[T,id,party,H,A]);await s.query("INSERT INTO fundraising_annual_receipt_gifts VALUES($1,$2,$3,100,'USD')",[T,id,g]);return id;});
 const statement=(party,g)=>tx(async s=>{const id=uid();await s.query("INSERT INTO fundraising_giving_statements(tenant_id,statement_id,party_id,basis,year,fiscal_start_month,currency,policy_version,profile_version,snapshot,snapshot_sha256,gifts_sha256,cash_cents,gift_count,request_id,request_sha256,issued_by_identity_id,issued_at) VALUES($1,$2,$3,'calendar',2025,1,'USD',1,1,'{\"policy\":{\"version\":1}}',$4,$4,100,1,$5,$4,$6,now())",[T,id,party,H,uid(),A]);await s.query("INSERT INTO fundraising_giving_statement_gifts VALUES($1,$2,$3,100,'USD')",[T,id,g]);return id;});
 const lead=async party=>{const id=uid();await q("INSERT INTO leads(tenant_id,lead_id,party_id,pipeline_id,stage_id,source,expected_value_cents,currency,probability,expected_close_date) VALUES($1,$2,$3,$4,$5,'web',1,'USD',10,'2030-01-01')",[T,id,party,pipeline,stage]);return id;};
 const relationship=async(from,to)=>{const id=uid();await q("INSERT INTO relationships(tenant_id,relationship_id,from_party_id,to_party_id,type,effective_from) VALUES($1,$2,$3,$4,'other','2025-01-01')",[T,id,from,to]);return id;};
 const refused=(pg,constraint)=>error=>error.detail?.pgCode===pg&&(!constraint||error.detail?.constraint===constraint);
 const TERMINAL=refused('23505','crm_merge_terminal_reference');
 // A module guard may refuse a merged person before the merge guard does; the control row shows the insert is otherwise good.
 // add(person) writes the row and returns its key; again(person) is a second new row, refused once the person is retained.
 const simple=(key,add,type)=>({key,add,type,again:add,refusal:TERMINAL});
 // Rows with made-up parents: the first is written with triggers off. The second goes through them, and the merge guard
 // fires before any parent is looked up, so the refusal is the one for the retained person.
 const later=(key,row,message,type)=>({key,type,
  // The module's own guard refuses a merged person before the merge guard does; the control row shows the insert is otherwise good.
  refusal:error=>error.detail?.pgCode==='23514'&&message.test(error.message),add:async p=>{const id=uid();await raw(...row(id,p));return id;},again:p=>q(...row(uid(),p,true)),
  // Rolled back before commit, where the request rows a real write also needs would be checked.
  control:p=>assert.rejects(()=>tx(async s=>{await s.query(...row(uid(),p,true));throw new Error('rolled back');}),/rolled back/)});
 // The first row is written with triggers off, because its parents are made up; a second one for the retained person goes
 // through them. `control` shows the same insert passes for an active person, so the refusal is about the person.
 const added=(key,row,message,control)=>({key,refusal:error=>error.detail?.pgCode==='23514'&&message.test(error.message),
  add:async p=>{const id=uid();await raw(...row(id,p));return id;},prepare:async p=>()=>q(...row(uid(),p)),
  control:control&&(p=>assert.rejects(()=>tx(async s=>{await s.query(...row(uid(),p));throw new Error('rolled back');}),/rolled back/))});
 const grant=(contact,party)=>["INSERT INTO marketing_contact_events(tenant_id,contact_id,party_id,version,contact_version,party_version,action,consent,suppressed,reason,actor_identity_id,request_id) VALUES($1,$2,$3,(SELECT coalesce(max(version),0)+1 FROM marketing_contact_events WHERE tenant_id=$1 AND contact_id=$2),1,1,'grant','granted',false,'Consent for a test',$4,$5)",[T,contact,party,A,uid()]];
 const hold=(request,party)=>["INSERT INTO party_contact_holds(tenant_id,party_id,version,held,reason,actor_identity_id,request_id,request_sha256) VALUES($1,$2,(SELECT coalesce(max(version),0)+1 FROM party_contact_holds WHERE tenant_id=$1 AND party_id=$2),true,'Asked us to stop',$3,$4,$5)",[T,party,A,request,H]];
 // Written with triggers off: a page and a waiting application, so that the decision is the guarded write under test.
 const applied=async(id=uid())=>{
  await raw("INSERT INTO volunteer_application_pages(tenant_id,public_slug,status,actor_identity_id) VALUES($1,'apply-party-test','open',$2) ON CONFLICT DO NOTHING",[T,A]);
  await raw("INSERT INTO volunteer_applications(tenant_id,application_id,status,first_name,last_name,email) VALUES($1,$2,'new','Ada','Lee',$3)",[T,id,`${id}@example.invalid`]);
  return id;
 };
 const approve=(id,p)=>["UPDATE volunteer_applications SET status='approved',party_id=$3,decided_by_identity_id=$4,decided_at=now() WHERE tenant_id=$1 AND application_id=$2",[T,id,p,A]];
 return {
  // A new hold belongs on the current record; the retained one keeps its history.
  'party_contact_holds.party_id':{key:'request_id',refusal:refused('23514','party_contact_hold_conflict'),
   add:async p=>{const id=uid();await q(...hold(id,p));return id;},prepare:async p=>()=>q(...hold(uid(),p))},
  // The retained row stays as it was written; the merged person cannot get a second place.
  'crm_household_members.party_id':{key:'membership_id',refusal:refused('23514','crm_household_conflict'),
   add:async p=>{const id=uid();await member(id,await household(),p);return id;},prepare:async p=>{const home=await household();return ()=>member(uid(),home,p);}},
  // Texts and consent stay as they were written and are read through the merged group.
  'sms_consent_events.party_id':{key:'phone',add:async p=>{const phone=`+1555${String(Math.floor(Math.random()*1e7)).padStart(7,'0')}`;await raw("INSERT INTO sms_consent_events(tenant_id,phone,version,action,source,reason,party_id) VALUES($1,$2,1,'grant','keyword','Replied START',$3)",[T,phone,p]);return phone;}},
  'sms_messages.party_id':{key:'message_id',add:async p=>{const id=uid();await raw("INSERT INTO sms_messages(tenant_id,message_id,direction,phone,party_id,body,segments,status) VALUES($1,$2,'in','+15550100009',$3,'Thank you',1,'received')",[T,id,p]);return id;}},
  'contact_points.party_id':simple('contact_id',async p=>{const id=uid();await q("INSERT INTO contact_points(tenant_id,contact_id,party_id,type,normalized_value,display_value) VALUES($1,$2,$3,'email',$4,$4)",[T,id,p,`${id}@example.invalid`]);return id;}),
  'relationships.from_party_id':simple('relationship_id',async p=>relationship(p,await w.party())),
  'relationships.to_party_id':simple('relationship_id',async p=>relationship(await w.party(),p)),
  'leads.party_id':simple('lead_id',lead),
  'opportunities.party_id':simple('opportunity_id',async p=>{const id=uid();await q("INSERT INTO opportunities(tenant_id,opportunity_id,party_id,pipeline_id,stage_id,name,amount_cents,currency,probability,expected_close_date) VALUES($1,$2,$3,$4,$5,'Deal',1,'USD',10,'2030-01-01')",[T,id,p,pipeline,stage]);return id;}),
  'fundraising_gifts.party_id':simple('gift_id',p=>gift(p)),
  'fundraising_pledges.party_id':simple('pledge_id',async p=>{const id=uid();await q("INSERT INTO fundraising_pledges(tenant_id,pledge_id,party_id,name,amount_cents,currency,start_date,installments,frequency,created_by_identity_id) VALUES($1,$2,$3,'P',100,'USD','2025-01-01',1,'annual',$4)",[T,id,p,A]);return id;}),
  // A gift receipt continues a gift already recorded, so preparing one for a retained person stays allowed.
  'fundraising_receipts.party_id':{key:'receipt_id',add:receipt,prepare:async p=>{const g=await gift(p);return ()=>q("INSERT INTO fundraising_receipts(tenant_id,receipt_id,gift_id,party_id,profile_version,snapshot,snapshot_sha256,monetary_cents,currency,prepared_by_identity_id) VALUES($1,$2,$3,$4,1,'{\"policy\":{\"version\":1}}',$5,100,'USD',$6)",[T,uid(),g,p,H,A]);},refusal:null},
  'fundraising_annual_receipts.party_id':{key:'annual_receipt_id',add:async p=>annual(p,await gift(p,100,'employee_giving','payroll')),prepare:async p=>{const g=await gift(p,100,'employee_giving','payroll');return ()=>annual(p,g);},refusal:TERMINAL},
  'fundraising_giving_statements.party_id':{key:'statement_id',add:async p=>statement(p,await gift(p)),prepare:async p=>{const g=await gift(p);return ()=>statement(p,g);},refusal:TERMINAL},
  'fundraising_recognition_events.party_id':{key:'recognition_id',add:async p=>{const id=uid(),g=await gift(await w.party());await q("INSERT INTO fundraising_recognition_events(tenant_id,gift_id,revision,recognition_id,request_id,actor_identity_id,action,party_id,kind,expected_gift_version) VALUES($1,$2,1,$3,$4,$5,'grant',$6,'soft_credit',1)",[T,g,id,uid(),A,p]);return id;},
   prepare:async p=>{const g=await gift(await w.party());return ()=>q("INSERT INTO fundraising_recognition_events(tenant_id,gift_id,revision,recognition_id,request_id,actor_identity_id,action,party_id,kind,expected_gift_version) VALUES($1,$2,1,$3,$4,$5,'grant',$6,'soft_credit',1)",[T,g,uid(),uid(),A,p]);},refusal:refused('23514')},
  'grant_applications.funder_party_id':simple('grant_id',async p=>{const id=uid();await q("INSERT INTO grant_applications(tenant_id,grant_id,funder_party_id,name,currency,requested_cents,application_deadline,created_by_identity_id) VALUES($1,$2,$3,'Grant','USD',1000,'2030-01-01',$4)",[T,id,p,A]);return id;},'organization'),

  'event_registrations.party_id':later('registration_id',(id,p)=>["INSERT INTO event_registrations(tenant_id,event_id,registration_id,ticket_type_id,party_id,status,queue_number) VALUES($1,$2,$3,$4,$5,'confirmed',(SELECT coalesce(max(queue_number),0)+1 FROM event_registrations WHERE tenant_id=$1 AND event_id=$2))",[T,event,id,ticket,p]],/Registration requires an active person/),
  'event_sponsorships.party_id':later('sponsorship_id',(id,p)=>["INSERT INTO event_sponsorships(tenant_id,event_id,sponsorship_id,party_id,title,amount_cents,currency,benefits,actor_identity_id,request_id) VALUES($1,$2,$3,$4,$6,100,'USD','[\"Logo\"]',$5,$3)",[T,event,id,p,A,`Gold ${id}`]],/Sponsor organization is unavailable/,'organization'),
  'volunteer_signups.party_id':later('signup_id',(id,p)=>["INSERT INTO volunteer_signups(tenant_id,opportunity_id,shift_id,signup_id,party_id,status,queue_number,created_by_identity_id) VALUES($1,$2,$3,$4,$5,'confirmed',(SELECT coalesce(max(queue_number),0)+1 FROM volunteer_signups WHERE tenant_id=$1 AND shift_id=$3),$6)",[T,opportunity,shift,id,p,A]],/Volunteer or opportunity is unavailable/),
  'volunteer_self_access.party_id':later('request_id',(id,p,assigned=false)=>["INSERT INTO volunteer_self_access(tenant_id,opportunity_id,identity_id,party_id,version,membership_version,assigned,reason,actor_identity_id,request_id) VALUES($1,$2,$3,$4,(SELECT coalesce(max(version),0)+1 FROM volunteer_self_access WHERE tenant_id=$1 AND opportunity_id=$2 AND identity_id=$3),1,$7,'Access for a test',$5,$6)",[T,opportunity,helper,p,A,id,assigned]],/Person is unavailable/),
  // The link to the donor's QuickBooks customer stays with the record it was made for; it is read by the whole group.
  'quickbooks_customers.party_id':{key:'customer_id',add:async p=>{const id=uid().slice(0,30);await q("INSERT INTO quickbooks_customers(tenant_id,realm_id,party_id,customer_id,display_name) VALUES($1,'1',$2,$3,'Someone')",[T,p,id]);return id;}},
  'volunteer_applications.party_id':{key:'application_id',refusal:error=>error.detail?.pgCode==='23514'&&/Approval requires an active person/.test(error.message),
   add:async p=>{const id=await applied();await raw(...approve(id,p));return id;},prepare:async p=>{const id=await applied();return ()=>q(...approve(id,p));},
   control:async p=>{const id=await applied();await assert.rejects(()=>tx(async s=>{await s.query(...approve(id,p));throw new Error('rolled back');}),/rolled back/);}},
  'membership_terms.party_id':added('enrollment_id',(id,p)=>["INSERT INTO membership_terms(tenant_id,enrollment_id,version,action,plan_id,plan_version,party_id,party_version,starts_on,ends_on,reason,actor_identity_id,request_id) VALUES($1,$2,1,'enroll',$3,1,$4,1,'2025-01-01','2025-12-31','Enrolled for a test',$5,$6)",[T,id,plan,p,A,uid()]],
   /Membership requires its eligible party and plan revision/,true),
  'service_cases.party_id':added('case_id',(id,p)=>["INSERT INTO service_cases(tenant_id,case_id,version,action,queue_id,queue_version,party_id,party_version,subject,status,reason,actor_identity_id,request_id) VALUES($1,$2,1,'create',$3,1,$4,1,'Help','open','Opened for a test',$5,$6)",[T,id,queue,p,A,uid()]],
   /current eligible party/,true),
  'payment_intents.party_id':added('intent_id',(id,p)=>["INSERT INTO payment_intents(tenant_id,intent_id,version,party_id,party_version,amount_minor,currency,currency_scale,status,actor_identity_id,request_id) VALUES($1,$2,1,$3,1,100,'USD',2,'prepared',$4,$5)",[T,id,p,A,uid()]],/Payment requires its current eligible party/,true),
  'marketing_recipients.party_id':{key:'campaign_id',add:async p=>{const id=uid();await raw("INSERT INTO marketing_recipients(tenant_id,campaign_id,campaign_version,position,party_id,party_name,party_version,contact_id,email,contact_version,consent_version) VALUES($1,$2,1,1,$3,'Someone',1,$4,'a@example.invalid',1,1)",[T,id,p,uid()]);return id;}},
  // Only the contact names the person here: the event row carries someone else.
  'marketing_contact_events.contact_id':{key:'contact_id',refusal:error=>error.detail?.pgCode==='23514'&&/Refresh the email contact and party/.test(error.message),
   add:async p=>{const contact=uid();await q("INSERT INTO contact_points(tenant_id,contact_id,party_id,type,normalized_value,display_value) VALUES($1,$2,$3,'email',$4,$4)",[T,contact,p,`${contact}@example.invalid`]);await raw(...grant(contact,uid()));return contact;},
   prepare:async p=>{const [contact]=await q("SELECT contact_id FROM contact_points WHERE party_id=$1 AND type='email'",[p]);return ()=>q(...grant(contact.contact_id,p));}}
 };
}

test('every mapped column keeps its row through a merge, or blocks the merge while its module is not ready',async t=>{
 const f=await fixture(t),w=await world(f),cases=fixtures(w);
 const entries=PARTY_REFERENCE_RULES.filter(entry=>entry.rule==='map');
 assert.deepEqual(Object.keys(cases).sort(),entries.map(name).sort(),'every map entry has a fixture row, and no fixture is stale');
 const review=(a,b)=>w.q('SELECT public.wimblo_crm_merge_review_v2($1,$2) r',[a,b]).then(rows=>rows[0].r);
 for(const entry of entries)await t.test(name(entry),async()=>{
  const item=cases[name(entry)],source=await w.party(item.type),target=await w.party(item.type);
  const key=await item.add(source),again=item.prepare?await item.prepare(source):item.again&&(()=>item.again(source));
  const reviewed=await review(source,target);
  if(entry.module){assert.deepEqual(reviewed.blockers,[`MODULE_NOT_READY:${entry.module}`]);assert.equal(reviewed.eligible,false);return;}
  assert.deepEqual(reviewed.blockers,[]);assert.equal(reviewed.eligible,true);
  const row=()=>w.q(`SELECT to_jsonb(r)::text value FROM ${entry.table} r WHERE ${item.key}=$1`,[key]);
  const before=await row();assert.equal(before.length,1);
  await w.q('SELECT public.wimblo_crm_merge_commit_v2($1,$2::jsonb,$3,$4,$5,$5)',[randomUUID(),JSON.stringify(reviewed),'Both records are one person',randomUUID(),'a'.repeat(64)]);
  assert.deepEqual(await row(),before,'the row is byte-identical');
  if(item.refusal)await assert.rejects(again,item.refusal);else await again?.();
  if(item.control)await item.control(await w.party(item.type));
 });
});
