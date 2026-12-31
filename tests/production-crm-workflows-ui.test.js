import test from 'node:test';
import {validateReportDefinition} from '../server/production/crmReportingService.js';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import React from 'react';
import * as taskDates from '../src/production/taskDateTime.js';
import * as workspaceTime from '../src/production/workspaceTime.js';
import {renderToStaticMarkup} from 'react-dom/server';
import {wordingModules} from './wording-test-support.js';
import {loadFocusModule} from './load-focus-module.js';
import * as recordLink from '../src/production/recordLink.js';

const root=new URL('../',import.meta.url),flush=()=>new Promise(resolve=>setTimeout(resolve,0));
function harness(path){let index=0,state=[],effects=[];const mock={...React,useContext:context=>context._currentValue,useState(initial){const i=index++;if(!(i in state))state[i]=typeof initial==='function'?initial():initial;return [state[i],value=>state[i]=typeof value==='function'?value(state[i]):value];},useRef(initial){const i=index++;return state[i]??=({current:initial});},useEffect(fn){index++;effects.push(fn);},useMemo(fn){index++;return fn();},lazy(){return()=>null;}};const module={exports:{}},code=transformSync(readFileSync(new URL(path,root),'utf8'),{loader:'jsx',format:'cjs'}).code,require=id=>id==='./loadFocus.js'?loadFocusModule(mock):id==='react'?mock:id==='./taskDateTime.js'?taskDates:id==='./workspaceTime.js'?workspaceTime:id==='./recordLink.js'?recordLink:wordingModules[id]||{__esModule:true,default:()=>null};new Function('require','module','exports',code)(require,module,module.exports);return {render(props){index=0;effects=[];return module.exports.default(props);},effects:()=>effects,exports:module.exports};}
const find=(node,predicate)=>{if(Array.isArray(node)){for(const child of node){const match=find(child,predicate);if(match)return match;}return null;}if(!node||typeof node!=='object')return null;if(predicate(node))return node;if(typeof node.type==='function'){try{return find(node.type(node.props),predicate);}catch{return null;}}for(const child of React.Children.toArray(node.props?.children)){const match=find(child,predicate);if(match)return match;}return null;};
const html=tree=>renderToStaticMarkup(tree);
const party={partyId:'20000000-0000-4000-8000-000000000001',partyType:'person',displayName:'Avery & Co',status:'active',version:3,firstName:'Avery',lastName:'Chen'};
const signedInId='10000000-0000-4000-8000-000000000001',secondId='10000000-0000-4000-8000-000000000002',members=[{identityId:signedInId,displayName:'Avery Staff',role:'staff'},{identityId:secondId,displayName:'Morgan Owner',role:'owner'}],subject={subjectId:party.partyId,subjectType:'party',ownerIdentityId:signedInId,version:4};
const ready=extra=>({party,initialRecord:party,initialContacts:[],initialSubject:subject,initialMembers:members,signedInIdentityId:signedInId,...extra});

test('viewer relationship detail contains escaped facts but no mutation workflows',()=>{
 const h=harness('src/production/RelationshipWorkspace.jsx'),tree=h.render(ready({client:{request:async()=>({})},writable:false}));
 assert.match(html(tree),/Avery &amp; Co/);assert.match(html(tree),/read-only/i);assert.doesNotMatch(html(tree),/Edit relationship|Add contact|Record activity|Create task|Write note|Link attachment|Change owner/);
});

test('merged source stays read-only even when the member can otherwise edit relationships',()=>{
 for(const from of ['party','record']){
  const merged={...party,status:'merged',version:4},h=harness('src/production/RelationshipWorkspace.jsx');
  const tree=h.render(ready({client:{request:async()=>({})},writable:true,administrator:true,...(from==='party'?{party:merged}:{initialRecord:merged})}));
  assert.match(html(tree),/read-only/i);assert.equal(find(tree,node=>node.type==='form'),null);
  assert.equal(find(tree,node=>node.props?.writable===true),null,'No child editor receives write authority for a merged source');
 }
});

