import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {readPage,cursorScope,encodeCursor,decodeCursor,pageOf} from '../server/production/volunteerPages.js';
import {createVolunteerRepository} from '../server/production/volunteerRepository.js';
import {createPager} from '../src/production/VolunteerPageApi.js';

const tenantId=randomUUID(),identityId=randomUUID(),opportunityId=randomUUID(),shiftId=randomUUID();
const invalid={code:'PERSISTENCE_INVALID'};

test('limit defaults to 50, is bounded to 1..100 and unknown or repeated parameters are refused',()=>{
 assert.deepEqual(readPage({}),{limit:50,cursor:null,filters:{}});
 assert.equal(readPage({limit:'1'}).limit,1);
 assert.equal(readPage({limit:'100'}).limit,100);
 for(const limit of ['0','101','-1','1.5','abc','',['1','2'],'1e2'])assert.throws(()=>readPage({limit}),invalid,String(limit));
 assert.throws(()=>readPage({page:'2'}),invalid);
 assert.throws(()=>readPage({shiftId}),invalid);
 assert.throws(()=>readPage({cursor:['a','b']}),invalid);
 assert.throws(()=>readPage({cursor:''}),invalid);
 assert.deepEqual(readPage({shiftId:shiftId.toUpperCase()},['shiftId']).filters,{shiftId});
 assert.throws(()=>readPage({shiftId:'x'},['shiftId']),invalid);
 assert.deepEqual(readPage({status:'waitlisted',q:'  Ada '},['status','q']).filters,{status:'waitlisted',q:'Ada'});
 assert.throws(()=>readPage({status:'gone'},['status']),invalid);
 assert.throws(()=>readPage({q:'x'.repeat(101)},['q']),invalid);
 assert.throws(()=>readPage({q:'a\u0000'},['q']),invalid);
});

test('a cursor is canonical and bound to its list, tenant, parent and filters',()=>{
 const scope=cursorScope('signups',tenantId,opportunityId,shiftId,{status:'confirmed'});
 const cursor=encodeCursor(scope,['7']);
 assert.deepEqual(decodeCursor(cursor,scope,['number']),['7']);
 assert.equal(decodeCursor(null,scope,['number']),null);
 for(const other of [cursorScope('hours',tenantId,opportunityId,shiftId,{status:'confirmed'}),
  cursorScope('signups',randomUUID(),opportunityId,shiftId,{status:'confirmed'}),
  cursorScope('signups',tenantId,randomUUID(),shiftId,{status:'confirmed'}),
  cursorScope('signups',tenantId,opportunityId,randomUUID(),{status:'confirmed'}),
  cursorScope('signups',tenantId,opportunityId,shiftId,{})]){
  assert.throws(()=>decodeCursor(cursor,other,['number']),invalid);
 }
 const forged=value=>Buffer.from(value).toString('base64url');
 for(const bad of ['%%%',cursor+'=',cursor.slice(0,-3),forged('null'),forged('[]'),forged(JSON.stringify({s:scope,k:['7'],x:1})),
  forged(JSON.stringify({s:scope,k:['0']})),forged(JSON.stringify({s:scope,k:[7]})),forged(JSON.stringify({s:scope,k:['7','8']})),'a'.repeat(401)]){
  assert.throws(()=>decodeCursor(bad,scope,['number']),invalid,bad);
 }
 assert.throws(()=>decodeCursor(encodeCursor(scope,['2026-01-01',randomUUID()]),scope,['time','id']),invalid);
});

test('a page returns at most the limit and a cursor only when another row exists',()=>{
 const rows=[{n:'1'},{n:'2'},{n:'3'}];
 const full=pageOf(rows,2,'s',row=>[row.n],row=>row.n);
 assert.deepEqual(full.items,['1','2']);
 assert.deepEqual(decodeCursor(full.nextCursor,'s',['number']),['2']);
 assert.deepEqual(pageOf(rows,3,'s',row=>[row.n],row=>row.n),{items:['1','2','3'],nextCursor:null});
 assert.deepEqual(pageOf([],3,'s',row=>[row.n],row=>row.n),{items:[],nextCursor:null});
});

