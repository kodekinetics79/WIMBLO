import test from 'node:test';
import assert from 'node:assert/strict';
import {MIGRATIONS,TENANT_TABLES,TENANT_RUNTIME_FUNCTIONS,applicationRoleGrants,planMigrations} from '../server/persistence/index.js';
import {PARTY_REFERENCE_RULES} from '../server/persistence/partyReferenceRules.js';

const tables=['volunteer_applications','volunteer_qualification_types','volunteer_qualifications','volunteer_requirements'];
const eligibility='public.wimblo_crm_volunteer_qualified';

function pending(){
 const history=MIGRATIONS.slice(0,92).map(({version,name,checksum})=>({version,name,checksum}));
 return planMigrations(history,MIGRATIONS.slice(0,93)).pending;
}

test('volunteer qualifications are one new migration with isolated append-only history',()=>{
 const [step,...rest]=pending();
 assert.deepEqual([step.name,rest.length],['volunteer-qualifications',0]);
 const sql=step.statements.join('\n');
 for(const table of tables){
  for(const fragment of ['CREATE TABLE '+table+'(','ALTER TABLE '+table+' FORCE ROW LEVEL SECURITY',
   'CREATE POLICY '+table+'_tenant_isolation','BEFORE INSERT ON '+table,
   'BEFORE INSERT OR UPDATE ON '+table+' FOR EACH STATEMENT'])assert.ok(sql.includes(fragment),fragment);
 }
 assert.ok(sql.includes('REFERENCES people(tenant_id,party_id)'));
 assert.ok(sql.includes('REFERENCES volunteer_qualification_types(tenant_id,type_id,version)'));
 assert.ok(sql.includes('REFERENCES volunteer_opportunities(tenant_id,opportunity_id)'));
 assert.ok(!/BEFORE TRUNCATE|BEFORE DELETE|OR DELETE/.test(sql));
 assert.match(sql,/wimblo_crm_merge_inventory_ok\(\) IS DISTINCT FROM true/);
});

test('one eligibility function guards signup, promotion, queue order and the closing history check',()=>{
 const sql=pending()[0].statements.join('\n');
 assert.equal(sql.split('CREATE FUNCTION '+eligibility+'(').length,2);
 assert.ok(sql.includes('displayTimezone'));
 assert.ok(sql.includes("held.action<>'revoke'"));
 for(const call of ['(NEW.party_id,NEW.opportunity_id,slot.starts_at,slot.ends_at)',
  '(w.party_id,w.opportunity_id,slot.starts_at,slot.ends_at)',
  '(w.party_id,w.opportunity_id,s.starts_at,s.ends_at)'])assert.ok(sql.includes(eligibility+call),call);
 assert.ok(TENANT_RUNTIME_FUNCTIONS.includes(eligibility+'(uuid,uuid,timestamptz,timestamptz)'));
 assert.ok(sql.includes('public.wimblo_crm_import_assert_party_reversible(uuid,uuid)'));
});

test('every patched anchor exists exactly once in the latest definition it patches',()=>{
 const earlier=MIGRATIONS.slice(0,92).flatMap(row=>row.statements);
 const patches=pending()[0].statements.filter(statement=>statement.includes('$before$'));
 assert.equal(patches.length,4);
 for(const patch of patches){
  const anchor=patch.split('$before$')[1],name=patch.match(/public\.(\w+)\(/)[1];
  const defined=earlier.filter(statement=>new RegExp('CREATE (OR REPLACE )?FUNCTION (public\\.)?'+name+'\\(').test(statement)).at(-1);
  // Earlier patches may have rewritten other parts of the definition, never these anchors.
  assert.equal(defined.split(anchor).length,2,name+': '+anchor);
 }
});

test('the runtime role can only read and add qualification records',()=>{
 const app=applicationRoleGrants('wimblo_app');
 for(const table of tables){
  assert.ok(TENANT_TABLES.indexOf(table)>TENANT_TABLES.indexOf('people'),table);
  assert.deepEqual(app.filter(sql=>new RegExp('\\b'+table+'\\b').test(sql)),
   ['REVOKE ALL PRIVILEGES ON '+table+' FROM wimblo_app','GRANT SELECT, INSERT ON '+table+' TO wimblo_app']);
 }
 for(const table of ['volunteer_applications','volunteer_qualifications'])
  assert.ok(PARTY_REFERENCE_RULES.some(rule=>rule.table===table),table);
});
