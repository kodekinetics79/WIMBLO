import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {SIGN_IN_AGAIN_MESSAGE} from '../shared/signInAgain.js';
import {productionApi,productionRequest,setProductionCsrf,clearProductionSession,hasProductionCsrf,subscribeProductionSession} from '../src/production/productionApi.js';
import {createSignInConfirmation,confirmFailureMessage} from '../src/production/signInConfirmation.js';
import * as ssoConfirm from '../src/production/ssoConfirm.js';

const flush=async()=>{for(let turn=0;turn<3;turn++)await new Promise(resolve=>setTimeout(resolve,0));};
const STALE=[403,{error:SIGN_IN_AGAIN_MESSAGE,code:'SIGN_IN_AGAIN'}];

// The browser's fetch is replaced; the client under test is the real one.
function server(t,handler){
 const calls=[],original=globalThis.fetch;
 globalThis.fetch=async(url,options)=>{
  const call={path:String(url).replace(/^\/api/,''),method:options.method,headers:options.headers};calls.push(call);
  const [status,body]=await handler(call,calls.length);
  return new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
 };
 const stop=productionApi.holdStale();
 t.after(()=>{stop();globalThis.fetch=original;clearProductionSession();});
 setProductionCsrf('first');
 const events=[];t.after(subscribeProductionSession(event=>events.push(event)));
 return {calls,events,stop};
}

test('a read refused as stale waits for the confirmation and then loads',async t=>{
 let fresh=false;
 const {calls,events}=server(t,()=>fresh?[200,{parties:[1]}]:STALE);
 let value;const read=productionRequest('/crm/parties').then(result=>value=result);
 await flush();
 assert.equal(value,undefined,'the screen keeps waiting');
 assert.deepEqual(events,[{type:'sign-in-again',write:false}]);
 fresh=true;setProductionCsrf('second');productionApi.confirmed();
 assert.deepEqual(await read,{parties:[1]});
 assert.equal(calls.length,2);
});

test('a save refused as stale, before the server did anything, is sent once after the confirmation',async t=>{
 let fresh=false;
 const {calls,events}=server(t,()=>fresh?[201,{saved:true}]:STALE);
 let value;const save=productionRequest('/crm/people',{method:'POST',body:{displayName:'Avery'}}).then(result=>value=result);
 await flush();
 assert.equal(value,undefined,'the save waits');
 assert.deepEqual(events,[{type:'sign-in-again',write:true}]);
 fresh=true;setProductionCsrf('second');productionApi.confirmed();
 assert.deepEqual(await save,{saved:true});
 assert.equal(calls.length,2);
 assert.equal(calls[1].headers['X-CSRF-Token'],'second');
});

test('declining fails a waiting save without sending it, and leaves a loading screen waiting',async t=>{
 let fresh=false;
 const {calls}=server(t,()=>fresh?[200,{ok:1}]:STALE);
 let loaded;const read=productionRequest('/crm/parties').then(result=>loaded=result);
 const save=productionRequest('/crm/people',{method:'POST',body:{}});
 const download=productionRequest('/crm/documents/1',{response:'blob'});
 await flush();productionApi.declined();
 // Not a status any screen reads as removed access, so the form that sent it is left as it was.
 await assert.rejects(save,{code:'SIGN_IN_AGAIN',status:440,message:SIGN_IN_AGAIN_MESSAGE});
 await assert.rejects(download,{code:'SIGN_IN_AGAIN',status:440});
 await flush();assert.equal(loaded,undefined);assert.equal(calls.length,3);
 fresh=true;productionApi.confirmed();
 assert.deepEqual(await read,{ok:1});
 assert.equal(calls.length,4,'the declined save was not sent again');
});

test('a request sent before the confirmation and refused after it is sent again without asking twice',async t=>{
 let answer;
 const {events}=server(t,(call,count)=>count===1?new Promise(resolve=>answer=resolve):[200,{ok:1}]);
 const read=productionRequest('/crm/parties');
 await flush();productionApi.confirmed();answer(STALE);
 assert.deepEqual(await read,{ok:1});
 assert.deepEqual(events,[]);
});

