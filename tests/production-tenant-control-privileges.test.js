import test from 'node:test';
import assert from 'node:assert/strict';
import {assertRowLevelSecurityEffective,CONTROL_PLANE_TABLES,TENANT_TABLES,TENANT_FOUNDATION_TABLES,PERSISTENCE_CODES} from '../server/persistence/index.js';

const FUNCTIONS=Object.freeze([
 'public.wimblo_current_tenant()',
 'wimblo_platform.tenant_state(uuid)',
 'wimblo_platform.runnable_tenant_ids()','wimblo_platform.due_tenant_ids(text[],boolean,boolean)',
 'wimblo_platform.dead_letter_count()','wimblo_platform.lock_first_owner_workspace(uuid)',
 'wimblo_platform.active_membership(uuid,uuid)',
 'wimblo_platform.membership_role(uuid,uuid)',
 'wimblo_platform.object_lifecycle_update(uuid,text,integer,text,text,boolean,date,timestamptz)',
 'wimblo_platform.append_sensitive_audit(uuid,text,text,text,jsonb)'
]);

function tenantSession({tablePrivilege=null,functionPrivilege=null}={}){
 return {async query(sql,params=[]){
  if(sql.includes('FROM pg_roles'))return {rows:[{name:'wimblo_tenant',rolsuper:false,rolbypassrls:false}]};
  if(sql.includes('FROM pg_class'))return {rows:[...TENANT_TABLES.map(relname=>({nspname:'public',relname})),...TENANT_FOUNDATION_TABLES.map(name=>({nspname:'wimblo_platform',relname:name.replace('wimblo_platform.','')})),{nspname:'wimblo_platform',relname:'sensitive_audit'}].map(row=>({...row,relrowsecurity:true,relforcerowsecurity:true,isolating_policies:1}))};
  if(sql.includes('/*role:protected-privileges*/'))return {rows:[]};
  if(sql.includes('has_table_privilege'))return {rows:[...CONTROL_PLANE_TABLES,'wimblo_platform.control_audit'].map(object_name=>({object_name,has_privilege:object_name===tablePrivilege}))};
  if(sql.includes('has_function_privilege')){
   assert.ok(params[0].includes('public.wimblo_current_tenant()'));
   return {rows:FUNCTIONS.map(signature=>({signature,executable:['public.wimblo_current_tenant()','wimblo_platform.active_membership(uuid,uuid)','wimblo_platform.membership_role(uuid,uuid)','wimblo_platform.object_lifecycle_update(uuid,text,integer,text,text,boolean,date,timestamptz)','wimblo_platform.append_sensitive_audit(uuid,text,text,text,jsonb)'].includes(signature)||signature===functionPrivilege}))};
  }
  throw new Error(`Unexpected tenant-role assertion query: ${sql}`);
 }};
}

async function isolationFailure(session){
 let failure;
 try{await assertRowLevelSecurityEffective(session);}catch(error){failure=error;}
 assert.ok(failure,'unsafe tenant privilege unexpectedly passed startup');
 assert.equal(failure.code,PERSISTENCE_CODES.ISOLATION);
 return failure;
}

test('tenant startup independently names the exact forbidden control table',async()=>{
 const failure=await isolationFailure(tenantSession({tablePrivilege:'wimblo_platform.memberships'}));
 assert.match(failure.message,/wimblo_platform\.memberships/);
 assert.doesNotMatch(failure.message,/tenant_state/);
});

test('tenant startup independently names the exact forbidden control function',async()=>{
 const failure=await isolationFailure(tenantSession({functionPrivilege:'wimblo_platform.tenant_state(uuid)'}));
 assert.match(failure.message,/wimblo_platform\.tenant_state\(uuid\)/);
 assert.doesNotMatch(failure.message,/memberships/);
});
