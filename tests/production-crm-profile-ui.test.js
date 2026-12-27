import {wordingModules} from './wording-test-support.js';
import {SIGN_IN_AGAIN,SIGN_IN_AGAIN_MESSAGE} from '../shared/signInAgain.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import {renderToStaticMarkup} from 'react-dom/server';
import {loadFocusModule} from './load-focus-module.js';

const id=n=>'30000000-0000-4000-8000-'+String(n).padStart(12,'0');
const party={partyId:id(1),status:'active'};
const fields=['text','number','date','boolean'].map((fieldType,i)=>({fieldId:id(i+2),fieldType,label:['Origin','Weight','Review date','Approved'][i],version:1}));
const profile={partyId:party.partyId,version:0,tags:[],lists:[],fieldValues:{}};
const profilePath='/crm/parties/'+party.partyId+'/profile';
const flush=()=>new Promise(resolve=>setTimeout(resolve,0));
function find(node,match){
  if(!node||typeof node!=='object')return null;
  if(match(node))return node;
  for(const child of React.Children.toArray(node.props?.children)){
    const found=find(child,match);if(found)return found;
  }
  return null;
}

async function harness(handler,extra={}){
  const calls=[],client={async request(url,options={}){
    calls.push({url,...options});
    const reply=handler?.(url,options);if(reply!==undefined)return reply;
    if(url==='/crm/fields')return {fields};
    if(options.method==='PUT'){
      const {expectedVersion,...values}=options.body;
      return {profile:{...profile,...values,version:expectedVersion+1}};
    }
    return {profile};
  }};
  const props={client,party,writable:true,administrator:true,...extra};
  const source=readFileSync(new URL('../src/production/RelationshipProfile.jsx',import.meta.url),'utf8');
  const code=transformSync(source,{loader:'jsx',format:'cjs'}).code;
  const slots=[],deps=[],cleanup=[];let index,effects;
  const mock={...React,useState(initial){const i=index++;if(!(i in slots))slots[i]=typeof initial==='function'?initial():initial;
    return [slots[i],value=>{slots[i]=typeof value==='function'?value(slots[i]):value;}];},
    useRef(value){return slots[index++]??={current:value};},
    useEffect(fn,next){const i=index++;if(!deps[i]||next.some((value,j)=>!Object.is(value,deps[i][j])))effects.push(()=>{cleanup[i]?.();deps[i]=next;cleanup[i]=fn();});}};
  const module={exports:{}};new Function('require','exports','module',code)(name=>{if(name==='./loadFocus.js')return loadFocusModule(mock);if(name.endsWith('.css'))return {};if(wordingModules[name])return wordingModules[name];assert.equal(name,'react');return mock;},module.exports,module);
  function render(){index=0;effects=[];const tree=module.exports.default(props);effects.forEach(fn=>fn());return tree;}

  const named=name=>find(render(),node=>node.props?.name===name);
  const change=(name,value)=>{const field=named(name);assert.ok(field,name);field.props.onChange({target:{name,value}});};
  const form=label=>find(render(),node=>node.type==='form'&&node.props['aria-label']===label);
  const submit=(label='Profile details')=>form(label).props.onSubmit({preventDefault(){}});
  const button=label=>find(render(),node=>node.type==='button'&&node.props.children===label);
  render();await flush();render();
  return {calls,props,named,change,submit,form,button,render,html:()=>renderToStaticMarkup(render()),unmount:()=>cleanup.forEach(fn=>fn?.())};
}

