import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

function harness(path,dependencies={}){
 let index=0,state=[],effects=[];
 const mock={...React,useState(initial){const i=index++;if(!(i in state))state[i]=typeof initial==='function'?initial():initial;return [state[i],value=>state[i]=typeof value==='function'?value(state[i]):value];},useRef(initial){const i=index++;return state[i]??=({current:initial});},useEffect(fn){index++;effects.push(fn);},useMemo(fn){index++;return fn();},lazy(){return()=>null;}};
 const module={exports:{}},source=readFileSync(new URL('../'+path,import.meta.url),'utf8'),code=transformSync(source,{loader:'jsx',format:'cjs'}).code;
 new Function('require','module','exports',code)(id=>id==='react'?mock:dependencies[id]||{__esModule:true,default:()=>null},module,module.exports);
 return {render(props){index=0;effects=[];return module.exports.default(props);},effects:()=>effects,exports:module.exports};
}
const find=(node,predicate)=>{if(!node||typeof node!=='object')return null;if(predicate(node))return node;for(const child of React.Children.toArray(node.props?.children)){const match=find(child,predicate);if(match)return match;}return null;};
const byName=(tree,name)=>find(tree,n=>n.props?.name===name);
const button=(tree,label)=>find(tree,n=>n.type==='button'&&React.Children.toArray(n.props.children).includes(label));
const form=tree=>find(tree,n=>n.type==='form'&&n.props['aria-label']==='Prepare constituent import');
const markup=tree=>renderToStaticMarkup(tree);
const click=(tree,label)=>button(tree,label).props.onClick();
const csv='external_key,display_name,legal_name\r\nORG001,Example Foundation,Example Foundation\r\n';
const file=(content=csv)=>{const buffer=new TextEncoder().encode(content);return {name:'sample.csv',size:buffer.byteLength,arrayBuffer:async()=>buffer.buffer};};
const batch={batchId:'11111111-1111-4111-8111-111111111111',status:'previewed',sourceSha256:'a'.repeat(64),version:1,rowCount:1,validCount:1,invalidCount:0,insertedCount:1,updatedCount:0,unchangedCount:0,errors:[]};
const make=async({respond,permitted=true}={})=>{
 const h=harness('src/production/ConstituentImport.jsx'),calls=[],applied=[];
 const props={permitted,client:{request:async(path,options)=>{calls.push([path,options]);return respond?await respond(path,options,calls):{batch:path.endsWith('/commit')?{...batch,status:'committed',version:2}:batch};}},onApplied:b=>applied.push(b),onClose(){}};
 const render=()=>h.render(props);
 let tree=render();
 if(permitted){
  byName(tree,'entityType').props.onChange({target:{value:'organizations'}});
  tree=render();byName(tree,'sourceSystem').props.onChange({target:{value:'source-a'}});
  tree=render();await byName(tree,'csvFile').props.onChange({target:{files:[file()],value:'sample.csv'}});
 }
 const preview=()=>form(render()).props.onSubmit({preventDefault(){}});
 const confirm=()=>byName(render(),'confirmImport').props.onChange({target:{checked:true}});
 return {h,render,calls,applied,props,preview,confirm};
};

