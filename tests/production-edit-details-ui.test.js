import {SIGN_IN_AGAIN,SIGN_IN_AGAIN_MESSAGE} from '../shared/signInAgain.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {openForms} from './person-forms-test-support.js';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import {renderToStaticMarkup} from 'react-dom/server';
import * as signInAgainModule from '../shared/signInAgain.js';
import * as staleRecord from '../shared/staleRecord.js';
import * as taskDates from '../src/production/taskDateTime.js';

const partyId='30000000-0000-4000-8000-000000000001',contactId='30000000-0000-4000-8000-000000000002';
const person={partyId,partyType:'person',displayName:'Ada Local',status:'active',version:3,
  person:{firstName:'Ada',middleName:null,lastName:'Local',preferredName:null,birthDate:'1990-05-04',isDeceased:false}};
const organization={partyId,partyType:'organization',displayName:'Org Local',status:'active',version:1,organization:{legalName:'Org Local Inc',domain:'org.invalid',industry:null}};
const contact={contactId,partyId,type:'email',displayValue:'ada@example.invalid',normalizedValue:'ada@example.invalid',status:'active',isPrimary:false,version:2};
const flush=()=>new Promise(resolve=>setTimeout(resolve,0));
const apiError=(status,message,code='CONFLICT_REFUSED')=>Object.assign(new Error(message),{status,code});

function elements(node,match,found=[]){
  if(!node||typeof node!=='object')return found;
  if(match(node))found.push(node);
  for(const child of React.Children.toArray(node.props?.children))elements(child,match,found);
  return found;
}

function harness(name,props,handler){
  const calls=[],saved=[];
  const client={async request(url,options={}){calls.push({url,...options});return handler(url,options);}};
  const all={client,writable:true,onSaved:value=>saved.push(value),onChanged:value=>saved.push(value),...props};
  const slots=[],deps=[];let index,effects;
  const mock={...React,useState(initial){const i=index++;if(!(i in slots))slots[i]=typeof initial==='function'?initial():initial;
    return [slots[i],value=>{slots[i]=typeof value==='function'?value(slots[i]):value;}];},
    useRef(value){return slots[index++]??={current:value};},
    useEffect(fn,next){const i=index++;if(!deps[i]||!next||next.some((value,j)=>!Object.is(value,deps[i][j])))effects.push(()=>{deps[i]=next;fn();});}};
  const load=file=>{
    const code=transformSync(readFileSync(new URL('../src/production/'+file,import.meta.url),'utf8'),{loader:'jsx',format:'cjs'}).code,module={exports:{}};
    new Function('require','exports','module',code)(dependency=>{
      if(dependency.endsWith('.css'))return {};
      if(dependency.endsWith('signInAgain.js'))return signInAgainModule;
      if(dependency.endsWith('staleRecord.js'))return staleRecord;
      if(dependency==='./RelationshipDetails.jsx')return load('RelationshipDetails.jsx');
      if(dependency==='./recordLink.js')return load('recordLink.js');
      assert.equal(dependency,'react');return mock;
    },module.exports,module);
    return module.exports;
  };
  const Component=load(name==='details'?'RelationshipDetails.jsx':'ContactControls.jsx').default;
  function render(){index=0;effects=[];const tree=Component(all);effects.forEach(fn=>fn());return tree;}
  const html=()=>renderToStaticMarkup(render());
  const field=fieldName=>elements(render(),node=>node.props?.name===fieldName)[0];
  const button=text=>elements(render(),node=>node.type==='button'&&(node.props.children===text||node.props['aria-label']===text))[0];
  const press=async text=>{const found=button(text);assert.ok(found,text+' in '+html());found.props.onClick?.({currentTarget:{}});await flush();};
  const change=(fieldName,value)=>{const found=field(fieldName);assert.ok(found,fieldName);found.props.onChange({target:{name:fieldName,value,checked:value}});};
  const submit=async()=>{await elements(render(),node=>node.type==='form')[0].props.onSubmit({preventDefault(){}});await flush();};
  // Stands in for the page, to see where focus is sent.
  const focused=[];
  const watch=()=>{render();slots[1].current={querySelector:selector=>({focus:()=>focused.push(selector)}),closest:outer=>({querySelector:inner=>({focus:()=>focused.push(outer+' '+inner)})})};};
  return {calls,saved,html,field,button,press,change,submit,watch,focused,render,props:all};
}
const why='Checked with the person by phone';