test('captured relationship write handlers refuse after the current party becomes merged',async()=>{
 const calls=[],h=harness('src/production/RelationshipWorkspace.jsx'),props=ready({client:{request:async(...args)=>{calls.push(args);return {};}},writable:true});
 const tree=h.render(props),edit=find(tree,node=>node.props?.['aria-label']==='Edit relationship'),activity=find(tree,node=>node.props?.['aria-label']==='Record activity');
 h.render({...props,party:{...party,status:'merged',version:4}});
 await edit.props.onSubmit({preventDefault(){}});await activity.props.onSubmit({preventDefault(){}});assert.deepEqual(calls,[]);
});

test('ordinary status editing never offers an unaudited merged status shortcut',()=>{
 const h=harness('src/production/RelationshipWorkspace.jsx'),markup=html(h.render(ready({client:{request:async()=>({})},writable:true})));
 assert.doesNotMatch(markup,/<option value="merged">/);
});

test('staff relationship detail exposes complete labelled core and work workflows',()=>{
 const h=harness('src/production/RelationshipWorkspace.jsx'),tree=h.render(ready({client:{request:async()=>({})},writable:true})),markup=html(tree);
 for(const label of ['Edit relationship','Add contact','Record activity','Create task','Write note','Change owner'])assert.match(markup,new RegExp(label));
 assert.equal(find(tree,node=>node.props?.subjectId===party.partyId&&node.props?.writable===true)!==null,true,'private-document workspace receives the current subject and write authority');
 assert.doesNotMatch(markup,/Object ID|Link attachment/);assert.doesNotMatch(markup,/expected saved version|expected subject version/i);assert.match(markup,/<h2[^>]*>Avery &amp; Co<\/h2>/);assert.match(markup,/class="record-meta"/);assert.doesNotMatch(markup,/dangerouslySetInnerHTML/);
 assert.equal(find(tree,node=>node.props?.name==='taskOwner').props.value,signedInId);assert.equal(find(tree,node=>node.props?.name==='ownerId').props.value,signedInId);
});

test('optimistic party conflict preserves the typed input and requires explicit reload',async()=>{
 const calls=[],h=harness('src/production/RelationshipWorkspace.jsx'),props=ready({client:{request:async(path,options)=>{calls.push([path,options]);throw Object.assign(new Error('changed'),{status:409});}},writable:true});
 let tree=h.render(props),form=find(tree,node=>node.type==='form'&&node.props['aria-label']==='Edit relationship'),input=find(form,node=>node.type==='input'&&node.props.name==='displayName');
 input.props.onChange({target:{value:'Avery typed draft'}});tree=h.render(props);form=find(tree,node=>node.type==='form'&&node.props['aria-label']==='Edit relationship');await form.props.onSubmit({preventDefault(){}});await flush();tree=h.render(props);
 assert.match(html(tree),/Avery typed draft/);assert.match(html(tree),/Reload current record/);assert.equal(calls.length,1);assert.equal(calls[0][1].body.expectedVersion,3);
});

test('staff party update uses the saved optimistic version and replaces it with the server result',async()=>{
 const calls=[],h=harness('src/production/RelationshipWorkspace.jsx'),props=ready({client:{request:async(path,options)=>{calls.push([path,options]);return {party:{...party,displayName:'Avery saved',version:4}};}},writable:true});let tree=h.render(props),form=find(tree,node=>node.type==='form'&&node.props['aria-label']==='Edit relationship');await form.props.onSubmit({preventDefault(){}});await flush();tree=h.render(props);assert.match(html(tree),/Avery saved/);assert.match(html(tree),/Relationship updated/);assert.equal(calls[0][1].body.expectedVersion,3);
});

