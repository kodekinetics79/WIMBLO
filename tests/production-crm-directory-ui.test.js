import {wordingModules} from './wording-test-support.js';
import {SIGN_IN_AGAIN,SIGN_IN_AGAIN_MESSAGE} from '../shared/signInAgain.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {loadFocusModule} from './load-focus-module.js';
import * as workspaceTime from '../src/production/workspaceTime.js';
import {declined} from './declined-support.js';

const source=name=>readFileSync(new URL('../src/production/'+name,import.meta.url),'utf8');
function component(file,react=React){
  const code=transformSync(source(file),{loader:'jsx',format:'cjs'}).code;
  const module={exports:{}};
  new Function('require','module','exports',code)(id=>id==='./loadFocus.js'?loadFocusModule(react):id==='react'?react:id==='./workspaceTime.js'?workspaceTime:wordingModules[id]??{__esModule:true,default:()=>null},module,module.exports);
  return module.exports.default;
}
const Workspace=component('CrmWorkspace.jsx');
const core={code:'core',state:'enabled',capabilities:['read','write']};
test('Lists & views is a Core navigation route for all four roles without Sales',()=>{
  for(const role of ['owner','admin','staff','viewer','support']){
    for(const module of [core,{...core,state:'disabled'},{...core,capabilities:[]},
      ...['suspended','retiring'].map(state=>({...core,state,capabilities:['read','export']}))]){
      const session={membership:{role,membershipId:'one'},identity:{}};
      const html=renderToStaticMarkup(React.createElement(Workspace,{client:{},session,modules:[module],initialRoute:'directory',initialParties:[]}));
      assert.equal(/aria-current="page"[^>]*><span>Lists &amp; views/.test(html),role!=='support'&&module===core);
      if(module.state!=='enabled'){
        assert.doesNotMatch(html,/Lists &amp; views/);
        assert.match(html,/<h1>Welcome/);
      }
      assert.doesNotMatch(html,/>Sales</);
    }
  }
});
const row={partyId:'40000000-0000-4000-8000-000000000001',displayName:'Renée',partyType:'person',status:'active',version:3,profileVersion:0,tags:[],lists:['Spring']};
const other={...row,partyId:'40000000-0000-4000-8000-000000000002',displayName:'North',partyType:'organization',profileVersion:8,tags:['Major']};
const view={viewId:'40000000-0000-4000-8000-000000000010',name:'My view',version:2,filters:{tag:'Major'}};
const counts={selectedCount:2,changedCount:1,unchangedCount:1};
const preview={...counts,token:'reviewed-token',expiresAt:new Date(Date.now()+600000).toISOString()};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function harness(handle=()=>undefined,role='owner',writable=true){
  const calls=[],opened=[];
  const props={role,writable,openRecord:id=>opened.push(id),client:{async request(path,options={}){
    calls.push({path,...options});const result=handle(path,options);
    if(result!==undefined)return result;
    if(path==='/crm/directory/views'&&!options.method)return {views:[]};
    if(path.startsWith('/crm/directory?'))return {parties:[row,other],hasMore:false};
    if(path.endsWith('/bulk/preview'))return {preview};
    if(path.endsWith('/bulk/confirm'))return counts;
    throw new Error('Unexpected request '+path);
  }}};
  const values=[],deps=[],cleanup=[];let index=0,effects=[];
  const Viewer=component('DirectoryWorkspace.jsx',{...React,
    useState(initial){
      const i=index++;if(!(i in values))values[i]=typeof initial==='function'?initial():initial;
      return [values[i],value=>{values[i]=typeof value==='function'?value(values[i]):value;}];
    },
    useRef(initial){return values[index++]??={current:initial};},
    useEffect(fn,next){
      const i=index++;
      if(!deps[i]||next.some((value,j)=>value!==deps[i][j]))effects.push(()=>{cleanup[i]?.();deps[i]=next;cleanup[i]=fn();});
    }
  });
  function render(){
    index=0;effects=[];const tree=Viewer(props);
    for(const effect of effects)effect();
    return tree;
  }
  function find(node,name){
    if(!node||typeof node!=='object')return null;
    if(node.props?.name===name||node.props?.['aria-label']===name||node.type==='button'&&node.props.children===name)return node;
    for(const child of React.Children.toArray(node.props?.children)){const match=find(child,name);if(match)return match;}
    return null;
  }
  const field=name=>find(render(),name);
  return {calls,opened,props,field,html:()=>renderToStaticMarkup(render()),unmount:()=>cleanup.forEach(fn=>fn?.()),
    change(name,value){field(name).props.onChange({target:{name,value,checked:value}});},
    submit(name){return field(name).props.onSubmit({preventDefault(){}});},
    click(name){return field(name).props.onClick({preventDefault(){}});}
  };
}
const ready=async(...args)=>{const h=harness(...args);h.html();await tick();return h;};
const select=h=>{h.change('Select Renée',true);h.change('Select North',true);h.change('value',' Major ');};
const fail=status=>Object.assign(new Error('private server detail'),{status});

