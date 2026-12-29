import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {buildSync} from 'esbuild';
import {renderToStaticMarkup} from 'react-dom/server';
import {fileURLToPath} from 'node:url';

const deferred=()=>{let resolve;const promise=new Promise(yes=>resolve=yes);return {promise,resolve};};
const csv='ID,Full name,Given,Family,Alternate\r\nA-1,Ada Lovelace,Ada,Lovelace,Grace\r\n';
const selected={externalKey:'ID',displayName:'Full name',firstName:'Given',lastName:'Family'};
function harness(client){
 let index=0,mounted=true,lateUpdates=0;const state=[],dependencies=[],cleanups=[],effects=new Map();
 const mock={...React,useContext:context=>context._currentValue,useState(initial){const i=index++;if(!(i in state))state[i]=typeof initial==='function'?initial():initial;return [state[i],value=>{if(!mounted)lateUpdates++;state[i]=typeof value==='function'?value(state[i]):value;}];},useRef(initial){const i=index++;return state[i]??={current:initial};},useEffect(fn,deps){const i=index++;if(!dependencies[i]||!deps||deps.some((value,j)=>!Object.is(value,dependencies[i][j])))effects.set(i,{fn,deps});}};
 const code=buildSync({entryPoints:[fileURLToPath(new URL('../src/production/ReportsWorkspace.jsx',import.meta.url))],bundle:true,write:false,format:'cjs',platform:'node',external:['react'],loader:{'.css':'empty'},logLevel:'silent'}).outputFiles[0].text,module={exports:{}};new Function('require','module','exports',code)(name=>{assert.equal(name,'react');return mock;},module,module.exports);
 return {
  render(nextClient=client){client=nextClient;index=0;effects.clear();return module.exports.default({client,role:'admin',modules:[{code:'core',capabilities:['read','write','export']}],initialDashboard:{total:0}});},
  flushEffects(){const pending=[...effects];effects.clear();for(const [i,{fn,deps}] of pending){cleanups[i]?.();dependencies[i]=deps?.slice();cleanups[i]=fn();}},
  unmount(){mounted=false;for(const cleanup of cleanups)cleanup?.();effects.clear();},
  lateUpdates:()=>lateUpdates
 };
}
function find(node,predicate){if(!node||typeof node!=='object')return null;if(predicate(node))return node;for(const child of React.Children.toArray(node.props?.children)){const result=find(child,predicate);if(result)return result;}return null;}
const button=(h,text)=>find(h.render(),node=>node.type==='button'&&node.props.children===text);
const field=(h,name)=>find(h.render(),node=>node.props?.name===name);
const upload=(h,text=csv,name='real-upload.csv')=>find(h.render(),node=>node.type==='input'&&node.props.type==='file').props.onChange({target:{files:[{name,size:new TextEncoder().encode(text).length,text:async()=>text}]}});
function choose(h,mapping=selected){for(const [target,value] of Object.entries(mapping)){const selector=field(h,`importMapping-${target}`);assert.ok(selector,`missing selector for ${target}`);selector.props.onChange({target:{value}});}}
const parsedPath=path=>new URL('https://example.test'+path);
const preview={batchId:'11111111-1111-4111-8111-111111111111',status:'previewed',rowCount:1,validCount:1,version:1,sourceSha256:'a'.repeat(64),mappingSha256:'b'.repeat(64),invalidCount:0,insertedCount:1,updatedCount:0,unchangedCount:0};

