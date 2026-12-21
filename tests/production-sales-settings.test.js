import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {PERSISTENCE_CODES as codes} from '../server/persistence/contract.js';
import {updatePipelineSettings,pipelineSettingsSchema} from '../server/production/salesPipelineSettings.js';

function fixture({role='owner',referenced=false,auditFails=false,isDefault=true,duplicateName=false,positions=[1,2,3,4],returnedRows=rows=>rows}={}){
 const tenantId=randomUUID(),actorIdentityId=randomUUID(),pipelineId=randomUUID();
 const base={tenant_id:tenantId,pipeline_id:pipelineId,created_at:'2026-12-01',updated_at:'2026-12-01',version:1};
 const pipeline={...base,name:'Sales',status:'active',is_default:isDefault,version:4};
 const stages=['open','open','won','lost'].map((kind,i)=>({...base,stage_id:randomUUID(),name:'Stage '+i,kind,position:positions[i],probability:[25,60,100,0][i]}));
 const input={tenantId,actorRole:'owner',actorIdentityId,pipelineId,expectedVersion:4,name:'Sales',
  stages:stages.map(s=>({stageId:s.stage_id,name:s.name,probability:s.probability}))};
 const order=[],events=[];
 const session={async query(sql,args){
  const key=sql.match(/\/\*settings:([a-z-]+)\*\//)?.[1];
  order.push(key);
  assert.equal(args[0],tenantId);
  switch(key){
   case 'authority':assert.equal(args[1],actorIdentityId);return {rows:role?[{role}]:[]};
   case 'lock':return {rows:[]};
   case 'pipeline':return {rows:args[1]===pipelineId&&(isDefault||args[2]===true)?[pipeline]:[]};
   case 'duplicate':assert.equal(args[1],pipelineId);return {rows:duplicateName?[{used:true}]:[]};
   case 'stages':return {rows:stages};
   case 'references':return {rows:referenced?[{used:true}]:[]};
   case 'rename':return {rows:[{...pipeline,name:args[2],version:5,updated_at:args[3]}]};
   case 'defaults':
    assert.match(sql,/position=v\.position/);
    return {rows:returnedRows(JSON.parse(args[2]).map(change=>({
     ...stages.find(s=>s.stage_id===change.stageId),name:change.name,probability:change.probability,
     position:change.position,stage_id:change.stageId,version:2,updated_at:args[3]
    })))};
   default:assert.fail(sql);
  }
 }};
 const deps={
  tenantPool:{withTransaction(tenant,write){assert.equal(tenant,tenantId);return write(session);}},
  auditService:{async recordInTransaction(tx,event){assert.equal(tx,session);if(auditFails)throw Error('Audit unavailable');events.push(event);}},
  clock:()=>new Date('2026-12-20T10:00:00Z')
 };
 return {input,order,events,deps,save:()=>updatePipelineSettings(deps,input)};
}

test('pipeline changes only revised defaults and records one name-free audit in the same transaction',async()=>{
 const {input,events,save,order}=fixture();
 input.auditSession={tenantId:input.tenantId,identityId:input.actorIdentityId};
 input.name='  Regional sales  ';
 input.stages[1].name='Proposal';
 input.stages[1].probability=70;
 const result=await save();
 assert.equal(result.name,'Regional sales');
 assert.equal(result.version,5);
 assert.deepEqual(result.stages.map(s=>s.stageId),input.stages.map(s=>s.stageId));
 assert.deepEqual(result.stages.map(s=>s.version),[1,2,1,1]);
 assert.equal(result.stages[1].name,'Proposal');
 assert.equal(result.stages[1].probability,70);
 assert.deepEqual(order.slice(0,5),['authority','lock','pipeline','stages','references']);
 assert.deepEqual(events,[{auditSession:input.auditSession,tenantId:input.tenantId,actorIdentityId:input.actorIdentityId,action:'sales.pipeline.updated',
  targetType:'pipeline',targetId:input.pipelineId,details:{previousVersion:4,version:5,renamed:true,
   changes:[{stageId:input.stages[1].stageId,renamed:true,previousProbability:60,probability:70}]}}]);
});

test('unchanged pipeline preserves all versions without a write or audit',async()=>{
 const f=fixture({role:'admin'});f.input.actorRole='admin';
 assert.equal((await f.save()).version,4);
 assert.deepEqual(f.order,['authority','lock','pipeline','stages']);
 assert.deepEqual(f.events,[]);
});

test('no authority or audit service means no settings write',async()=>{
 for(const role of [null,'staff','viewer']){
  const f=fixture({role});await assert.rejects(f.save,{code:codes.ISOLATION});
  assert.deepEqual(f.order,['authority']);
 }
 const f=fixture();f.deps.auditService=null;
 await assert.rejects(f.save,{code:codes.ISOLATION});
 const g=fixture({auditFails:true});g.input.name='Changed';await assert.rejects(g.save,/Audit unavailable/);
});

test('settings refuse stale, foreign or historically referenced names while allowing future defaults',async()=>{
 const stale=fixture();stale.input.expectedVersion=3;await assert.rejects(stale.save,{code:codes.CONFLICT});
 const other=fixture();other.input.pipelineId=randomUUID();await assert.rejects(other.save,{code:codes.NOT_FOUND});
 const history=fixture({referenced:true});history.input.stages[0].name='Fresh';
 await assert.rejects(history.save,{code:codes.CONFLICT});
 assert.ok(!history.order.includes('rename'));
 const next=fixture({referenced:true});next.input.stages[0].probability=90;
 assert.equal((await next.save()).stages[0].probability,90);
 assert.ok(!next.order.includes('references'));
});

test('settings refuse invalid names, probabilities, new properties and changed membership or terminal order',async()=>{
 for(const mutate of [s=>s.reverse(),s=>s.push(s.splice(2,1)[0]),s=>s[1].stageId=s[0].stageId,s=>s.pop(),s=>s[0].stageId=randomUUID(),s=>s[0].kind='lost',s=>s[1].name=' stage 0 ',
  s=>s[0].name=' ',s=>s[2].probability=99,s=>s[3].probability=1,s=>s[0].probability=-1,s=>s[0].probability=0.5]){
  const f=fixture();mutate(f.input.stages);
  await assert.rejects(f.save,{code:codes.INVALID});
  assert.ok(!f.order.includes('rename'));
 }
});

test('reordering used open stages preserves identities, numeric positions and independent names in one update',async()=>{
 const f=fixture({referenced:true,positions:[2,5,9,10]});
 const [first,second,won,lost]=f.input.stages;
 f.input.stages=[{...second,probability:75},first,won,lost];
 const result=await f.save();
 assert.equal(result.version,5);
 assert.deepEqual(result.stages.map(s=>s.stageId),[second.stageId,first.stageId,won.stageId,lost.stageId]);
 assert.deepEqual(result.stages.map(s=>s.name),[second.name,first.name,won.name,lost.name]);
 assert.deepEqual(result.stages.map(s=>s.position),[2,5,9,10]);
 assert.deepEqual(result.stages.map(s=>s.version),[2,2,1,1]);
 assert.deepEqual(f.order.filter(k=>k==='defaults'),['defaults']);
 assert.ok(!f.order.includes('references'));
 assert.deepEqual(f.events[0].details.changes,[
  {stageId:second.stageId,renamed:false,previousPosition:5,position:2,previousProbability:60,probability:75},
  {stageId:first.stageId,renamed:false,previousPosition:2,position:5,previousProbability:25,probability:25}
 ]);
});

test('reordering alone is an audited change even if the database returns rows out of order',async()=>{
 const f=fixture({isDefault:false,returnedRows:rows=>rows.reverse()});
 f.input.namedPipeline=true;
 const [first,second,won,lost]=f.input.stages;
 f.input.stages=[second,first,won,lost];
 const result=await f.save();
 assert.equal(result.version,5);
 assert.deepEqual(result.stages.map(s=>s.stageId),f.input.stages.map(s=>s.stageId));
 assert.deepEqual(f.events[0].details.changes.map(c=>[c.previousPosition,c.position]),[[2,1],[1,2]]);
 assert.equal(f.events[0].details.renamed,false);
});

test('partial, misidentified or misplaced stage updates conflict before audit',async()=>{
 for(const returnedRows of [rows=>rows.slice(1),rows=>[rows[0],{...rows[1],stage_id:randomUUID()}],
   rows=>rows.map(row=>({...row,position:1}))]){
  const f=fixture({returnedRows});
  const [first,second,won,lost]=f.input.stages;
  f.input.stages=[second,first,won,lost];
  await assert.rejects(f.save,{code:codes.CONFLICT});
  assert.deepEqual(f.events,[]);
 }
});

test('a revoked administrator cannot reorder a named pipeline',async()=>{
 const f=fixture({role:'manager',isDefault:false});
 f.input.namedPipeline=true;
 const [first,second,won,lost]=f.input.stages;
 f.input.stages=[second,first,won,lost];
 await assert.rejects(f.save,{code:codes.ISOLATION});
 assert.deepEqual(f.order,['authority']);
});

test('an open stage reorder does not bypass rename protection or stale checks',async()=>{
 for(const which of ['rename','stale']){
  const f=fixture({referenced:true});
  const [first,second,won,lost]=f.input.stages;
  f.input.stages=[second,first,won,lost];
  if(which==='rename')second.name='Repurposed';else f.input.expectedVersion=2;
  await assert.rejects(f.save,{code:codes.CONFLICT});
  assert.ok(!f.order.includes('rename'));
  assert.deepEqual(f.events,[]);
 }
});

test('the named route can edit an additional pipeline, while the default route cannot be redirected',async()=>{
 const f=fixture({isDefault:false,role:'admin'});
 f.input.actorRole='admin';
 f.input.stages[0].probability=40;
 await assert.rejects(f.save,{code:codes.NOT_FOUND});
 f.input.namedPipeline=true;
 const result=await f.save();
 assert.equal(result.pipelineId,f.input.pipelineId);
 assert.equal(result.isDefault,false);
 assert.equal(result.stages[0].probability,40);
 const {actorRole,actorIdentityId,tenantId,...body}=f.input;
 assert.equal(pipelineSettingsSchema.safeParse(body).success,false);
});

test('renaming to another tenant-local pipeline name conflicts without mutating either pipeline',async()=>{
 const f=fixture({duplicateName:true});
 f.input.name='  north  ';
 await assert.rejects(f.save,{code:codes.CONFLICT});
 assert.ok(f.order.indexOf('lock')<f.order.indexOf('duplicate'));
 assert.ok(!f.order.includes('rename'));
 assert.deepEqual(f.events,[]);
});