test('import requires explicit preview and acknowledgement and sends the same file, scope and retry key',async()=>{
 const h=await make();
 let tree=h.render();
 assert.match(markup(tree),/external_key,display_name,legal_name/);
 assert.equal(button(tree,'Apply reviewed import').props.disabled,true);
 await h.preview();
 assert.equal(h.calls.length,1);
 const [path,preview]=h.calls[0];
 assert.equal(path,'/crm/imports/preview');
 assert.equal(preview.body,csv);
 assert.equal(preview.headers['Content-Type'],'text/csv');
 assert.equal(preview.headers['X-Entity-Type'],'organizations');
 assert.equal(preview.headers['X-Source-System'],'source-a');
 assert.match(preview.headers['Idempotency-Key'],/^[a-f0-9-]{36}$/);
 tree=h.render();
 assert.equal(button(tree,'Apply reviewed import').props.disabled,true);
 h.confirm();
 await click(h.render(),'Apply reviewed import');
 assert.equal(h.calls.length,2);
 const [commitPath,commit]=h.calls[1];
 assert.equal(commitPath,'/crm/imports/'+batch.batchId+'/commit');
 assert.equal(commit.body,preview.body);
 assert.equal(commit.headers['Idempotency-Key'],preview.headers['Idempotency-Key']);
 assert.equal(commit.headers['If-Match'],'1');
 assert.equal(commit.headers['X-Source-SHA256'],batch.sourceSha256);
 assert.equal(commit.headers['X-Entity-Type'],'organizations');
 assert.equal(commit.headers['X-Source-System'],'source-a');
 assert.equal(h.applied.length,1);
 assert.match(markup(h.render()),/Import complete/);
 assert.doesNotMatch(markup(h.render()),/sample\.csv|Example Foundation/);
});

test('invalid rows stay uncommittable and preview describes row issues without raw source values',async()=>{
 const invalid={...batch,rowCount:2,invalidCount:1,errors:[{rowNumber:3,field:'legal_name',code:'REQUIRED'}]};
 const h=await make({respond:async()=>({batch:invalid})});
 await h.preview();
 let tree=h.render();
 assert.match(markup(tree),/Fix the invalid rows/);
 assert.match(markup(tree),/legal_name/);
 assert.match(markup(tree),/Required value is missing/);
 assert.doesNotMatch(markup(tree),/Example Foundation/);
 assert.equal(button(tree,'Apply reviewed import').props.disabled,true);
 await click(tree,'Apply reviewed import');
 assert.equal(h.calls.length,1);
});

test('changing source or type invalidates the previous preview and allocates a new key',async()=>{
 const h=await make();
 await h.preview();h.confirm();
 let tree=h.render();
 byName(tree,'sourceSystem').props.onChange({target:{value:'source-b'}});
 tree=h.render();
 assert.equal(button(tree,'Apply reviewed import').props.disabled,true);
 assert.equal(button(tree,'Preview file').props.disabled,true);
 assert.doesNotMatch(markup(tree),/sample\.csv/);
 await byName(tree,'csvFile').props.onChange({target:{files:[file()],value:'sample.csv'}});
 await h.preview();
 assert.notEqual(h.calls[0][1].headers['Idempotency-Key'],h.calls[1][1].headers['Idempotency-Key']);
 assert.equal(h.calls[1][1].headers['X-Source-System'],'source-b');
 tree=h.render();byName(tree,'entityType').props.onChange({target:{value:'relationships'}});
 tree=h.render();
 assert.match(markup(tree),/from_party_type,from_party_external_key,to_party_type,to_party_external_key,type,effective_from/);
 assert.equal(button(tree,'Apply reviewed import').props.disabled,true);
});

test('unknown apply outcome retains exact preview/key for retry and prevents changing scope',async()=>{
 let commitCalls=0;
 const h=await make({respond:async(path)=>{if(!path.endsWith('/commit'))return {batch};if(++commitCalls===1)throw Object.assign(new Error('No response'),{code:'NETWORK_ERROR',status:0});return {batch:{...batch,status:'committed',version:2}};}});
 await h.preview(); h.confirm(); await click(h.render(),'Apply reviewed import');
 let tree=h.render();
 assert.match(markup(tree),/Could not confirm the import outcome/);
 assert.equal(byName(tree,'sourceSystem').props.disabled,true);
 assert.equal(byName(tree,'entityType').props.disabled,true);
 assert.equal(byName(tree,'csvFile').props.disabled,true);
 await click(tree,'Retry apply');
 assert.equal(h.calls.length,3);
 assert.equal(h.calls[2][1].headers['Idempotency-Key'],h.calls[1][1].headers['Idempotency-Key']);
 assert.equal(h.calls[2][1].body,h.calls[1][1].body);
 assert.equal(h.applied.length,1);
});

