import {SIGN_IN_AGAIN,SIGN_IN_AGAIN_MESSAGE} from '../shared/signInAgain.js';
import * as taskDates from '../src/production/taskDateTime.js';
import * as workspaceTime from '../src/production/workspaceTime.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import React from 'react';
import * as peopleCsv from '../shared/peopleCsvMapping.js';
import {parseCsv,parsePeopleCsv} from '../server/production/crmImportService.js';
import {parseExtendedCsv} from '../server/production/crmImportEntities.js';
import {renderToStaticMarkup} from 'react-dom/server';
import {wordingModules} from './wording-test-support.js';
import {loadFocusModule} from './load-focus-module.js';

function harness(path,dependencies={'../../shared/peopleCsvMapping.js':peopleCsv}){
 let index=0,state=[],effects=[];
 const mock={...React,useState(initial){const i=index++;if(!(i in state))state[i]=typeof initial==='function'?initial():initial;return [state[i],value=>state[i]=typeof value==='function'?value(state[i]):value];},useRef(initial){const i=index++;return state[i]??=({current:initial});},useEffect(fn){index++;effects.push(fn);},useMemo(fn){index++;return fn();},lazy(){return()=>null;}};
 const module={exports:{}},source=readFileSync(new URL('../'+path,import.meta.url),'utf8'),code=transformSync(source,{loader:'jsx',format:'cjs'}).code;
 new Function('require','module','exports',code)(id=>id==='./loadFocus.js'?loadFocusModule(mock):id==='react'?mock:id==='./taskDateTime.js'?taskDates:id==='./workspaceTime.js'?workspaceTime:dependencies[id]||wordingModules[id]||{__esModule:true,default:()=>null},module,module.exports);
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
// Derive the receipt from the production parser independently of the browser's expected hash.
function receiptMapping(options){
 const encoded=options.headers['X-Column-Mapping'];
 if(!encoded)return {};
 const mapping=JSON.parse(Buffer.from(encoded,'base64url').toString());
 const kind=options.headers['X-Entity-Type'];
 const {mappingSha256}=kind==='people'?parsePeopleCsv(options.body,mapping):parseExtendedCsv(options.body,kind,parseCsv,mapping);
 return {mappingSha256};
}
const make=async({respond,permitted=true}={})=>{
 const h=harness('src/production/ConstituentImport.jsx'),calls=[],applied=[];
 const props={permitted,client:{request:async(path,options)=>{calls.push([path,options]);return respond?await respond(path,options,calls):{batch:{...batch,...receiptMapping(options),...(path.endsWith('/commit')?{status:'committed',version:2}:{})}};}},onApplied:b=>applied.push(b),onClose(){}};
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
 await byName(h.render(),'csvFile').props.onChange({target:{value:'too-big.csv',files:[{name:'too-big.csv',size:4*1024*1024+1,arrayBuffer:async()=>{read=true;return new ArrayBuffer(0);}}]}});
 assert.equal(read,false);assert.match(markup(h.render()),/4 MiB/);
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

const peopleSource='external_key,display_name,first_name,last_name\r\nP1,Ada Example,Ada,Example\r\n';
test('legacy Reports people import cannot apply invalid previews or call import endpoints in synthetic mode',async()=>{
 const core={code:'core',state:'enabled',capabilities:{read:true,write:true,export:true}},calls=[];
 const client={request:async(path,options)=>{calls.push([path,options]);return {batch:{...batch,invalidCount:1,rowCount:2}};}};
 const h=harness('src/production/ReportsWorkspace.jsx'),props={modules:[core],role:'admin',client,initialDashboard:{total:0}};
 let tree=h.render(props),fileInput=find(tree,node=>node.type==='input'&&node.props.type==='file');
 await fileInput.props.onChange({target:{files:[{name:'people.csv',text:async()=>peopleSource,size:peopleSource.length}]}});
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

test('retired relationship records and contact points expose history without editing',()=>{
 const h=harness('src/production/RelationshipWorkspace.jsx');
 const retired={partyId:batch.batchId,displayName:'Historical person',status:'inactive',partyType:'person',version:3,importRetiredAt:'2026-12-17T01:02:03.000Z'};
 const tree=h.render({client:{},party:retired,writable:true,initialRecord:retired,initialContacts:[{contactId:'c',value:'test@example.test',importRetiredAt:retired.importRetiredAt}],initialSubject:{},initialMembers:[]});
 assert.match(markup(tree),/Import reversed/);
 assert.match(markup(tree),/Retired contact/);
 assert.doesNotMatch(markup(tree),/Edit relationship|Add contact|Create task/);
});

test('Reports mapping deliberately excludes an existing_party_id outside the four selected fields',async()=>{
 const captures=[],h=harness('src/production/ReportsWorkspace.jsx');
 const props={client:{request:async path=>{captures.push(path);return {batch};}},role:'admin',modules:[{code:'core',state:'enabled',capabilities:{read:true,write:true}}],initialDashboard:{total:0}};
 const render=()=>h.render(props);
 const source='external_key,display_name,first_name,last_name,existing_party_id\r\nP1,Ada Example,Ada,Example,'+batch.batchId+'\r\n';
 await find(render(),n=>n.type==='input'&&n.props.type==='file').props.onChange({target:{files:[{name:'people.csv',size:source.length,text:async()=>source}]}});
 await click(render(),'Preview file');
 const sent=new URL(captures[0],'https://example.test');
 assert.deepEqual(JSON.parse(sent.searchParams.get('mapping')),peopleCsv.DEFAULT_PEOPLE_MAPPING);
});
const reportsBatch={...batch,entityType:'people',sourceSystem:'wimblo-ui',status:'committed',version:2};
const reportsReversal={batchId:batch.batchId,entityType:'people',reversedCount:1,reversedAt:'2026-12-17T01:02:03.000Z'};
async function reportsHarness(respond,{openImport}={}){
 const h=harness('src/production/ReportsWorkspace.jsx'),calls=[];
 const props={modules:[{code:'core',state:'enabled',capabilities:{read:true,write:true,export:true}}],role:'admin',initialDashboard:{total:0},onOpenImport:openImport,client:{request:async(path,options)=>{
  if(path.startsWith('/crm/dashboard?'))return {dashboard:{total:1}};
  calls.push([path,options]);return {batch:await respond(path,options,calls)};
 }}};
 const render=()=>h.render(props);
 await find(render(),node=>node.type==='input'&&node.props.type==='file').props.onChange({target:{files:[{name:'people.csv',text:async()=>peopleSource,size:peopleSource.length}]}});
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
  assert.match(shown,new RegExp(batch.batchId));assert.match(shown,/<time dateTime="2026-12-17T01:02:03.000Z">Dec 17, 2026, 1:02:03 AM UTC<\/time>/);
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

test('lost response then rejected retry checks the original batch before any fresh preview',async()=>{
 for(const outcome of ['previewed','committed','mismatch']){
  let attempts=0;
  const h=await make({respond:async path=>{
   if(path.endsWith('/commit'))throw Object.assign(new Error('Unavailable'),{status:++attempts===1?0:409});
   if(attempts===0)return {batch};
   return {batch:outcome==='committed'?{...batch,status:'committed',version:2}:outcome==='mismatch'?{...batch,sourceSha256:'b'.repeat(64)}:batch};
  }});
  await h.preview();h.confirm();await click(h.render(),'Apply reviewed import');
  await click(h.render(),'Retry apply');
  assert.equal(h.calls[3]?.[0],'/crm/imports/preview');
  assert.equal(h.calls[3][1].headers['Idempotency-Key'],h.calls[0][1].headers['Idempotency-Key']);
  assert.equal(h.calls[3][1].body,h.calls[0][1].body);
  if(outcome==='committed')assert.equal(h.applied.length,1);
  else if(outcome==='mismatch')assert.ok(button(h.render(),'Retry apply'));
  else{
   assert.equal(button(h.render(),'Apply reviewed import').props.disabled,true);
   assert.equal(button(h.render(),'Preview file').props.disabled,false);
   await h.preview();
   assert.notEqual(h.calls[4][1].headers['Idempotency-Key'],h.calls[0][1].headers['Idempotency-Key']);
  }
 }
});

const loadCsv=(h,text)=>byName(h.render(),'csvFile').props.onChange({target:{files:[file(text)]}});
const useColumns=(h,checked=true)=>byName(h.render(),'mapCsvColumns').props.onChange({target:{checked}});
const choose=(h,field,value)=>byName(h.render(),'importColumn-'+field).props.onChange({target:{value}});
const columnHeader=options=>options.headers['X-Column-Mapping'];
const columnCases={
 people:['display_name,first_name,last_name','Ada Example,Ada,Example'],
 organizations:['display_name,legal_name','Example,Example Inc'],
 contacts:['party_type,party_external_key,type,value','people,P1,email,ada@example.test'],
 relationships:['from_party_type,from_party_external_key,to_party_type,to_party_external_key,type,effective_from','people,P1,organizations,O1,employee,2026-10-01']
};
for(const [entity,[headers,row]] of Object.entries(columnCases)){
 test(entity+' maps a quoted Unicode header, keeps exact bytes and excludes unused columns',async()=>{
  const h=await make();
  byName(h.render(),'entityType').props.onChange({target:{value:entity}});
  assert.equal(byName(h.render(),'mapCsvColumns'),null);
  const text='\uFEFF"Clé, source",'+headers+',extra\r\nR1,'+row+',private-value\r\n';
  await loadCsv(h,text);
  assert.match(markup(h.render()),/Map CSV columns/);
  assert.equal(byName(h.render(),'mapCsvColumns').props.checked,false);
  useColumns(h);
  assert.equal(button(h.render(),'Preview file').props.disabled,true);
  await h.preview();assert.equal(h.calls.length,0);
  const defaults=peopleCsv.ENTITY_MAPPINGS[entity];
  for(const [field,header] of Object.entries(defaults)){
   const input=byName(h.render(),'importColumn-'+field);
   assert.equal(input.type,'select');assert.equal(input.props.required,true);
   assert.equal(input.props.value,field==='externalKey'?'':header);
   const label=find(h.render(),n=>n.type==='label'&&n.props.htmlFor===input.props.id);
   assert.ok(React.Children.toArray(label.props.children).includes(peopleCsv.ENTITY_FIELD_LABELS[entity][field]));
  }
  choose(h,'externalKey',headers.split(',')[0]);
  assert.match(markup(h.render()),/A column is selected more than once/);
  await h.preview();assert.equal(h.calls.length,0);
  choose(h,'externalKey','Clé, source');
  assert.equal(button(h.render(),'Preview file').props.disabled,false);
  assert.match(markup(h.render()),/1 column will be ignored/);
  assert.doesNotMatch(markup(h.render()),/private-value/);
  await h.preview();h.confirm();await click(h.render(),'Apply reviewed import');
  assert.deepEqual(h.calls.map(([path])=>path),['/crm/imports/preview','/crm/imports/'+batch.batchId+'/commit']);
  for(const [,options] of h.calls){
   assert.equal(options.body,text);
   assert.equal(options.headers['X-Entity-Type'],entity);
   assert.equal(columnHeader(options),Buffer.from(JSON.stringify({...defaults,externalKey:'Clé, source'})).toString('base64url'));
  }
  assert.equal(byName(h.render(),'mapCsvColumns'),null);
 });
}

test('template links require explicit template mode and edits discard approval and retry keys',async()=>{
 const h=await make();
 const text='external_key,display_name,legal_name,existing_party_id,alternate\nO1,Example,Example Inc,'+batch.batchId+',Alt\n';
 await loadCsv(h,text);
 assert.match(markup(h.render()),/This file includes existing_party_id/);
 await h.preview();h.confirm();assert.equal(columnHeader(h.calls[0][1]),undefined);
 useColumns(h);
 assert.equal(byName(h.render(),'importColumn-existingPartyId'),null);
 assert.match(markup(h.render()),/link.*standard template/i);
 assert.match(markup(h.render()),/2 columns will be ignored/);
 assert.equal(byName(h.render(),'confirmImport'),null);
 await h.preview();h.confirm();assert.ok(columnHeader(h.calls[1][1]));
 choose(h,'displayName','alternate');
 assert.equal(byName(h.render(),'confirmImport'),null);
 await click(h.render(),'Apply reviewed import');assert.equal(h.calls.length,2);
 await h.preview();h.confirm();
 assert.notEqual(columnHeader(h.calls[1][1]),columnHeader(h.calls[2][1]));
 useColumns(h,false);
 assert.equal(byName(h.render(),'confirmImport'),null);
 await h.preview();assert.equal(columnHeader(h.calls[3][1]),undefined);
 assert.equal(new Set(h.calls.map(([,o])=>o.headers['Idempotency-Key'])).size,4);
 h.confirm();await click(h.render(),'Apply reviewed import');
 assert.equal(columnHeader(h.calls[4][1]),undefined);
 assert.ok(h.calls.every(([,o])=>o.body===text));
});

test('column review stays with the exact CSV during uncertain retries and status checks',async()=>{
 let attempts=0;
 const h=await make({respond:async (path,options)=>{
  if(path.endsWith('/commit'))throw Object.assign(new Error(),{status:++attempts===1?0:409});
  return {batch:{...batch,...receiptMapping(options),...(attempts?{status:'committed',version:2}:{})}};
 }});
 useColumns(h);await h.preview();h.confirm();await click(h.render(),'Apply reviewed import');
 for(const name of ['mapCsvColumns','importColumn-legalName'])assert.equal(byName(h.render(),name).props.disabled,true);
 choose(h,'legalName','display_name');useColumns(h,false);
 await click(h.render(),'Retry apply');
 assert.equal(h.calls.length,4);assert.equal(h.applied.length,1);
 assert.ok(columnHeader(h.calls[0][1]));
 assert.ok(h.calls.every(([,o])=>columnHeader(o)===columnHeader(h.calls[0][1])));
});

test('column edits discard mapping conflict review and JSON reconciliation never includes columns',async()=>{
 const h=await make({respond:async (path,options)=>{
  if(path.endsWith('/preview'))throw Object.assign(new Error(),{status:409});
  if(path.endsWith('/review'))return {...receiptMapping(options),conflicts:[{externalKey:'ORG001',targetSubjectId:batch.batchId,mappingTargetVersion:1,currentTargetVersion:2,reviewedToken:'review-token'}]};
  return {};
 }});
 useColumns(h);await h.preview();await click(h.render(),'Review mapping conflicts');
 assert.ok(columnHeader(h.calls[0][1]));assert.equal(columnHeader(h.calls[1][1]),columnHeader(h.calls[0][1]));
 choose(h,'displayName','');
 assert.equal(byName(h.render(),'reconciliationReason'),null);
 assert.equal(button(h.render(),'Review mapping conflicts'),null);
 choose(h,'displayName','display_name');await h.preview();await click(h.render(),'Review mapping conflicts');
 byName(h.render(),'reconciliationReason').props.onChange({target:{value:'Reviewed the exact saved record.'}});
 await click(h.render(),'Accept reviewed target version');
 assert.equal(h.calls[4][0],'/crm/imports/mappings/reconcile');
 assert.equal(columnHeader(h.calls[4][1]),undefined);
 assert.deepEqual(h.calls[4][1].body,{reviewedToken:'review-token',reason:'Reviewed the exact saved record.'});
});

test('duplicate input headers clear the previous mapping and block upload without displaying file values',async()=>{
 const h=await make();useColumns(h);await loadCsv(h,'name,name\nprivate-value,private-value\n');
 assert.equal(byName(h.render(),'mapCsvColumns'),null);
 assert.match(markup(h.render()),/distinct/i);assert.doesNotMatch(markup(h.render()),/private-value/);
 await h.preview();assert.equal(h.calls.length,0);
});

test('a stale commit keeps the selected columns for conflict review and a new preview',async()=>{
 const h=await make({respond:async (path,options)=>{
  if(path.endsWith('/commit'))throw Object.assign(new Error(),{status:409});
  if(path.endsWith('/review'))return {...receiptMapping(options),conflicts:[]};
  return {batch:{...batch,...receiptMapping(options)}};
 }});
 await loadCsv(h,'other_key,display_name,legal_name\nO2,Example,Example Inc\n');
 useColumns(h);choose(h,'externalKey','other_key');
 await h.preview();h.confirm();await click(h.render(),'Apply reviewed import');
 assert.equal(byName(h.render(),'confirmImport'),null);
 assert.equal(byName(h.render(),'importColumn-externalKey').props.value,'other_key');
 await click(h.render(),'Review mapping conflicts');await h.preview();
 const expected=peopleCsv.encodeColumnMapping({...peopleCsv.ENTITY_MAPPINGS.organizations,externalKey:'other_key'});
 assert.equal(h.calls.length,4);
 assert.ok(h.calls.every(([path,o])=>!path.includes('?')&&columnHeader(o)===expected));
 assert.notEqual(h.calls[3][1].headers['Idempotency-Key'],h.calls[0][1].headers['Idempotency-Key']);
 assert.equal(byName(h.render(),'confirmImport').props.checked,false);
});

for(const [label,wrong] of [['missing',{}],['different',{mappingSha256:'b'.repeat(64)}]]){
 test('mapped preview rejects a '+label+' mapping hash even when counts and source match',async()=>{
  for(const status of ['previewed','committed']){
   const h=await make({respond:async()=>({batch:{...batch,...wrong,status}})});
   useColumns(h);await h.preview();
   assert.equal(h.applied.length,0);assert.equal(byName(h.render(),'confirmImport'),null);
   assert.match(markup(h.render()),/role="alert"/);
   await click(h.render(),'Apply reviewed import');assert.equal(h.calls.length,1);
  }
 });
 test('a '+label+' mapping hash cannot confirm an apply or unlock an uncertain outcome',async()=>{
  let commits=0;
  const h=await make({respond:async (path,options)=>{
   const receipt={...batch,status:'committed',version:2};
   if(path.endsWith('/commit')){
    if(++commits===1)return {batch:{...receipt,...wrong}};
    if(commits<4)throw Object.assign(new Error(),{status:409});
    return {batch:{...receipt,...receiptMapping(options)}};
   }
   if(!commits)return {batch:{...batch,...receiptMapping(options)}};
   return {batch:{...(commits===2?receipt:batch),...wrong}};
  }});
  useColumns(h);await h.preview();h.confirm();await click(h.render(),'Apply reviewed import');
  for(let i=0;i<3;i++){
   assert.equal(h.applied.length,0);
   assert.equal(byName(h.render(),'mapCsvColumns').props.disabled,true);
   assert.equal(button(h.render(),'Preview file').props.disabled,true);
   await click(h.render(),'Retry apply');
  }
  assert.equal(h.applied.length,1);
  assert.equal(new Set(h.calls.map(([,o])=>o.headers['Idempotency-Key'])).size,1);
 });
 test('a '+label+' mapping hash cannot authorize conflict reconciliation',async()=>{
  const h=await make({respond:async path=>{
   if(path.endsWith('/preview'))throw Object.assign(new Error(),{status:409});
   return {...wrong,conflicts:[{externalKey:'ORG001',targetSubjectId:batch.batchId,mappingTargetVersion:1,currentTargetVersion:2,reviewedToken:'review-token'}]};
  }});
  useColumns(h);await h.preview();await click(h.render(),'Review mapping conflicts');
  assert.equal(byName(h.render(),'reconciliationReason'),null);
  assert.equal(button(h.render(),'Accept reviewed target version'),null);
  assert.match(markup(h.render()),/role="alert"/);assert.equal(h.calls.length,2);
 });
}

const staleSignIn=()=>Object.assign(new Error(SIGN_IN_AGAIN_MESSAGE),{status:403,code:SIGN_IN_AGAIN});
test('an unconfirmed apply that then meets an old sign-in says to check the import history before trying again',async()=>{
 let commits=0;
 const h=await make({respond:async path=>{if(!path.endsWith('/commit'))return {batch};if(++commits===1)throw Object.assign(new Error('No response'),{code:'NETWORK_ERROR',status:0});throw staleSignIn();}});
 await h.preview();h.confirm();await click(h.render(),'Apply reviewed import');await click(h.render(),'Retry apply');
 const text=markup(h.render());
 assert.match(text,/Could not confirm the import outcome\./);assert.ok(text.includes(SIGN_IN_AGAIN_MESSAGE),text);
 assert.match(text,/After signing in, check the import history to see whether it was saved before trying again\./);
 assert.doesNotMatch(text,/Retry apply with the same reviewed file/);
});

test('each import type offers a CSV template whose header the server parser accepts',async()=>{
 const sample={people:['P1','Sample Person','Sample','Person'],organizations:['O1','Sample Organization','Sample Organization'],
  contacts:['C1','people','P1','email','sample@example.org'],relationships:['R1','people','P1','organizations','O1','member','2026-01-01']};
 const h=await make({permitted:true});
 for(const [type,row] of Object.entries(sample)){
  byName(h.render(),'entityType').props.onChange({target:{value:type}});
  const link=find(h.render(),node=>node.type==='a'&&node.props.download);
  assert.ok(link,type);
  assert.equal(link.props.download,type+'-import.csv');
  assert.match(markup(link),/Download CSV template/);
  const header=decodeURIComponent(link.props.href.replace('data:text/csv;charset=utf-8,',''));
  assert.equal(header,peopleCsv.ENTITY_MAPPINGS[type]&&Object.values(peopleCsv.ENTITY_MAPPINGS[type]).join(',')+'\r\n');
  const text=header+row.join(',')+'\r\n';
  const parsed=type==='people'?parsePeopleCsv(text):parseExtendedCsv(text,type,parseCsv);
  assert.deepEqual(parsed.errors,[],type);assert.equal(parsed.validCount,1,type);assert.equal(parsed.ignoredColumnCount,0,type);
 }
});

const pick=async(h,type,content)=>{
 byName(h.render(),'entityType').props.onChange({target:{value:type}});
 byName(h.render(),'sourceSystem').props.onChange({target:{value:'source-a'}});
 await byName(h.render(),'csvFile').props.onChange({target:{files:[file(content)],value:'sample.csv'}});
};
const peopleRows=count=>'external_key,display_name,first_name,last_name\n'+Array.from({length:count},(_,i)=>`K${i},Person ${i},Person,N${i}\n`).join('');

test('a 10,000 row people file is reviewed; other record types stop at 1,000 rows before upload',async()=>{
 const counts={rowCount:10000,validCount:10000,insertedCount:10000};
 const h=await make({respond:async()=>({batch:{...batch,...counts}})});
 await pick(h,'people',peopleRows(10000));
 assert.match(markup(h.render()),/10,000 data rows/);
 await h.preview();
 assert.equal(h.calls.length,1);
 h.confirm();
 assert.equal(button(h.render(),'Apply reviewed import').props.disabled,false);
 await pick(h,'organizations','external_key,display_name,legal_name\n'+'A,B,C\n'.repeat(1001));
 assert.equal(button(h.render(),'Preview file').props.disabled,true);
 assert.match(markup(h.render()),/1,000 data rows/);
});

test('a file using another system’s column names opens with matching columns that can be changed',async()=>{
 const h=await make();
 await pick(h,'people','Constituent ID,Constituent Name,First Name,Last Name,Nickname\n1,Ada Lovelace,Ada,Lovelace,Ada\n');
 assert.equal(byName(h.render(),'mapCsvColumns').props.checked,true);
 assert.equal(byName(h.render(),'importColumn-externalKey').props.value,'Constituent ID');
 assert.equal(byName(h.render(),'importColumn-displayName').props.value,'Constituent Name');
 choose(h,'displayName','Nickname');
 await h.preview();
 assert.deepEqual(JSON.parse(Buffer.from(columnHeader(h.calls[0][1]),'base64url').toString()),
  {externalKey:'Constituent ID',displayName:'Nickname',firstName:'First Name',lastName:'Last Name'});
 // Template files and files carrying record links keep the standard template.
 for(const content of [peopleRows(1),'Donor ID,display_name,first_name,last_name,existing_party_id\n1,A,A,B,\n']){
  await pick(h,'people',content);
  assert.equal(byName(h.render(),'mapCsvColumns').props.checked,false);
 }
});

test('a refused header tells the user which column is wrong; other refusals stay general',async()=>{
 const refuse=message=>make({respond:()=>{throw Object.assign(new Error(message),{status:400});}});
 const named=await refuse('CSV required header is missing: legal_name.');
 await named.preview();
 assert.match(markup(named.render()),/CSV required header is missing: legal_name\./);
 const other=await refuse('Request body is invalid.');
 await other.preview();
 assert.match(markup(other.render()),/The file was not accepted\./);
});