test('a waiting request is dropped unsent when its screen, the workspace or the session goes away',async t=>{
 const {calls,stop}=server(t,()=>STALE),controller=new AbortController();
 const left=productionRequest('/crm/parties',{signal:controller.signal});
 await flush();controller.abort();
 await assert.rejects(left,{name:'AbortError'});
 const closed=productionRequest('/crm/people',{method:'POST',body:{}});
 await flush();clearProductionSession();
 await assert.rejects(closed,{name:'AbortError'});
 setProductionCsrf('first');
 const switched=productionRequest('/crm/people',{method:'POST',body:{}});
 await flush();stop();
 await assert.rejects(switched,{name:'AbortError'});
 assert.equal(calls.length,3);
 // With no open workspace to confirm in, the refusal reaches the caller as before.
 await assert.rejects(productionRequest('/crm/parties'),{code:'SIGN_IN_AGAIN',status:403});
});

test('while a confirmation is being checked every other request waits, then carries the new token',async t=>{
 const {calls}=server(t,()=>[200,{}]);
 const release=productionApi.holdRequests();
 const waiting=productionRequest('/crm/people',{method:'POST',body:{}});
 await flush();assert.equal(calls.length,0);
 await productionRequest('/auth/me',{proof:true});assert.equal(calls.length,1,'the proof itself goes through');
 setProductionCsrf('second');release(true);
 await waiting;
 assert.equal(calls[1].headers['X-CSRF-Token'],'second');
 const abandoned=productionApi.holdRequests();
 const never=productionRequest('/crm/people',{method:'POST',body:{}});
 await flush();abandoned(false);
 await assert.rejects(never,{name:'AbortError'});
 assert.equal(calls.length,2,'nothing was sent for it');
});

test('a refused proof never ends the open session or asks for itself again',async t=>{
 let reply=[401,{error:'Email or password was not accepted.'}];
 const {events}=server(t,()=>reply);
 await assert.rejects(productionRequest('/auth/login',{method:'POST',body:{},proof:true}),{status:401});
 reply=STALE;
 await assert.rejects(productionRequest('/auth/me',{proof:true}),{code:'SIGN_IN_AGAIN'});
 assert.deepEqual(events,[]);
 assert.equal(hasProductionCsrf(),true);
});

const refuse=(status,message='Request was refused.',code='REQUEST_REFUSED')=>()=>{throw Object.assign(new Error(message),{status,code});};
function open({replies={},membershipId='second'}={}){
 const log=[];
 const answers={
  '/auth/login':()=>({mfaRequired:true,challengeToken:'challenge'}),
  '/auth/mfa/verify':()=>({ok:true,csrfToken:'verified'}),
  '/auth/me':()=>({identity:{identityId:'me'},membership:{membershipId:'first'},recentSignIn:true,csrfToken:'verified'}),
  '/auth/tenant':()=>({ok:true,csrfToken:'switched'}),
  ...replies
 };
 const client={
  request:async(path,options={})=>{assert.equal(options.proof,true,path);log.push([path,options.body]);return answers[path]();},
  setCsrf:value=>log.push(['csrf',value]),
  holdRequests:()=>{log.push(['hold']);return proceed=>log.push(['release',proceed]);},
  confirmed:()=>log.push(['confirmed'])
 };
 const confirmation=createSignInConfirmation(client,{identity:{identityId:'me',normalizedEmail:'person@example.test'},membership:{membershipId}});
 const steps=()=>log.filter(([name])=>name!=='csrf').map(([name,value])=>name==='release'?`release ${value}`:name);
 const sent=path=>log.find(([name])=>name===path)?.[1];
 return {client,confirmation,log,steps,sent};
}