test('the form opens with the saved values and sends only what changed',async()=>{
  const h=harness('details',{party:person},()=>({party:{...person,version:4}}));
  assert.match(h.html(),/Edit details/);assert.doesNotMatch(h.html(),/First name/);
  await h.press('Edit details');
  assert.equal(h.field('firstName').props.value,'Ada');assert.equal(h.field('birthDate').props.value,'1990-05-04');assert.equal(h.field('deceased').props.checked,false);
  assert.match(h.html(),/This person has died/);assert.match(h.html(),/We will stop all marketing to this person\./);
  assert.match(h.html(),/Why are you changing this\?/);assert.match(h.html(),/Do not type the old value here\./);
  assert.equal(h.field('alsoName'),undefined,'offered only when a name changes');
  h.change('firstName','Adah');h.change('birthDate','');h.change('reason',why);
  assert.match(h.html(),/Also change the name shown in lists/);assert.equal(h.field('alsoName').props.checked,true);
  await h.submit();
  assert.deepEqual(h.calls,[{url:'/crm/parties/'+partyId+'/details',method:'PATCH',body:{expectedVersion:3,reason:why,changes:{firstName:'Adah',birthDate:null},displayName:'Adah Local'}}]);
  assert.equal(h.saved[0].version,4);assert.match(h.html(),/role="status"[^>]*>Changes saved\./);assert.doesNotMatch(h.html(),/First name/);
});

test('unticking keeps the list name, and an organization edits its own fields',async()=>{
  const h=harness('details',{party:organization},()=>({party:organization}));
  await h.press('Edit details');assert.equal(h.field('firstName'),undefined);assert.equal(h.field('deceased'),undefined);
  h.change('legalName','Org New Ltd');h.change('alsoName',false);h.change('domain','');h.change('reason',why);await h.submit();
  assert.deepEqual(h.calls[0].body,{expectedVersion:1,reason:why,changes:{legalName:'Org New Ltd',domain:null}});
});

test('no change, missing required values, a future birth date and a short reason send nothing',async()=>{
  const h=harness('details',{party:person},()=>assert.fail('nothing may be sent'));
  await h.press('Edit details');h.change('reason',why);await h.submit();assert.match(h.html(),/Nothing changed\./);
  h.change('firstName',' ');h.change('birthDate','2999-01-01');h.change('reason','short');await h.submit();
  const html=h.html();assert.match(html,/role="alert"/);assert.match(html,/Enter a first name\./);assert.match(html,/Birth date cannot be in the future\./);assert.match(html,/Give a reason of at least 10 characters\./);
  assert.equal(h.field('firstName').props['aria-invalid'],true);assert.equal(h.field('reason').props['aria-invalid'],true);
});

test('saving is announced, a conflict keeps the typed values and reload shows the saved ones',async()=>{
  let release;const fresh={...person,version:5,person:{...person.person,firstName:'Saved'}};
  const h=harness('details',{party:person},(url,options)=>options.method==='PATCH'?new Promise((resolve,reject)=>{release=()=>reject(apiError(409,'Someone changed this record. Reload to see the saved details.'));}):{party:fresh});
  await h.press('Edit details');h.change('firstName','Typed');h.change('reason',why);
  const pending=h.submit();await flush();assert.match(h.html(),/Saving changes…/);release();await pending;
  assert.match(h.html(),/Someone changed this record\. Reload to see the saved details\./);assert.equal(h.field('firstName').props.value,'Typed');
  await h.press('Reload saved details');assert.equal(h.field('firstName').props.value,'Saved');assert.equal(h.saved[0].version,5);
});