const stamp='2026-12-20T12:00:00.000000Z';
function fixture(rows){
 const queries=[];
 const db={async query(sql,args=[]){
  if(sql.includes('wimblo_crm_write_gate()')||sql.includes('pg_advisory_xact_lock'))return {rows:[]};
  const op=sql.match(/\/\*volunteer:([a-z-]+)\*\//)?.[1];
  if(op==='actor')return {rows:[{role:'viewer'}]};
  queries.push({op,sql,args});
  return {rows:rows[op]??[]};
 }};
 const repo=createVolunteerRepository({
  tenantPool:{async withTransaction(id,fn){return fn(db);}},
  moduleService:{async authorize(){return {allowed:true};}},
  auditService:{async assertActor(){}}
 });
 const auth={tenantId,identityId,membership:{role:'viewer',status:'active'},tenant:{status:'active'}};
 return {repo,auth,queries};
}
const opportunity=(id=randomUUID())=>({opportunity_id:id,name:'Day',description:'Help',location:'Hall',status:'open',version:1,
 shift_count:'0',confirmed_count:'0',waitlisted_count:'0',page_at:stamp,created_at:new Date(stamp),starts_at:new Date(stamp),ends_at:new Date(stamp),
 capacity:1,shift_id:randomUUID(),signup_id:randomUUID(),party_id:randomUUID(),display_name:'A',eligible:true,hours_locked:true,queue_number:'3',
 activity_id:randomUUID(),action:'created',signup_ref:null,actor_identity_id:identityId,at:new Date(stamp)});

test('opportunities, shifts, signups and history return bounded pages that continue from the last row',async()=>{
 const data=[opportunity(),opportunity(),opportunity()];
 const {repo,auth,queries}=fixture({summary:data,shifts:data,signups:data,history:data,'shift-exists':[{}],'opportunity-exists':[{}]});
 for(const [name,extra,key] of [['list',{},'summary'],['shifts',{opportunityId},'shifts'],['signups',{opportunityId,shiftId},'signups'],['activity',{opportunityId},'history']]){
  const first=await repo[name]({auth,...extra,query:{limit:'2'}});
  assert.deepEqual(Object.keys(first),['items','nextCursor'],name);
  assert.equal(first.items.length,2,name);
  const query=queries.findLast(entry=>entry.op===key);
  assert.match(query.sql,/LIMIT \$\d/,name);
  assert.equal(query.args.at(-1),3,name);
  queries.length=0;
  await repo[name]({auth,...extra,query:{limit:'2',cursor:first.nextCursor}});
  const next=queries.findLast(entry=>entry.op===key);
  assert.ok(next.args.includes(name==='signups'?'3':stamp),name);
  await assert.rejects(repo[name]({auth:{...auth,tenantId:randomUUID()},...extra,query:{cursor:first.nextCursor}}),invalid,name);
  queries.length=0;
  await repo[name]({auth,...extra});
  assert.equal(queries.findLast(entry=>entry.op===key).args.at(-1),51,name);
 }
});

test('a missing opportunity or shift is not found, and opportunity detail carries counts only',async()=>{
 const one=opportunity(opportunityId);
 const {repo,auth}=fixture({summary:[one]});
 assert.deepEqual(Object.keys(await repo.get({auth,opportunityId})),['opportunity']);
 const empty=fixture({});
 for(const [name,extra] of [['get',{opportunityId}],['shifts',{opportunityId}],['signups',{opportunityId,shiftId}],['activity',{opportunityId}]]){
  await assert.rejects(empty.repo[name]({auth:empty.auth,...extra}),{status:404},name);
 }
});

test('signup rows say whether service hours block cancellation, only to roles that may see hours',async()=>{
 const {repo,auth,queries}=fixture({signups:[opportunity()],'shift-exists':[{}]});
 await repo.signups({auth,opportunityId,shiftId,query:{}});
 assert.ok(queries.findLast(entry=>entry.op==='signups').args.includes(false));
});

const later=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};