test('a password and code confirm the same person and keep the open workspace',async()=>{
 const h=open();
 assert.deepEqual(await h.confirmation.password('  a long passphrase  '),{step:'code'});
 assert.deepEqual(h.sent('/auth/login'),{email:'person@example.test',password:'  a long passphrase  '});
 assert.deepEqual(await h.confirmation.code(' 123456 '),{step:'done'});
 assert.deepEqual(h.sent('/auth/mfa/verify'),{challengeToken:'challenge',code:'123456'});
 assert.deepEqual(h.sent('/auth/tenant'),{membershipId:'second'});
 // Other requests stay held until the session is back in the open workspace.
 assert.deepEqual(h.steps(),['hold','/auth/login','release true','hold','/auth/mfa/verify','/auth/me','/auth/tenant','release true','confirmed']);
 assert.equal(h.log.filter(([name])=>name==='csrf').at(-1)[1],'switched');
});

test('the workspace is not switched when the new sign-in is already in it, and a recovery code is sent whole',async()=>{
 const h=open({membershipId:'first'});
 await h.confirmation.password('passphrase');
 assert.deepEqual(await h.confirmation.code('ABCD1234-EFGH5678'),{step:'done'});
 assert.equal(h.sent('/auth/mfa/verify').code,'ABCD1234-EFGH5678');
 assert.equal(h.sent('/auth/tenant'),undefined);
});

test('an account without two-step verification is confirmed by the password alone',async()=>{
 const h=open({replies:{'/auth/login':()=>({ok:true,csrfToken:'fresh'})}});
 assert.deepEqual(await h.confirmation.password('passphrase'),{step:'done'});
 assert.equal(h.sent('/auth/tenant').membershipId,'second');
 assert.equal(h.steps().at(-1),'confirmed');
});

test('a wrong password, a wrong code and a rate limit are explained and leave the page working',async()=>{
 const wrong=open({replies:{'/auth/login':refuse(401,'Email or password was not accepted.')}});
 const password=await wrong.confirmation.password('no').then(()=>assert.fail('refused'),error=>error);
 assert.equal(confirmFailureMessage(password,'password'),'That password was not accepted.');
 assert.deepEqual(wrong.steps(),['hold','/auth/login','release true']);
 const code=open({replies:{'/auth/mfa/verify':refuse(401,'That code was not accepted. Try a new code, or start sign-in again.')}});
 await code.confirmation.password('passphrase');
 const refused=await code.confirmation.code('000000').then(()=>assert.fail('refused'),error=>error);
 assert.equal(confirmFailureMessage(refused,'code'),'That code was not accepted. Try a new code, or start sign-in again.');
 assert.equal(code.steps().at(-1),'release true');
 const limited=Object.assign(new Error('Too many requests.'),{status:429,code:'RATE_LIMITED'});
 assert.equal(confirmFailureMessage(limited,'code'),'Too many attempts. Wait a few minutes before trying again.');
});

test('a sign-in that turns out to be another account never takes over the open page',async()=>{
 const h=open({replies:{'/auth/me':()=>({identity:{identityId:'someone-else'},membership:{membershipId:'theirs'},csrfToken:'theirs'})}});
 await h.confirmation.password('passphrase');
 assert.deepEqual(await h.confirmation.code('123456'),{step:'other-account'});
 assert.equal(h.sent('/auth/tenant'),undefined);
 assert.equal(h.steps().at(-1),'/auth/me','nothing held may be sent as them');
 h.confirmation.abandon();
 assert.equal(h.steps().at(-1),'release false');
});

test('if the open workspace cannot be restored the page stays held until it can',async()=>{
 let works=false;
 const h=open({replies:{'/auth/tenant':()=>{if(!works)throw Object.assign(new Error('The workspace could not be reached.'),{status:0,code:'NETWORK_ERROR'});return {ok:true,csrfToken:'switched'};}}});
 await h.confirmation.password('passphrase');
 assert.equal((await h.confirmation.code('123456')).step,'unfinished');
 assert.equal(h.steps().at(-1),'/auth/tenant','still held');
 works=true;
 assert.deepEqual(await h.confirmation.resume(),{step:'done'});
 assert.equal(h.steps().at(-2),'release true');
});