test('filter query trims and encodes combined terms, pagination and new filters clear page selections',async()=>{
  const h=await ready(path=>path.startsWith('/crm/directory?')?{parties:[row,other],hasMore:!path.includes('offset=50')}:undefined);
  select(h);h.change('tag',' Donor & patron ');h.change('list','Spring');h.change('type','person');h.change('search','陈');
  await h.submit('Directory filters');
  const query=new URL(h.calls.at(-1).path,'https://local.test').searchParams;
  assert.deepEqual(Object.fromEntries(query),{type:'person',search:'陈',tag:'Donor & patron',list:'Spring',limit:'50',offset:'0'});
  assert.equal(h.field('Select Renée').props.checked,false);select(h);await h.click('Next page');
  assert.match(h.calls.at(-1).path,/offset=50/);assert.equal(h.field('Select North').props.checked,false);
  await h.click('Previous page');await h.click('Clear filters');assert.doesNotMatch(h.calls.at(-1).path,/tag=|list=/);
});
test('private views store only filters, reopen into a fresh query and require confirmation to remove',async()=>{
  let saved=false;
  const h=await ready((path,options)=>{
    if(path.endsWith('/remove')){saved=false;return {removed:true};}
    if(path.endsWith('/views')){if(options.method){saved=true;return {view};}return {views:saved?[view]:[]};}
  },'viewer');
  assert.equal(h.field('Bulk changes'),null);assert.equal(h.field('Select Renée'),null);
  h.change('tag','Major');h.change('viewName','My view');await h.submit('Save private view');
  assert.deepEqual(h.calls.find(call=>call.method==='POST').body,{name:view.name,filters:view.filters});
  await h.click('Clear filters');await h.click('Open My view');
  assert.equal(h.field('tag').props.value,'Major');assert.match(h.calls.at(-1).path,/tag=Major/);
  h.click('Remove My view');assert.equal(h.calls.filter(call=>call.method==='POST').length,1);
  await h.click('Confirm removal');const request=h.calls.find(call=>call.path.endsWith('/remove'));
  assert.deepEqual(request.body,{expectedVersion:view.version});assert.equal(h.field('Open My view'),null);
});
test('no changes for suspended Core, staff cannot bulk edit, inactive rows cannot be selected',async()=>{
  const h=await ready(undefined,'owner',false);assert.equal(h.field('Bulk changes'),null);assert.equal(h.field('Save private view'),null);
  const staff=await ready(undefined,'staff');assert.ok(staff.field('Save private view'));assert.equal(staff.field('Select Renée'),null);
  const owner=await ready(path=>path.includes('?')?{parties:[row,{...other,status:'inactive'}],hasMore:false}:undefined);
  assert.ok(owner.field('Select Renée'));assert.equal(owner.field('Select North'),null);assert.match(owner.html(),/Inactive/);
});
test('versioned bulk selection requires a preview, reports counts and submits the exact reviewed pair once',async()=>{
  const h=await ready();select(h);assert.equal(h.field('Confirm changes'),null);
  await h.submit('Bulk changes');
  const body={operation:'add',field:'tags',value:'Major',selection:[row,other].map(({partyId,version,profileVersion})=>({partyId,version,profileVersion}))};
  assert.deepEqual(h.calls.at(-1).body,body);assert.match(h.html(),/Review changes/);assert.match(h.html(),/1 unchanged/);
  assert.doesNotMatch(h.html(),/reviewed-token/);
  const click=h.field('Confirm changes').props.onClick;await Promise.all([click(),click()]);
  const writes=h.calls.filter(item=>item.path.endsWith('/confirm'));
  assert.equal(writes.length,1);assert.deepEqual(writes[0].body,{...body,token:preview.token});
  assert.match(h.html(),/Changes saved\./);assert.equal(h.field('Select Renée').props.checked,false);
});
test('cancel, malformed or expired previews and a no-op never authorize writes',async()=>{
  for(const response of [preview,{...preview,changedCount:3},{...preview,changedCount:0,unchangedCount:2},{...preview,expiresAt:'2001-01-01T12:00:00.000Z'}]){
    const h=await ready(path=>path.endsWith('/preview')?{preview:response}:undefined);select(h);
    h.change('operation','remove');h.change('field','lists');await h.submit('Bulk changes');
    assert.equal(h.calls.at(-1).body.operation,'remove');assert.equal(h.calls.at(-1).body.field,'lists');
    if(response===preview)h.click('Cancel review');
    assert.equal(h.field('Confirm changes'),null);assert.ok(!h.calls.some(call=>call.path.endsWith('/confirm')));
  }
});
test('stale or uncertain confirmation invalidates review and requires a fresh directory read',async()=>{
  for(const result of [409,403,500,'invalid']){
    const h=await ready(path=>{if(path.endsWith('/confirm')){if(result==='invalid')return {};throw fail(result);}});
    select(h);await h.submit('Bulk changes');await h.click('Confirm changes');
    assert.match(h.html(),/role="alert"/);assert.doesNotMatch(h.html(),/Changes saved|private server detail/);
    assert.equal(h.field('Confirm changes'),null);assert.equal(h.field('Select Renée'),null);
    await h.click('Reload results');assert.equal(h.field('Select Renée').props.checked,false);
  }
});
test('a failed read is distinct from empty results and a late response cannot cross workspace changes',async()=>{
  const h=await ready(path=>{if(path.includes('?'))throw fail(500);});
  assert.match(h.html(),/role="alert"/);assert.doesNotMatch(h.html(),/No relationships|private server detail/);
  const pending=Promise.withResolvers(),otherClient=harness(path=>path.includes('?')?pending.promise:undefined);
  otherClient.html();otherClient.props.client={request:async path=>path.includes('?')?{parties:[],hasMore:false}:{views:[]}};
  otherClient.html();pending.resolve({parties:[row],hasMore:false});await tick();
  assert.match(otherClient.html(),/No relationships/);assert.doesNotMatch(otherClient.html(),/Renée/);
  otherClient.unmount();assert.ok(otherClient.calls.every(call=>call.signal.aborted));
});