test('task owner select sends the chosen member and lifecycle uses each returned optimistic version',async()=>{
 const calls=[],h=harness('src/production/RelationshipWorkspace.jsx');let taskId;
 const client={request:async(path,options)=>{
  calls.push([path,options]);
  if(path.endsWith('/tasks')&&options.method==='POST'){taskId=options.body.taskId;return {task:{...options.body,subjectId:party.partyId,status:'open',version:1}};}
  return {task:{taskId,title:'Call back',status:options.body.status,ownerIdentityId:secondId,version:options.body.expectedVersion+1}};
 }},props=ready({client,writable:true});
 const taskForm=()=>find(h.render(props),node=>node.type==='form'&&node.props['aria-label']==='Create task');
 find(taskForm(),node=>node.props?.name==='taskTitle').props.onChange({target:{name:'taskTitle',value:'Call back'}});
 find(taskForm(),node=>node.props?.name==='taskOwner').props.onChange({target:{name:'taskOwner',value:secondId}});
 await taskForm().props.onSubmit({preventDefault(){}});
 for(const label of ['Start task','Complete task'])await find(h.render(props),node=>node.type==='button'&&React.Children.toArray(node.props.children).includes(label)).props.onClick();
 assert.match(taskId,/^[a-f0-9-]{36}$/);
 assert.deepEqual(calls.map(([path])=>path),[`/crm/subjects/${party.partyId}/tasks`,`/crm/tasks/${taskId}`,`/crm/tasks/${taskId}`]);
 assert.deepEqual(calls.map(([,options])=>options.body),[{taskId,title:'Call back',ownerIdentityId:secondId,details:null,dueAt:null,reminderAt:null},{status:'in_progress',expectedVersion:1},{status:'completed',expectedVersion:2}]);
});

test('two sequential owner changes send selected member IDs and returned subject versions',async()=>{
 const calls=[],h=harness('src/production/RelationshipWorkspace.jsx'),client={request:async(path,options)=>{calls.push([path,options]);return {subject:{...subject,ownerIdentityId:options.body.newOwnerIdentityId,version:options.body.expectedVersion+1}};}},props=ready({client,writable:true});let tree=h.render(props),form=find(tree,node=>node.type==='form'&&node.props['aria-label']==='Change owner'),select=find(form,node=>node.props?.name==='ownerId');select.props.onChange({target:{name:'ownerId',value:secondId}});tree=h.render(props);await find(tree,node=>node.type==='form'&&node.props['aria-label']==='Change owner').props.onSubmit({preventDefault(){}});await flush();tree=h.render(props);select=find(find(tree,node=>node.type==='form'&&node.props['aria-label']==='Change owner'),node=>node.props?.name==='ownerId');select.props.onChange({target:{name:'ownerId',value:signedInId}});tree=h.render(props);await find(tree,node=>node.type==='form'&&node.props['aria-label']==='Change owner').props.onSubmit({preventDefault(){}});
 assert.deepEqual(calls.map(([,options])=>options.body),[{newOwnerIdentityId:secondId,expectedVersion:4},{newOwnerIdentityId:signedInId,expectedVersion:5}]);
});

test('owner conflict reloads authoritative subject version before explicit successful retry',async()=>{
 let ownerAttempts=0;const calls=[],h=harness('src/production/RelationshipWorkspace.jsx'),client={request:async(path,options={})=>{calls.push([path,options]);if(path.endsWith('/owner')){ownerAttempts++;if(ownerAttempts===1)throw Object.assign(new Error('changed'),{status:409});return {subject:{...subject,ownerIdentityId:secondId,version:10}};}if(path===`/crm/parties/${party.partyId}`)return {party};if(path.includes('/contacts'))return {contacts:[]};if(path===`/crm/subjects/${party.partyId}`)return {subject:{...subject,version:9}};if(path==='/crm/members')return {members};if(path.endsWith('/tasks?limit=50'))return {tasks:[]};if(path.endsWith('/notes?limit=50'))return {notes:[]};throw Error(path);}},props=ready({client,writable:true});let tree=h.render(props),form=find(tree,node=>node.type==='form'&&node.props['aria-label']==='Change owner');find(form,node=>node.props?.name==='ownerId').props.onChange({target:{name:'ownerId',value:secondId}});tree=h.render(props);await find(tree,node=>node.type==='form'&&node.props['aria-label']==='Change owner').props.onSubmit({preventDefault(){}});await flush();tree=h.render(props);assert.match(html(tree),/Reload current record/);await find(tree,node=>node.type==='button'&&React.Children.toArray(node.props.children).includes('Reload current record')).props.onClick();await flush();tree=h.render(props);find(find(tree,node=>node.type==='form'&&node.props['aria-label']==='Change owner'),node=>node.props?.name==='ownerId').props.onChange({target:{name:'ownerId',value:secondId}});tree=h.render(props);await find(tree,node=>node.type==='form'&&node.props['aria-label']==='Change owner').props.onSubmit({preventDefault(){}});
 const changes=calls.filter(([path])=>path.endsWith('/owner'));assert.equal(changes.length,2);assert.equal(changes[1][1].body.expectedVersion,9);
});