test('stale commit must be previewed again before apply and recent-auth error gives honest instruction',async()=>{
 let commits=0;
 const h=await make({respond:async(path)=>{if(!path.endsWith('/commit'))return {batch};throw Object.assign(new Error(++commits===1?'Import changed':'Recent authentication is required'),{status:commits===1?409:403});}});
 await h.preview();h.confirm();await click(h.render(),'Apply reviewed import');
 assert.match(markup(h.render()),/Preview the exact file again/);
 assert.equal(button(h.render(),'Apply reviewed import').props.disabled,true);
 await h.preview();assert.notEqual(h.calls[2][1].headers['Idempotency-Key'],h.calls[0][1].headers['Idempotency-Key']);
 h.confirm();await click(h.render(),'Apply reviewed import');
 assert.match(markup(h.render()),/signing in again/);
});

test('oversized files are rejected before reading and role denial never requests or reveals the form',async()=>{
 const h=await make();
 let read=false;
 await byName(h.render(),'csvFile').props.onChange({target:{value:'too-big.csv',files:[{name:'too-big.csv',size:1024*1024+1,arrayBuffer:async()=>{read=true;return new ArrayBuffer(0);}}]}});
 assert.equal(read,false);assert.match(markup(h.render()),/1 MiB/);
 assert.equal(button(h.render(),'Preview file').props.disabled,true);
 const denied=await make({permitted:false});
 assert.match(markup(denied.render()),/Import unavailable/);
 assert.equal(byName(denied.render(),'csvFile'),null);
 assert.equal(denied.calls.length,0);
});

test('People and organizations exposes import to writable production owners/admins only',()=>{
 const h=harness('src/production/CrmWorkspace.jsx'),core={code:'core',state:'enabled',capabilities:{read:true,write:true}};
 const props=(role,overrides={})=>({client:{request:async()=>({}),synthetic:false},session:{identity:{identityId:'id',displayName:'Demo Admin'},membership:{membershipId:'member-a',tenantId:'tenant-a',role}},modules:[core],initialRoute:'people',initialParties:[],initialMobile:false,...overrides});
 assert.ok(button(h.render(props('owner')),'Import CSV'));
 assert.ok(button(h.render(props('admin')),'Import CSV'));
 for(const role of ['staff','viewer'])assert.equal(button(h.render(props(role)),'Import CSV'),null);
 assert.equal(button(h.render(props('owner',{synthetic:true})),'Import CSV'),null);
 assert.equal(button(h.render(props('owner',{client:{synthetic:true}})),'Import CSV'),null);
 assert.equal(button(h.render(props('owner',{modules:[{...core,capabilities:{read:true,write:false}}]})),'Import CSV'),null);
});

test('extra source columns are visibly excluded and existing party linking is described honestly',async()=>{
 const h=await make({respond:async()=>({batch:{...batch,ignoredColumnCount:2}})});
 assert.match(markup(h.render()),/Optional existing_party_id links an exact matching active organization/);
 await h.preview();
 const shown=markup(h.render());
 assert.match(shown,/2 extra columns that will not be imported/);
 assert.match(shown,/Unchanged or linked/);
 assert.match(shown,/not a duplicate merge or a deletion/);
});