test('profile reads saved tags, lists and typed values and writes the exact version including false and zero',async()=>{
  const h=await harness();
  assert.deepEqual(h.calls.map(row=>row.url).sort(),['/crm/fields',profilePath]);
  assert.match(h.html(),/Relationship profile/);
  h.change('tags','  Café, Community ');h.change('lists','Spring, Monthly');
  for(const [i,value] of [' Website ','0','2024-02-29','false'].entries())h.change(fields[i].fieldId,value);
  await h.submit();
  const write=h.calls.at(-1);assert.equal(write.method,'PUT');assert.equal(write.url,profilePath);
  assert.deepEqual(write.body,{expectedVersion:0,tags:['Café','Community'],lists:['Spring','Monthly'],fieldValues:{[id(2)]:'Website',[id(3)]:0,[id(4)]:'2024-02-29',[id(5)]:false}});
  assert.match(h.html(),/Profile saved/);assert.equal(h.named(id(5)).props.value,'false');
  for(const name of ['tags','lists',...fields.map(field=>field.fieldId)])h.change(name,'');
  await h.submit();assert.deepEqual(h.calls.at(-1).body,{expectedVersion:1,tags:[],lists:[],fieldValues:{}});
});

test('invalid entries and duplicate names block the complete profile write',async()=>{
  const h=await harness();
  for(const [name,value] of [['tags','VIP, vip'],['lists','a,,b'],['lists','a'.repeat(81)],['tags',Array.from({length:51},(_,i)=>'T'+i).join(',')],
    ['tags','a\tb'],[id(2),'x'.repeat(501)],[id(3),'Infinity'],[id(3),'9007199254740992'],[id(4),'2025-02-29'],[id(4),'0000-01-01'],[id(5),'yes']]){
    h.change(name,value);await h.submit();assert.equal(h.calls.length,2,name);assert.match(h.html(),/role="alert"/);
    assert.equal(h.named(name).props['aria-invalid'],true);h.change(name,'');
  }
});

test('only an administrator can create workspace fields and creation preserves the current profile draft',async()=>{
  const added={fieldId:id(9),fieldType:'number',label:'Score',version:1};
  const h=await harness((url,{method})=>method==='POST'?{field:added}:undefined);
  h.change('tags','Keep this');h.change('fieldLabel','origin');await h.submit('Create custom field');assert.equal(h.calls.length,2);
  h.change('fieldLabel',' Score ');h.change('fieldType','number');await h.submit('Create custom field');
  const request=h.calls.at(-1);assert.equal(request.url,'/crm/fields');assert.deepEqual(request.body,{label:'Score',fieldType:'number'});
  assert.equal(h.named(id(9)).props.type,'number');assert.equal(h.named('tags').props.value,'Keep this');assert.match(h.html(),/Custom field created/);
  const staff=await harness(null,{administrator:false});assert.equal(staff.form('Create custom field'),null);assert.ok(staff.form('Profile details'));
});

test('viewer and merged party profiles show saved details without write actions',async()=>{
  for(const extra of [{writable:false},{party:{...party,status:'merged'}}]){
    const h=await harness(url=>url===profilePath?{profile:{...profile,version:2,tags:['Existing'],lists:['Supporters'],fieldValues:{[id(5)]:false,[id(3)]:0}}}:undefined,extra);
    assert.equal(h.form('Create custom field'),null);assert.equal(h.form('Profile details'),null);
    for(const label of ['Existing','Supporters','Approved','No','Weight','0'])assert.ok(h.html().includes(label));
  }
});

test('profile conflicts keep the draft read-only until explicit reload and a fresh save',async()=>{
  let conflict=true;
  const h=await harness((url,{method})=>{
    if(method==='PUT'&&conflict)throw Object.assign(new Error('private details'),{status:409});
    if(url===profilePath&&!method&&!conflict)return {profile:{...profile,version:8,tags:['Changed']}};
  });
  h.change('tags','Draft');const save=h.form('Profile details').props.onSubmit;await save({preventDefault(){}});
  assert.equal(h.named('tags').props.value,'Draft');assert.match(h.html(),/changed/i);assert.doesNotMatch(h.html(),/private details/);
  await save({preventDefault(){}});assert.equal(h.calls.length,3);
  conflict=false;await h.button('Reload profile').props.onClick();assert.equal(h.named('tags').props.value,'Changed');
  h.change('tags','Revised');await h.submit();assert.equal(h.calls.at(-1).body.expectedVersion,8);
});