test('two-step verification that must be set up again is left to the sign-in screen',async()=>{
 const h=open({replies:{'/auth/login':()=>({mfaEnrollmentRequired:true,csrfToken:'unverified'})}});
 assert.deepEqual(await h.confirmation.password('passphrase'),{step:'setup'});
 assert.equal(h.steps().at(-1),'/auth/login','still held');
});

// The dialog itself, with React's hooks and the two modules it uses replaced.
function dialog({replies={},membershipId='first',saving=false,sso=null}={}){
 const h=open({replies:{...(sso?{'/auth/sso/confirm':()=>sso}:{}),...replies},membershipId}),slots=[],outcome=[];let index=0,effects=[];
 let heard=null,channelId=null,stopped=0;
 const channel={...ssoConfirm,listenForSsoConfirm:(id,handler)=>{channelId=id;heard=handler;return()=>{stopped++;};}};
 const mock={...React,
  useState(value){const at=index++;if(!(at in slots))slots[at]=typeof value==='function'?value():value;return [slots[at],next=>{slots[at]=typeof next==='function'?next(slots[at]):next;}];},
  useRef(value){return slots[index++]??={current:value};},
  useEffect(run){const at=index++;if(!(at in slots)){slots[at]=true;effects.push(run);}}};
 const Dialog=()=>null,code=transformSync(readFileSync(new URL('../src/production/ConfirmSignIn.jsx',import.meta.url),'utf8'),{format:'cjs',loader:'jsx'}).code,module={exports:{}};
 new Function('require','module','exports',code)(name=>name==='react'?mock:name==='./ssoConfirm.js'?channel:name==='./signInConfirmation.js'?{createSignInConfirmation,confirmFailureMessage}:{__esModule:true,default:Dialog},module,module.exports);
 const client=h.client;
 const props={client,session:{identity:{identityId:'me',normalizedEmail:'person@example.test'},membership:{membershipId}},saving,
  onConfirmed:()=>outcome.push('confirmed'),onCancel:()=>outcome.push('cancelled'),onSignedOut:()=>outcome.push('signed out'),onReload:()=>outcome.push('reload')};
 const render=()=>{index=0;effects=[];const tree=module.exports.default(props);effects.forEach(run=>run());return tree;};
 const find=(node,check)=>{if(!node||typeof node!=='object')return null;if(check(node))return node;for(const child of React.Children.toArray(node.props?.children)){const match=find(child,check);if(match)return match;}return null;};
 const input=type=>find(render(),node=>node.type==='input'&&node.props.type===type);
 const typed=()=>find(render(),node=>node.type==='input'&&node.props.autoComplete==='one-time-code');
 const link=()=>find(render(),node=>node.type==='a');
 return {...h,outcome,render,find,input,typed,link,
  answer:result=>heard(result),channelId:()=>channelId,
  html:()=>renderToStaticMarkup(React.createElement('div',null,render().props.children)),
  submit:()=>find(render(),node=>node.type==='form').props.onSubmit({preventDefault(){}}),
  press:label=>find(render(),node=>node.type==='button'&&node.props.children===label).props.onClick(),
  close:()=>render().props.onClose(),
  escape(){let stopped=false;render().props.onKeyDown({key:'Escape',preventDefault(){stopped=true;},stopPropagation(){}});return stopped;}};
}

test('the dialog asks for the password of the signed-in account only, then the code',async()=>{
 const d=dialog();
 assert.equal(d.render().props.title,'Confirm it’s you');
 const email=d.input('email');
 assert.equal(email.props.value,'person@example.test');assert.equal(email.props.readOnly,true);
 assert.equal(d.input('password').props['data-autofocus'],true);
 assert.equal(d.input('password').props.autoComplete,'current-password');
 d.input('password').props.onChange({target:{value:'passphrase'}});
 await d.submit();
 assert.equal(d.typed().props.maxLength,17,'a recovery code fits');assert.equal(d.typed().props.autoFocus,true);
 d.typed().props.onChange({target:{value:'123456'}});
 await d.submit();
 assert.deepEqual(d.outcome,['confirmed']);
});