test('organization mapping conflict requires specific reviewed token and reason before a new preview',async()=>{
 let first=true;
 const targetSubjectId='22222222-2222-4222-8222-222222222222';
 const h=await make({respond:async(path)=>{
  if(path.endsWith('/preview')){if(first){first=false;throw Object.assign(new Error('changed'),{status:409});}return {batch};}
  if(path.endsWith('/review'))return {conflicts:[{externalKey:'ORG001',targetSubjectId,mappingTargetVersion:1,currentTargetVersion:2,reviewedToken:'opaque-review-token'}]};
  if(path.endsWith('/reconcile'))return {mapping:{targetVersion:2}};
  throw new Error(path);
 }});
 await h.preview();
 assert.equal(button(h.render(),'Apply reviewed import').props.disabled,true);
 await click(h.render(),'Review mapping conflicts');
 let tree=h.render();
 assert.match(markup(tree),/ORG001/);
 assert.match(markup(tree),new RegExp(targetSubjectId));
 assert.doesNotMatch(markup(tree),/opaque-review-token/);
 assert.equal(button(tree,'Accept reviewed target version').props.disabled,true);
 byName(tree,'reconciliationReason').props.onChange({target:{value:'Reviewed the exact saved record.'}});
 await click(h.render(),'Accept reviewed target version');
 tree=h.render();assert.match(markup(tree),/Preview the exact file again/);
 assert.equal(button(tree,'Apply reviewed import').props.disabled,true);
 const [reviewPath,reviewRequest]=h.calls[1], [reconcilePath,reconcileRequest]=h.calls[2];
 assert.equal(reviewPath,'/crm/imports/mappings/review');
 assert.equal(reviewRequest.headers['X-Entity-Type'],'organizations');
 assert.equal(reviewRequest.body,csv);
 assert.equal(reconcilePath,'/crm/imports/mappings/reconcile');
 assert.equal(reconcileRequest.headers['X-Entity-Type'],'organizations');
 assert.deepEqual(reconcileRequest.body,{reviewedToken:'opaque-review-token',reason:'Reviewed the exact saved record.'});
 await h.preview();
 assert.notEqual(h.calls[3][1].headers['Idempotency-Key'],h.calls[0][1].headers['Idempotency-Key']);
});

test('legacy Reports people import cannot apply invalid previews or call import endpoints in synthetic mode',async()=>{
 const core={code:'core',state:'enabled',capabilities:{read:true,write:true,export:true}},calls=[];
 const client={request:async(path,options)=>{calls.push([path,options]);return {batch:{...batch,invalidCount:1,rowCount:2}};}};
 const h=harness('src/production/ReportsWorkspace.jsx'),props={modules:[core],role:'admin',client,initialDashboard:{total:0}};
 let tree=h.render(props),fileInput=find(tree,node=>node.type==='input'&&node.props.type==='file');
 await fileInput.props.onChange({target:{files:[{name:'people.csv',text:async()=>csv,size:csv.length}]}});
 await click(h.render(props),'Preview file');
 tree=h.render(props);
 assert.match(markup(tree),/Fix the invalid rows/);
 assert.equal(button(tree,'Commit import').props.disabled,true);
 await click(tree,'Commit import');assert.equal(calls.length,1);
 const synthetic=harness('src/production/ReportsWorkspace.jsx'),syntheticProps={...props,client:{...client,synthetic:true}};
 tree=synthetic.render(syntheticProps);fileInput=find(tree,node=>node.type==='input'&&node.props.type==='file');
 assert.equal(fileInput.props.disabled,true);
 await fileInput.props.onChange({target:{files:[{name:'people.csv',text:async()=>csv}]}});
 await click(synthetic.render(syntheticProps),'Preview file');assert.equal(calls.length,1);
});

const reportsBatch={...batch,entityType:'people',sourceSystem:'wimblo-ui',status:'committed',version:2};
const reportsReversal={batchId:batch.batchId,entityType:'people',reversedCount:1,reversedAt:'2026-12-17T01:02:03.000Z'};
async function reportsHarness(respond,{openImport}={}){
 const h=harness('src/production/ReportsWorkspace.jsx'),calls=[];
 const props={modules:[{code:'core',state:'enabled',capabilities:{read:true,write:true,export:true}}],role:'admin',initialDashboard:{total:0},onOpenImport:openImport,client:{request:async(path,options)=>{calls.push([path,options]);return {batch:await respond(path,options,calls)};}}};
 const render=()=>h.render(props);
 await find(render(),node=>node.type==='input'&&node.props.type==='file').props.onChange({target:{files:[{name:'people.csv',text:async()=>csv,size:csv.length}]}});
 return {render,calls};
}

