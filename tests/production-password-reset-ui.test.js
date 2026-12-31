import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import React from 'react';
import {recoveryCodesModule} from './load-recovery-codes.js';
import {renderToStaticMarkup} from 'react-dom/server';
import {wordingModules} from './wording-test-support.js';

const flush=()=>new Promise(resolve=>setTimeout(resolve,0));
const source=name=>readFileSync(new URL('../src/production/'+name+'.jsx',import.meta.url),'utf8');
const find=(node,check)=>{
  if(!node||typeof node!=='object')return null;
  if(check(node))return node;
  for(const child of React.Children.toArray(node.props?.children)){const match=find(child,check);if(match)return match;}
  return null;
};
function harness(name,props,imports={}){
  let i,effects;const slots=[],deps=[],cleanup=[];
  const mock={...React,useState(value){const k=i++;if(!(k in slots))slots[k]=typeof value==='function'?value():value;return [slots[k],next=>{slots[k]=typeof next==='function'?next(slots[k]):next;}];},
    useRef(value){return slots[i++]??={current:value};},
    useEffect(fn,next){const k=i++;if(!deps[k]||next.some((v,j)=>!Object.is(v,deps[k][j])))effects.push(()=>{cleanup[k]?.();deps[k]=next;cleanup[k]=fn();});}};
  const code=transformSync(source(name),{format:'cjs',loader:'jsx'}).code,module={exports:{}};
  new Function('require','module','exports',code)(key=>key==='react'?mock:key==='./RecoveryCodes.jsx'?recoveryCodesModule:key==='./giftBatchStore.js'?{__esModule:true,holdGiftBatches:()=>({risk:null,release(){},clear(){}})}:key.endsWith('.css')?{}:wordingModules[key]||imports[key]?.module||{__esModule:true,default:imports[key]??(()=>null)},module,module.exports);
  let outerSlots=0;
  const render=(component=module.exports.default,p=props)=>{i=component===module.exports.default?0:outerSlots;effects=[];const tree=component(p);if(component===module.exports.default)outerSlots=i;effects.forEach(fn=>fn());return tree;};
  return {render,html:()=>renderToStaticMarkup(render())};
}

const code='eyJraW5kIjoi.c2lnbmF0dXJl',passphrase='a long enough passphrase';
function screen(reply=()=>({ok:true})){
  const requests=[];let closed=0;
  const client={request:async(path,options)=>{requests.push({path,...options});return reply();}};
  const h=harness('PasswordReset',{client,code,onClose:()=>closed++});
  const fields={password:{value:passphrase},confirm:{value:passphrase}};
  const submit=()=>find(h.render(),node=>node.type==='form').props.onSubmit({preventDefault(){},currentTarget:{elements:fields}});
  h.render();return {...h,fields,requests,submit,closed:()=>closed};
}
const alertOf=h=>find(h.render(),node=>node.props?.role==='alert');