test('a wrong password or code is explained beside the field and the person can start again',async()=>{
 let right=false;
 const d=dialog({replies:{'/auth/login':()=>{if(!right)throw Object.assign(new Error('Email or password was not accepted.'),{status:401,code:'REQUEST_REFUSED'});return {mfaRequired:true,challengeToken:'c'};},
  '/auth/mfa/verify':refuse(401,'That code was not accepted. Try a new code, or start sign-in again.')}});
 await d.submit();
 assert.match(d.html(),/role="alert"[^>]*>That password was not accepted\./);
 right=true;await d.submit();
 await d.submit();
 assert.match(d.html(),/That code was not accepted\./);
 d.press('Start again');
 assert.ok(d.input('password'));assert.doesNotMatch(d.html(),/not accepted/);
});

test('cancel, the Close button and Escape put the dialog away without signing anyone out',async()=>{
 for(const way of ['Cancel','close','escape']){
  const d=dialog();
  if(way==='Cancel')d.press('Cancel');else if(way==='close')d.close();else assert.equal(d.escape(),true,'the dialog underneath is left open');
  assert.deepEqual(d.outcome,['cancelled'],way);
 }
});

test('a waiting save is named, and confirming closes the dialog with nothing else to press',async()=>{
 const d=dialog({saving:true});
 assert.match(d.render().props.description,/Confirm to finish saving, or cancel to keep what you typed without saving it\./);
 assert.doesNotMatch(dialog().render().props.description,/saving/);
 await d.submit();await d.submit();
 assert.deepEqual(d.outcome,['confirmed']);
});

test('another account or a new two-step setup can only go to the sign-in screen',async()=>{
 const other=dialog({replies:{'/auth/me':()=>({identity:{identityId:'else'},membership:{membershipId:'x'},csrfToken:'x'}),'/auth/logout':()=>({ok:true})}});
 await other.submit();await other.submit();
 assert.match(other.html(),/different account/);
 await other.press('Go to sign in');
 assert.equal(other.sent('/auth/logout')!==undefined,true,'that session is ended');
 assert.deepEqual(other.outcome,['signed out']);
 const setup=dialog({replies:{'/auth/login':()=>({mfaEnrollmentRequired:true,csrfToken:'u'}),'/auth/logout':()=>({ok:true})}});
 await setup.submit();
 assert.match(setup.html(),/Two-step verification needs to be set up again/);
 await setup.close();
 assert.deepEqual(setup.outcome,['signed out']);
});

test('while the open workspace cannot be restored there is no way to close over it',async()=>{
 let works=false;
 const d=dialog({membershipId:'second',replies:{'/auth/tenant':()=>{if(!works)throw Object.assign(new Error('The workspace could not be reached.'),{status:0});return {ok:true,csrfToken:'s'};}}});
 await d.submit();await d.submit();
 assert.equal(d.render().props.closable,false);
 assert.equal(d.escape(),true);assert.deepEqual(d.outcome,[]);
 assert.match(d.html(),/could not return you to the workspace you had open/);
 works=true;await d.press('Try again');
 assert.deepEqual(d.outcome,['confirmed']);
});
test('screens can tell that a request is waiting for the confirmation',async t=>{
 let fresh=false;server(t,()=>fresh?[200,{ok:1}]:STALE);
 assert.equal(productionApi.awaitingSignIn(),false);
 const read=productionRequest('/crm/parties');await flush();
 assert.equal(productionApi.awaitingSignIn(),true);
 fresh=true;productionApi.confirmed();await read;
 assert.equal(productionApi.awaitingSignIn(),false);
});

