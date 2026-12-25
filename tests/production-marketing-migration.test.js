import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {MIGRATIONS,SCHEMA_VERSION} from '../server/persistence/index.js';
import {CAPABILITY_CATALOG} from '../server/production/moduleService.js';
import {TENANT_TABLES,applicationRoleGrants} from '../server/persistence/roles.js';

const root=new URL('../',import.meta.url),read=path=>readFileSync(new URL(path,root),'utf8');
const MARKETING_TABLES=Object.freeze([
  'marketing_audiences','marketing_audience_revisions','communication_templates','communication_template_revisions',
  'communication_consent_events','communication_suppressions','marketing_campaigns','marketing_campaign_recipients',
  'marketing_executions','marketing_provider_events','marketing_deliveries','marketing_delivery_events',
  'marketing_attributions','marketing_events'
]);

test('migration 32 adds the typed Marketing schema behind forced RLS and least-privilege grants',()=>{
  assert.equal(SCHEMA_VERSION,32);
  assert.equal(MIGRATIONS.at(-1).version,32);
  assert.equal(MIGRATIONS.at(-1).name,'marketing-communications-pack');
  const sql=MIGRATIONS.at(-1).statements.join('\n');
  for(const table of MARKETING_TABLES){
    assert.match(sql,new RegExp(`CREATE TABLE ${table}\\(`),table);
    assert.ok(TENANT_TABLES.includes(table),`${table} is missing from runtime tenant tables`);
    assert.match(sql,new RegExp(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`),table);
    assert.match(sql,new RegExp(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`),table);
    assert.match(sql,new RegExp(`CREATE POLICY ${table}_tenant_isolation`),table);
  }
  for(const table of ['marketing_audience_revisions','communication_template_revisions','communication_consent_events','communication_suppressions','marketing_campaign_recipients','marketing_provider_events','marketing_delivery_events','marketing_events']){
    assert.match(sql,new RegExp(`${table}_append_only`),`${table} needs retained history`);
  }
  for(const table of ['marketing_audiences','communication_templates','marketing_campaigns','marketing_executions','marketing_deliveries','marketing_attributions'])assert.match(sql,new RegExp(`CREATE TABLE ${table}\\([\\s\\S]*?version integer NOT NULL`),table);
  assert.match(sql,/UNIQUE \(tenant_id,idempotency_key\)/);
  assert.match(sql,/UNIQUE \(tenant_id,provider,provider_event_id\)/);
  assert.match(sql,/marketing_attributions_active_gift[\s\S]*WHERE unlinked_at IS NULL/);
  const grants=applicationRoleGrants('wimblo_app').join('\n');
  for(const table of MARKETING_TABLES)assert.match(grants,new RegExp(table),table);
});

test('Marketing remains unavailable until its browser and production acceptance evidence is complete',()=>{
  const entry=CAPABILITY_CATALOG.find(item=>item.code==='marketing');
  assert.equal(entry.implementationStatus,'unavailable');
  assert.deepEqual(entry.dependencies,['core']);
  assert.ok(entry.implementation.operatorAction);
});

test('the production Marketing boundary has no evaluator or synthetic fallback',()=>{
  for(const file of ['server/production/marketingRepository.js','server/production/marketingService.js','server/production/marketingRoutes.js','src/production/MarketingWorkspace.jsx']){
    const source=read(file);
    assert.doesNotMatch(source,/synthetic|server\/app\.js|persistence\/sqlite|fixture|demo record/i,file);
  }
});