test('each name opens that record, and ticking a row stays separate from opening it',async()=>{
  for(const role of ['owner','viewer']){
    const h=await ready(undefined,role);
    for(const item of [row,other]){
      const name=h.field('Open '+item.displayName);
      assert.equal(name.type,'button');name.props.onClick();
    }
    assert.deepEqual(h.opened,[row.partyId,other.partyId]);
    if(role==='owner'){select(h);assert.equal(h.field('Select Renée').props.checked,true);assert.match(h.html(),/2 selected/);}
  }
  assert.match(source('CrmWorkspace.jsx'),/<DirectoryWorkspace [^>]*openRecord=\{openRecord\}/);
});

test('identical names stay distinguishable when choosing and confirming active records',async()=>{
  const namesakes=[row,{...other,displayName:row.displayName,partyType:row.partyType}];
  const h=await ready(path=>path.includes('?')?{parties:namesakes,hasMore:false}:undefined);
  for(const {partyId,displayName} of namesakes){
    const name='Select '+displayName+' · '+partyId;
    assert.ok(h.field(name));h.change(name,true);
  }
  h.change('value','Mentor');await h.submit('Bulk changes');
  const review=h.html().split('aria-label="Selected relationships"').at(-1);
  for(const {partyId} of namesakes)assert.ok(review.includes(partyId));
});

test('denied review advises signing in and malformed token cannot be confirmed',async()=>{
  for(const status of [403,428,0]){
    const h=await ready(path=>{
      if(path.endsWith('/preview')){
        if(status)throw fail(status);
        return {preview:{...preview,token:'x'.repeat(257)}};
      }
    });
    select(h);await h.submit('Bulk changes');
    assert.equal(h.field('Confirm changes'),null);assert.match(h.html(),/role="alert"/);
    if(status)assert.match(h.html(),/sign in again/i);
  }
});

