import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {AI_NOTICE,NOTICE_VERSION} from '../shared/aiNotice.js';
import * as aiNotice from '../shared/aiNotice.js';
import * as signInAgain from '../shared/signInAgain.js';

const read=name=>readFileSync(new URL('../src/production/'+name,import.meta.url),'utf8');
function compile(name,react,modules={}){
 const code=transformSync(read(name),{loader:'jsx',format:'cjs'}).code,module={exports:{}};
 new Function('require','module','exports','React',code)(id=>id==='react'?react:id.endsWith('.css')?{}:modules[id]??assert.fail('unexpected import '+id),module,module.exports,react);
 return module.exports;
}
// Renders one component with working state and effects, without a browser.
function mount(file,props){
 const values=[],deps=[],cleanup=[];let index=0,effects=[];
 const react={...React,
  useState(initial){const i=index++;if(!(i in values))values[i]=typeof initial==='function'?initial():initial;return [values[i],value=>{values[i]=typeof value==='function'?value(values[i]):value;}];},
  useRef(initial){return values[index++]??={current:initial};},
  useEffect(fn,next){const i=index++;if(!deps[i]||next.some((value,j)=>value!==deps[i][j]))effects.push(()=>{cleanup[i]?.();deps[i]=next;cleanup[i]=fn();});}
 };
 const hooks=compile('useAi.js',react);
 const component=compile(file,react,{'./useAi.js':hooks,'../../shared/aiNotice.js':aiNotice,'../../shared/signInAgain.js':signInAgain}).default;
 function render(){
  index=0;effects=[];const tree=component(props);
  for(const effect of effects)effect();
  return tree;
 }
 // Child components are elements in the tree; they are expanded only for the static markup.
 function find(node,match){
  if(!node||typeof node!=='object')return null;
  if(match(node))return node;
  for(const child of React.Children.toArray(node.props?.children)){const found=find(child,match);if(found)return found;}
  return null;
 }
 const button=label=>find(render(),node=>node.type==='button'&&React.Children.toArray(node.props.children).join('')===label);
 const input=()=>find(render(),node=>node.type==='input'&&node.props.type!=='checkbox'&&node.props.type!=='number');
 return {button,input,find:match=>find(render(),match),html:()=>renderToStaticMarkup(render())};
}
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const submit=node=>node.props.onSubmit({preventDefault(){}});
const on={available:true,enabled:true,canDraft:true,noticeVersion:NOTICE_VERSION,monthlyLimit:200,ceiling:1000,used:3,version:1,canManage:false,canSeeUsage:false};
function fake(replies){
 const calls=[];
 return {calls,async request(path,options={}){
  calls.push({path,method:options.method||'GET',body:options.body});
  const reply=replies[path];
  if(reply instanceof Error)throw reply;
  if(reply===undefined)throw new Error('Unexpected request '+path);
  return typeof reply==='function'?reply(options):reply;
 }};
}

test('nothing is offered while AI help is off, unavailable, refused or in the sample workspace',async()=>{
 for(const reply of [{...on,enabled:false},{...on,available:false},Object.assign(new Error('off'),{status:403})]){
  const client=fake({'/ai/status':reply});
  for(const view of [mount('AiPersonAssist.jsx',{client,partyId:'p',name:'Ada'}),mount('AiFind.jsx',{client,labels:{}})]){
   view.html();await tick();assert.equal(view.html(),'');
  }
 }
 const sample={synthetic:true,request:()=>assert.fail('no request from the sample workspace')};
 assert.equal(mount('AiPersonAssist.jsx',{client:sample,partyId:'p',name:'Ada'}).html(),'');
});

test('a draft is shown in an editable box for checking and only asks the server to draft',async()=>{
 const client=fake({'/ai/status':on,'/ai/draft':{text:'Dear Ada, thank you.'}});
 const view=mount('AiPersonAssist.jsx',{client,partyId:'p1',name:'Ada'});
 view.html();await tick();
 assert.equal(view.button('Draft an email').props.disabled,true);
 view.button('Draft a thank-you').props.onClick();await tick();
 const html=view.html();
 assert.match(html,/check it before you use it/);
 assert.match(html,/<textarea[^>]*>Dear Ada, thank you\.<\/textarea>/);
 assert.match(html,/never sends or saves anything/);
 assert.deepEqual(client.calls.slice(1),[{path:'/ai/draft',method:'POST',body:{partyId:'p1',kind:'thank_you',purpose:''}}]);
});

