import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import pg from 'pg';
import {createPostgresPool} from '../server/persistence/pool.js';

function fixture(t,{refuseGate=false}={}){
 const queries=[],releases=[],client=new EventEmitter();
 client.query=async(sql,values)=>{queries.push({sql,values});if(refuseGate&&sql.includes('wimblo_crm_write_gate'))throw Object.assign(new Error('Gate unavailable'),{code:'42501'});return {rows:[]};};
 client.release=destroy=>releases.push(destroy);
 const driver=new EventEmitter();driver.connect=async()=>client;driver.end=async()=>{};
 t.mock.method(pg,'Pool',function(){return driver;});
 const pool=createPostgresPool({host:'127.0.0.1',acquireAttempts:1});t.after(()=>pool.end());
 return {pool,queries,releases};
}
const tenant='8669be9b-7da2-4aac-a4e4-8fa09462bbf0';
test('tenant transaction acquires the shared write gate before any caller row lock',async t=>{
 const f=fixture(t);await f.pool.withTransaction(tenant,s=>s.query('SELECT subject_id FROM crm_subjects FOR SHARE'));
 const gate=f.queries.findIndex(({sql})=>sql.includes('wimblo_crm_write_gate'));
 assert.ok(gate>1);assert.ok(gate<f.queries.findIndex(({sql})=>sql.includes('FOR SHARE')));
 assert.deepEqual(f.queries[1].values,['wimblo.tenant_id',tenant,true]);assert.equal(f.queries.at(-1).sql,'COMMIT');assert.deepEqual(f.releases,[false]);
});
test('a denied gate rolls back without invoking caller work or retrying',async t=>{
 const f=fixture(t,{refuseGate:true});let called=0;
 await assert.rejects(()=>f.pool.withTransaction(tenant,async()=>{called++;}),error=>error.status===403);
 assert.equal(called,0);assert.equal(f.queries.filter(({sql})=>sql.includes('wimblo_crm_write_gate')).length,1);assert.equal(f.queries.at(-1).sql,'ROLLBACK');assert.deepEqual(f.releases,[false]);
});
test('ordinary reads and administrative migration sessions do not acquire the tenant write gate',async t=>{
 const f=fixture(t);await f.pool.withTenantSession(tenant,s=>s.query('SELECT party_id FROM parties'));await f.pool.withAdminSession(s=>s.query('SELECT 1'));
 assert.equal(f.queries.some(({sql})=>sql.includes('wimblo_crm_write_gate')),false);
});
