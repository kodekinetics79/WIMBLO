import {SIGN_IN_AGAIN,SIGN_IN_AGAIN_MESSAGE} from '../shared/signInAgain.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {wordingModules} from './wording-test-support.js';

const flush=()=>new Promise(resolve=>setTimeout(resolve,0));
const source=name=>readFileSync(new URL('../src/production/'+name+'.jsx',import.meta.url),'utf8');
const find=(node,check)=>{
  if(!node||typeof node!=='object')return null;
  if(check(node))return node;
  for(const child of React.Children.toArray(node.props?.children)){
    const match=find(child,check);if(match)return match;
  }
  return null;
};
function harness(name,props,imports={}){
  let i,effects;const slots=[],cleanup=[],deps=[];
  const mock={...React,useState(value){const k=i++;if(!(k in slots))slots[k]=typeof value==='function'?value():value;return [slots[k],next=>{slots[k]=typeof next==='function'?next(slots[k]):next;}];},
    useRef(value){return slots[i++]??={current:value};},
    useEffect(fn,next){const k=i++;if(!deps[k]||next.some((v,j)=>!Object.is(v,deps[k][j])))effects.push(()=>{cleanup[k]?.();deps[k]=next;cleanup[k]=fn();});}};
  const code=transformSync(source(name),{format:'cjs',loader:'jsx'}).code,module={exports:{}};
  new Function('require','module','exports',code)(key=>key==='react'?mock:key==='./giftBatchStore.js'?{holdGiftBatches:()=>({risk:null,release(){},clear(){}})}:wordingModules[key]||{__esModule:true,default:imports[key]??(()=>null)},module,module.exports);
  let outerSlots=0;
  const render=(component=module.exports.default,p=props,element)=>{i=component===module.exports.default?0:outerSlots;effects=[];const tree=component(p);if(element)find(tree,node=>node.props?.ref).props.ref.current=element;if(component===module.exports.default)outerSlots=i;effects.forEach(fn=>fn());return tree;};
  return {props,render,html:()=>renderToStaticMarkup(render()),unmount:()=>cleanup.forEach(fn=>fn?.())};
}
const email='recipient@example.test',password='  passphrase of length  ',token='opaque-invitation';
const newReceipt={accepted:true,mfaEnrollmentRequired:true,csrfToken:'pending-verification'};
const existingReceipt={accepted:true,mfaEnrollmentRequired:false};
function recipient({reply=()=>newReceipt,signedIn=false,firstOwner=false,refresh}={}){
  const requests=[],accepted=[];
  const client={request:async(path,options)=>{requests.push({path,...options});return reply();}};
  const h=harness('InvitationAcceptance',{client,signedIn,firstOwner,email:signedIn?email:undefined,onAccepted:async(...args)=>{accepted.push(args);return refresh?.();},onBack(){}});
  const fields={email:{value:'  Recipient@example.test '},password:{value:password},token:{value:' '+token+' '},displayName:{value:'  Avery Chen  '},secondStep:{value:''}};
  const form={elements:{...fields,namedItem:name=>fields[name]}};
  const submit=()=>find(h.render(),node=>node.type==='form').props.onSubmit({preventDefault(){},currentTarget:form});
  h.render();return {...h,fields,form,requests,accepted,submit};
}

