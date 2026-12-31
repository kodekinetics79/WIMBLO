import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

const flush=()=>new Promise(resolve=>setTimeout(resolve,0));
const read=name=>readFileSync(new URL('../src/production/'+name,import.meta.url),'utf8');
const find=(node,check)=>{if(!node||typeof node!=='object')return null;if(check(node))return node;for(const child of React.Children.toArray(node.props?.children)){const match=find(child,check);if(match)return match;}return null;};
const text=node=>typeof node==='string'?node:React.Children.toArray(node?.props?.children).map(text).join('');

// The signed-out screen of ProductionApp, with React hooks replayed by call order.
async function signInScreen({synthetic=false,login={mfaRequired:true,challengeToken:'challenge'}}={}){
  let index=0,state=[],effects=[];const calls=[];
  const mock={...React,useState(initial){const i=index++;if(!(i in state))state[i]=typeof initial==='function'?initial():initial;return[state[i],value=>state[i]=typeof value==='function'?value(state[i]):value];},
    useRef(initial){const i=index++;return state[i]??=({current:initial});},useEffect(fn){index++;effects.push(fn);},useMemo(fn){index++;return fn();},lazy(){return()=>null;}};
  const client={synthetic,restore:async()=>{throw Object.assign(new Error('signed out'),{status:401});},clear(){},subscribeSession:()=>()=>{},setCsrf(){},
    async request(path,options){calls.push({path,body:options?.body});if(path==='/auth/login')return login;return {};}};
  const Invitation=()=>null,Forgotten=()=>null,module={exports:{}},code=transformSync(read('ProductionApp.jsx'),{loader:'jsx',format:'cjs'}).code;
  const require=id=>id==='react'?mock:id.endsWith('.css')?{}:id==='./productionApi.js'?{__esModule:true,productionApi:client}
    :id==='./InvitationAcceptance.jsx'?{__esModule:true,default:Invitation}:id==='./ForgottenPassword.jsx'?{__esModule:true,default:Forgotten}:{__esModule:true,default:()=>null};
  new Function('require','module','exports',code)(require,module,module.exports);
  const outer=()=>{index=0;effects=[];return module.exports.default({client,mode:synthetic?'synthetic-evaluation':'production'});};
  outer();effects[0]();await flush();
  const screen=()=>{const shell=outer();return shell.type(shell.props);};
  const html=()=>renderToStaticMarkup(screen());
  const input=id=>find(screen(),node=>node.type==='input'&&node.props.id===id);
  const button=label=>find(screen(),node=>node.type==='button'&&text(node)===label);
  const type=(id,value)=>input(id).props.onChange({target:{value}});
  const submit=()=>find(screen(),node=>node.type==='form').props.onSubmit({preventDefault(){}});
  // Stand-ins for the DOM nodes, so a test can see where the focus is sent.
  const focused=[];
  const watch=id=>{const ref=input(id).props.ref;ref.current={focus:()=>focused.push(id)};};
  return {screen,html,input,button,type,submit,watch,focused,calls,Invitation,Forgotten};
}

test('the sign-in screen has one heading, labelled fields and a single Sign in button',async()=>{
  const h=await signInScreen(),html=h.html();
  assert.match(html,/<h1>Relationships and giving, kept in one place<\/h1>/);
  assert.match(html,/People, gifts, events, volunteers and grants for your organisation, in one workspace\./);
  assert.match(html,/<h2>Sign in to Wimblo<\/h2>/);
  assert.match(html,/<label for="signin-email">Email address<\/label>/);
  assert.match(html,/<label for="signin-password">Password<\/label>/);
  assert.equal(h.input('signin-email').props.autoComplete,'username');
  assert.equal(h.input('signin-password').props.autoComplete,'current-password');
  assert.equal(find(h.screen(),node=>node.type==='form').props.noValidate,true,'the browser popup is replaced by messages on the page');
  const submits=[];const walk=node=>{if(!node||typeof node!=='object')return;if(node.type==='button'&&node.props.type!=='button')submits.push(text(node));React.Children.toArray(node.props?.children).forEach(walk);};walk(h.screen());
  assert.deepEqual(submits,['Sign in']);
  assert.doesNotMatch(html,/Enter workspace/);
  assert.ok(find(h.screen(),node=>node.type===h.Forgotten),'Forgotten password stays');
});

test('the story panel names what the app does and shows no figures',async()=>{
  const h=await signInScreen();
  const list=find(h.screen(),node=>node.type==='ul'&&node.props.className==='signin-areas');
  const cards=React.Children.toArray(list.props.children).map(item=>renderToStaticMarkup(item).replace(/<svg[\s\S]*?<\/svg>/g,'').replace(/<[^>]+>/g,'|'));
  assert.equal(cards.length,4);
  for(const [index,words] of [['People','Every person and organisation, with their history'],['Giving','Gifts, pledges and receipts'],['Events and volunteers','Sign-ups, check-in and volunteer hours'],['Grants and reports','Deadlines, awards and figures']].entries())
    for(const word of words)assert.ok(cards[index].includes(word),word);
  assert.doesNotMatch(cards.join(''),/\d/);
});