test('the pager appends without repeats, reports what was added and keeps rows when a page fails',async()=>{
 const calls=[];let gate;
 const pager=createPager((cursor,signal)=>{calls.push({cursor,signal});gate=later();return gate.promise;},()=>{},row=>row.id);
 const first=pager.reload();
 assert.equal(pager.state.loading,true);
 gate.resolve({items:[{id:1},{id:2}],nextCursor:'a'});await first;
 assert.deepEqual([pager.state.items.length,pager.state.added,pager.state.loading,pager.state.loaded],[2,null,false,true]);
 const failed=pager.more();
 pager.more();
 assert.equal(calls.length,2,'a second press while loading does nothing');
 gate.reject(new Error('down'));await failed;
 assert.equal(pager.state.items.length,2);
 assert.equal(pager.state.error.message,'down');
 assert.equal(pager.state.nextCursor,'a');
 const second=pager.more();
 assert.equal(calls[2].cursor,'a');
 gate.resolve({items:[{id:2},{id:3}],nextCursor:null});await second;
 assert.deepEqual(pager.state.items.map(row=>row.id),[1,2,3]);
 assert.deepEqual([pager.state.added,pager.state.error,pager.state.nextCursor],[1,null,null]);
 await pager.more();
 assert.equal(calls.length,3);
});

test('a reload replaces the rows and a superseded or stopped load changes nothing',async()=>{
 const gates=[];let changes=0;
 const pager=createPager((cursor,signal)=>{const gate=later();gates.push({gate,signal});return gate.promise;},()=>changes++,row=>row.id);
 const old=pager.reload(),fresh=pager.reload();
 assert.equal(gates[0].signal.aborted,true);
 gates[1].gate.resolve({items:[{id:'new'}],nextCursor:null});await fresh;
 gates[0].gate.resolve({items:[{id:'old'}],nextCursor:'x'});await old;
 assert.deepEqual(pager.state.items,[{id:'new'}]);
 const stopped=pager.reload();const before=changes;
 pager.stop();
 gates[2].gate.resolve({items:[],nextCursor:null});await stopped;
 assert.equal(changes,before);
 assert.equal(gates[2].signal.aborted,true);
});

function screen(){
 const entry=fileURLToPath(new URL('../src/production/VolunteerPages.jsx',import.meta.url));
 const built=buildSync({entryPoints:[entry],write:false,platform:'node',bundle:true,format:'cjs',external:['react']});
 const used={current:false},module={exports:{}};
 new Function('require','module','exports',built.outputFiles[0].text)(()=>({...React,useRef:()=>used}),module,module.exports);
 let loads=0;
 const show=state=>{
  const tree=module.exports.LoadMore({noun:'shifts',one:'shift',
   pages:{items:[],nextCursor:null,loading:false,error:null,loaded:true,added:null,...state,more:()=>loads++}});
  return {tree,html:renderToStaticMarkup(tree)};
 };
 const press=state=>{
  const find=node=>React.isValidElement(node)?node.type==='button'?node:
   React.Children.toArray(node.props.children).map(find).find(Boolean):undefined;
  find(show(state).tree).props.onClick();return loads;
 };
 return {show,press};
}

test('load more stays in the page, announces what arrived and is inert while busy or finished',()=>{
 const {show,press}=screen();
 assert.match(show({loaded:false,loading:true}).html,/role="status">Loading shifts…/);
 assert.doesNotMatch(show({}).html,/<button/);
 const more=show({nextCursor:'next'}).html;
 assert.match(more,/<p role="status"><\/p>/);assert.match(more,/aria-disabled="false">Load more shifts</);
 const busy=show({nextCursor:'next',loading:true}).html;
 assert.match(busy,/aria-disabled="true">Loading…</);assert.doesNotMatch(busy,/ disabled=/);
 assert.equal(press({nextCursor:'next',loading:true}),0);assert.equal(press({nextCursor:'next'}),1);
 const added=show({nextCursor:'next',added:50}).html;assert.match(added,/50 more shifts added\./);
 assert.match(show({added:1}).html,/1 more shift added\..*aria-disabled="true">All shifts shown</s);
 assert.equal(press({added:1}),1);
});
test('a failed page offers retry and explains lost access',()=>{
 const {show,press}=screen();
 const failed=show({nextCursor:'next',error:{status:503}}).html;
 assert.match(failed,/role="alert"[^>]*>Could not load shifts\./);assert.match(failed,/Retry loading shifts/);
 assert.match(show({loaded:false,error:{status:403}}).html,/Sign out and sign in again/);
 assert.equal(press({loaded:false,error:{status:503}}),1);
});
