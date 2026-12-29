import {wordingModules} from './wording-test-support.js';
import {SIGN_IN_AGAIN,SIGN_IN_AGAIN_MESSAGE} from '../shared/signInAgain.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import * as workspaceTime from '../src/production/workspaceTime.js';

const flush=()=>new Promise(resolve=>setTimeout(resolve,0));
function harness(client){
 let index=0;const state=[],dependencies=[],cleanups=[];let effects=[];
 const hooks={...React,useState(initial){const i=index++;if(!(i in state))state[i]=typeof initial==='function'?initial():initial;return [state[i],next=>{state[i]=typeof next==='function'?next(state[i]):next;}];},useRef(initial){const i=index++;return state[i]??={current:initial};},useEffect(effect,deps){const i=index++;if(!dependencies[i]||deps.some((value,j)=>value!==dependencies[i][j]))effects.push(()=>{cleanups[i]?.();dependencies[i]=deps;cleanups[i]=effect();});}};
 const module={exports:{}},code=transformSync(readFileSync(new URL('../src/production/RelationshipDocuments.jsx',import.meta.url),'utf8'),{loader:'jsx',format:'cjs'}).code;
 new Function('require','module','exports',code)(id=>{if(wordingModules[id])return wordingModules[id];if(id==='./workspaceTime.js')return workspaceTime;assert.equal(id,'react');return hooks;},module,module.exports);
 return {render(){index=0;effects=[];const element=module.exports.default({client,subjectId:'subject',writable:true,administrator:true}),tree=element.type(element.props);for(const effect of effects)effect();return tree;},unmount(){for(const cleanup of cleanups)cleanup?.();}};
}
function find(node,predicate){if(!node||typeof node!=='object')return null;if(predicate(node))return node;for(const child of React.Children.toArray(node.props?.children)){const match=find(child,predicate);if(match)return match;}return null;}
const button=(tree,name)=>find(tree,node=>node.type==='button'&&node.props.children===name);
const picker=tree=>find(tree,node=>node.type==='input'&&node.props.type==='file');
const form=tree=>find(tree,node=>node.type==='form'&&node.props['aria-label']==='Upload private document');

test('conflict reload retains visible file and permits native-valid retry without reselecting',async()=>{
 const selected={name:'retained-evidence.txt',type:'text/plain',size:4,arrayBuffer:async()=>new Uint8Array([116,101,115,116]).buffer};let uploads=0;
 const client={request:async()=>({documents:[],hasMore:false,uploadAvailable:true}),upload:async(path,{bytes})=>{assert.equal(bytes.byteLength,4);if(++uploads===1)throw Object.assign(new Error('Stale version'),{status:409});return {document:{documentId:'saved',fileName:selected.name,currentRevision:1}};}};
 const h=harness(client);h.render();await flush();assert.equal(picker(h.render()).props.required,true);
 picker(h.render()).props.onChange({target:{files:[selected]}});await form(h.render()).props.onSubmit({preventDefault(){}});
 assert.match(renderToStaticMarkup(h.render()),/selected file is preserved/);
 await button(h.render(),'Reload documents').props.onClick();await flush();
 assert.equal(picker(h.render()).props.required,false,'replacement empty file input must not invalidate retained File');assert.match(renderToStaticMarkup(h.render()),/Selected file:.*retained-evidence.txt/);
 await form(h.render()).props.onSubmit({preventDefault(){}});assert.equal(uploads,2);assert.match(renderToStaticMarkup(h.render()),/Private document saved and scanned/);assert.equal(picker(h.render()).props.required,true);h.unmount();
});

test('unavailable and denied metadata states do not render successful empty state',async()=>{
 const h=harness({request:async()=>{throw Object.assign(new Error('Denied'),{status:403});}});h.render();await flush();const html=renderToStaticMarkup(h.render());assert.match(html,/permission/);assert.doesNotMatch(html,/No private documents saved/);h.unmount();
});

const staleSignIn=()=>Object.assign(new Error(SIGN_IN_AGAIN_MESSAGE),{status:403,code:SIGN_IN_AGAIN});
test('a stale sign-in on private documents is not reported as missing permission',async()=>{
 const h=harness({request:async()=>{throw staleSignIn();}});h.render();await flush();const html=renderToStaticMarkup(h.render());
 assert.ok(html.includes(SIGN_IN_AGAIN_MESSAGE));assert.doesNotMatch(html,/permission/);h.unmount();
});

test('an unavailable scanner disables the upload form and says so in plain words',async()=>{
 const h=harness({request:async()=>({documents:[],hasMore:false,uploadAvailable:false,unavailableReason:'File uploads are not available yet.'})});
 h.render();await flush();const html=renderToStaticMarkup(h.render());
 assert.match(html,/<p role="status">File uploads are not available yet\. Saved files can still be downloaded\.<\/p>/);
 assert.match(html,/<fieldset disabled="">/);h.unmount();
});

test('the unavailable message has a Retry that checks again',async()=>{
 let available=false;
 const h=harness({request:async()=>({documents:[],hasMore:false,uploadAvailable:available,unavailableReason:available?null:'File uploads are not available yet.'})});
 h.render();await flush();available=true;
 await button(h.render(),'Retry').props.onClick();await flush();
 assert.doesNotMatch(renderToStaticMarkup(h.render()),/not available yet|>Retry</);h.unmount();
});