test('the reset screen has labelled new-password fields and never shows the link code',()=>{
  const h=screen();
  for(const label of ['Choose a new password','New password','Confirm new password','Set new password','Back to sign in','two-step verification'])assert.ok(h.html().includes(label),label);
  assert.equal(find(h.render(),node=>node.props?.name==='password').props.autoComplete,'new-password');
  assert.doesNotMatch(h.html(),/c2lnbmF0dXJl|type="email"/);
  assert.doesNotMatch(source('PasswordReset'),/localStorage|sessionStorage|location\.|URLSearchParams|console\.|fetch\(/);
});

test('a short or mismatched password sends nothing and says which field',async()=>{
  for(const [password,confirm,invalid] of [['short','short','password'],['🙂'.repeat(13),'🙂'.repeat(13),'password'],['🙂'.repeat(14),'🙂'.repeat(14),'password'],[' '.repeat(14),' '.repeat(14),'password'],[passphrase,passphrase+'x','confirm']]){
    const h=screen();h.fields.password.value=password;h.fields.confirm.value=confirm;await h.submit();
    assert.equal(h.requests.length,0);
    const alert=alertOf(h);assert.ok(alert);assert.equal(alert.props.tabIndex,-1);
    assert.equal(find(h.render(),node=>node.props?.name===invalid).props['aria-invalid'],'true');
  }
});

test('success sends the code once, clears the fields and says two-step verification still applies',async()=>{
  const h=screen();await h.submit();
  assert.deepEqual(h.requests.map(({path,method,body})=>({path,method,body})),[{path:'/auth/password-reset/complete',method:'POST',body:{token:code,password:passphrase}}]);
  assert.equal(h.fields.password.value,'');assert.equal(h.fields.confirm.value,'');
  assert.match(h.html(),/role="status"[^>]*>Password changed/);assert.match(h.html(),/authenticator/);
  assert.doesNotMatch(h.html(),/<form/);
  find(h.render(),node=>node.type==='button').props.onClick();assert.equal(h.closed(),1);
});

test('refusals read the same, and waiting or an unconfirmed result say what to do',async()=>{
  const failWith=status=>()=>{throw Object.assign(new Error('private detail '+status),{status});};
  const message=async status=>{const h=screen(failWith(status));await h.submit();assert.doesNotMatch(h.html(),/private detail/);return renderToStaticMarkup(alertOf(h));};
  const refused=await message(409);
  assert.match(refused,/cannot be used/);assert.equal(await message(403),refused);
  assert.match(await message(429),/Wait a few minutes/);
  assert.match(await message(503),/try signing in with the new password/i);
});

// The panel under "Forgotten password?" on the sign-in screen.
function panel(reply){
  const requests=[];
  const client={request:async(path,options={})=>{requests.push({path,...options});return reply(path,options);}};
  const h=harness('ForgottenPassword',{client});
  const render=()=>h.render();
  const open=async()=>{find(render(),node=>node.type==='details').props.onToggle({currentTarget:{open:true}});await flush();};
  const html=()=>renderToStaticMarkup(render());
  return {requests,render,open,html};
}

test('with reset email off, the help asks for no email address',async()=>{
  const h=panel(()=>({email:false}));
  assert.equal(h.requests.length,0,'Nothing is asked until the help is opened');
  await h.open();
  assert.match(h.html(),/Forgotten password\?/);assert.match(h.html(),/does not send reset emails/);
  assert.doesNotMatch(h.html(),/<input|<button|<form/);
  assert.deepEqual(h.requests.map(r=>r.path),['/auth/password-reset']);
});

test('with reset email on, one address is sent once and the answer does not say whether it has an account',async()=>{
  const h=panel(path=>path==='/auth/password-reset'?{email:true}:{ok:true});
  await h.open();
  // Not type="email": the browser checks that inside the sign-in form, and a half-typed address would block "Sign in".
  assert.match(h.html(),/<label>Email address<input type="text" inputMode="email"/);
  assert.doesNotMatch(h.html(),/type="email"|disabled=""/);
  // The help sits inside the sign-in form: no second form, and nothing that could stop "Sign in".
  assert.doesNotMatch(h.html(),/<form|required|type="submit"/);
  find(h.render(),node=>node.type==='input').props.onChange({target:{value:' person@example.test '}});
  let prevented=0;
  await find(h.render(),node=>node.type==='input').props.onKeyDown({key:'Enter',preventDefault(){prevented++;}});
  assert.equal(prevented,1,'Enter must not submit the sign-in form');
  assert.deepEqual(h.requests[1],{path:'/auth/password-reset/request',method:'POST',body:{email:'person@example.test'}});
  assert.match(h.html(),/role="status"[^>]*>If that address has a Wimblo account with two-step verification/);
});

test('a refused or unreachable request says what to do and keeps the form',async()=>{
  for(const [status,text] of [[400,/Enter the email address/],[429,/Too many attempts/],[500,/could not be sent/]]){
    const h=panel(path=>{if(path==='/auth/password-reset')return {email:true};throw Object.assign(new Error(),{status});});
    await h.open();
    find(h.render(),node=>node.type==='input').props.onChange({target:{value:'a@b.test'}});
    await find(h.render(),node=>node.type==='button').props.onClick();
    assert.match(h.html(),text);assert.match(h.html(),/<input/);
    assert.match(h.html(),/aria-invalid="true" aria-describedby="forgotten-error"/);assert.match(h.html(),/id="forgotten-error"/);
  }
});

test('when the check itself fails, the help does not claim email is off, and asks again next time',async()=>{
  let fail=true;
  const h=panel(()=>{if(fail)throw new Error('offline');return {email:true};});
  await h.open();
  assert.match(h.html(),/could not check/i);assert.doesNotMatch(h.html(),/does not send reset emails/);
  fail=false;await h.open();
  assert.match(h.html(),/<input/);
});

function browser(hash){
  const events=[],listeners={};
  const window={location:{pathname:'/',search:'',hash},
    history:{state:null,replaceState(_,__,url){events.push('replace '+url);window.location.hash='';}},
    addEventListener(name,fn){listeners[name]=fn;},removeEventListener(name){delete listeners[name];},dispatchEvent(){}};
  return {window,events,listeners};
}
async function withWindow(window,run){
  const before=Object.getOwnPropertyDescriptor(globalThis,'window');
  Object.defineProperty(globalThis,'window',{configurable:true,value:window});
  try{await run();}finally{before?Object.defineProperty(globalThis,'window',before):delete globalThis.window;}
}

test('the reset fragment leaves the address bar before the first request, and a pasted one does too',async()=>{
  const {window,events,listeners}=browser('#reset='+code),Reset=()=>null;
  const client={restore:async()=>{events.push('request');throw Object.assign(new Error(),{status:401});},clear(){},setCsrf(){}};
  await withWindow(window,async()=>{
    const h=harness('ProductionApp',{client},{'./PasswordReset.jsx':Reset});
    h.render();await flush();
    assert.deepEqual(events,['replace /?view=reset-password','request']);
    let shown=h.render();assert.equal(shown.type,Reset);assert.equal(shown.props.code,code);
    shown.props.onClose();await flush();
    assert.deepEqual(events.slice(2),['replace /','request']);
    assert.notEqual(h.render().type,Reset);
    window.location.hash='#reset=second.code';listeners.hashchange();
    assert.equal(window.location.hash,'');assert.equal(h.render().props.code,'second.code');
  });
});

const named=(node,label)=>find(node,item=>item.type==='button'&&React.Children.toArray(item.props.children).join('')===label);

test('after a reset on a browser where someone else is signed in, it says who and does not open their workspace unasked',async()=>{
  const {window,listeners}=browser('#reset='+code),Reset=()=>null,Still=()=>null,Workspace=()=>null,calls=[];
  const session={identity:{normalizedEmail:'other@example.test',displayName:'Other Person'},membership:{membershipId:'m1',role:'owner'}};
  const client={restore:async()=>session,clear(){},setCsrf(){},request:async path=>{calls.push(path);return path==='/auth/tenants'?{memberships:[]}:{modules:[]};}};
  const imports={'./PasswordReset.jsx':{module:{__esModule:true,default:Reset,StillSignedIn:Still}},'./CrmWorkspace.jsx':Workspace,'./wording.jsx':{module:{WordingProvider:({children})=>children}}};
  const reset=async h=>{h.render().props.onClose();await flush();return h.render();};
  await withWindow(window,async()=>{
    let h=harness('ProductionApp',{client},imports);h.render();await flush();
    let shown=await reset(h);
    assert.equal(shown.type,Still);assert.equal(shown.props.identity,session.identity);
    shown.props.onStay();
    assert.ok(find(h.render(),node=>node.type===Workspace),'their choice opens the workspace');
    window.location.hash='#reset='+code;listeners.hashchange();
    shown=await reset(h);await shown.props.onSignOut();await flush();
    assert.equal(calls.at(-1),'/auth/logout');
    assert.notEqual(h.render().type,Still);
    assert.ok(!find(h.render(),node=>node.type===Workspace));
  });
});

test('the signed-in notice names the person and offers sign-out',()=>{
  const code=transformSync(source('PasswordReset'),{format:'cjs',loader:'jsx'}).code,module={exports:{}};
  new Function('require','module','exports',code)(key=>key==='react'?React:{},module,module.exports);
  const html=renderToStaticMarkup(React.createElement(module.exports.StillSignedIn,{identity:{displayName:'Other Person',normalizedEmail:'other@example.test'},onSignOut(){},onStay(){}}));
  for(const words of ['Other Person','other@example.test','Sign out','Stay signed in'])assert.ok(html.includes(words),words);
});

test('a pasted reset link asks the screen holding unsaved recovery codes before replacing it',async()=>{
  const {window,listeners,events}=browser(''),Reset=()=>null,Workspace=()=>null;
  const client={restore:async()=>({identity:{},membership:{membershipId:'m1',role:'owner'}}),clear(){},setCsrf(){},request:async path=>path==='/auth/tenants'?{memberships:[]}:{modules:[]}};
  await withWindow(window,async()=>{
    const h=harness('ProductionApp',{client},{'./PasswordReset.jsx':Reset,'./CrmWorkspace.jsx':Workspace,'./wording.jsx':{module:{WordingProvider:({children})=>children}}});
    h.render();await flush();
    const workspace=find(h.render(),node=>node.type===Workspace);
    let proceed=null;workspace.props.leaveGuard.current=next=>{proceed=next;};
    window.location.search='?view=security';window.location.hash='#reset='+code;listeners.hashchange();
    assert.notEqual(h.render().type,Reset,'the codes stay on screen');
    assert.equal(window.location.hash,'');assert.equal(events.at(-1),'replace /?view=security');
    proceed();
    assert.equal(h.render().type,Reset);assert.equal(h.render().props.code,code);
    assert.equal(events.at(-1),'replace /?view=reset-password');
  });
});

test('a pasted reset link also asks before it replaces the recovery codes shown during setup',async()=>{
  const {window,listeners}=browser(''),Reset=()=>null,Dialog=()=>null;
  const replies={'/auth/login':{mfaEnrollmentRequired:true},'/auth/mfa/enroll':{secret:'S',otpauthUrl:'otpauth://x'},'/auth/mfa/confirm':{recoveryCodes:['ONE-CODE']}};
  const client={restore:async()=>{throw Object.assign(new Error(),{status:401});},clear(){},setCsrf(){},request:async path=>replies[path]};
  await withWindow(window,async()=>{
    const h=harness('ProductionApp',{client},{'./PasswordReset.jsx':Reset,'./FundraisingDialog.jsx':Dialog});
    h.render();await flush();
    const signIn=h.render();
    const screen=()=>h.render(signIn.type,signIn.props);
    const submit=async()=>{await find(screen(),node=>node.type==='form').props.onSubmit({preventDefault(){}});};
    const type=(id,value)=>find(screen(),node=>node.props?.id===id).props.onChange({target:{value}});
    type('signin-email','a@b.test');type('signin-password','a password');
    await submit();
    await find(screen(),node=>node.type==='button').props.onClick();
    type('signin-code','123456');
    await submit();
    assert.deepEqual(find(screen(),node=>node.type===recoveryCodesModule.default)?.props.codes,['ONE-CODE'],'the codes are on screen');
    window.location.hash='#reset='+code;listeners.hashchange();
    assert.equal(h.render().type,signIn.type,'the codes stay on screen');
    const dialog=find(screen(),node=>node.type===Dialog);
    assert.ok(dialog,'it asks first');
    find(dialog,node=>node.type==='button'&&node.props.children==='Leave without saving').props.onClick();
    assert.equal(h.render().type,Reset);
  });
});
