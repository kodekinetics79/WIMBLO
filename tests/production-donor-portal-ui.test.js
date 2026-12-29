import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

const built=buildSync({entryPoints:[fileURLToPath(new URL('../src/production/DonorPortalSettings.jsx',import.meta.url))],
 write:false,platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react']}).outputFiles[0].text;
const tick=()=>new Promise(done=>setImmediate(done));
function find(node,predicate){
 if(!React.isValidElement(node))return;
 if(predicate(node))return node;
 for(const child of React.Children.toArray(node.props.children)){const hit=find(child,predicate);if(hit)return hit;}
}
const text=node=>typeof node==='string'?node:Array.isArray(node)?node.map(text).join(''):React.isValidElement(node)?text(node.props.children):'';
const refuse=(status,code,message)=>{throw Object.assign(new Error(message),{status,code});};

// A small hook runtime: effects run when their dependencies change, the network is a stub.
function screen(reply){
 const state=[],effects=[],calls=[];
 let i=0,queued=[];
 const react={...React,useState(v){const k=i++;if(!(k in state))state[k]=typeof v==='function'?v():v;return [state[k],n=>state[k]=typeof n==='function'?n(state[k]):n];},
  useEffect(fn,deps){queued.push({fn,deps});}};
 const module={exports:{}};
 new Function('require','module','exports',built)(id=>{assert.equal(id,'react');return react;},module,module.exports);
 const client={request:async(path,options={})=>{calls.push({path,method:options.method||'GET',body:options.body});return reply(path,options);}};
 const tree=()=>{i=0;queued=[];return module.exports.default({client,canWrite:true});};
 const effectsRun=()=>{tree();queued.forEach(({fn,deps},n)=>{
  const last=effects[n];
  if(last&&last.every((value,at)=>Object.is(value,deps[at])))return;
  effects[n]=deps;fn();});};
 const settle=async()=>{for(let n=0;n<4;n++){await tick();effectsRun();}};
 return {calls,async mount(){effectsRun();await settle();},html:()=>{const node=tree();return node?renderToStaticMarkup(node):'';},
  async click(label){const button=find(tree(),node=>node.type==='button'&&text(node)===label);assert.ok(button,label);await button.props.onClick();await settle();}};
}

const closed={status:'closed',version:0,url:null,emailReady:true};
const open={status:'open',version:1,url:'https://app.example.test/donor/hope-1234abcd',emailReady:true};

test('an owner opens the portal and is shown the address to share, then closes it',async()=>{
 let current=closed;
 const s=screen((path,{method,body})=>{if(method==='PUT')current=body.status==='open'?open:{...open,status:'closed',version:2};return current;});
 await s.mount();
 assert.match(s.html(),/Donor portal/);
 assert.doesNotMatch(s.html(),/\/donor\/hope/);
 await s.click('Open the donor portal');
 assert.deepEqual(s.calls.at(-1),{path:'/donor-portal',method:'PUT',body:{status:'open',expectedVersion:0}});
 assert.match(s.html(),/href="https:\/\/app\.example\.test\/donor\/hope-1234abcd"/);
 await s.click('Close the donor portal');
 assert.deepEqual(s.calls.at(-1).body,{status:'closed',expectedVersion:1});
});

test('without email delivery it cannot be opened, and a refusal is shown in words',async()=>{
 const silent=screen(()=>({...closed,emailReady:false}));
 await silent.mount();
 assert.match(silent.html(),/email delivery is not set up/);
 assert.doesNotMatch(silent.html(),/<button/);

 const stale=screen((path,{method})=>method==='PUT'?refuse(403,'SIGN_IN_AGAIN','private'):closed);
 await stale.mount();
 await stale.click('Open the donor portal');
 assert.match(stale.html(),/role="alert"[^>]*>Your sign-in is more than 15 minutes old/);

 const down=screen(()=>refuse(500,'REQUEST_REFUSED','private diagnostic'));
 await down.mount();
 assert.match(down.html(),/could not be reached/);
 assert.doesNotMatch(down.html(),/private diagnostic/);
 await down.click('Try again');
 assert.equal(down.calls.length,2);
});
