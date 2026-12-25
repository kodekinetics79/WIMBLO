import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {buildSync} from 'esbuild';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
function loadUI(path){const module={exports:{}};const code=buildSync({entryPoints:[path],bundle:true,platform:'node',format:'cjs',external:['react'],write:false}).outputFiles[0].text;new Function('require','module','exports',code)(require,module,module.exports);return module.exports;}
const {default:VolunteerWorkspace,VolunteerSession}=loadUI('src/production/VolunteerWorkspace.jsx');
const {takeVolunteerToken}=loadUI('src/production/VolunteerSelfService.jsx');
import {volunteerAccess} from '../src/production/volunteerApi.js';

const root=new URL('../',import.meta.url),read=path=>readFileSync(new URL(path,root),'utf8');
const core={code:'core',state:'enabled',capabilities:['read','write']},pack=state=>({code:'volunteer',state,capabilities:state==='suspended'?['read']:['read','write']});

test('Volunteer is visible only through both core and volunteer read gates',()=>{
 assert.deepEqual(volunteerAccess([core,pack('enabled')],'staff'),{visible:true,readOnly:false,writable:true,admin:false,state:'enabled',frozen:false,helper:false,role:'staff'});
 assert.equal(volunteerAccess([core,pack('disabled')],'owner').visible,false);
 assert.equal(volunteerAccess([{...core,capabilities:[]},pack('enabled')],'owner').visible,false);
 assert.equal(volunteerAccess([core,pack('suspended')],'viewer').readOnly,true);
 assert.equal(volunteerAccess([core,pack('enabled')],'helper').visible,false);
});

test('production source has no synthetic fallback, no innerHTML and no token in storage',()=>{
 const source=read('src/production/VolunteerWorkspace.jsx')+read('src/production/volunteerApi.js')+read('src/production/VolunteerSelfService.jsx');
 assert.doesNotMatch(source,/synthetic|localStorage|sessionStorage|dangerouslySetInnerHTML/);
 assert.match(source,/loading|Opening volunteer/i);assert.match(source,/No volunteer opportunities yet/);assert.match(source,/expired|revoked/i);assert.match(source,/read-only/i);
});

test('workspace renders loading, empty, denied, unavailable and read-only copy separately',()=>{
 assert.match(renderToStaticMarkup(React.createElement(VolunteerWorkspace,{modules:[core,pack('enabled')],role:'viewer',client:{request:async()=>{}}})),/read-only/i);
 assert.match(renderToStaticMarkup(React.createElement(VolunteerWorkspace,{modules:[core,pack('disabled')],role:'owner',client:{request:async()=>{}}})),/Volunteer is not available/i);
 const loading=renderToStaticMarkup(React.createElement(VolunteerSession,{access:volunteerAccess([core,pack('enabled')],'staff'),client:{request:async()=>{}},initialSeed:null}));
 assert.match(loading,/Opening volunteer/i);
});

const empty={profiles:[],opportunities:[],shifts:[],reservations:[],claims:[],timeEntries:[],reminders:[],events:[]};
test('successful empty shows forms for writers and no forms for viewer; retained records render as text',()=>{
 const props={access:volunteerAccess([core,pack('enabled')],'staff'),client:{request:async()=>{}},initialSeed:empty};
 const markup=renderToStaticMarkup(React.createElement(VolunteerSession,props));assert.match(markup,/No volunteer opportunities yet/);assert.match(markup,/Create opportunity/);assert.match(markup,/Reminder delivery is disabled/);
 const readonly=renderToStaticMarkup(React.createElement(VolunteerSession,{...props,access:volunteerAccess([core,pack('enabled')],'viewer')}));assert.doesNotMatch(readonly,/<form/);
 const retained=renderToStaticMarkup(React.createElement(VolunteerSession,{...props,initialSeed:{...empty,opportunities:[{opportunityId:'1',name:'<script>unsafe</script>',description:'Retained',status:'open'}]}}));assert.match(retained,/&lt;script&gt;/);assert.doesNotMatch(retained,/No volunteer opportunities yet/);
});
test('private link fragment is removed from browser history and never becomes a query parameter',()=>{
 const calls=[],token=takeVolunteerToken({hash:'#token=private-token',pathname:'/volunteer',search:''},{replaceState:(...args)=>calls.push(args)});
 assert.equal(token,'private-token');assert.deepEqual(calls,[[null,'','/volunteer']]);
});

function hookHarness(){
 let index=0,state=[],effects=[],dependencies=[];
 const mock={...React,useState(initial){const i=index++;if(!(i in state))state[i]=typeof initial==='function'?initial():initial;return [state[i],value=>state[i]=typeof value==='function'?value(state[i]):value];},useRef(initial){const i=index++;return state[i]??={current:initial};},useCallback(fn){index++;return fn;},useMemo(fn){index++;return fn();},useEffect(fn,deps){const i=index++;if(!dependencies[i]||deps.some((v,j)=>v!==dependencies[i][j])){dependencies[i]=deps;effects.push(fn);}}};
 const module={exports:{}},code=buildSync({entryPoints:['src/production/VolunteerWorkspace.jsx'],bundle:true,platform:'node',format:'cjs',external:['react'],write:false}).outputFiles[0].text;
 new Function('require','module','exports',code)(id=>id==='react'?mock:require(id),module,module.exports);
 return {render(props){index=0;effects=[];return module.exports.VolunteerSession(props);},async load(){for(const effect of effects)effect();await new Promise(resolve=>setTimeout(resolve,0));}};
}
test('a denied or broken read never renders as a successful empty workspace',async()=>{
 for(const error of [Object.assign(new Error('Access refused'),{status:403}),new Error('Database unavailable')]){
  const h=hookHarness(),props={access:volunteerAccess([core,pack('enabled')],'staff'),client:{request:async()=>{throw error;}}};
  assert.match(renderToStaticMarkup(h.render(props)),/Opening volunteer/);await h.load();const html=renderToStaticMarkup(h.render(props));
  assert.match(html,/role="alert"/);assert.match(html,/Reload latest records/);assert.doesNotMatch(html,/No volunteer opportunities yet|<form/);
 }
});