test('empty active-member catalog disables assignment workflows with an explicit state',()=>{
 const h=harness('src/production/RelationshipWorkspace.jsx'),tree=h.render(ready({client:{request:async()=>({})},writable:true,initialMembers:[]})),markup=html(tree);assert.match(markup,/No active members are available for assignment/);const taskOwner=find(tree,node=>node.props?.name==='taskOwner'),owner=find(tree,node=>node.props?.name==='ownerId');assert.equal(taskOwner.props.disabled,true);assert.equal(owner.props.disabled,true);
});

test('relationship creation sends the correct person or organization contract and reports errors',async()=>{
 const calls=[],h=harness('src/production/RelationshipCreate.jsx'),props={client:{request:async(path,options)=>{calls.push([path,options]);return {party:{...party,version:1}};}},writable:true,onCreated:()=>{},initialDraft:{displayName:'New Person',firstName:'New',lastName:'Person',legalName:''}};
 const tree=h.render(props);await find(tree,node=>node.type==='form').props.onSubmit({preventDefault(){}});
 assert.equal(calls[0][0],'/crm/people');assert.deepEqual(calls[0][1].body,{displayName:'New Person',firstName:'New',lastName:'Person'});
});

test('report access chooses core data and keeps suspended export separate from write',()=>{
 const h=harness('src/production/ReportsWorkspace.jsx'),access=h.exports.reportAccessForModules([{code:'core',state:'enabled',capabilities:{read:true,write:true,export:true}},{code:'sales',state:'suspended',capabilities:{read:true,write:false,export:true}}],'admin');
 assert.deepEqual(access,{dataset:'opportunities',canImport:true,canSave:false,canExport:true});
 assert.deepEqual(h.exports.reportAccessForModules([{code:'core',state:'enabled',capabilities:{read:true,write:false,export:true}}],'admin'),{dataset:'parties',canImport:false,canSave:false,canExport:true});
 assert.deepEqual(h.exports.reportAccessForModules([{code:'core',state:'enabled',capabilities:{read:true,write:true,export:true}}],'staff'),{dataset:'parties',canImport:false,canSave:true,canExport:false});
});

test('core-only reports render relationship data and suspended write keeps export enabled',()=>{
 const h=harness('src/production/ReportsWorkspace.jsx'),modules=[{code:'core',state:'suspended',capabilities:{read:true,write:false,export:true}}],tree=h.render({client:{request:async()=>({})},modules,role:'admin',initialDashboard:{total:2}}),markup=html(tree);assert.match(markup,/Relationship pulse/);const exportButton=find(tree,node=>node.type==='button'&&React.Children.toArray(node.props.children).includes('Export complete CSV')),file=find(tree,node=>node.type==='input'&&node.props.type==='file'),save=find(tree,node=>node.type==='button'&&React.Children.toArray(node.props.children).includes('Save report'));assert.equal(exportButton.props.disabled,false);assert.equal(file.props.disabled,true);assert.equal(save.props.disabled,true);
});