const REQUIRED={available:true,required:true},OPTIONAL={available:true,required:false};

test('where single sign-on is required there is no password to type, only a new tab to the provider',async()=>{
 const d=dialog({sso:REQUIRED});
 d.render();await flush();
 assert.equal(d.input('password'),null);
 assert.equal(d.input('email').props.value,'person@example.test');
 const link=d.link();
 assert.equal(link.props.href,ssoConfirm.confirmHref(d.channelId()));
 assert.equal(link.props.target,'_blank');assert.equal(link.props.rel,'noopener');
 assert.match(d.html(),/Confirm with single sign-on \(opens a new tab\)/);
 assert.match(d.html(),/role="status"/);
 link.props.onClick();
 assert.match(d.html(),/Finish signing in in the new tab/);
 d.press('Cancel');assert.deepEqual(d.outcome,['cancelled']);
 assert.ok(!d.steps().includes('hold'),'nothing is held while the person is away at the provider');
});

test('where single sign-on is only offered, the password stays beside it',async()=>{
 const d=dialog({sso:OPTIONAL});
 d.render();await flush();
 assert.ok(d.input('password'));assert.ok(d.link());
 const without=dialog();
 without.render();await flush();
 assert.ok(without.input('password'));assert.equal(without.link(),null);
});

test('the other tab’s single sign-on is finished here with the authenticator code, in the open workspace',async()=>{
 const d=dialog({sso:REQUIRED,membershipId:'second'});
 d.render();await flush();
 await d.answer({challengeToken:'from-provider'});await flush();
 d.typed().props.onChange({target:{value:'123456'}});
 await d.submit();
 assert.deepEqual(d.sent('/auth/mfa/verify'),{challengeToken:'from-provider',code:'123456'});
 assert.deepEqual(d.outcome,['confirmed']);
 assert.equal(d.sent('/auth/login'),undefined);
 assert.equal(d.sent('/auth/tenant').membershipId,'second');
});

test('a single sign-on that needed no code is checked like any other confirmation',async()=>{
 const d=dialog({sso:REQUIRED});
 d.render();await flush();
 await d.answer({done:true});await flush();
 assert.deepEqual(d.outcome,['confirmed']);
 assert.deepEqual(d.steps().filter(step=>step!=='/auth/sso/confirm'),['hold','/auth/me','release true','confirmed']);
 const other=dialog({sso:REQUIRED,replies:{'/auth/me':()=>({identity:{identityId:'else'},membership:{membershipId:'x'},csrfToken:'x'})}});
 other.render();await flush();
 await other.answer({done:true});await flush();
 assert.match(other.html(),/different account/);assert.deepEqual(other.outcome,[]);
});

test('a refused single sign-on is explained and can be tried again',async()=>{
 const d=dialog({sso:REQUIRED});
 d.render();await flush();
 d.link().props.onClick();
 await d.answer({error:'no_account'});await flush();
 assert.match(d.html(),/role="alert"[^>]*>There is no active Wimblo account/);
 assert.ok(d.link());assert.doesNotMatch(d.html(),/Finish signing in in the new tab/);
 assert.deepEqual(d.outcome,[]);
});

test('a confirmation the server does not count as recent is explained once, with nothing sent or repeated',async()=>{
 const stale=()=>({identity:{identityId:'me'},membership:{membershipId:'first'},recentSignIn:false,csrfToken:'verified'});
 const d=dialog({sso:OPTIONAL,replies:{'/auth/me':stale}});
 d.render();await flush();
 await d.answer({done:true});await flush();
 assert.match(d.html(),/role="alert"[^>]*>Wimblo still cannot count this as a recent sign-in/);
 assert.ok(d.input('password'),'there is still a way to try');
 assert.deepEqual(d.outcome,[]);
 assert.equal(d.steps().filter(step=>step==='/auth/me').length,1);
 assert.ok(!d.steps().includes('confirmed')&&!d.steps().includes('release true'),'a waiting save is not sent into another refusal');
 await d.submit();await d.submit();
 assert.match(d.html(),/still cannot count this/,'the password and code path checks the same way');
 assert.deepEqual(d.outcome,[]);
});