test('refusals are stated plainly, cancel closes, and merged or read-only records get no form',async()=>{
  for(const [failure,expected] of [[apiError(403,'x',SIGN_IN_AGAIN),SIGN_IN_AGAIN_MESSAGE],[apiError(403,'x','REQUEST_REFUSED'),'Check your access and sign in again before editing.'],
    [apiError(400,'x','REQUEST_REFUSED'),'Check your entries and try again.'],[apiError(0,'x','NETWORK_ERROR'),'We could not confirm the change. Check your connection and try again.']]){
    const h=harness('details',{party:person},()=>{throw failure;});
    await h.press('Edit details');h.change('firstName','Zed');h.change('reason',why);await h.submit();
    assert.ok(h.html().includes(expected),expected);assert.equal(h.field('firstName').props.value,'Zed');
    await h.press('Cancel');assert.doesNotMatch(h.html(),/First name/);
  }
  for(const props of [{party:{...person,status:'merged'}},{party:person,writable:false},{party:{partyId,status:'active'}}])
    assert.equal(harness('details',props,()=>({})).html(),'');
});

test('each contact offers actions named with its value, by state',()=>{
  const row=(changes,writable=true)=>harness('contacts',{partyId,contact:{...contact,...changes},writable},()=>({}));
  const offers=(changes,writable)=>{const h=row(changes,writable);
    return ['Correct','Make main','Retire','Use again'].filter(label=>h.button(label+' '+(changes.displayValue||contact.displayValue)));};
  assert.deepEqual(offers({}),['Correct','Make main','Retire']);
  assert.deepEqual(offers({displayValue:'main@example.invalid',isPrimary:true}),['Correct','Retire']);
  assert.deepEqual(offers({displayValue:'old@example.invalid',status:'retired'}),['Use again']);
  assert.deepEqual(offers({status:'retired',importRetiredAt:'2026-01-01T00:00:00Z'}),[]);
  assert.deepEqual(offers({},false),[]);
});

test('correcting a contact with an earlier yes says to ask again, then shows the reloaded list',async()=>{
  const next=[{...contact,displayValue:'new@example.invalid',version:3}];
  const h=harness('contacts',{partyId,contact},(url,options)=>options.method==='PATCH'?{contact:next[0],consentWasGiven:true}:{contacts:next});
  await h.press('Correct ada@example.invalid');assert.equal(h.field('value').props.value,'ada@example.invalid');assert.match(h.html(),/Do not type the old value here\./);
  h.change('reason',why);await h.submit();assert.match(h.html(),/Nothing changed\./);assert.equal(h.calls.length,0);
  h.change('value','new@example.invalid');await h.submit();
  assert.deepEqual(h.calls[0],{url:'/crm/contacts/'+contactId,method:'PATCH',body:{expectedVersion:2,reason:why,action:'correct',value:'new@example.invalid'}});
  assert.equal(h.calls[1].url,'/crm/parties/'+partyId+'/contacts?limit=100');assert.deepEqual(h.saved[0],next);
  assert.match(h.html(),/Changes saved\. They agreed for the old one\. Ask again for the new one\./);
});

test('retire asks for a reason only, and a taken address is shown without losing the input',async()=>{
  const h=harness('contacts',{partyId,contact},()=>{throw apiError(409,'This email is already on another record.');});
  await h.press('Retire ada@example.invalid');assert.equal(h.field('value'),undefined);
  await h.submit();assert.match(h.html(),/Give a reason of at least 10 characters\./);
  h.change('reason',why);await h.submit();
  assert.deepEqual(h.calls[0].body,{expectedVersion:2,reason:why,action:'retire'});
  assert.match(h.html(),/already on another record/);assert.equal(h.field('reason').props.value,why);
  await h.press('Cancel');assert.equal(h.field('reason'),undefined);
});