test('actual uploaded headers drive four selectors and exact CSV plus mapping reach preview and commit',async()=>{
 const calls=[],client={request:async(path,options)=>{calls.push({path,...options});if(path.startsWith('/crm/dashboard'))return {dashboard:{total:1}};return {batch:path.includes('/commit')?{...preview,status:'committed',version:2}:preview};}};
 const h=harness(client);await upload(h);assert.equal(button(h,'Preview file').props.disabled,true);
 choose(h);const select=field(h,'importMapping-firstName');assert.deepEqual(React.Children.toArray(select.props.children).filter(child=>child.props.value).map(child=>child.props.value),['ID','Full name','Given','Family','Alternate']);
 await button(h,'Preview file').props.onClick();assert.equal(button(h,'Commit import').props.disabled,false);await button(h,'Commit import').props.onClick();
 const writes=calls.filter(call=>call.path.startsWith('/crm/imports'));assert.equal(writes.length,2);for(const call of writes){assert.equal(call.body,csv);assert.deepEqual(JSON.parse(parsedPath(call.path).searchParams.get('mapping')),selected);}assert.equal(writes[0].headers['Idempotency-Key'],writes[1].headers['Idempotency-Key']);assert.match(renderToStaticMarkup(h.render()),/Import committed: 1 new/);assert.equal(field(h,'importMapping-firstName'),null);
});
test('mapping edit invalidates preview, reconciliation and idempotency while retaining the local source',async()=>{
 const calls=[],client={request:async(path,options)=>{calls.push({path,...options});return {batch:preview};}},h=harness(client);await upload(h);choose(h);await button(h,'Preview file').props.onClick();const staleCommit=button(h,'Commit import').props.onClick;
 choose(h,{firstName:'Alternate'});assert.equal(button(h,'Commit import').props.disabled,true);await staleCommit();assert.equal(calls.length,1);await button(h,'Preview file').props.onClick();assert.notEqual(calls[0].headers['Idempotency-Key'],calls[1].headers['Idempotency-Key']);assert.equal(calls[1].body,csv);assert.equal(JSON.parse(parsedPath(calls[1].path).searchParams.get('mapping')).firstName,'Alternate');
});
test('late preview from a previous mapping cannot restore a stale commit button',async()=>{
 const pending=deferred(),client={request:async()=>pending.promise},h=harness(client);await upload(h);choose(h);const request=button(h,'Preview file').props.onClick();choose(h,{firstName:'Alternate'});pending.resolve({batch:preview});await request;assert.equal(button(h,'Commit import').props.disabled,true);assert.doesNotMatch(renderToStaticMarkup(h.render()),/<dt>New<\/dt>/);
});
test('duplicate selection disables preview and malformed replacement file clears earlier approval',async()=>{
 const calls=[],h=harness({request:async(path,options)=>{calls.push({path,...options});return {batch:preview};}});await upload(h);choose(h);await button(h,'Preview file').props.onClick();choose(h,{lastName:'Given'});assert.equal(button(h,'Preview file').props.disabled,true);await button(h,'Preview file').props.onClick();assert.equal(calls.length,1);
 await upload(h,'ID,ID,Given,Family\n1,2,A,B\n','invalid.csv');assert.equal(button(h,'Commit import').props.disabled,true);assert.equal(button(h,'Preview file').props.disabled,true);assert.match(renderToStaticMarkup(h.render()),/headers/);
});
test('conflict review reuses selected mapping; editing it removes the reviewed reconciliation token',async()=>{
 const calls=[],client={request:async(path,options)=>{calls.push({path,...options});if(path.startsWith('/crm/imports/preview'))throw Object.assign(new Error('Conflict'),{status:409});if(path.startsWith('/crm/imports/mappings/review'))return {conflicts:[{externalKey:'A-1',targetSubjectId:'target',mappingTargetVersion:1,currentTargetVersion:2,reviewedToken:'token'}]};throw new Error(path);}};
 const h=harness(client);await upload(h);choose(h);await button(h,'Preview file').props.onClick();assert.deepEqual(JSON.parse(parsedPath(calls[1].path).searchParams.get('mapping')),selected);assert.ok(field(h,'reconciliationReason'));choose(h,{firstName:'Alternate'});assert.equal(field(h,'reconciliationReason'),null);
});
test('out-of-order file reads cannot replace the latest local source selection',async()=>{
 const pending=deferred(),h=harness({request:async()=>({batch:preview})});const input=find(h.render(),node=>node.type==='input'&&node.props.type==='file');const old=input.props.onChange({target:{files:[{name:'old.csv',text:()=>pending.promise}]}});await upload(h,csv,'new.csv');pending.resolve(csv.replace('Full name','Old label'));await old;const html=renderToStaticMarkup(h.render());assert.match(html,/new.csv/);assert.doesNotMatch(html,/old.csv|Old label/);
});


const tick=()=>new Promise(resolve=>setTimeout(resolve,0));
const conflictRow={externalKey:'PRIVATE-OLD',targetSubjectId:'old-target',mappingTargetVersion:1,currentTargetVersion:2,reviewedToken:'old-token'};
const assertNoImportState=h=>{
 const html=renderToStaticMarkup(h.render());assert.doesNotMatch(html,/old-private.csv|Map CSV columns|<dt>New<\/dt>|Review current mapped relationship|PRIVATE-OLD/);
 assert.equal(button(h,'Preview file').props.disabled,true);assert.equal(button(h,'Commit import').props.disabled,true);assert.equal(field(h,'reconciliationReason'),null);
};