test('unavailable or malformed profiles never appear as an editable blank profile',async()=>{
  for(const bad of [{...profile,partyId:id(55)},{...profile,fieldValues:{[id(99)]:true}},{...profile,tags:'bad'},{...profile,fieldValues:{[id(3)]:'1'}}]){
    const h=await harness(url=>url===profilePath?{profile:bad}:undefined);
    assert.match(h.html(),/role="alert"/);assert.equal(h.form('Profile details'),null);assert.ok(h.button('Reload profile'));
  }
});

test('a duplicate submit, unmount or access change fences late profile writes',async()=>{
  for(const mode of ['unmount','access','party','client']){
    let finish;const h=await harness((url,{method})=>method==='PUT'?new Promise(resolve=>{finish=resolve;}):undefined);
    h.change('tags','Before');const save=h.form('Profile details').props.onSubmit;
    const first=save({preventDefault(){}}),request=h.calls.at(-1);await save({preventDefault(){}});assert.equal(h.calls.length,3);
    if(mode==='unmount')h.unmount();
    else{if(mode==='access')h.props.writable=false;else if(mode==='party')h.props.party={...party,partyId:id(44)};else h.props.client={request:async()=>({})};h.render();}
    assert.equal(request.signal.aborted,true);await save({preventDefault(){}});
    finish({profile:{...profile,version:1,tags:['Before']}});await first;
    assert.equal(h.calls.filter(row=>row.method==='PUT').length,1);assert.doesNotMatch(h.html(),/Profile saved/);
  }
});

test('unexpected profile receipts cannot claim success or allow blind resubmission',async()=>{
  for(const result of [{...profile,version:1},{...profile,version:2,tags:['Draft']}]){
    const h=await harness((url,{method})=>method==='PUT'?{profile:result}:undefined);
    h.change('tags','Draft');await h.submit();assert.match(h.html(),/could not confirm/i);assert.doesNotMatch(h.html(),/Profile saved/);
    assert.equal(h.named('tags').props.value,'Draft');assert.ok(h.button('Reload profile'));
  }
});

test('inactive profiles are read-only even for administrators',async()=>{
  const h=await harness(null,{party:{...party,status:'inactive'}});
  assert.equal(h.form('Profile details'),null);assert.equal(h.form('Create custom field'),null);assert.match(h.html(),/read-only/i);
});

test('a blank initial profile and a normalized unchanged profile never create a write',async()=>{
  const h=await harness();assert.equal(h.button('Save profile').props.disabled,true);
  await h.submit();assert.equal(h.calls.length,2);
  h.change('tags',' A, B ');assert.equal(h.button('Save profile').props.disabled,false);await h.submit();
  h.change('tags','A,   B');assert.equal(h.button('Save profile').props.disabled,true);await h.submit();
  assert.equal(h.calls.length,3);
});

test('canonical duplicates, controls and invalid Unicode are blocked before sending',async()=>{
  const h=await harness();
  for(const value of ['Café, CAFE\u0301','bad\t, tag','\ud800']){
    h.change('tags',value);await h.submit();assert.equal(h.calls.length,2);assert.match(h.html(),/role="alert"/);
  }
});

const staleSignIn=()=>Object.assign(new Error(SIGN_IN_AGAIN_MESSAGE),{status:403,code:SIGN_IN_AGAIN});
test('a stale sign-in when saving a profile is not reported as an access problem',async()=>{
 const h=await harness((url,options)=>{if(options.method==='PUT')throw staleSignIn();});
 h.change('tags','Community');await h.submit();
 assert.ok(h.html().includes(SIGN_IN_AGAIN_MESSAGE),h.html());assert.doesNotMatch(h.html(),/Check your access/);
 assert.match(h.html(),/Your draft is shown below/);
});