test('a new recipient explicitly submits once and proceeds only to MFA enrollment',async()=>{
  const h=recipient();assert.equal(h.requests.length,0);
  for(const label of ['Invitation email','Full name','New password','Invitation code','Join workspace','Back to sign in'])assert.ok(h.html().includes(label),label);
  assert.equal(find(h.render(),node=>node.props?.name==='token').props.type,'password');
  await h.submit();
  assert.equal(h.requests.length,1);assert.equal(h.requests[0].path,'/auth/invitations/accept');
  assert.equal(h.requests[0].method,'POST');assert.deepEqual(h.requests[0].body,{email,displayName:'Avery Chen',password,token});
  assert.equal(h.accepted.length,1);assert.equal(h.fields.password.value,'');assert.equal(h.fields.token.value,'');
  assert.doesNotMatch(source('InvitationAcceptance'),/localStorage|sessionStorage|location\.|URLSearchParams|console\.|fetch\(/);
});

test('an existing identity requires the current email and password, omits the display name, and never switches automatically',async()=>{
  const h=recipient({signedIn:true,reply:()=>existingReceipt});
  assert.match(h.html(),/Current password/);assert.doesNotMatch(h.html(),/Full name|New password/);
  h.fields.email.value='other@example.test';await h.submit();assert.equal(h.requests.length,0);
  h.fields.email.value=email;h.fields.password.value='legacy';h.fields.token.value=token;
  await h.submit();assert.equal(h.requests.length,1);assert.deepEqual(h.requests[0].body,{email,token,password:'legacy'});
  assert.equal(h.accepted.length,1);assert.match(h.html(),/Invitation accepted/);assert.doesNotMatch(h.html(),/Join workspace/);
});

const joinedReceipt={accepted:true,mfaEnrollmentRequired:false,signInRequired:true};
function returning(options={}){
  const h=recipient({reply:()=>joinedReceipt,...options}),joined=[];h.props.onJoined=()=>joined.push(true);
  const press=label=>find(h.render(),node=>node.type==='button'&&node.props.children===label).props.onClick();
  press('I already have a Wimblo account');h.render();
  return {...h,joined,press};
}
test('a signed-out person with an account proves it with password and code, then is sent to sign in',async()=>{
  const h=returning();
  for(const text of ['Current password','Authenticator or recovery code','even if your other workspace is suspended','two-step verification'])assert.ok(h.html().includes(text),text);
  assert.doesNotMatch(h.html(),/Full name|New password/);
  h.fields.password.value='legacy';h.fields.secondStep.value=' 123456 ';await h.submit();
  assert.equal(h.requests[0].path,'/auth/invitations/accept');
  assert.deepEqual(h.requests[0].body,{email,token,password:'legacy',existingAccount:true,code:'123456'});
  assert.equal(h.fields.password.value,'');assert.equal(h.fields.secondStep.value,'');
  assert.match(h.html(),/Invitation accepted\. Sign in to open your new workspace/);assert.match(h.html(),/Go to sign in/);
  assert.equal(h.joined.length,1);assert.equal(h.accepted.length,0,'no authenticator setup is started');
  // Without a second step nothing is sent for it.
  const plain=returning();await plain.submit();assert.equal('code' in plain.requests[0].body,false);
  // And the form can go back to creating an account.
  const back=returning();back.press('I’m new to Wimblo');assert.match(back.html(),/Full name/);
});

test('a refused account proof has one wording for every cause and offers another try',async()=>{
  const messages=new Set();
  for(const reply of [refusedWith(409),refusedWith(429,'RATE_LIMITED'),()=>newReceipt,()=>existingReceipt]){
    const h=returning({reply});await h.submit();
    assert.equal(h.joined.length,0);messages.add(alertText(h));assert.match(h.html(),/Join workspace/);
  }
  assert.equal(messages.size,1);assert.match([...messages][0],/current password.*wait 15 minutes.*new invitation/);
});

test('invalid fields and short Unicode passwords never send',async()=>{
  for(const [field,value] of [['password','🙂'.repeat(13)],['password','🙂'.repeat(14)],['password',' '.repeat(14)],['password','x'.repeat(257)],['displayName','   '],['email','broken'],['token','  ']]){
    const h=recipient();h.fields[field].value=value;await h.submit();assert.equal(h.requests.length,0,field);
    assert.match(h.html(),/role="alert"/);
  }
});

test('unknown and existing identities have one generic refusal, clear secrets and reject malformed enrollment replies',async()=>{
  let message;
  for(const reply of [()=>{throw Object.assign(new Error('Account exists: private'),{status:409});},()=>{throw Object.assign(new Error('Unknown account'),{status:400});},()=>existingReceipt,()=>({...newReceipt,csrfToken:''})]){
    const h=recipient({reply});await h.submit();assert.equal(h.accepted.length,0);
    assert.equal(h.fields.password.value,'');assert.equal(h.fields.token.value,'');
    const alert=find(h.render(),node=>node.props?.role==='alert');assert.ok(alert);
    message??=alert.props.children;assert.equal(alert.props.children,message);assert.doesNotMatch(h.html(),/private|Unknown account|pending-verification/);
  }
});

test('unmount and duplicate submissions cannot cause additional acceptance or refresh',async()=>{
  let finish;const h=recipient({reply:()=>new Promise(resolve=>{finish=resolve;})});
  const pending=h.submit();await h.submit();assert.equal(h.requests.length,1);h.unmount();assert.equal(h.requests[0].signal.aborted,true);
  finish(newReceipt);await pending;assert.equal(h.accepted.length,0);
});

test('accepted invitation with failed membership refresh never invites resubmission',async()=>{
  const h=recipient({signedIn:true,reply:()=>existingReceipt,refresh:async()=>{throw new Error('private');}});
  await h.submit();assert.match(h.html(),/Invitation accepted/);assert.match(h.html(),/reload/i);assert.doesNotMatch(h.html(),/Join workspace|private/);
});

test('signed-out acceptance enters existing MFA setup without login or tenant enumeration',async()=>{
  const calls=[],csrf=[];
  const client={restore:async()=>{throw Object.assign(new Error(),{status:401});},request:async(path)=>{calls.push(path);},setCsrf:value=>csrf.push(value)};
  const Invite=()=>null;
  const h=harness('ProductionApp',{client},{'./InvitationAcceptance.jsx':Invite});
  h.render();await flush();const signIn=h.render();
  const screen=()=>h.render(signIn.type,signIn.props);
  const open=find(screen(),node=>node.type==='button'&&node.props.children==='Accept your invitation');assert.ok(open);
  open.props.onClick();const panel=find(screen(),node=>node.type===Invite);assert.ok(panel);
  await panel.props.onAccepted(newReceipt.csrfToken);
  assert.match(renderToStaticMarkup(screen()),/Begin secure setup/);assert.deepEqual(csrf,['pending-verification']);assert.deepEqual(calls,[]);
});

test('membership refresh is read only and cannot restore stale organizations after expiration',async()=>{
  const workspace=()=>null,calls=[],active={membershipId:'original',tenantId:'org',identityId:'recipient',status:'active'};let expired,finish;
  const client={restore:async()=>({identity:{identityId:'recipient',normalizedEmail:email},membership:active}),subscribeSession:listener=>{expired=listener;},
    request:async path=>{calls.push(path);if(path==='/modules')return {modules:[]};if(calls.length<=2)return {memberships:[active]};
      return new Promise(resolve=>{finish=resolve;});}};
  const h=harness('ProductionApp',{client},{'./CrmWorkspace.jsx':workspace});
  // The signed-in workspace is rendered inside the wording provider.
  h.render();await flush();const provider=h.render(),outer=provider.props.children;assert.equal(outer.type,workspace);
  assert.equal(provider.type,wordingModules['./wording.jsx'].WordingProvider);assert.equal(provider.props.client,client);
  assert.equal(provider.key,'original:0');
  const first=outer.props.onInvitationAccepted();finish({memberships:[active,{...active,membershipId:'new',tenantId:'second'}]});await first;
  assert.equal(h.render().props.children.props.memberships.length,2);assert.deepEqual(calls,['/auth/tenants','/modules','/auth/tenants']);
  const late=h.render().props.children.props.onInvitationAccepted();expired({type:'expired'});finish({memberships:[{membershipId:'late'}]});await late;
  assert.notEqual(h.render().props.children?.type,workspace);
});

test('a partial or wrong-identity membership refresh never replaces the current workspace selector',async()=>{
  const workspace=()=>null,active={membershipId:'current',identityId:'recipient',tenantId:'one',status:'active'};
  let next=[active];
  const client={restore:async()=>({identity:{identityId:'recipient'},membership:active}),
    request:async path=>path==='/modules'?{modules:[]}:{memberships:next}};
  const h=harness('ProductionApp',{client},{'./CrmWorkspace.jsx':workspace});
  h.render();await flush();
  for(const list of [[],[active],[active,active],[active,{...active,membershipId:'unexpected',tenantId:'two',identityId:'other'}],[{...active,membershipId:'new',tenantId:'two'}]]){
    next=list;await assert.rejects(h.render().props.children.props.onInvitationAccepted());
    assert.deepEqual(h.render().props.children.props.memberships,[active]);
  }
});

test('first owner uses a dedicated signed-out code, clears secrets and proceeds only to MFA',async()=>{
  const h=recipient({firstOwner:true});assert.equal(h.requests.length,0);
  for(const label of ['Set up first owner','Owner email','Full name','New password','Owner setup code','Create owner account','Back to sign in'])assert.ok(h.html().includes(label),label);
  assert.doesNotMatch(h.html(),/Invitation email|Join workspace|Invitation code/);
  assert.equal(find(h.render(),node=>node.props?.name==='token').props.type,'password');
  const pending=h.submit();await h.submit();await pending;
  assert.equal(h.requests.length,1);assert.equal(h.requests[0].path,'/auth/first-owner/accept');
  assert.equal(h.requests[0].method,'POST');assert.deepEqual(h.requests[0].body,{email,displayName:'Avery Chen',password,token});
  assert.deepEqual(h.accepted,[[newReceipt.csrfToken]]);assert.equal(h.fields.password.value,'');assert.equal(h.fields.token.value,'');
});

test('owner setup cannot be submitted from a signed-in form or leak a late response into member acceptance',async()=>{
  const blocked=recipient({firstOwner:true,signedIn:true});assert.equal(blocked.html(),'');assert.equal(blocked.requests.length,0);
  let finish;const h=recipient({firstOwner:true,reply:()=>new Promise(resolve=>{finish=resolve;})});
  const pending=h.submit();h.props.firstOwner=false;h.render();
  assert.equal(h.requests[0].signal.aborted,true);finish(newReceipt);await pending;assert.deepEqual(h.accepted,[]);
  assert.match(h.html(),/Invitation code/);assert.doesNotMatch(h.html(),/Owner setup code/);
});

test('first owner setup rejects bad fields, opaque denials and non-enrollment responses',async()=>{
  for(const [name,value] of [['email','broken'],['password','x'.repeat(13)],['token',' '],['displayName',' ']]){
    const h=recipient({firstOwner:true});h.fields[name].value=value;await h.submit();
    assert.equal(h.requests.length,0);assert.match(h.html(),/role="alert"/);
  }
  let refusal;
  for(const reply of [()=>existingReceipt,()=>({...newReceipt,csrfToken:''}),()=>{throw Object.assign(new Error('private'),{status:409});}]){
    const h=recipient({firstOwner:true,reply});await h.submit();assert.equal(h.accepted.length,0);
    const alert=find(h.render(),node=>node.props?.role==='alert');assert.ok(alert);
    refusal??=alert.props.children;assert.equal(alert.props.children,refusal);
    assert.doesNotMatch(h.html(),/private|invitation|pending-verification/i);
    assert.equal(h.fields.password.value,'');assert.equal(h.fields.token.value,'');
  }
});

test('first owner entry is separate from member invitations, unavailable in synthetic mode and uses the existing MFA gate',async()=>{
  const calls=[],csrf=[],Invite=()=>null;
  const client={restore:async()=>{throw Object.assign(new Error(),{status:401});},request:async path=>calls.push(path),setCsrf:value=>csrf.push(value)};
  const h=harness('ProductionApp',{client},{'./InvitationAcceptance.jsx':Invite});
  h.render();await flush();const signIn=h.render();
  const screen=()=>h.render(signIn.type,signIn.props),button=label=>find(screen(),node=>node.type==='button'&&node.props.children===label);
  client.synthetic=true;assert.equal(button('Create the first owner'),null);client.synthetic=false;
  button('Create the first owner').props.onClick();const owner=find(screen(),node=>node.type===Invite);assert.equal(owner.props.firstOwner,true);
  owner.props.onBack();button('Accept your invitation').props.onClick();const member=find(screen(),node=>node.type===Invite);assert.equal(member.props.firstOwner,false);
  member.props.onBack();button('Create the first owner').props.onClick();await find(screen(),node=>node.type===Invite).props.onAccepted(newReceipt.csrfToken);
  assert.match(renderToStaticMarkup(screen()),/Begin secure setup/);assert.deepEqual(csrf,[newReceipt.csrfToken]);assert.deepEqual(calls,[]);
});

test('lost first-owner response and replay direct owners to resume MFA without requesting another code',async()=>{
  for(const reply of [()=>{throw new Error('network unavailable');},()=>{throw Object.assign(new Error('consumed'),{status:409});},()=>({})]){
    const h=recipient({firstOwner:true,reply});await h.submit();
    const message=find(h.render(),node=>node.props?.role==='alert').props.children;
    assert.match(message,/sign in with the email and password you chose to finish/i);
    assert.match(message,/multi-factor authentication/i);
    assert.doesNotMatch(message,/another code|new code|consumed|network unavailable/i);
    assert.equal(h.requests.length,1);assert.equal(h.accepted.length,0);
  }
});

const linkCode='eyJraW5kIjoi.c2lnbmF0dXJl';
test('a code from the link is submitted from memory and never written into the page',async()=>{
  const h=recipient();h.props.code=linkCode;delete h.fields.token;
  assert.doesNotMatch(h.html(),/Invitation code<|name="token"|c2lnbmF0dXJl/);
  assert.match(h.html(),/came with your link/);assert.match(h.html(),/I already have a Wimblo account/);
  await h.submit();
  assert.deepEqual(h.requests[0].body,{email,displayName:'Avery Chen',password,token:linkCode});
});

function browser(hash){
  const events=[],listeners={};
  const window={location:{pathname:'/',search:'',hash},
    history:{state:null,replaceState(_,__,url){events.push('replace '+url);window.location.hash='';}},
    addEventListener(name,fn){listeners[name]=fn;},removeEventListener(name){delete listeners[name];},
    dispatchEvent(event){events.push(event.type);}};
  return {window,events,listeners};
}
async function withWindow(window,run){
  const before=Object.getOwnPropertyDescriptor(globalThis,'window');
  Object.defineProperty(globalThis,'window',{configurable:true,value:window});
  try{await run();}finally{before?Object.defineProperty(globalThis,'window',before):delete globalThis.window;}
}
const signedOutClient=(events,calls=[])=>({restore:async()=>{events.push('request');throw Object.assign(new Error(),{status:401});},
  request:async path=>calls.push(path),setCsrf(){}});

test('the link fragment leaves the address bar before the first request and opens acceptance signed out',async()=>{
  const {window,events}=browser('#invitation='+linkCode);
  await withWindow(window,async()=>{
    const Invite=()=>null,h=harness('ProductionApp',{client:signedOutClient(events)},{'./InvitationAcceptance.jsx':Invite});
    h.render();await flush();
    assert.deepEqual(events,['replace /?view=accept-invitation','request']);
    const signIn=h.render(),screen=()=>h.render(signIn.type,signIn.props);
    const panel=find(screen(),node=>node.type===Invite);assert.equal(panel.props.code,linkCode);
    // Someone with an account signs in first; the code is still held for them.
    panel.props.onBack();assert.match(renderToStaticMarkup(screen()),/sign in first.*invitation/i);
    assert.doesNotMatch(renderToStaticMarkup(screen()),/c2lnbmF0dXJl/);
    find(screen(),node=>node.type==='button'&&node.props.children==='Accept your invitation').props.onClick();
    const again=find(screen(),node=>node.type===Invite);assert.equal(again.props.code,linkCode);
    await again.props.onAccepted('csrf');
    assert.equal(events.at(-1),'replace /');
    assert.equal(h.render().props.invitation,'');
  });
});

test('joining with an existing account drops the used code, keeps the confirmation on screen and then opens sign-in',async()=>{
  const {window,events}=browser('#invitation='+linkCode);
  await withWindow(window,async()=>{
    const Invite=()=>null,h=harness('ProductionApp',{client:signedOutClient(events)},{'./InvitationAcceptance.jsx':Invite});
    h.render();await flush();
    let signIn=h.render();const screen=()=>h.render(signIn.type,signIn.props),panel=()=>find(screen(),node=>node.type===Invite);
    panel().props.onJoined();
    assert.equal(h.render().props.invitation,'');assert.equal(events.at(-1),'replace /');
    assert.ok(panel(),'the confirmation stays');
    panel().props.onBack();signIn=h.render();
    assert.match(renderToStaticMarkup(screen()),/<h2>Sign in to Wimblo<\/h2>/);
  });
});

test('a signed-in recipient gets the code in the workspace, a pasted link is cleared at once, and acceptance forgets it',async()=>{
  const {window,events,listeners}=browser('#invitation='+linkCode);
  const workspace=()=>null,active={membershipId:'current',identityId:'recipient',tenantId:'one',status:'active'};
  let list=[active];
  const client={restore:async()=>({identity:{identityId:'recipient',normalizedEmail:email},membership:active}),
    request:async path=>path==='/modules'?{modules:[]}:{memberships:list}};
  await withWindow(window,async()=>{
    const h=harness('ProductionApp',{client},{'./CrmWorkspace.jsx':workspace});
    h.render();await flush();
    const inner=()=>h.render().props.children;
    assert.equal(inner().props.invitationCode,linkCode);
    list=[active,{...active,membershipId:'new',tenantId:'two'}];
    await inner().props.onInvitationAccepted();
    assert.equal(inner().props.invitationCode,'');
    window.location.hash='#invitation=second.code';listeners.hashchange();
    assert.equal(window.location.hash,'');assert.equal(inner().props.invitationCode,'second.code');
    assert.deepEqual(events.slice(-2),['replace /?view=accept-invitation','popstate']);
  });
});

test('the workspace hands the code to the acceptance screen only',()=>{
  assert.match(source('CrmWorkspace'),/<InvitationAcceptance[^>]*code=\{invitationCode\}/);
});

const refusedWith=(status,code='REQUEST_REFUSED')=>()=>{throw Object.assign(new Error('Request was refused.'),{status,code});};
const alertText=h=>renderToStaticMarkup(find(h.render(),node=>node.props?.role==='alert'));

test('a signed-in person whose sign-in is too old is told to confirm it, then accept again',async()=>{
  const h=recipient({signedIn:true,reply:refusedWith(403,'SIGN_IN_AGAIN')});h.props.code=linkCode;delete h.fields.token;
  h.fields.email.value=email;await h.submit();
  assert.match(alertText(h),/Confirm it’s you, then accept the invitation again\./);
  assert.doesNotMatch(h.html(),/name="token"/,'another code would not help');
  // The same holds for a code typed by hand.
  const typed=recipient({signedIn:true,reply:refusedWith(403,'SIGN_IN_AGAIN')});typed.fields.email.value=email;await typed.submit();
  assert.match(alertText(typed),/Confirm it’s you, then accept the invitation again\./);
  for(const [status,signedIn] of [[403,true],[409,true],[403,false]]){
    const other=recipient({signedIn,reply:refusedWith(status)});other.fields.email.value=email;await other.submit();
    assert.match(alertText(other),/couldn’t accept this invitation/,String(status));
  }
});

test('after a refused link the person can enter another code without reloading',async()=>{
  const h=recipient({reply:refusedWith(409)});h.props.code=linkCode;delete h.fields.token;
  assert.doesNotMatch(h.html(),/name="token"/);
  await h.submit();
  const input=find(h.render(),node=>node.props?.name==='token');
  assert.ok(input,'a code field appears');assert.ok(!input.props.required);
  assert.match(h.html(),/Leave it empty to try the code from your link again/);
  // A mistyped password must not lose the code from the link.
  h.fields.token=h.form.elements.token={value:''};h.fields.password.value=password;await h.submit();
  assert.equal(h.requests[1].body.token,linkCode);
  h.fields.token=h.form.elements.token={value:' another.code '};h.fields.password.value=password;await h.submit();
  assert.equal(h.requests[2].body.token,'another.code');assert.equal(h.fields.token.value,'');
});

const person={identityId:'recipient',normalizedEmail:email};
const seat=(role,membershipId='current')=>({membershipId,identityId:'recipient',tenantId:membershipId,status:'active',role});

test('a signed-in helper with an invitation link gets the acceptance screen and can return to check-in',async()=>{
  const {window,listeners}=browser('#invitation='+linkCode);
  const Invite=()=>null,Helper=()=>null,active=seat('helper');
  let list=[active];
  const client={restore:async()=>({identity:person,membership:active}),request:async()=>({memberships:list})};
  await withWindow(window,async()=>{
    const h=harness('ProductionApp',{client},{'./InvitationAcceptance.jsx':Invite,'./EventHelpers.jsx':Helper});
    h.render();await flush();
    const panel=()=>find(h.render(),node=>node.type===Invite);
    assert.ok(panel(),'the invitation is offered to a helper');
    assert.equal(panel().props.code,linkCode);assert.equal(panel().props.signedIn,true);assert.equal(panel().props.email,email);
    list=[active,seat('staff','new')];
    await panel().props.onAccepted();
    // The screen stays so its confirmation can be read.
    assert.ok(panel());assert.equal(panel().props.code,'');
    find(h.render(),node=>node.type==='button'&&node.props.children==='Back to check-in').props.onClick();
    assert.equal(panel(),null);
    window.location.hash='#invitation=second.code';listeners.hashchange();
    assert.equal(panel().props.code,'second.code');
    find(h.render(),node=>node.type==='button'&&node.props.children==='Back to check-in').props.onClick();
    assert.equal(panel(),null,'leaving drops the code');
  });
});

test('signing out forgets the invitation code, whether or not the server still had the session',async()=>{
  for(const expired of [false,true]){
    const {window}=browser('#invitation='+linkCode);
    const workspace=()=>null,active=seat('staff');
    const client={restore:async()=>({identity:person,membership:active}),clear(){},
      request:async path=>{if(path==='/auth/logout'&&expired)throw Object.assign(new Error(),{status:401});return {modules:[]};}};
    await withWindow(window,async()=>{
      const h=harness('ProductionApp',{client},{'./CrmWorkspace.jsx':workspace});
      h.render();await flush();
      assert.equal(h.render().props.children.props.invitationCode,linkCode);
      await h.render().props.children.props.onSignOut();
      assert.equal(h.render().props.invitation,'',expired?'after an ended session':'after sign-out');
    });
  }
});

test('a stale sign-in shows a banner over the open workspace without replacing it, until it is confirmed',async()=>{
  const workspace=()=>null,active={membershipId:'current',tenantId:'org',identityId:'recipient',status:'active'};let notify,signedOut=0;
  const client={restore:async()=>({identity:{identityId:'recipient'},membership:active}),clear(){},subscribeSession:listener=>{notify=listener;},
    request:async path=>{if(path==='/auth/logout')signedOut++;return path==='/modules'?{modules:[]}:{memberships:[active]};}};
  const h=harness('ProductionApp',{client},{'./CrmWorkspace.jsx':workspace});
  h.render();await flush();
  const shell=()=>find(h.render(),node=>node.type===workspace),before=h.render().key;
  assert.equal(shell().props.banner,null);
  notify({type:'sign-in-again'});
  const banner=shell().props.banner;assert.ok(banner,'the workspace is given the banner');
  // The workspace keeps its key, so React keeps it and what was typed in it.
  assert.equal(h.render().key,before);
  const text=renderToStaticMarkup(h.render(banner.type,banner.props));
  assert.ok(text.includes(SIGN_IN_AGAIN_MESSAGE),text);
  assert.match(text,/What you typed stays on this page\./);
  assert.match(text,/<button[^>]*>Confirm it’s you<\/button>/);
  assert.doesNotMatch(text,/Sign out|Signing out|Dismiss/);
  banner.props.onConfirmed();assert.equal(shell().props.banner,null);
  notify({type:'sign-in-again'});assert.ok(shell().props.banner,'a later stale reply shows it again');
  await shell().props.onSignOut();assert.equal(signedOut,1);
  const signIn=h.render();assert.equal(typeof signIn.props.onReady,'function');
  await signIn.props.onReady();await flush();
  assert.ok(shell(),'signed in again');assert.equal(shell().props.banner,null,'a new sign-in clears it');
});

test('a helper gets the same banner above the open view, which stays where it was',async()=>{
  const active={membershipId:'current',tenantId:'org',identityId:'recipient',role:'helper',status:'active'};let notify;
  const client={restore:async()=>({identity:{identityId:'recipient'},membership:active}),subscribeSession:listener=>{notify=listener;},
    request:async path=>path==='/modules'?{modules:[]}:{memberships:[active]}};
  const h=harness('ProductionApp',{client});
  h.render();await flush();
  const before=h.render().props.children;assert.equal(before[0],null);assert.equal(before[1].key,'current');
  notify({type:'sign-in-again'});
  const [banner,view]=h.render().props.children;
  assert.equal(banner.type.name,'SignInBanner');assert.equal(view.type,before[1].type);assert.equal(view.key,before[1].key);
});

test('a size report that arrives after the banner has left the page is harmless',async()=>{
  const workspace=()=>null,active={membershipId:'current',tenantId:'org',identityId:'recipient',status:'active'};let notify,report;
  const client={restore:async()=>({identity:{identityId:'recipient'},membership:active}),subscribeSession:listener=>{notify=listener;},
    request:async path=>path==='/modules'?{modules:[]}:{memberships:[active]}};
  const h=harness('ProductionApp',{client},{'./CrmWorkspace.jsx':workspace});
  h.render();await flush();notify({type:'sign-in-again'});
  const banner=find(h.render(),node=>node.type===workspace).props.banner,root={style:{}};
  const saved={document:globalThis.document,window:globalThis.window,ResizeObserver:globalThis.ResizeObserver};
  Object.assign(globalThis,{document:{documentElement:root,querySelectorAll:()=>[],activeElement:null},window:{addEventListener(){},removeEventListener(){}},
    ResizeObserver:class{constructor(callback){report=callback;}observe(){}disconnect(){}}});
  try{
    const shown=h.render(banner.type,banner.props,{closest:()=>null,offsetHeight:40,contains:()=>false});
    assert.equal(root.style.scrollPaddingTop,'48px');
    // React clears the ref before it runs the effect's cleanup, and the observer can report in between.
    find(shown,node=>node.props?.ref).props.ref.current=null;
    assert.doesNotThrow(()=>report());
    h.unmount();assert.equal(root.style.scrollPaddingTop,'');
  }finally{Object.assign(globalThis,saved);}
});

test('setting up an authenticator with a stale sign-in returns to the password form and says why',async()=>{
  const client={restore:async()=>{throw Object.assign(new Error(),{status:401});},setCsrf(){},
    request:async path=>{if(path==='/auth/mfa/enroll')throw Object.assign(new Error(SIGN_IN_AGAIN_MESSAGE),{status:403,code:SIGN_IN_AGAIN});return {mfaEnrollmentRequired:true,csrfToken:'t'};}};
  const h=harness('ProductionApp',{client});
  h.render();await flush();const signIn=h.render();
  const screen=()=>h.render(signIn.type,signIn.props);
  // Empty fields are named on the page and never sent, so the form is filled in first.
  find(screen(),node=>node.props?.id==='signin-email').props.onChange({target:{value:'a@b.test'}});
  find(screen(),node=>node.props?.id==='signin-password').props.onChange({target:{value:'a password'}});
  await find(screen(),node=>node.type==='form').props.onSubmit({preventDefault(){}});
  const begin=find(screen(),node=>node.type==='button'&&node.props.children==='Begin secure setup');assert.ok(begin);
  await begin.props.onClick();
  const html=renderToStaticMarkup(screen());
  assert.ok(html.includes(SIGN_IN_AGAIN_MESSAGE));assert.doesNotMatch(html,/Begin secure setup/);assert.match(html,/type="password"/);
});

// The banner on its own, with the dialog stubbed, to see when it opens.
async function shownBanner(active,events){
  const Workspace=()=>null,Confirm=()=>null,place={membershipId:'current',tenantId:'org',identityId:'recipient',status:'active'};let notify;
  let declined=0;
  const client={restore:async()=>({identity:person,membership:place}),clear(){},subscribeSession:listener=>{notify=listener;},declined:()=>declined++,
    request:async path=>path==='/modules'?{modules:[]}:{memberships:[place]}};
  const h=harness('ProductionApp',{client},{'./CrmWorkspace.jsx':Workspace,'./ConfirmSignIn.jsx':Confirm});
  h.render();await flush();
  const saved=globalThis.document;
  globalThis.document={documentElement:null,querySelectorAll:()=>[],querySelector:()=>null,activeElement:active,body:{}};
  const banner=()=>find(h.render(),node=>node.type===Workspace)?.props.banner;
  // Twice: the first pass runs the banner's effects, the second shows what they set.
  const view=()=>{const element=banner();h.render(element.type,element.props);return h.render(element.type,element.props);};
  const dialog=()=>find(view(),node=>node.type===Confirm);
  try{for(const event of events){notify(event);view();}}catch(error){globalThis.document=saved;throw error;}
  // The banner's delayed announcement is cancelled before the fake page goes away.
  return {h,banner,view,dialog,notify,declined:()=>declined,done:async()=>{await flush();h.unmount();globalThis.document=saved;}};
}
const read={type:'sign-in-again',write:false},write={type:'sign-in-again',write:true};
const typingIn=value=>({value,matches:()=>true,textContent:''});

test('a refused save opens the confirmation, even while the person is in a field, and cancelling declines it',async()=>{
  const b=await shownBanner(typingIn('half a sentence'),[write]);
  try{
    assert.ok(b.dialog(),'opened');assert.equal(b.dialog().props.saving,true);
    assert.equal(b.dialog().props.session.identity.normalizedEmail,email);
    b.dialog().props.onCancel();assert.equal(b.dialog(),null);
    assert.equal(b.declined(),1,'the waiting save is told it will not be sent');
    b.notify(write);b.view();assert.ok(b.dialog(),'the next refused save opens it again');assert.equal(b.dialog().props.saving,true);
  }finally{await b.done();}
});

test('a refused read opens the confirmation without taking the keyboard from typing or coming back after cancel',async()=>{
  const typing=await shownBanner(typingIn('Harb'),[read]);
  try{
    assert.equal(typing.dialog(),null);
    find(typing.view(),node=>node.type==='button'&&node.props.children==='Confirm it’s you').props.onClick();
    assert.ok(typing.dialog(),'the banner button opens it');assert.equal(typing.dialog().props.saving,false);
  }finally{await typing.done();}
  const idle=await shownBanner(null,[read]);
  try{
    assert.ok(idle.dialog(),'opened');
    idle.dialog().props.onCancel();idle.notify(read);idle.view();
    assert.equal(idle.dialog(),null,'put away stays away');
  }finally{await idle.done();}
});

test('confirming removes the banner; a confirmation that cannot be used goes to the sign-in screen',async()=>{
  const b=await shownBanner(null,[read]);
  try{
    b.dialog().props.onConfirmed();assert.equal(b.banner(),null);
    b.notify(read);b.view();
    b.dialog().props.onSignedOut();
    const screen=b.h.render();
    assert.equal(typeof screen.props.onReady,'function');assert.equal(screen.props.message,'Sign in again to continue.');
  }finally{await b.done();}
});
