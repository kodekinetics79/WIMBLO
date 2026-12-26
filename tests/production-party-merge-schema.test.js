import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {MIGRATIONS,TENANT_TABLES,applicationRoleGrants,controlPlaneRoleGrants,planMigrations} from '../server/persistence/index.js';

const sqlOf=version=>MIGRATIONS[version-1].statements.join('\n');

test('merge with history upgrades schema 80 through three migrations that each re-pin the guard inventory',()=>{
 const previous=MIGRATIONS.slice(0,80).map(({version,name,checksum})=>({version,name,checksum}));
 const {pending}=planMigrations(previous,MIGRATIONS.slice(0,83));
 assert.deepEqual(pending.map(entry=>[entry.version,entry.name]),[[81,'crm-merged-person-groups'],[82,'crm-merged-person-writes'],[83,'crm-merge-with-history']]);
 for(const entry of pending){
  assert.ok(entry.statements[0].includes('wimblo_crm_merge_inventory_ok() IS DISTINCT FROM true'),`${entry.version} opens with the drift check`);
  assert.ok(entry.statements.at(-1).includes(`max(version) FROM public.wimblo_schema_migrations)=${entry.version}`),`${entry.version} re-pins to itself`);
  assert.doesNotMatch(entry.statements.join('\n'),/DISABLE TRIGGER|NO FORCE ROW LEVEL SECURITY/i);
 }
});

test('the new pledge key is added and validated before the old keys are removed',()=>{
 const sql=sqlOf(81),at=fragment=>{const index=sql.indexOf(fragment);assert.ok(index>=0,fragment);return index;};
 const order=['ADD CONSTRAINT fundraising_gifts_pledge_fkey','VALIDATE CONSTRAINT fundraising_gifts_pledge_fkey',
  'CONSTRAINT fundraising_gifts_tenant_id_pledge_id_party_id_fkey','CONSTRAINT fundraising_pledges_tenant_id_pledge_id_party_id_key'].map(at);
 assert.deepEqual(order,[...order].sort((a,b)=>a-b));
});

test('the runtime role may read groups and run the merge with history, and the control role may not',()=>{
 const grants=applicationRoleGrants('wimblo_app').join('\n');
 assert.equal(grants.includes('wimblo_crm_party_survivors'),false,'no server code calls it');
 for(const signature of ['wimblo_crm_party_group(uuid)','wimblo_crm_same_person(uuid,uuid)'])
  assert.ok(grants.includes(`GRANT EXECUTE ON FUNCTION public.${signature} TO wimblo_app`),signature);
 for(const signature of ['wimblo_crm_merge_review_v2(uuid,uuid)','wimblo_crm_merge_commit_v2(uuid,jsonb,text,text,text,text)'])
  assert.ok(grants.includes(`GRANT EXECUTE ON FUNCTION public.${signature} TO wimblo_app`),signature);
 assert.equal(grants.includes('wimblo_crm_merge_unready'),false,'only the merge functions call it');
 for(const name of ['wimblo_crm_merge_unready','wimblo_crm_merge_review_v2','wimblo_crm_merge_commit_v2'])
  assert.equal(controlPlaneRoleGrants('wimblo_control').join('\n').includes(name),false,name);
 assert.match(sqlOf(83),/REVOKE ALL ON FUNCTION public\.wimblo_crm_merge_unready\(uuid\[\]\),public\.wimblo_crm_merge_review_v2\(uuid,uuid\),public\.wimblo_crm_merge_commit_v2\([a-z,]+\) FROM PUBLIC/);
 // Without this a NULL in the earlier row turns the refusal into "unknown", which passes.
 assert.ok(sqlOf(82).includes('before_ids:=array_remove(ids,NULL);'));
});

test('a restore loads merge lineage before the records that are compared through it',()=>{
 // The load order is private to the repository; the history restore test in tests/integration proves it against PostgreSQL.
 const source=readFileSync(new URL('../server/persistence/postgresRepository.js',import.meta.url),'utf8');
 assert.ok(source.includes("table!=='crm_party_merges').flatMap(table=>table==='organizations'?[table,'crm_party_merges']:[table])"));
 assert.match(source,/const RESTORE_MERGE_GUARDS=[\s\S]*?'crm_party_profiles'[\s\S]*?crm_merge_reference_guard/);
 assert.ok(TENANT_TABLES.indexOf('organizations')<TENANT_TABLES.indexOf('crm_party_profiles'));
});

test('the email guards look up earlier records one recipient at a time',()=>{
 // Working the merge group out per address instead of per recipient made approving 502 recipients take minutes on old statistics.
 assert.equal(sqlOf(85).split("AND NOT EXISTS(SELECT 1 FROM unnest(public.wimblo_crm_party_group(p.party_id)) AS member(party_id)").length-1,2);
 assert.equal(sqlOf(85).split("member.party_id<>p.party_id OFFSET 0)").length-1,2);
});