test('cancelling or losing elevated access invalidates retained confirmation handlers',async()=>{
  const h=await ready();
  select(h);await h.submit('Bulk changes');const cancelCase=h.field('Confirm changes').props.onClick;
  h.click('Cancel review');await cancelCase();await h.submit('Bulk changes');
  const changedRoleCase=h.field('Confirm changes').props.onClick;h.props.role='viewer';h.html();await tick();
  await changedRoleCase();assert.ok(!h.calls.some(call=>call.path.endsWith('/confirm')));
  assert.equal(h.field('Bulk changes'),null);
});

test('bulk changes require the independent manager bulk permission and stop on revocation',async()=>{
  const h=harness(undefined,'staff');
  const manager={role:'staff',status:'active',coreProfile:'manager',coreBulk:true,coreExport:false};
  h.props.membership=manager;h.html();await tick();assert.ok(h.field('Bulk changes'));
  select(h);h.change('field','lists');await h.submit('Bulk changes');
  const commit=h.field('Confirm changes').props.onClick;
  h.props.membership={...manager,coreBulk:false,coreExport:true};h.html();await tick();await commit();
  assert.equal(h.field('Bulk changes'),null);assert.equal(h.calls.some(item=>item.path.endsWith('/confirm')),false);
  for(const patch of [{coreProfile:'member'},{coreBulk:'true'},{role:'viewer'},{status:'suspended'}]){
    h.props.membership={...manager,...patch};h.html();await tick();assert.equal(h.field('Bulk changes'),null);
  }
  h.props.membership=manager;h.html();await tick();select(h);h.change('operation','remove');h.change('field','lists');
  await h.submit('Bulk changes');await h.click('Confirm changes');
  const writes=h.calls.filter(item=>item.path.endsWith('/confirm'));assert.equal(writes.length,1);
  assert.equal(writes[0].body.operation,'remove');assert.equal(writes[0].body.field,'lists');
});

test('bulk preview rejects unsupported changed fields or operations before sending',async()=>{
  const h=await ready();select(h);h.change('field','role');await h.submit('Bulk changes');
  h.change('field','tags');h.change('operation','replace');await h.submit('Bulk changes');
  assert.equal(h.calls.some(item=>item.path.includes('/bulk/')),false);
});

const staleSignIn=()=>Object.assign(new Error(SIGN_IN_AGAIN_MESSAGE),{status:403,code:SIGN_IN_AGAIN});
test('a stale sign-in in the directory is not reported as lost access, on read, preview or confirm',async()=>{
  const read=await ready(path=>{if(path.includes('?'))throw staleSignIn();});
  assert.ok(read.html().includes(SIGN_IN_AGAIN_MESSAGE));assert.doesNotMatch(read.html(),/no longer have access/);
  for(const stage of ['/preview','/confirm']){
    const h=await ready(path=>{if(path.endsWith(stage))throw staleSignIn();});
    select(h);await h.submit('Bulk changes');if(stage==='/confirm')await h.click('Confirm changes');
    assert.ok(h.html().includes(SIGN_IN_AGAIN_MESSAGE));assert.doesNotMatch(h.html(),/Check your access/);
  }
});
test('a cancelled confirmation keeps the view name, the removal prompt, the selection and the review',async()=>{
  const sent=h=>assert.ok(h.html().includes(SIGN_IN_AGAIN_MESSAGE),h.html());
  const unclaimed=h=>assert.doesNotMatch(h.html(),/couldn’t confirm|could not be confirmed/);
  const save=await ready((path,options)=>{if(path.endsWith('/views')&&options.method)declined();});
  save.change('viewName','My view');await save.submit('Save private view');
  sent(save);unclaimed(save);assert.equal(save.field('viewName').props.value,'My view');
  assert.equal(save.calls.filter(call=>call.path.endsWith('/views')).length,2);
  const remove=await ready((path,options)=>{if(path.endsWith('/remove'))declined();if(path.endsWith('/views')&&!options.method)return {views:[view]};});
  remove.click('Remove My view');await remove.click('Confirm removal');
  sent(remove);unclaimed(remove);assert.ok(remove.field('Confirm removal'));
  for(const stage of ['/preview','/confirm']){
    const h=await ready(path=>{if(path.endsWith(stage))declined();});
    select(h);await h.submit('Bulk changes');if(stage==='/confirm')await h.click('Confirm changes');
    sent(h);unclaimed(h);assert.equal(h.field('Select Renée').props.checked,true);
    if(stage==='/confirm')assert.ok(h.field('Confirm changes'));
  }
});
