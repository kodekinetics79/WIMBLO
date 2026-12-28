import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

const flush=()=>new Promise(resolve=>setTimeout(resolve,0));
const all=(node,predicate,found=[])=>{if(!node||typeof node!=='object')return found;if(predicate(node))found.push(node);for(const child of React.Children.toArray(node.props?.children))all(child,predicate,found);return found;};
const account={email:'sam@example.test',displayName:'Sam Ortiz',role:'admin',sessions:[
 {signedInAt:'2026-12-26T09:00:00.000Z',expiresAt:'2026-12-26T17:00:00.000Z',current:true},
 {signedInAt:'2026-12-25T09:00:00.000Z',expiresAt:'2026-12-26T10:00:00.000Z',current:false}]};

function compile(path,modules){
 const module={exports:{}},code=transformSync(readFileSync(new URL('../src/production/'+path,import.meta.url),'utf8'),{loader:'jsx',format:'cjs'}).code;
 new Function('require','module','exports',code)(id=>id.endsWith('.css')?{}:modules[id]??{__esModule:true,default:()=>null},module,module.exports);
 return module.exports;
}
function harness({load=async()=>account,save=async body=>({displayName:body.displayName.trim()}),props={}}={}){
 let index=0,state=[],effects=[];const ran=[],calls=[],saved=[];
 const mock={...React,useState(initial){const i=index++;if(!(i in state))state[i]=initial;return[state[i],value=>state[i]=typeof value==='function'?value(state[i]):value];},useRef(initial){const i=index++;return state[i]??=({current:initial});},useEffect(fn,deps){effects.push({i:index++,fn,deps});}};
 const client={async request(path,options={}){calls.push([path,options]);return options.method==='POST'?save(options.body):load();}};
 const Profile=compile('AccountProfile.jsx',{react:mock}).default;
 const given={client,workspaceName:'Riverside Food Bank',onProfileSaved:name=>saved.push(name),refreshKey:0,...props};
 const render=()=>{index=0;effects=[];const tree=Profile(given);for(const {i,fn,deps} of effects){if(!ran[i]||deps.some((value,n)=>value!==ran[i][n])){ran[i]=deps;fn();}}return tree;};
 const html=()=>renderToStaticMarkup(render());
 const input=name=>all(render(),node=>node.type==='input'&&node.props.name===name)[0];
 const submit=()=>all(render(),node=>node.type==='form')[0].props.onSubmit({preventDefault(){}});
 async function loaded(){render();await flush();render();return render();}
 return {render,html,input,submit,loaded,calls,saved,given};
}

test('the profile shows the name for editing and the email, role and workspace read only',async()=>{
 const h=harness();await h.loaded();
 assert.deepEqual(h.calls.map(call=>call[0]),['/auth/account']);
 assert.equal(h.input('displayName').props.value,'Sam Ortiz');
 assert.equal(h.input('displayName').props.maxLength,200);
 assert.equal(h.input('displayName').props.autoComplete,'name');
 assert.equal(h.input('email').props.value,'sam@example.test');
 assert.equal(h.input('email').props.readOnly,true);
 const html=h.html();
 assert.match(html,/cannot be changed here/);
 assert.match(html,/Administrator/);
 assert.match(html,/Riverside Food Bank/);
});

test('saving posts only the new name and hands it to the shell',async()=>{
 const h=harness();await h.loaded();
 h.input('displayName').props.onChange({target:{value:'  Sam Q Ortiz '}});
 await h.submit();
 assert.deepEqual(h.calls.at(-1),['/auth/account/profile',{method:'POST',body:{displayName:'Sam Q Ortiz'}}]);
 assert.deepEqual(h.saved,['Sam Q Ortiz']);
 assert.equal(h.input('displayName').props.value,'Sam Q Ortiz');
 assert.match(h.html(),/role="status"[^>]*>Name saved\./);
});

test('a blank or control character name is refused on the page with a linked, focusable summary',async()=>{
 const h=harness();await h.loaded();
 for(const value of ['   ','Sam\u0007']){
  h.input('displayName').props.onChange({target:{value}});
  await h.submit();
  assert.equal(h.input('displayName').props['aria-invalid'],'true');
  assert.equal(h.input('displayName').props['aria-describedby'],'account-profile-name-error');
  const html=h.html();
  assert.match(html,/role="alert" tabindex="-1"/);
  assert.match(html,/href="#account-profile-name"/);
 }
 assert.equal(h.calls.length,1);
});