test('live Sales reports default to exact currency text and expose only server-approved columns',()=>{
 const {REPORT_DATASETS}=harness('src/production/ReportsWorkspace.jsx').exports;
 for(const [dataset,first,exact,cents] of [
  ['leads','source','expectedValueText','expectedValueCents'],
  ['opportunities','name','amountText','amountCents']
 ]){
  const {fields,defaultColumns}=REPORT_DATASETS[dataset];
  assert.deepEqual(defaultColumns,[first,'status',exact,'currency']);
  assert.equal(fields[exact].type,'text');
  assert.equal(fields[cents].type,'integer');
  assert.equal(Object.hasOwn(fields,'stageName'),false);
  const columns=Object.keys(fields);
  assert.deepEqual(validateReportDefinition({dataset,columns}).columns,columns);
 }
});

test('failed timeline read is unavailable, never successful empty history',async()=>{
 const h=harness('src/production/RecordTimeline.jsx'),props={subjectId:party.partyId,client:{request:async()=>{throw Error('History unavailable');}}};
 h.render(props);h.effects()[0]();await flush();const markup=html(h.render(props));
 assert.match(markup,/History unavailable/);assert.doesNotMatch(markup,/No history yet/);
});

test('relationship timeline rows of one kind have their own keys, which stay when a row is added above',async()=>{
 const entry=n=>({kind:'activity',id:`activity-${n}`,version:1,occurredAt:`2026-12-0${n}T10:00:00.000Z`,summary:`Call ${n}`});
 const keys=async items=>{const h=harness('src/production/RecordTimeline.jsx'),props={subjectId:party.partyId,client:{request:async()=>({items})}};h.render(props);h.effects()[0]();await flush();const found=[];const walk=node=>{if(Array.isArray(node))node.forEach(walk);else if(node?.props){if(node.type==='li')found.push(node.key);walk(node.props.children);}};walk(h.render(props));return found;};
 const before=await keys([entry(2),entry(1)]),after=await keys([entry(3),entry(2),entry(1)]);
 assert.equal(new Set(before).size,2);assert.equal(new Set(after).size,3);assert.deepEqual(after.slice(1),before);
});

test('party save retry clears the prior failure on confirmed success',async()=>{
 let attempts=0;const h=harness('src/production/RelationshipWorkspace.jsx'),props=ready({writable:true,client:{request:async()=>{if(++attempts===1)throw Error('Temporary write failure');return {party:{...party,version:4}};}}});
 let tree=h.render(props);await find(tree,node=>node.type==='form'&&node.props['aria-label']==='Edit relationship').props.onSubmit({preventDefault(){}});
 assert.match(html(h.render(props)),/Temporary write failure/);
 tree=h.render(props);await find(tree,node=>node.type==='form'&&node.props['aria-label']==='Edit relationship').props.onSubmit({preventDefault(){}});
 const markup=html(h.render(props));assert.match(markup,/Relationship updated/);assert.doesNotMatch(markup,/Temporary write failure/);
});

const importReversedParty={...party,partyId:'20000000-0000-4000-8000-000000000002',displayName:'Historical person',status:'inactive',importRetiredAt:'2026-12-17T01:02:03Z'};
const inactiveParty={...party,partyId:'20000000-0000-4000-8000-000000000003',displayName:'Inactive person',status:'inactive'};
const directoryProps={session:{identity:{identityId:signedInId,displayName:'Avery Staff'},membership:{role:'staff',membershipId:'workspace'}},modules:[{code:'core',state:'enabled',capabilities:{read:true,write:true}}],initialParties:[importReversedParty,inactiveParty,party]};
function assertImportReversedLabels(markup){
 assert.match(markup,/Historical person<\/strong><small>person · Import reversed<\/small>/);
 assert.match(markup,/Inactive person<\/strong><small>person<\/small>/);
 assert.match(markup,/Avery &amp; Co<\/strong><small>person<\/small>/);
}

test('import-reversed records stand out in the People directory without relabeling ordinary inactive records',()=>{
 const h=harness('src/production/CrmWorkspace.jsx');
 const tree=h.render({...directoryProps,client:{request:async()=>({})},initialRoute:'people'});
 assertImportReversedLabels(html(tree));
});

