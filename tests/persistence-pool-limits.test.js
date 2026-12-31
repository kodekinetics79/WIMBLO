// The pool under load, with a stand-in driver: no database is opened.
import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {randomUUID} from 'node:crypto';
import {createPostgresPool,PERSISTENCE_CODES} from '../server/persistence/index.js';

function driver(refusal=null){
 const state={connects:0,out:0};
 class Pool{
  on(){}
  async connect(){
   state.connects++;
   if(refusal)throw refusal();
   state.out++;
   return {on(){},removeListener(){},release:()=>{state.out--;},query:async()=>({rows:[]})};
  }
  async end(){}
 }
 return {Pool,state};
}
const make=(Pool,options={})=>createPostgresPool({host:'127.0.0.1',Pool,acquireAttempts:1,circuitFailureThreshold:2,circuitOpenMs:30,...options});
const touch=pool=>pool.withAdminSession(session=>session.query('SELECT 1'));

test('the circuit opens again when the database is still down after the pause',async()=>{
 const {Pool,state}=driver(()=>Object.assign(new Error('refused'),{code:'ECONNREFUSED'}));
 const pool=make(Pool);
 for(let i=0;i<2;i++)await assert.rejects(touch(pool));
 await sleep(60);
 await assert.rejects(touch(pool));
 assert.equal(state.connects,3);
 await assert.rejects(touch(pool),error=>error.detail.circuitOpen===true);
 assert.equal(state.connects,3);
});

test('a pool with no free connection is busy, not a failed database',async()=>{
 const {Pool,state}=driver(()=>new Error('timeout exceeded when trying to connect'));
 const pool=make(Pool);
 for(let i=0;i<4;i++)await assert.rejects(touch(pool),{code:PERSISTENCE_CODES.UNAVAILABLE});
 assert.equal(state.connects,4);
 assert.equal(pool.stats.circuitOpen,false);
});

test('one organization’s writes never take the last connection',async()=>{
 const {Pool,state}=driver(),pool=make(Pool,{max:3}),tenant=randomUUID(),order=[];
 let finish;const held=new Promise(resolve=>{finish=resolve;});
 const writing=name=>pool.withTransaction(tenant,async()=>{order.push(name);await held;});
 const writes=[writing('first'),writing('second'),writing('third')];
 await pool.withTransaction(randomUUID(),async()=>{order.push('other');});
 await pool.withTransaction(tenant,async()=>{order.push('read');},{readOnlySnapshot:true});
 assert.deepEqual(order,['first','second','other','read']);
 assert.equal(state.out,2);
 finish();
 await Promise.all(writes);
 assert.deepEqual(order,['first','second','other','read','third']);
});

test('a write that waits too long for its organization is refused, and the next one still runs',async()=>{
 const {Pool}=driver(),pool=make(Pool,{max:3,transactionTimeoutMs:30}),tenant=randomUUID();
 let finish;const held=new Promise(resolve=>{finish=resolve;});
 const running=[pool.withTransaction(tenant,()=>held),pool.withTransaction(tenant,()=>held)];
 await assert.rejects(pool.withTransaction(tenant,async()=>assert.fail('must not run')),{code:PERSISTENCE_CODES.TIMEOUT});
 finish();await Promise.all(running);
 assert.equal(await pool.withTransaction(tenant,async()=>'ran'),'ran');
});