test('a refused save keeps what was typed and says why',async()=>{
 const h=harness({save:async()=>{throw Object.assign(new Error('refused'),{status:403});}});await h.loaded();
 h.input('displayName').props.onChange({target:{value:'Sam Q'}});
 await h.submit();
 assert.equal(h.input('displayName').props.value,'Sam Q');
 assert.match(h.html(),/A recent sign-in is required\./);
 assert.deepEqual(h.saved,[]);
});

test('each session shows when it signed in and expires, and which one this is',async()=>{
 const h=harness({props:{children:React.createElement('button',{type:'button'},'Sign out other sessions')}});await h.loaded();
 const tree=h.render(),rows=all(tree,node=>node.type==='li').map(renderToStaticMarkup);
 assert.equal(rows.length,2);
 assert.match(rows[0],/This session/);
 assert.doesNotMatch(rows[1],/This session/);
 for(const row of rows)assert.match(row,/Signed in <time dateTime="2026-12-2[56]T09:00:00\.000Z">[^<]+<\/time>.*Expires <time dateTime="2026-12-26T1[07]:00:00\.000Z">/);
 assert.match(renderToStaticMarkup(tree),/Sign out other sessions/);
});

test('a new refresh key reads the sessions again without discarding a name being typed',async()=>{
 const h=harness();await h.loaded();
 h.input('displayName').props.onChange({target:{value:'Half typed'}});
 h.given.refreshKey=1;await h.loaded();
 assert.equal(h.calls.length,2);
 assert.equal(h.input('displayName').props.value,'Half typed');
});

test('a failed read offers a retry and leaves the rest of the page in place',async()=>{
 let attempts=0;
 const h=harness({load:async()=>{if(!attempts++)throw new Error('offline');return account;},props:{children:React.createElement('button',{type:'button'},'Sign out other sessions')}});
 await h.loaded();
 assert.match(h.html(),/could not be loaded/);
 assert.match(h.html(),/Sign out other sessions/);
 all(h.render(),node=>node.type==='button'&&node.props.children==='Try again')[0].props.onClick();
 await h.loaded();
 assert.equal(h.input('displayName').props.value,'Sam Ortiz');
});

test('the security page places the profile first and refreshes its sessions after other sessions end',async()=>{
 let index=0,state=[],effects=[];
 const mock={...React,useState(initial){const i=index++;if(!(i in state))state[i]=initial;return[state[i],value=>state[i]=typeof value==='function'?value(state[i]):value];},useRef(initial){const i=index++;return state[i]??=({current:initial});},useEffect(){index++;}};
 const Profile=()=>null,Security=compile('AccountSecurity.jsx',{react:mock,'./AccountProfile.jsx':{__esModule:true,default:Profile}}).default;
 const onProfileSaved=()=>{},client={async request(){return {revoked:1};}};
 const render=()=>{index=0;return Security({client,workspaceName:'Riverside Food Bank',onProfileSaved,leaveGuard:{current:null}});};
 const profile=()=>all(render(),node=>node.type===Profile)[0];
 assert.equal(profile().props.workspaceName,'Riverside Food Bank');
 assert.equal(profile().props.onProfileSaved,onProfileSaved);
 assert.equal(profile().props.client,client);
 const before=profile().props.refreshKey;
 all(profile(),node=>node.type==='button')[0].props.onClick();
 const confirm=all(render(),node=>node.type==='button'&&node.props.children==='Sign out other sessions').at(-1);
 await confirm.props.onClick();
 assert.equal(profile().props.refreshKey,before+1);
});

test('the shell passes the workspace name through and renames the signed-in person',()=>{
 const read=path=>readFileSync(new URL('../src/production/'+path,import.meta.url),'utf8');
 assert.match(read('CrmWorkspace.jsx'),/<AccountSecurity [^>]*workspaceName=\{organizationName\} onProfileSaved=\{onProfileSaved\}/);
 const app=read('ProductionApp.jsx');
 assert.match(app,/<CrmWorkspace [^\n]*onProfileSaved=\{profileSaved\}/);
 assert.match(app,/<AccountSecurity [^>]*onProfileSaved=\{profileSaved\}/);
 assert.match(app,/function profileSaved\(displayName\)\{setSession\(current=>current&&\{\.\.\.current,identity:\{\.\.\.current\.identity,displayName\}\}\);\}/);
});