test('empty fields are named on the page, the first one gets the focus and nothing is sent',async()=>{
  const h=await signInScreen();h.watch('signin-email');h.watch('signin-password');
  await h.submit();
  const html=h.html();
  assert.match(html,/id="signin-email-error"[^>]*>(?:<svg[\s\S]*?<\/svg>)?Enter your email address\./);
  assert.match(html,/id="signin-password-error"[^>]*>(?:<svg[\s\S]*?<\/svg>)?Enter your password\./);
  for(const id of ['signin-email','signin-password']){
    assert.equal(h.input(id).props['aria-invalid'],true);
    assert.equal(h.input(id).props['aria-describedby'],id+'-error');
  }
  assert.deepEqual(h.focused,['signin-email']);
  assert.equal(h.calls.length,0);
});

test('an incomplete address is refused, and typing clears that field’s message only',async()=>{
  const h=await signInScreen();h.watch('signin-email');
  h.type('signin-email','name@');await h.submit();
  assert.match(h.html(),/Check the email address\. It looks incomplete\./);
  h.type('signin-email','name@example.test');
  assert.doesNotMatch(h.html(),/looks incomplete/);
  assert.equal(h.input('signin-email').props['aria-invalid'],undefined);
  assert.match(h.html(),/Enter your password\./);
  assert.equal(h.calls.length,0);
});

test('a complete form signs in once, and an empty code is named before anything is sent',async()=>{
  const h=await signInScreen();
  h.type('signin-email','name@example.test');h.type('signin-password','a password');
  await h.submit();
  assert.deepEqual(h.calls,[{path:'/auth/login',body:{email:'name@example.test',password:'a password'}}]);
  assert.match(h.html(),/<h2>Verify your sign-in<\/h2>/);
  h.watch('signin-code');await h.submit();
  assert.match(h.html(),/Enter your authenticator or recovery code\./);
  assert.deepEqual(h.focused,['signin-code']);
  assert.equal(h.calls.length,1);
  h.type('signin-code','123456');await h.submit();
  assert.deepEqual(h.calls[1],{path:'/auth/mfa/verify',body:{challengeToken:'challenge',code:'123456'}});
});

test('the password can be shown and hidden, and the button says which it does',async()=>{
  const h=await signInScreen();
  const reveal=()=>find(h.screen(),node=>node.type==='button'&&node.props.className==='signin-reveal');
  assert.equal(h.input('signin-password').props.type,'password');
  assert.equal(reveal().props['aria-label'],'Show password');assert.equal(text(reveal()),'Show');
  assert.equal(reveal().props.type,'button','Enter in a field must still press Sign in');
  reveal().props.onClick();
  assert.equal(h.input('signin-password').props.type,'text');
  assert.equal(reveal().props['aria-label'],'Hide password');assert.equal(text(reveal()),'Hide');
  reveal().props.onClick();
  assert.equal(h.input('signin-password').props.type,'password');
});

test('invitation and first-owner setup stay reachable from the sign-in screen',async()=>{
  const h=await signInScreen();
  assert.match(h.html(),/Invited by your organisation\?/);assert.match(h.html(),/Setting up Wimblo for a new organisation\?/);
  h.button('Accept your invitation').props.onClick();
  let panel=find(h.screen(),node=>node.type===h.Invitation);assert.equal(panel.props.firstOwner,false);
  panel.props.onBack();
  h.button('Create the first owner').props.onClick();
  panel=find(h.screen(),node=>node.type===h.Invitation);assert.equal(panel.props.firstOwner,true);
});

test('synthetic evaluation offers no account setup or password help',async()=>{
  const h=await signInScreen({synthetic:true});
  assert.equal(h.button('Accept your invitation'),null);assert.equal(h.button('Create the first owner'),null);
  assert.equal(find(h.screen(),node=>node.type===h.Forgotten),null);
});

test('the sign-in layout folds to one column and only moves when motion is welcome',()=>{
  const css=read('production.css'),own=css.slice(css.indexOf('/* Sign-in page'));
  assert.ok(own.length>500,'the sign-in styles are in their own block');
  const narrow=own.slice(own.indexOf('@media (max-width:900px)'));
  assert.match(narrow,/\.prod-auth\.prod-signin\{grid-template-columns:minmax\(0,1fr\)/);
  assert.match(narrow,/\.signin-areas\{display:none\}|\.signin-areas,[^{]*\{display:none\}|,\.prod-signin \.signin-areas\{display:none\}/);
  const motion=own.indexOf('@media (prefers-reduced-motion:no-preference)');
  assert.ok(motion>0);
  assert.doesNotMatch(own.slice(0,motion),/animation\s*:/,'entrance animation only under no-preference');
  const sizes=[12,13,14,16,22,24,28,32,44].flatMap(px=>[`${px}px`,`${px/16}rem`,`${String(px/16).replace(/^0/,'')}rem`]);
  for(const [,value] of own.matchAll(/font-size:([^;}]+)/g))assert.ok(sizes.includes(value.trim()),'type ramp: '+value);
  for(const [,value] of own.matchAll(/border-radius:([^;}]+)/g))assert.ok(value.trim().split(/\s+/).every(part=>['0','4px','6px','8px','10px','12px','14px','16px','50%'].includes(part)),'radius scale: '+value);
  assert.doesNotMatch(own,/#[0-9a-fA-F]{3,8}\b|rgba?\(/,'colours come from tokens');
});
