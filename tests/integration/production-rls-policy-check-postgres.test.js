import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {createPostgresPool,assertRowLevelSecurityEffective} from '../../server/persistence/index.js';
import {createProductionHarness,localDatabaseUrl} from '../e2e/production-harness.mjs';

test('startup refuses a permissive policy that does not scope by tenant, on reads or writes',async t=>{
 // The harness owns the disposable database and its roles, and removes them afterwards.
 const {tenantPool,database}=await createProductionHarness(resolve(import.meta.dirname,'../..'),cleanup=>t.after(cleanup));
 const url=localDatabaseUrl();url.pathname='/'+database;
 const owner=createPostgresPool({connectionString:url.toString(),max:1,acquireAttempts:1});t.after(()=>owner.end());
 const alter=sql=>owner.withAdminSession(s=>s.query(sql));
 // The message of the policy stage only; later privilege probes are a separate concern.
 const policyProblem=async()=>{try{await tenantPool.withAdminSession(assertRowLevelSecurityEffective);}catch(error){return /Tenant isolation is not in force/.test(error.message)?error.message:null;}return null;};
 assert.equal(await policyProblem(),null,'the migrated schema passes');
 for(const policy of [
  'USING (true)',
  'FOR INSERT WITH CHECK (true)',
  'USING (tenant_id=wimblo_current_tenant()) WITH CHECK (true)',
  'USING (tenant_id=wimblo_current_tenant() OR true)',
  'USING (tenant_id=wimblo_current_tenant()) WITH CHECK (tenant_id=wimblo_current_tenant() OR true)',
  'FOR SELECT USING (wimblo_current_tenant() IS NOT NULL)'
 ]){
  await alter('CREATE POLICY loose ON parties '+policy);
  assert.match(await policyProblem()??'accepted',/parties \(permissive policy/,policy);
  await alter('DROP POLICY loose ON parties');
 }
 // One of the two clauses is legitimately absent on read, delete and insert policies.
 for(const policy of ['FOR SELECT USING','FOR DELETE USING','FOR INSERT WITH CHECK','FOR UPDATE USING']){
  await alter('CREATE POLICY scoped ON parties '+policy+' (tenant_id=wimblo_current_tenant())');
  assert.equal(await policyProblem(),null,policy);
  await alter('DROP POLICY scoped ON parties');
 }
 // A restrictive policy can only narrow access.
 await alter('CREATE POLICY narrow ON parties AS RESTRICTIVE USING (true)');
 assert.equal(await policyProblem(),null);
});