test('Reports confirms an exact committed people batch and hands its ID to the existing import workspace',async()=>{
 const opened=[],h=await reportsHarness(path=>path.endsWith('/commit')?reportsBatch:batch,{openImport:id=>opened.push(id)});
 await click(h.render(),'Preview file');await click(h.render(),'Commit import');
 const tree=h.render(),shown=markup(tree);
 assert.match(shown,/Import complete/);assert.match(shown,new RegExp(batch.batchId));
 assert.doesNotMatch(shown,/people\.csv/);assert.equal(button(tree,'Commit import').props.disabled,true);
 assert.equal(h.calls[0][1].headers['Idempotency-Key'],h.calls[1][1].headers['Idempotency-Key']);
 await click(tree,'Open reversal review');assert.deepEqual(opened,[batch.batchId]);assert.equal(h.calls.length,2);
});

test('Reports displays a historical reversal receipt from either preview or commit replay, not active import counts',async()=>{
 for(const stage of ['preview','commit']){
  const h=await reportsHarness(path=>path.endsWith('/'+stage)?{...reportsBatch,reversal:reportsReversal}:batch);
  await click(h.render(),'Preview file');if(stage==='commit')await click(h.render(),'Commit import');
  const tree=h.render(),shown=markup(tree);
  assert.match(shown,/Historical import/);assert.match(shown,/1 record[s]? retired/);assert.match(shown,/not deleted/);
  assert.match(shown,new RegExp(batch.batchId));assert.match(shown,/2026-12-17T01:02:03.000Z/);
  assert.doesNotMatch(shown,/Import complete|<dt>New<\/dt>/);assert.equal(button(tree,'Commit import').props.disabled,true);
 }
});

test('Reports retains an exact retry when a committed receipt is malformed and only confirms a matching response',async()=>{
 let malformed=true;
 const h=await reportsHarness(path=>path.endsWith('/commit')?malformed?{...reportsBatch,reversal:{...reportsReversal,reversedCount:'1'}}:reportsBatch:batch);
 await click(h.render(),'Preview file');await click(h.render(),'Commit import');
 assert.match(markup(h.render()),/could not be confirmed/i);assert.doesNotMatch(markup(h.render()),/Import complete|Historical import/);
 assert.equal(button(h.render(),'Commit import').props.disabled,false);
 malformed=false;await click(h.render(),'Commit import');
 assert.deepEqual(h.calls[2],h.calls[1]);assert.match(markup(h.render()),/Import complete/);
});

test('CRM Reports handoff opens the shared reversal workspace with the batch ID but makes no request',()=>{
 const h=harness('src/production/CrmWorkspace.jsx'),calls=[];
 const props={client:{request:async(...args)=>calls.push(args)},session:{identity:{displayName:'Avery Chen'},membership:{role:'admin',membershipId:batch.batchId}},modules:[{code:'core',state:'enabled',capabilities:{read:true,write:true}}],initialRoute:'reports',initialParties:[]};
 const reports=find(h.render(props),node=>typeof node.props?.onOpenImport==='function');
 assert.ok(reports);reports.props.onOpenImport(batch.batchId);
 const target=find(h.render(props),node=>node.props?.initialReversalBatchId===batch.batchId);
 assert.ok(target);assert.equal(target.props.permitted,true);assert.deepEqual(calls,[]);
 const importHarness=harness('src/production/ConstituentImport.jsx'),tree=importHarness.render({...target.props});
 assert.equal(byName(tree,'reversalBatchId').props.value,batch.batchId);assert.deepEqual(calls,[]);
});