function workspace(handler,{synthetic,...overrides}={}){
  const calls=[];let index;const slots=[];
  const client={synthetic,async request(url,options={}){calls.push({url,...options});return handler(url,options);}};
  const mock={...React,useState(initial){const i=index++;if(!(i in slots))slots[i]=typeof initial==='function'?initial():initial;
    return [slots[i],value=>{slots[i]=typeof value==='function'?value(slots[i]):value;}];},
    useRef(value){return slots[index++]??={current:value};},useEffect(){index++;},useMemo(fn){index++;return fn();}};
  const code=transformSync(readFileSync(new URL('../src/production/RelationshipWorkspace.jsx',import.meta.url),'utf8'),{loader:'jsx',format:'cjs'}).code,module={exports:{}};
  new Function('require','exports','module',code)(dependency=>{
    if(dependency==='react')return mock;
    if(dependency==='./taskDateTime.js')return taskDates;
    return {__esModule:true,default:()=>null};
  },module.exports,module);
  const props={client,party:person,writable:true,initialRecord:person,initialSubject:{},initialMembers:[],initialContacts:[{...contact,isPrimary:true}],...overrides};
  const render=()=>{index=0;return module.exports.default(props);};
  const list=()=>renderToStaticMarkup(elements(render(),node=>node.type==='ul'&&node.props['aria-label']==='Saved contacts')[0]);
  const add=async()=>{openForms(render(),'contact');await elements(render(),node=>node.type==='form'&&node.props['aria-label']==='Add contact')[0].props.onSubmit({preventDefault(){}});await flush();};
  return {calls,add,list,html:()=>renderToStaticMarkup(render())};
}
const added={...contact,contactId:'new',displayValue:'new@example.invalid',isPrimary:true,version:1};

test('adding a main contact reads the list again, so only one is shown as main',async()=>{
  const saved=[added,{...contact,isPrimary:false,version:3}];
  const h=workspace((url,options)=>options.method==='POST'?{contact:added}:{contacts:saved});
  await h.add();
  assert.equal(h.calls[1]?.url,'/crm/parties/'+partyId+'/contacts?limit=100');
  assert.equal(h.list().match(/· Main/g).length,1);assert.match(h.list(),/new@example\.invalid<\/span> · Main/);
});

test('a failed re-read keeps the added contact and still says it was added',async()=>{
  const h=workspace((url,options)=>{if(options.method==='POST')return {contact:added};throw apiError(0,'offline','NETWORK_ERROR');});
  await h.add();
  assert.equal(h.calls.length,2);
  assert.match(h.list(),/new@example\.invalid/);assert.match(h.list(),/ada@example\.invalid/);
  assert.match(h.html(),/Contact added\./);assert.doesNotMatch(h.html(),/offline/);
});

test('correcting an email says beforehand to ask again; other types and actions do not',async()=>{
  const line=/If they agreed to emails at the old address, ask again for the new one\./;
  const email=harness('contacts',{partyId,contact},()=>({}));
  await email.press('Correct ada@example.invalid');assert.match(email.html(),line);
  await email.press('Cancel');await email.press('Retire ada@example.invalid');assert.doesNotMatch(email.html(),line);
  const phone=harness('contacts',{partyId,contact:{...contact,type:'phone',displayValue:'+1 555 0100'}},()=>({}));
  await phone.press('Correct +1 555 0100');assert.doesNotMatch(phone.html(),line);
});