test('executed client-change effects clear completed import state and fence captured handlers',async()=>{
 for(const completed of ['preview','conflict']){
  const oldCalls=[],oldClient={request:async(path,options)=>{oldCalls.push(path);if(path==='/crm/reports?limit=100')return {reports:[]};if(path.startsWith('/crm/imports/mappings/review'))return {conflicts:[conflictRow]};if(completed==='conflict')throw Object.assign(new Error('Conflict'),{status:409});return {batch:preview};}};
  const h=harness(oldClient);h.render();h.flushEffects();await tick();await upload(h,csv,'old-private.csv');choose(h);await button(h,'Preview file').props.onClick();
  assert.match(renderToStaticMarkup(h.render()),completed==='preview'?/<dt>New<\/dt>/:/PRIVATE-OLD/);
  if(completed==='conflict')field(h,'reconciliationReason').props.onChange({target:{value:'Reviewed previous tenant state.'}});
  const oldPreview=button(h,'Preview file').props.onClick,oldAction=button(h,completed==='preview'?'Commit import':'Accept reviewed target version').props.onClick;
  const newCalls=[],newClient={request:async(path)=>{newCalls.push(path);return path==='/crm/reports?limit=100'?{reports:[]}:{batch:preview};}};
  h.render(newClient);h.flushEffects();await tick();assertNoImportState(h);
  const count=oldCalls.length;await oldPreview();await oldAction();assert.equal(oldCalls.length,count);
  // A captured old-client handler must not send the new client's source through the old client.
  await upload(h,csv,'new-client.csv');choose(h);await oldPreview();await oldAction();assert.equal(oldCalls.length,count);
  await button(h,'Preview file').props.onClick();assert.equal(newCalls.filter(path=>path.startsWith('/crm/imports')).length,1);assert.equal(button(h,'Commit import').props.disabled,false);h.unmount();
 }
});

test('executed cleanup blocks delayed file, preview and conflict results after client change or unmount',async()=>{
 for(const boundary of ['client','unmount'])for(const delayed of ['file','preview','conflict']){
  const pending=deferred(),reviewStarted=deferred();let request;
  const client={request:async(path)=>{if(path==='/crm/reports?limit=100')return {reports:[]};if(delayed==='conflict'&&path.startsWith('/crm/imports/preview'))throw Object.assign(new Error('Conflict'),{status:409});if(path.startsWith('/crm/imports/mappings/review'))reviewStarted.resolve();return pending.promise;}};
  const h=harness(client);h.render();h.flushEffects();await tick();
  if(delayed==='file'){const input=find(h.render(),node=>node.type==='input'&&node.props.type==='file');request=input.props.onChange({target:{files:[{name:'old-private.csv',text:()=>pending.promise}]}});}
  else{await upload(h,csv,'old-private.csv');choose(h);request=button(h,'Preview file').props.onClick();if(delayed==='conflict')await reviewStarted.promise;}
  if(boundary==='client'){h.render({request:async()=>({reports:[]})});h.flushEffects();await tick();assertNoImportState(h);}else h.unmount();
  pending.resolve(delayed==='file'?csv:delayed==='preview'?{batch:preview}:{conflicts:[conflictRow]});await request;
  assert.equal(h.lateUpdates(),0,`${delayed} after ${boundary} must not set state after unmount`);
  if(boundary==='client'){assertNoImportState(h);h.unmount();}
 }
});

test('stale commit clears approval and renews preview identity while retaining exact file and mapping',async()=>{
 const calls=[],client={request:async(path,options)=>{
  calls.push({path,...options});
  if(path.includes('/commit'))throw Object.assign(new Error('Target changed'),{status:409});
  return {batch:preview};
 }},h=harness(client);
 await upload(h);choose(h);await button(h,'Preview file').props.onClick();
 await button(h,'Commit import').props.onClick();
 assert.equal(button(h,'Commit import').props.disabled,true);
 assert.doesNotMatch(renderToStaticMarkup(h.render()),/<dt>New<\/dt>/);
 assert.match(renderToStaticMarkup(h.render()),/real-upload.csv/);
 assert.equal(field(h,'importMapping-firstName').props.value,'Given');
 await button(h,'Preview file').props.onClick();
 const previews=calls.filter(call=>call.path.startsWith('/crm/imports/preview'));
 assert.equal(previews.length,2);assert.notEqual(previews[0].headers['Idempotency-Key'],previews[1].headers['Idempotency-Key']);
 assert.equal(previews[1].body,csv);assert.deepEqual(JSON.parse(parsedPath(previews[1].path).searchParams.get('mapping')),selected);
 assert.equal(button(h,'Commit import').props.disabled,false);
});

test('a committed people file above 1,000 rows is confirmed, and the size message states the real limit',async()=>{
 const counts={rowCount:10000,validCount:10000,insertedCount:10000};
 const h=harness({request:async path=>({batch:path.includes('/commit')?{...preview,...counts,status:'committed',version:2}:{...preview,...counts}})});
 await upload(h);choose(h);await button(h,'Preview file').props.onClick();await button(h,'Commit import').props.onClick();
 assert.match(renderToStaticMarkup(h.render()),/Import committed: 10000 new/);
 await find(h.render(),node=>node.type==='input'&&node.props.type==='file').props.onChange({target:{files:[{name:'big.csv',size:4*1024*1024+1,text:async()=>csv}]}});
 assert.match(renderToStaticMarkup(h.render()),/no larger than 4 MiB/);
});