test('a refused request shows the server message and no draft',async()=>{
 const client=fake({'/ai/status':on,'/ai/summary':new Error('This workspace has used all its AI help for this month.')});
 const view=mount('AiPersonAssist.jsx',{client,partyId:'p1',name:'Ada'});
 view.html();await tick();view.button('Summarise history').props.onClick();await tick();
 assert.match(view.html(),/role="alert"[^>]*>This workspace has used all its AI help/);
 assert.doesNotMatch(view.html(),/<textarea/);
});

test('suggested filters are shown first and applied only when the person chooses them',async()=>{
 const applied=[],filters={type:'person',tag:'Donor'};
 const client=fake({'/ai/status':on,'/ai/find':{filters,note:'People tagged Donor.'}});
 const view=mount('AiFind.jsx',{client,onApply:value=>applied.push(value),labels:{type:'Relationship type',tag:'Tag',person:'Person'}});
 view.html();await tick();
 view.input().props.onChange({target:{value:'people tagged Donor'}});
 submit(view.find(node=>node.type==='form'));await tick();
 assert.match(view.html(),/Relationship type: <strong>Person<\/strong>.*Tag: <strong>Donor<\/strong>/);
 assert.deepEqual(applied,[]);
 view.button('Use these filters').props.onClick();
 assert.deepEqual(applied,[filters]);
});

test('only an owner can turn AI help on, and only after accepting what is sent',async()=>{
 const owner={...on,enabled:false,version:0,canManage:true,canSeeUsage:true};
 let saved;
 const client=fake({'/ai/status':owner,'/ai/usage':{months:[],members:[]},'/crm/members':{members:[]},'/ai/settings':options=>{saved=options;return {};}});
 const view=mount('AiHelpWorkspace.jsx',{client});
 view.html();await tick();
 const settings=view.find(node=>node.type?.name==='Settings');
 assert.equal(settings.props.status.canManage,true);
 // The settings form is its own component, so it is rendered on its own.
 const own=React.createElement(settings.type,settings.props);
 const markup=renderToStaticMarkup(own);
 for(const line of AI_NOTICE)assert.ok(markup.includes(line.replace(/'/g,'&#x27;').replace(/"/g,'&quot;')),line);
 assert.match(markup,/<button type="submit" disabled="">Turn AI help on<\/button>/);
 assert.equal(saved,undefined);
 assert.equal(NOTICE_VERSION,2);
 assert.match(AI_NOTICE.join(' '),/We try to remove/);
 assert.match(AI_NOTICE.join(' '),/type of/);
});

test('a newer notice must be ticked again before an enabled workspace saves',async()=>{
 const stale={...on,noticeVersion:NOTICE_VERSION-1,canManage:true};
 const view=mount('AiHelpWorkspace.jsx',{client:fake({'/ai/status':stale})});
 view.html();await tick();
 const settings=view.find(node=>node.type?.name==='Settings');
 const markup=renderToStaticMarkup(React.createElement(settings.type,settings.props));
 assert.match(markup,/type="checkbox"/);
 assert.match(markup,/<button type="submit" disabled="">Save limit<\/button>/);
 assert.match(markup,/>Turn AI help off<\/button>/);
 const current=renderToStaticMarkup(React.createElement(settings.type,{...settings.props,status:{...stale,noticeVersion:NOTICE_VERSION}}));
 assert.doesNotMatch(current,/type="checkbox"/);
 assert.match(current,/<button type="submit">Save limit<\/button>/);
});

test('staff are told that what they type is sent to Anthropic',async()=>{
 for(const [file,props] of [['AiPersonAssist.jsx',{partyId:'p',name:'Ada'}],['AiFind.jsx',{labels:{}}]]){
  const view=mount(file,{...props,client:fake({'/ai/status':on})});
  view.html();await tick();
  assert.match(view.html(),/What you type here is sent to Anthropic/,file);
 }
 assert.match(read('AiHelpWorkspace.jsx'),/What you type here is sent to Anthropic/);
});

test('someone who cannot draft is offered the summary only',async()=>{
 const view=mount('AiPersonAssist.jsx',{client:fake({'/ai/status':{...on,canDraft:false}}),partyId:'p',name:'Ada'});
 view.html();await tick();
 const html=view.html();
 assert.match(html,/Summarise history/);
 assert.doesNotMatch(html,/Draft a|Suggest next steps/);
});

test('a member is told to ask the owner and sees no settings',async()=>{
 const view=mount('AiHelpWorkspace.jsx',{client:fake({'/ai/status':{...on,enabled:false}})});
 view.html();await tick();
 const html=view.html();
 assert.match(html,/The workspace owner can turn it on/);
 assert.doesNotMatch(html,/What is sent|Usage/);
});