const STALE='Someone changed this record. Reload to see the saved details.';
test('reload is offered only when someone else changed the record',async()=>{
  for(const [message,offered] of [[STALE,true],['This email is already on another record.',false],['This record came from a reversed import and cannot be changed.',false]]){
    const h=harness('contacts',{partyId,contact},()=>{throw apiError(409,message);});
    await h.press('Retire ada@example.invalid');h.change('reason',why);await h.submit();
    assert.equal(Boolean(h.button('Reload saved details')),offered,message);
    const d=harness('details',{party:person},()=>{throw apiError(409,message);});
    await d.press('Edit details');d.change('firstName','Zed');d.change('reason',why);await d.submit();
    assert.equal(Boolean(d.button('Reload saved details')),offered,message);
  }
});

test('reloading a contact keeps the typed values and focuses the first field',async()=>{
  const h=harness('contacts',{partyId,contact},(url,options)=>{if(options.method==='PATCH')throw apiError(409,STALE);return {contacts:[{...contact,version:7}]};});
  h.watch();await h.press('Correct ada@example.invalid');h.change('value','typed@example.invalid');h.change('reason',why);await h.submit();
  h.render();h.focused.length=0;await h.press('Reload saved details');h.render();
  assert.equal(h.field('value').props.value,'typed@example.invalid');assert.equal(h.field('reason').props.value,why);
  assert.deepEqual(h.focused,['form input, form textarea']);
});

test('reloading a contact that is gone moves focus to the record heading',async()=>{
  const h=harness('contacts',{partyId,contact},(url,options)=>{if(options.method==='PATCH')throw apiError(409,STALE);return {contacts:[]};});
  h.watch();await h.press('Retire ada@example.invalid');h.change('reason',why);await h.submit();
  h.render();h.focused.length=0;await h.press('Reload saved details');
  assert.deepEqual(h.focused,['article h2']);
});

test('making an email main says what ends before saving',async()=>{
  const line=/Marketing uses the main address\. Permission given for the old main address ends\./;
  const email=harness('contacts',{partyId,contact},()=>({}));
  await email.press('Make main ada@example.invalid');assert.match(email.html(),line);
  const phone=harness('contacts',{partyId,contact:{...contact,type:'phone',displayValue:'+1 555 0100'}},()=>({}));
  await phone.press('Make main +1 555 0100');assert.doesNotMatch(phone.html(),line);
});

test('the demo list keeps its original rows without the new labels',()=>{
  const rows=[{...contact,isPrimary:true},{...contact,contactId:'r',displayValue:'r@example.invalid',status:'retired'}];
  const real=workspace(()=>({}),{initialContacts:rows}),demo=workspace(()=>({}),{initialContacts:rows,synthetic:true});
  assert.match(real.list(),/· Main/);assert.match(real.list(),/· Retired/);
  assert.doesNotMatch(demo.list(),/· Main|· Retired/);
});

const survivorId='30000000-0000-4000-8000-000000000009';
const merged=()=>Object.assign(apiError(409,'This record was merged into another one.','PARTY_MERGED'),{survivorPartyId:survivorId});
const survivorAnchor=new RegExp(`<a href="/\\?view=people&amp;id=${survivorId}" target="_blank" rel="noopener">Open the current record \\(opens in a new tab\\)</a>`);

test('a save refused because the record was merged offers the current record, keeps the typing and clears on the next save',async()=>{
  for(const [name,props,open,field,typed] of [
    ['details',{party:person},h=>h.press('Edit details'),'firstName','Adah'],
    ['contacts',{partyId,contact},h=>h.press('Correct ada@example.invalid'),'value','new@example.invalid']]){
    let tries=0;const h=harness(name,props,()=>{throw ++tries===1?merged():apiError(503,'down');});
    await open(h);h.change(field,typed);h.change('reason',why);await h.submit();
    assert.match(h.html(),/This record was merged into another one\./,name);assert.match(h.html(),survivorAnchor,name);
    h.change('reason',why+'!');assert.match(h.html(),survivorAnchor,name+' stays while typing');
    assert.equal(h.field(field).props.value,typed,name);
    await h.submit();assert.doesNotMatch(h.html(),/Open the current record/,name);assert.equal(h.field(field).props.value,typed,name);
  }
});
