import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {zonedTime} from '../src/production/workspaceTime.js';
import {renderToStaticMarkup} from 'react-dom/server';
import {createMarketingApi,decisionCommand,decisionsFor,verifyDecision} from '../src/production/MarketingApi.js';
import {declined,saysNotSent,saysStillUnconfirmed} from './declined-support.js';

function component(react=React,source='MarketingWorkspace'){
 const entry=fileURLToPath(new URL('../src/production/'+source+'.jsx',import.meta.url));
 const result=buildSync({entryPoints:[entry],write:false,platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react']});
 const module={exports:{}};
 new Function('require','module','exports',result.outputFiles[0].text)(id=>{assert.equal(id,'react');return react;},module,module.exports);
 return module.exports;
}
const contactId=randomUUID(),partyId=randomUUID(),actorIdentityId=randomUUID();
const access={role:'owner',admin:true,writable:true};
const contact={contactId,partyId,partyName:'Lee & Morgan',email:'lee+news@example.test',contactVersion:2,partyVersion:4,primary:true,active:true,
 version:0,consent:'unknown',suppressed:false,eligible:false};
const granted={...contact,version:1,consent:'granted',eligible:true};
const suppressed={...contact,version:2,consent:'withdrawn',suppressed:true};
const released={...suppressed,version:3,suppressed:false};
const reason='Reference #42';
const stamp='2026-04-01T10:00:00.000Z';
const event=(version,action)=>({version,contactVersion:2,action,actorIdentityId,at:stamp,reason});
const detail=(row=contact,events=[])=>({contact:row,events,page:1,hasMore:false});
const listing=(...contacts)=>({contacts,page:1,hasMore:false});
const history=[event(3,'release'),event(2,'suppress'),event(1,'grant')];
const receipt=(body,patch={})=>({requestId:body.requestId,contactId,version:body.expectedVersion+1,action:body.action,replayed:false,...patch});
const base='/marketing/contacts';
const tick=()=>new Promise(done=>setImmediate(done));
const fail=status=>{throw Object.assign(new Error('private diagnostic'),{status});};
const render=(name,props)=>renderToStaticMarkup(React.createElement(component()[name],props));
function find(node,predicate){
 if(!React.isValidElement(node))return;
 if(predicate(node))return node;
 for(const child of React.Children.toArray(node.props.children)){const hit=find(child,predicate);if(hit)return hit;}
}
function setup(name,reply,props={},source){
 const state=[],calls=[],effects=[];
 let i=0;
 const Component=component({...React,
  useState(v){const k=i++;if(!(k in state))state[k]=typeof v==='function'?v():v;return [state[k],n=>state[k]=typeof n==='function'?n(state[k]):n];},
  useRef(v){return state[i++]??={current:v};},useEffect(fn){effects.push(fn);},useMemo(fn){return fn();}},source)[name];
 const client={request:async(path,options)=>{calls.push({path,...options});return reply(path,options,calls.length);}};
 const tree=()=>{i=0;effects.length=0;return Component({client,access,...props});};
 const click=label=>{
  const el=find(tree(),n=>n.type==='button'&&(n.props.children===label||n.props['aria-label']===label));
  assert.ok(el,label);assert.ok(!el.props.disabled);return el.props.onClick();
 };
 const mount=async()=>{tree();const cleanup=effects[0]();await tick();return cleanup;};
 return {calls,tree,click,mount,html:()=>renderToStaticMarkup(tree()),submit:()=>find(tree(),n=>n.type==='form').props.onSubmit({preventDefault(){}})};
}





test('Marketing is staff readable; only writable admins and owners have decisions',()=>{
 for(const role of ['viewer','helper','unknown']){
  const html=render('default',{client:{},access:{...access,role}});
  assert.doesNotMatch(html,/Email permissions|Find a contact|Review permission/);
 }
 for(const options of [{writable:false},{admin:false},{role:'staff'},{role:'viewer'},{role:'helper'}]){
  const permissions={...access,...options};
  assert.deepEqual(decisionsFor(contact,permissions),[]);
  assert.throws(()=>decisionCommand(contact,permissions,'grant',reason));
 }
 assert.deepEqual(decisionsFor(contact,{...access,role:'admin'}),['grant','withdraw','suppress']);
 const first=component().default({client:{},access});
 const next=component().default({client:{},access:{...access}});
 assert.equal(first.key,next.key);
 assert.notEqual(first.key,component().default({client:{},access:{...access,writable:false}}).key);
});
test('the decision matrix preserves suppression and handles inactive, secondary and never-consented addresses',()=>{
 const allowed=row=>decisionsFor(row,access);
 assert.deepEqual(allowed(granted),['withdraw','suppress']);
 assert.deepEqual(allowed(suppressed),['release']);
 assert.deepEqual(allowed({...suppressed,active:false}),[]);
 assert.deepEqual(allowed({...suppressed,primary:false}),['release']);
 assert.deepEqual(allowed(released),['grant','suppress']);
 for(const patch of [{active:false},{primary:false}]){
  assert.deepEqual(allowed({...contact,...patch}),['withdraw','suppress']);
  assert.deepEqual(allowed({...released,...patch}),['suppress']);
 }
 assert.throws(()=>decisionCommand(suppressed,access,'grant',reason));
 assert.throws(()=>decisionCommand(granted,access,'grant',reason));
});
test('the exact address ID and all source versions are bound without echoing private fields',()=>{
 const c=decisionCommand(contact,access,'grant','  '+reason+'  ');
 assert.equal(c.path,base+'/'+contactId+'/decisions');
 assert.deepEqual(c.body,{requestId:c.body.requestId,expectedVersion:0,partyVersion:4,contactVersion:2,action:'grant',reason});
 for(const value of ['ab',' ','line\ntwo','x'.repeat(501),'bad\u202elabel'])assert.throws(()=>decisionCommand(contact,access,'grant',value));
});
test('literal search encodes plus signs, percent and underscore; distinct contacts are not collapsed by address',async()=>{
 const paths=[],other={...contact,contactId:randomUUID(),primary:false};
 const api=createMarketingApi({request:async path=>{paths.push(path);return {...listing(contact,other),page:3};}});
 const data=await api.list('  lee+news%_  ',3);
 assert.equal(paths[0],base+'?q=lee%2Bnews%25_&page=3');assert.equal(data.contacts.length,2);
 for(const q of ['x'.repeat(321),'two\nlines'])await assert.rejects(api.list(q,1));
 assert.equal(paths.length,1);
});
test('inconsistent eligibility, foreign IDs and incomplete page histories fail closed',async()=>{
 const api=reply=>createMarketingApi({request:async()=>reply});
 for(const reply of [listing(contact,contact),listing({...contact,eligible:true}),listing({...granted,active:false}),
  listing({...granted,primary:false}),listing({...granted,suppressed:true}),listing({...suppressed,consent:'unknown'}),
  listing({...contact,contactVersion:0}),{...listing(contact),hasMore:true},listing({...contact,version:-1})]){
  await assert.rejects(api(reply).list('',1));
 }
 for(const reply of [detail({...contact,contactId:randomUUID()}),detail(granted),detail(granted,[event(1,'suppress')]),
  detail(released,history.slice(1)),detail(released,[...history].reverse()),detail(granted,[{...history[2],actorIdentityId:null}])]){
  await assert.rejects(api(reply).detail(contactId,1));
 }
 const edited={...granted,contactVersion:3,consent:'unknown',eligible:false};
 assert.equal((await api(detail(edited,[history[2]])).detail(contactId,1)).contact.consent,'unknown');
});
test('an unrelated receipt cannot succeed; replay after a later withdrawal preserves current state',async()=>{
 const c=decisionCommand(contact,access,'grant',reason);
 for(const patch of [{requestId:randomUUID()},{contactId:randomUUID()},{version:4},{action:'suppress'},{replayed:null}]){
  await assert.rejects(createMarketingApi({request:async()=>receipt(c.body,patch)}).save(c));
 }
 assert.throws(()=>verifyDecision(detail(contact),c,receipt(c.body)));
 assert.throws(()=>verifyDecision(detail(granted,[event(1,'withdraw')]),c,receipt(c.body)));
 assert.match(verifyDecision(detail(released,history),c,receipt(c.body,{replayed:true})),/newer/i);
});
test('staff see escaped evidence, current status and identifiers with no write controls',async()=>{
 const entry={...history[2],reason:'<img src=x onerror=alert(1)>'};
 const h=setup('MarketingSession',path=>path.includes('?q=')?listing(granted):detail(granted,[entry]),{access:{...access,role:'staff'}});
 await h.mount();await h.click('Review permission');const html=h.html();
 assert.doesNotMatch(html,/Sending is disabled/);assert.match(html,/Eligible for planning/);assert.match(html,/&lt;img/);
 assert.ok(html.includes(contactId)&&html.includes(actorIdentityId));assert.doesNotMatch(html,/<img|Suppress email|Withdraw consent|Record consent/);
});
test('new searches discard older data and unmount aborts in-flight reads',async()=>{
 let finish;const delayed=new Promise(done=>{finish=done;});
 const h=setup('MarketingSession',(path,opts,n)=>n===1?listing(contact):n===2?delayed:listing());
 const leave=await h.mount();
 const type=value=>find(h.tree(),n=>n.type==='input').props.onChange({target:{value}});
 type('lee+news');const pending=h.submit();type('next');await h.submit();
 finish(listing(contact));await pending;assert.ok(h.calls[1].signal.aborted);assert.match(h.html(),/No matching/);
 assert.doesNotMatch(h.html(),/example.test/);leave();
});
test('both contact results and decision history page beyond 25 without losing the search',async()=>{
 const contacts=Array.from({length:25},()=>({...contact,contactId:randomUUID()}));
 const row={...granted,version:26};
 const events=Array.from({length:26},(_,i)=>event(26-i,i%2?'withdraw':'grant'));
 const h=setup('MarketingSession',(path,options,n)=>[
  listing(),{contacts,page:1,hasMore:true},{...listing(row),page:2},
  {...detail(row,events.slice(0,25)),hasMore:true},{...detail(row,events.slice(25)),page:2},{...listing(row),page:2}
 ][n-1]);
 await h.mount();find(h.tree(),n=>n.type==='input').props.onChange({target:{value:'Lee'}});
 await h.submit();await h.click('Next contacts');await h.click('Review permission');await h.click('Older decisions');
 assert.equal(h.calls[4].path,base+'/'+contactId+'?page=2');await h.click('Back to contacts');
 assert.equal(h.calls[5].path,base+'?q=Lee&page=2');
});
test('unknown outcomes and malformed replies keep an exact request through retry',async()=>{
 const saved=[];
 const h=setup('DecisionDialog',(path,{body},n)=>n===1?fail(0):receipt(body,n===2?{version:4}:{replayed:true}),
  {contact:granted,action:'suppress',onSaved:(command,result)=>saved.push(result)});
 find(h.tree(),n=>n.props.name==='reason').props.onChange({target:{value:reason}});
 await h.submit();assert.match(h.html(),/Save unconfirmed/);await h.submit();assert.match(h.html(),/Retry save/);
 await h.submit();assert.equal(saved.length,1);assert.ok(h.calls.every(c=>c.body===h.calls[0].body));
});
test('a failed refresh after acceptance retries only the read and shows the latest decision',async()=>{
 const h=setup('MarketingSession',(path,options,n)=>n===1?listing(contact):n===2?detail():n===3?fail(503):detail(granted,[event(1,'grant')]));
 await h.mount();await h.click('Review permission');h.click('Record consent');
 const c=decisionCommand(contact,access,'grant',reason);
 await find(h.tree(),n=>n.type.name==='DecisionDialog').props.onSaved(c,receipt(c.body));
 assert.match(h.html(),/accepted/);assert.doesNotMatch(h.html(),/Record consent/);
 await h.click('Reload');assert.match(h.html(),/Eligible for planning/);assert.ok(h.calls.every(c=>!c.method));
});
test('stale changes and access refusal drop old addresses and never echo private diagnostics',async()=>{
 for(const status of [403,404,409]){
  const h=setup('MarketingSession',(path,options,n)=>n===1?listing(contact):detail());
  await h.mount();await h.click('Review permission');h.click('Record consent');
  const {client,...props}=find(h.tree(),n=>n.type.name==='DecisionDialog').props;
  const dialog=setup('DecisionDialog',()=>fail(status),props);
  find(dialog.tree(),n=>n.props.name==='reason').props.onChange({target:{value:reason}});await dialog.submit();
  assert.match(h.html(),status===403?/Sign out and sign in again/:/role="alert"/);
  assert.doesNotMatch(h.html(),/Record consent|example.test|private diagnostic/);
 }
});

test('a refusal written for the reader stays on the form with the typed reason',async()=>{
 const sentence='This person is marked do not contact. Allow contact again on their record before recording a yes.';
 const h=setup('MarketingSession',(path,options,n)=>n===1?listing(contact):detail());
 await h.mount();await h.click('Review permission');h.click('Record consent');
 const {client,...props}=find(h.tree(),n=>n.type.name==='DecisionDialog').props,refused=[];
 const dialog=setup('DecisionDialog',()=>{throw Object.assign(new Error(sentence),{status:409,code:'CONFLICT_REFUSED'});},{...props,onRefused:status=>refused.push(status)});
 find(dialog.tree(),n=>n.props.name==='reason').props.onChange({target:{value:reason}});await dialog.submit();
 assert.ok(dialog.html().includes(sentence));assert.ok(dialog.html().includes('value="'+reason+'"'));assert.deepEqual(refused,[]);
});

test('a grant for an earlier CRM contact version cannot be presented as current permission',async()=>{
 const revised={...contact,version:1,email:'current@example.test',contactVersion:3};
 const prior={...history[2],email:'previous@example.test'};
 const h=setup('MarketingSession',(path,opts,n)=>n===1?listing(revised):detail(revised,[prior]));
 await h.mount();await h.click('Review permission');
 const html=h.html();assert.match(html,/Earlier contact version/);assert.match(html,/does not apply to the current contact version/);
 assert.match(html,/current@example.test/);assert.doesNotMatch(html,/previous@example.test/);
 assert.match(html,/Not eligible for planning/);
 for(const response of [detail({...revised,consent:'granted',eligible:true},[prior]),detail(revised,[{...prior,contactVersion:null}])]){
  await assert.rejects(createMarketingApi({request:async()=>response}).detail(contactId,1));
 }
});

test('keeping an interrupted decision hides all navigation and recovers precisely the selected contact and reason',async()=>{
 const h=setup('MarketingSession',(path,opts,n)=>n===1?listing(granted):n===2?detail(granted,[history[2]]):detail(suppressed,history.slice(1)));
 await h.mount();await h.click('Review permission');h.click('Suppress email');
 const form=reply=>{
  const {client,...props}=find(h.tree(),n=>n.type.name==='DecisionDialog').props;
  return setup('DecisionDialog',reply,props);
 };
 let finish;
 const original=form(()=>new Promise(resolve=>{finish=resolve;}));
 find(original.tree(),n=>n.props.name==='reason').props.onChange({target:{value:reason}});
 const sending=original.submit(),request=original.calls[0];original.click('Keep for retry');
 assert.ok(request.signal.aborted);finish(receipt(request.body));await sending;
 assert.doesNotMatch(h.html(),/Back to contacts|Refresh permission|Suppress email/);assert.match(h.html(),/Resume save/);
 h.click('Resume save');const retry=form((path,{body})=>receipt(body,{replayed:true}));
 assert.ok(retry.html().includes(contactId)&&retry.html().includes(reason));
 await retry.submit();await tick();assert.equal(request.body,retry.calls[0].body);assert.match(h.html(),/Release suppression/);
});
test('changes while paging history require a new first page before another decision',async()=>{
 const recent=Array.from({length:25},(_,i)=>event(26-i,i%2?'withdraw':'grant'));
 const row={...granted,version:26};
 const newer={...released,version:27};
 const h=setup('MarketingSession',(path,opts,n)=>n===1?listing(row):n===2?
  {...detail(row,recent),hasMore:true}:n===3?
  {...detail(newer,[event(2,'grant'),event(1,'withdraw')]),page:2}:
  {...detail(newer,[event(27,'withdraw'),...recent.slice(0,24)]),hasMore:true});
 await h.mount();await h.click('Review permission');await h.click('Older decisions');
 assert.match(h.html(),/Decision history changed/);assert.doesNotMatch(h.html(),/Suppress email/);
 await h.click('Reload');assert.equal(h.calls[3].path,base+'/'+contactId+'?page=1');
 assert.match(h.html(),/Record consent/);
});

test('decision times read in the workspace time zone and language',async()=>{
 for(const [timeZone,locale] of [['America/Los_Angeles','de-DE'],['Pacific/Auckland','en-GB']]){
  const h=setup('MarketingSession',path=>path.includes('?q=')?listing(granted):detail(granted,[history[2]]),{access:{...access,timeZone,locale}});
  await h.mount();await h.click('Review permission');const html=h.html();
  assert.ok(html.includes(zonedTime(stamp,timeZone,locale)),timeZone);assert.doesNotMatch(html,/ UTC/);
 }
});
test('decision history shows a donor’s or recipient’s own choice, not the member the row was filed under',async()=>{
 for(const [chosenBy,shown] of [['donor',/Recorded by the donor/],['recipient',/Recorded by the recipient/]]){
  const h=setup('MarketingSession',path=>path.includes('?q=')?listing(granted):detail(granted,[{...history[2],chosenBy}]));
  await h.mount();await h.click('Review permission');
  const html=h.html();assert.match(html,shown);assert.ok(!html.includes(actorIdentityId));
 }
});
test('a decision not sent because confirmation was cancelled is not called unconfirmed until it is a retry',async()=>{
 const open=reply=>{const h=setup('DecisionDialog',reply,{contact:granted,action:'suppress',onSaved(){}});
  find(h.tree(),n=>n.props.name==='reason').props.onChange({target:{value:reason}});return h;};
 const h=open(declined);await h.submit();saysNotSent(h.html());
 const lost=open((path,options,n)=>n===1?fail(0):declined());
 await lost.submit();await lost.submit();saysStillUnconfirmed(lost.html());assert.match(lost.html(),/Retry save/);
});