test('beside the provider the person is told what happens when it does not say when they signed in',async()=>{
 const required=dialog({sso:REQUIRED});
 required.render();await flush();
 assert.match(required.html(),/does not say when you signed in, your authenticator code confirms it/);
 const offered=dialog({sso:OPTIONAL});
 offered.render();await flush();
 assert.match(offered.html(),/does not say when you signed in, use your password/);
});

test('a password that opened another workspace is not a dead end: single sign-on returns to the open one',async()=>{
 let switches=0;
 const d=dialog({sso:OPTIONAL,membershipId:'second',replies:{
  '/auth/tenant':()=>{if(++switches===1)throw Object.assign(new Error('That workspace requires single sign-on.'),{status:409,code:'CONFLICT'});return {ok:true,csrfToken:'s'};}}});
 d.render();await flush();
 await d.submit();await d.submit();
 assert.match(d.html(),/could not return you to the workspace you had open/);
 assert.ok(d.link(),'single sign-on is offered');
 await d.answer({challengeToken:'again'});await flush();
 d.typed().props.onChange({target:{value:'123456'}});
 await d.submit();
 assert.deepEqual(d.outcome,['confirmed']);
});

// The new tab: it remembers why it was opened while it is away at the provider.
function tab(address,stored=new Map()){
 const url=new URL(address,'https://crm.example.test'),replaced=[];
 const target={location:{hash:url.hash,pathname:url.pathname,search:url.search},history:{state:null,replaceState:(...args)=>replaced.push(args[2])},
  sessionStorage:{getItem:key=>stored.get(key)??null,setItem:(key,value)=>stored.set(key,value),removeItem:key=>stored.delete(key)}};
 return {target,stored,replaced};
}

test('the new tab starts single sign-on, then reports what the provider’s return says, once',()=>{
 const id='0b6f6a3e-7a53-4a57-9a53-1f2f3a4b5c6d',stored=new Map();
 const start=tab(ssoConfirm.confirmHref(id),stored);
 const first=ssoConfirm.readSsoConfirm(start.target);
 assert.deepEqual(first,{id,result:null});
 assert.equal(stored.size,0,'reading changes nothing');
 ssoConfirm.keepSsoConfirm(first,start.target);
 assert.deepEqual(start.replaced,['/']);
 for(const [hash,result] of [['#sso-mfa=abc',{challengeToken:'abc'}],['#sso-error=domain',{error:'domain'}],['#sso-confirmed=1',{done:true}],['',{error:'unfinished'}],['#sso-enroll=1',{error:'unfinished'}],['?view=settings',{error:'unfinished'}]]){
  const held=new Map(stored),back=tab('/'+hash,held),found=ssoConfirm.readSsoConfirm(back.target);
  assert.deepEqual(found,{id,result},hash);
  ssoConfirm.keepSsoConfirm(found,back.target);
  assert.equal(ssoConfirm.readSsoConfirm(tab('/',held).target),null,'a reload is the ordinary app');
 }
});

test('every other page load is the ordinary app',()=>{
 for(const address of ['/','/#sso-mfa=abc','/?view=settings#sso-test=ok','/#sso-confirm=','/#sso-confirm=not%20an%20id'])
  assert.equal(ssoConfirm.readSsoConfirm(tab(address).target),null,address);
 assert.equal(ssoConfirm.readSsoConfirm({location:{hash:'',pathname:'/',search:''},get sessionStorage(){throw new Error('blocked');}}),null);
});

test('every reason a confirmation is refused has words for it',()=>{
 for(const code of ['stale','use_password','sign_in_again','setup_two_step','other_account','session_ended','unfinished','unavailable'])
  assert.ok(ssoConfirm.SSO_MESSAGES[code],code);
});
