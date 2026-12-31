import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import React from 'react';
import {recoveryCodesModule} from './load-recovery-codes.js';
import {renderToStaticMarkup} from 'react-dom/server';
import * as workspaceTime from '../src/production/workspaceTime.js';
import * as staleSignIn from '../shared/signInAgain.js';
import {declined,saysNotSent} from './declined-support.js';

const flush=()=>new Promise(resolve=>setTimeout(resolve,0));
const all=(node,predicate,found=[])=>{if(!node||typeof node!=='object')return found;if(predicate(node))found.push(node);for(const child of React.Children.toArray(node.props?.children))all(child,predicate,found);return found;};
const account={email:'sam@example.test',displayName:'Sam Ortiz',role:'admin',sessions:[
 {signedInAt:'2026-12-26T09:00:00.000Z',expiresAt:'2026-12-26T17:00:00.000Z',current:true},
 {signedInAt:'2026-12-25T09:00:00.000Z',expiresAt:'2026-12-26T10:00:00.000Z',current:false}]};

function compile(path,modules){
 const module={exports:{}},code=transformSync(readFileSync(new URL('../src/production/'+path,import.meta.url),'utf8'),{loader:'jsx',format:'cjs'}).code;
 new Function('require','module','exports',code)(id=>id.endsWith('.css')?{}:id==='./workspaceTime.js'?workspaceTime:id==='../../shared/signInAgain.js'?staleSignIn:modules[id]??(id==='./RecoveryCodes.jsx'?recoveryCodesModule:{__esModule:true,default:()=>null}),module,module.exports);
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
 assert.match(h.html(),/This request was refused\./);assert.doesNotMatch(h.html(),/sign out/i);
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

test('session times are shown in the workspace time zone and named',async()=>{
 const h=harness({props:{timeZone:'Asia/Riyadh',locale:'en-US'}});await h.loaded();
 assert.match(h.html(),/Signed in <time dateTime="2026-12-26T09:00:00\.000Z">Dec 26, 2026, 12:00 PM Asia\/Riyadh<\/time>/);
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

async function security(twoStep,refuse){
 let index=0,state=[],effects=[];const calls=[],ran=[];
 const mock={...React,useState(initial){const i=index++,mine=state;if(!(i in mine))mine[i]=initial;return[mine[i],value=>mine[i]=typeof value==='function'?value(mine[i]):value];},useRef(initial){const i=index++;return state[i]??=({current:initial});},useEffect(fn,deps){effects.push({i:index++,fn,deps});}};
 const Security=compile('AccountSecurity.jsx',{react:mock,'./AccountProfile.jsx':{__esModule:true,default:()=>null}}).default;
 const client={async request(path,options={}){calls.push([path,options.body]);
  if(refuse&&options.method==='POST')refuse();
  if(path==='/auth/account/mfa')return {...twoStep};
  if(path==='/auth/account/mfa/disable'){twoStep.enabled=false;return {ok:true};}
  if(path==='/auth/account/mfa/enable')return {secret:'SYNTHETICKEY',otpauthUrl:'otpauth://totp/x'};
  if(path==='/auth/mfa/confirm')return {recoveryCodes:['AAAA-1111']};
  return {};}};
 const render=()=>{index=0;effects=[];const tree=Security({client,leaveGuard:{current:null}});for(const {i,fn,deps} of effects){if(!ran[i]||(deps||[]).some((value,n)=>value!==ran[i][n])){ran[i]=deps||[];fn();}}return tree;};
 const load=async()=>{render();await flush();return render();};
 const forms=()=>Object.fromEntries(all(render(),node=>typeof node.type==='function'&&node.props.fields).map(node=>[node.props.id,node.props]));
 const names=form=>form.fields.map(field=>field[0]);
 await load();
 // Draws one password form with its own state, to type into it and submit it the way a person would.
 const open=id=>{
  const form=all(render(),node=>typeof node.type==='function'&&node.props.fields&&node.props.id===id)[0],own=[];
  const draw=()=>{const outer=[index,state];index=0;state=own;const tree=form.type(form.props);[index,state]=outer;return tree;};
  const type=(name,value)=>all(draw(),node=>node.type==='input'&&node.props.name===name)[0].props.onChange({target:{value}});
  const submit=()=>all(draw(),node=>node.type==='form')[0].props.onSubmit({preventDefault(){}});
  return {type,submit,html:()=>renderToStaticMarkup(draw())};
 };
 return {calls,render,load,forms,names,open,html:()=>renderToStaticMarkup(render())};
}

test('a member can turn two-step verification off, with a plain warning about what that gives up',async()=>{
 const h=await security({enabled:true,required:false});
 const off=h.forms()['account-two-step-off'];
 assert.match(off.hint,/password alone/);
 assert.match(off.hint,/password reset by email/);
 assert.deepEqual(h.names(off),['currentPassword','code']);
 await off.onSubmit({currentPassword:'synthetic',code:'123456'});
 assert.deepEqual(h.calls.find(call=>call[0]==='/auth/account/mfa/disable')[1],{currentPassword:'synthetic',code:'123456'});
 await h.load();
 assert.deepEqual(Object.keys(h.forms()).sort(),['account-password','account-two-step-on']);
 assert.deepEqual(h.names(h.forms()['account-password']),['currentPassword','newPassword','confirmPassword']);
});

test('a password under 15 characters cannot turn two-step verification off, and the page says what to do',async()=>{
 const h=await security({enabled:true,required:false});
 assert.match(h.forms()['account-two-step-off'].hint,/15 or more characters/);
 const off=h.open('account-two-step-off'),sent=()=>h.calls.filter(call=>call[0]==='/auth/account/mfa/disable');
 off.type('currentPassword','x'.repeat(14));off.type('code','123456');await off.submit();
 assert.deepEqual(sent(),[]);
 assert.match(off.html(),/Change your password first/);
 off.type('currentPassword','x'.repeat(15));await off.submit();
 assert.equal(sent().length,1);
});

test('owners and administrators are told why it stays on and get no way to turn it off',async()=>{
 const h=await security({enabled:true,required:true});
 assert.deepEqual(Object.keys(h.forms()).sort(),['account-password','account-recovery']);
 assert.match(h.html(),/Owners and administrators must keep it on/);
});

test('turning it on asks for the password, shows the setup key, then the recovery codes',async t=>{
 const before=globalThis.window;globalThis.window={addEventListener(){},removeEventListener(){}};t.after(()=>{globalThis.window=before;});
 const h=await security({enabled:false,required:false});
 await h.forms()['account-two-step-on'].onSubmit({currentPassword:'synthetic'});
 assert.match(h.html(),/SYNTHETICKEY/);
 const confirm=h.forms()['account-two-step-confirm'];
 assert.deepEqual(h.names(confirm),['code']);
 await confirm.onSubmit({code:'123456'});
 assert.match(h.html(),/AAAA-1111/);
});

test('a password change with two-step verification off sends no code',async()=>{
 const h=await security({enabled:false,required:false});
 await h.forms()['account-password'].onSubmit({currentPassword:'synthetic',newPassword:'another-synthetic-password'});
 assert.deepEqual(h.calls.find(call=>call[0]==='/auth/account/password')[1],{currentPassword:'synthetic',newPassword:'another-synthetic-password'});
});
test('a cancelled confirmation is reported as not sent on the profile and on the security forms',async()=>{
 const h=harness({save:async()=>declined()});await h.loaded();
 h.input('displayName').props.onChange({target:{value:'Sam Q'}});await h.submit();
 assert.equal(h.input('displayName').props.value,'Sam Q');saysNotSent(h.html());
 const s=await security({enabled:true,required:false},declined);
 for(const [id,fill] of [['account-password',[['currentPassword','x'.repeat(15)],['newPassword','y'.repeat(15)],['confirmPassword','y'.repeat(15)],['code','123456']]],
   ['account-recovery',[['currentPassword','x'.repeat(15)],['code','123456']]]]){
  const form=s.open(id);for(const [name,value] of fill)form.type(name,value);
  await form.submit();saysNotSent(form.html());assert.doesNotMatch(form.html(),/sign out and sign in/i);
 }
});