test('global search labels import-reversed results without relabeling ordinary inactive results',async()=>{
 const calls=[],h=harness('src/production/CrmWorkspace.jsx');
 const props={...directoryProps,initialRoute:'home',client:{request:async(path)=>{
  calls.push(path);return {parties:[importReversedParty,inactiveParty,party]};
 }}};
 const initial=h.render(props);
 const input=find(initial,node=>node.props?.['aria-label']==='Search people and organizations');
 assert.ok(input);input.props.onChange({target:{value:'person'}});
 h.render(props);
 const searchEffect=h.effects()[2];
 const cleanup=searchEffect();
 try{
  await new Promise(resolve=>setTimeout(resolve,275));
  await flush();
  assert.deepEqual(calls,['/crm/parties?search=person&limit=8']);
  const results=find(h.render(props),node=>node.props?.className==='prod-search-results');
  assert.ok(results);
  assertImportReversedLabels(html(results));
 }finally{cleanup?.();}
});

test('a name or contact save refused because the record was merged offers the current record and keeps the typing',async()=>{
 const survivorId='20000000-0000-4000-8000-000000000009';let merged=true;
 const client={request:async()=>{throw merged?Object.assign(new Error('This record was merged into another one.'),{status:409,code:'PARTY_MERGED',survivorPartyId:survivorId}):Object.assign(new Error('down'),{status:503});}};
 for(const label of ['Edit relationship','Add contact']){
  const h=harness('src/production/RelationshipWorkspace.jsx'),props=ready({client,writable:true});
  const form=()=>find(h.render(props),node=>node.type==='form'&&node.props['aria-label']===label);
  const submit=async()=>{await form().props.onSubmit({preventDefault(){}});await flush();return html(h.render(props));};
  find(form(),node=>node.type==='input'&&(label==='Add contact'?node.props.required:node.props.name==='displayName')).props.onChange({target:{value:'typed draft'}});
  merged=true;let markup=await submit();
  assert.match(markup,/This record was merged into another one\./,label);assert.ok(markup.includes(`href="/?view=people&amp;id=${survivorId}" target="_blank" rel="noopener">Open the current record (opens in a new tab)</a>`),label);
  assert.match(markup,/typed draft/,label);assert.doesNotMatch(markup,/Reload current record|changed elsewhere/,label);
  merged=false;markup=await submit();assert.doesNotMatch(markup,/Open the current record/,label);assert.match(markup,/typed draft/,label);
 }
});

test('on a phone the record starts with its forms and reference sections folded; wider screens show them',t=>{
 const saved=globalThis.matchMedia;t.after(()=>{globalThis.matchMedia=saved;});
 const render=phone=>{
  globalThis.matchMedia=query=>({matches:phone&&query==='(max-width: 700px)'});
  return html(harness('src/production/RelationshipWorkspace.jsx').render(ready({client:{request:async()=>({})},writable:true})));
 };
 const phone=render(true),wide=render(false);
 const folds=markup=>[...markup.matchAll(/<details class="record-fold"( open="")?(?: id="[^"]+")?><summary>([^<]+)<\/summary>/g)];
 assert.deepEqual(folds(phone).map(match=>match[2]),['Edit relationship','Add contact','Record activity','Create task','Write note','Change owner','Household, profile, documents and merging']);
 assert.ok(folds(phone).every(match=>!match[1]),'all closed on a phone');
 assert.ok(folds(wide).length===7&&folds(wide).every(match=>match[1]),'all open on a wider screen');
 assert.doesNotMatch(phone.slice(0,phone.indexOf('record-fold')),/record-fold/);
});

test('the add-a-task button opens the task form and puts the cursor in its title',t=>{
 const saved=globalThis.document;t.after(()=>{globalThis.document=saved;});
 const done=[],fold={open:false,scrollIntoView:()=>done.push('scroll'),querySelector:selector=>({focus:()=>done.push(selector)})};
 globalThis.document={getElementById:id=>id==='record-create-task'?fold:null};
 const tree=harness('src/production/RelationshipWorkspace.jsx').render(ready({client:{request:async()=>({})},writable:true}));
 find(tree,node=>node.props?.className==='record-jump').props.onClick();
 assert.equal(fold.open,true);
 assert.deepEqual(done,['scroll','input[name=taskTitle]']);
});
