import test from 'node:test';
import {isSalesCurrency} from '../shared/salesMoney.js';
import {formatMoney} from '../src/production/fundraisingMoney.js';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {productionApi,productionRequest,hasProductionCsrf,setProductionCsrf,clearProductionSession,subscribeProductionSession,ProductionApiError} from '../src/production/productionApi.js';
import {wordingModules} from './wording-test-support.js';

const root=new URL('../',import.meta.url);
const source=path=>readFileSync(new URL(path,root),'utf8');
import * as workspaceTime from '../src/production/workspaceTime.js';
import {loadFocusModule} from './load-focus-module.js';
function component(path){
 const module={exports:{}},code=transformSync(source(path),{loader:'jsx',format:'cjs'}).code;
 const require=id=>id==='./loadFocus.js'?loadFocusModule(React):id.endsWith('salesMoney.js')?{isSalesCurrency}:id==='./fundraisingMoney.js'?{formatMoney}:id==='./workspaceTime.js'?workspaceTime:id==='react'?React:id.endsWith('.css')?{}:wordingModules[id]||{__esModule:true,default:()=>null};
 new Function('require','module','exports',code)(require,module,module.exports);
 return module.exports;
}
function statefulComponent(path,dependencies={}){let index=0,state=[],effects=[];const mock={...React,useState(initial){const i=index++;if(!(i in state))state[i]=typeof initial==='function'?initial():initial;return [state[i],value=>state[i]=typeof value==='function'?value(state[i]):value];},useRef(initial){const i=index++;return state[i]??=({current:initial});},useEffect(fn){index++;effects.push(fn);},useMemo(fn,deps){
 const i=index++,old=state[i];
 if(!deps||!old||old.deps?.length!==deps.length||deps.some((item,j)=>!Object.is(old.deps[j],item)))state[i]={deps,value:fn()};
 return state[i].value;
},lazy(){return()=>null;}};const module={exports:{}},code=transformSync(source(path),{loader:'jsx',format:'cjs'}).code,require=id=>id==='./loadFocus.js'?loadFocusModule(mock):id==='react'?mock:id.endsWith('.css')?{}:dependencies[id]||wordingModules[id]||{__esModule:true,default:()=>null};new Function('require','module','exports',code)(require,module,module.exports);return {render(props){index=0;effects=[];return module.exports.default(props);},effects:()=>effects};}
const findNode=(node,predicate)=>{if(!node||typeof node!=='object')return null;if(predicate(node))return node;for(const child of React.Children.toArray(node.props?.children)){const found=findNode(child,predicate);if(found)return found;}return null;};
const workspaceModule=component('src/production/CrmWorkspace.jsx'),CrmWorkspace=workspaceModule.default,{navigationForModules,groupNavigation}=workspaceModule;
const PipelineBoard=component('src/production/PipelineBoard.jsx').default;
const RecordTimeline=component('src/production/RecordTimeline.jsx').default;
const reportsModule=component('src/production/ReportsWorkspace.jsx'),ReportsWorkspace=reportsModule.default,{createImportReview}=reportsModule;
const identity={identityId:'11111111-1111-4111-8111-111111111111',displayName:'Avery Chen'};
const membership={membershipId:'22222222-2222-4222-8222-222222222222',tenantId:'33333333-3333-4333-8333-333333333333',role:'staff'};
const modules=[
 {code:'core',name:'Core CRM',state:'enabled',capabilities:{read:true,write:true,export:true}},
 {code:'sales',name:'Sales',state:'suspended',capabilities:{read:true,write:false,export:true}},
 {code:'automation',name:'Automation',state:'disabled',capabilities:{read:false,write:false,export:false}}
];

test('production API keeps CSRF in memory, sends it on writes, and returns typed safe errors',async()=>{
 const original=global.fetch,calls=[];
 global.fetch=async(url,options)=>{calls.push([url,options]);return new Response(JSON.stringify({error:'Record changed',code:'CONFLICT'}),{status:409,headers:{'Content-Type':'application/json'}});};
 try{
  setProductionCsrf('memory-only-csrf');
  await assert.rejects(()=>productionRequest('/crm/parties/x',{method:'PATCH',body:{expectedVersion:1}}),error=>{
   assert.ok(error instanceof ProductionApiError);assert.equal(error.status,409);assert.equal(error.code,'CONFLICT');return true;
  });
  assert.equal(calls[0][0],'/api/crm/parties/x');
  assert.equal(calls[0][1].credentials,'same-origin');
  assert.equal(calls[0][1].headers['X-CSRF-Token'],'memory-only-csrf');
  assert.equal(calls[0][1].headers.Authorization,undefined);
  clearProductionSession();
 }finally{global.fetch=original;}
});

test('a central 401 signal clears CSRF and tells the app to discard cached customer state',async()=>{
 const original=global.fetch,events=[],unsubscribe=subscribeProductionSession(event=>events.push(event));
 global.fetch=async()=>new Response(JSON.stringify({error:'Session expired',code:'AUTHENTICATION_REQUIRED'}),{status:401,headers:{'Content-Type':'application/json'}});
 try{setProductionCsrf('secret');await assert.rejects(()=>productionRequest('/crm/parties'));assert.deepEqual(events,[{type:'expired'}]);}
 finally{unsubscribe();global.fetch=original;clearProductionSession();}
});

test('a refusal of a request sent under an earlier session does not end the current one',async()=>{
 const original=global.fetch,events=[],unsubscribe=subscribeProductionSession(event=>events.push(event));let answer;
 global.fetch=()=>new Promise(resolve=>{answer=resolve;});
 try{
  setProductionCsrf('first-workspace');const late=productionRequest('/modules');
  setProductionCsrf('second-workspace');
  answer(new Response('{}',{status:401,headers:{'Content-Type':'application/json'}}));
  await assert.rejects(late,{status:401});
  assert.deepEqual(events,[]);assert.equal(hasProductionCsrf(),true);
 }finally{global.fetch=original;unsubscribe();clearProductionSession();}
});

test('ProductionApp unmounts cached customer UI and renders session-expired sign-in on central 401',async()=>{
 let expire,cleared=0;const client={synthetic:false,restore:async()=>({identity,membership,csrfToken:'csrf'}),request:async path=>path==='/auth/tenants'?{memberships:[membership]}:{modules},clear:()=>cleared++,subscribeSession:listener=>(expire=listener,()=>{})};
 const Cached=({session})=>React.createElement('div',null,`Cached customer: ${session.identity.displayName}`),h=statefulComponent('src/production/ProductionApp.jsx',{'./productionApi.js':{__esModule:true,productionApi:client},'./CrmWorkspace.jsx':{__esModule:true,default:Cached}});
 h.render({client});const boot=h.effects()[0],subscribe=h.effects()[1];boot();subscribe();await new Promise(resolve=>setTimeout(resolve,0));
 assert.match(renderToStaticMarkup(h.render({client})),/Cached customer: Avery Chen/);
 expire({type:'expired'});const expired=renderToStaticMarkup(h.render({client}));
 assert.match(expired,/Your session expired/);assert.doesNotMatch(expired,/Avery Chen|Cached customer/);assert.equal(cleared,1);
});

test('Service cases allow staff work while respecting disabled and suspended capabilities',()=>{
 const core={code:'core',state:'enabled',capabilities:['read','write']},service={...core,code:'service'};
 const find=(rows,role='staff')=>navigationForModules(rows,role).find(item=>item.key==='service');
 assert.equal(find([service]),undefined);
 assert.equal(find([core]),undefined);
 for(const role of ['viewer','helper','unknown'])assert.equal(find([core,service],role),undefined);
 assert.equal(find([core,service],'staff').writable,true);
 assert.equal(find([core,service],'owner').writable,true);
 assert.equal(find([core,{...service,state:'disabled'}]),undefined);
 assert.equal(find([core,{...service,state:'suspended'}]).readOnly,true);
 assert.equal(find([core,{...service,capabilities:['read']}]).readOnly,true);
 assert.equal(find([{...core,capabilities:['read']},service]).readOnly,true);
});

test('priorities require active Core and Intelligence access and opt-in is administrative',()=>{
 const core={code:'core',state:'enabled',capabilities:['read','write']},intel={...core,code:'intelligence'};
 const find=(rows,role='admin')=>navigationForModules(rows,role).find(item=>item.key==='intelligence');
 assert.equal(find([intel]),undefined);
 assert.equal(find([core]),undefined);
 for(const role of ['viewer','helper','unknown'])assert.equal(find([core,intel],role),undefined);
 assert.equal(find([core,intel],'admin').writable,true);
 assert.equal(find([core,intel],'owner').writable,true);
 assert.equal(find([core,intel],'staff').writable,false);
 for(const state of ['suspended','disabled'])assert.equal(find([core,{...intel,state}]),undefined);
 assert.equal(find([core,{...intel,capabilities:['read']}]).writable,false);
 assert.equal(find([{...core,capabilities:['read']},intel]).writable,false);
});

test('Payments stays private to administrators with current access',()=>{
 const core={code:'core',state:'enabled',capabilities:['read','write']},payments={...core,code:'payments'};
 const find=(rows,role='admin')=>navigationForModules(rows,role).find(item=>item.key==='payments');
 assert.equal(find([payments]),undefined);
 assert.equal(find([core]),undefined);
 for(const role of ['staff','viewer','helper','unknown'])assert.equal(find([core,payments],role),undefined);
 assert.equal(find([core,payments],'admin').writable,true);
 assert.equal(find([core,payments],'owner').writable,true);
 assert.equal(find([core,{...payments,state:'disabled'}]),undefined);
 assert.equal(find([core,{...payments,state:'suspended'}]).readOnly,true);
 assert.equal(find([core,{...payments,capabilities:['read']}]).readOnly,true);
 assert.equal(find([{...core,capabilities:['read']},payments]).readOnly,true);
});

test('program membership terms allow staff work while respecting disabled and suspended capabilities',()=>{
 const core={code:'core',state:'enabled',capabilities:['read','write']},membership={...core,code:'membership'};
 const find=(rows,role='staff')=>navigationForModules(rows,role).find(item=>item.key==='membership');
 assert.equal(find([membership]),undefined);
 assert.equal(find([core]),undefined);
 for(const role of ['viewer','helper','unknown'])assert.equal(find([core,membership],role),undefined);
 assert.equal(find([core,membership],'staff').writable,true);
 assert.equal(find([core,membership],'owner').writable,true);
 assert.equal(find([core,{...membership,state:'disabled'}]),undefined);
 assert.equal(find([core,{...membership,state:'suspended'}]).readOnly,true);
 assert.equal(find([core,{...membership,capabilities:['read']}]).readOnly,true);
 assert.equal(find([{...core,capabilities:['read']},membership]).readOnly,true);
});

test('marketing permission history is restricted to enabled roles and the correct write capability',()=>{
 const core={code:'core',state:'enabled',capabilities:['read','write']},marketing={...core,code:'marketing'};
 const find=(rows,role='admin')=>navigationForModules(rows,role).find(item=>item.key==='marketing');
 assert.equal(find([marketing]),undefined);
 assert.equal(find([core]),undefined);
 for(const role of ['viewer','helper','unknown'])assert.equal(find([core,marketing],role),undefined);
 assert.equal(find([core,marketing],'staff').readOnly,true);
 assert.equal(find([core,marketing],'owner').writable,true);
 assert.equal(find([core,marketing]).writable,true);
 assert.equal(find([core,{...marketing,state:'disabled'}]),undefined);
 assert.equal(find([core,{...marketing,state:'suspended'}]).readOnly,true);
 assert.equal(find([core,{...marketing,capabilities:['read']}]).readOnly,true);
 assert.equal(find([{...core,capabilities:['read']},marketing]).readOnly,true);
});

test('Volunteer scheduling requires active Core and respects the current membership and module state',()=>{
 const core={code:'core',state:'enabled',capabilities:['read','write']},volunteer={...core,code:'volunteer'};
 const find=(rows,role='staff')=>navigationForModules(rows,role).find(item=>item.key==='volunteer');
 assert.equal(find([volunteer]),undefined);
 assert.equal(find([core]),undefined);
 assert.equal(find([{...core,state:'suspended'},volunteer]),undefined);
 assert.equal(find([core,volunteer],'helper'),undefined);
 assert.equal(find([core,{...volunteer,state:'disabled'}]),undefined);
 assert.equal(find([core,volunteer]).writable,true);
 assert.equal(find([core,volunteer],'viewer').readOnly,true);
 assert.equal(find([core,{...volunteer,state:'suspended'}]).readOnly,true);
 assert.equal(find([{...core,capabilities:['read']},volunteer]).readOnly,true);
});

test('Events requires an active Core workspace and respects write restrictions',()=>{
 const pack=code=>({code,state:'enabled',capabilities:['read','write']});
 const core=pack('core'),events=pack('events');
 const find=(rows,role='staff')=>navigationForModules(rows,role).find(item=>item.key==='events');
 assert.equal(find([events]),undefined);
 assert.equal(find([{...core,state:'suspended',capabilities:['read']},{...events,state:'suspended',capabilities:['read']}]),undefined);
 assert.equal(find([core,events],'helper'),undefined);
 assert.equal(find([core]),undefined);
 assert.equal(find([core,{...events,state:'disabled'}]),undefined);
 assert.equal(find([core,events]).writable,true);
 const fr=pack('fundraising');
 assert.equal(find([core,events]).fundraisingEnabled,false);
 assert.equal(find([core,events,fr]).fundraisingEnabled,true);
 assert.equal(find([core,events,fr],'viewer').fundraisingEnabled,false);
 assert.equal(find([core,events,{...fr,state:'suspended'}]).fundraisingEnabled,false);
 assert.equal(find([core,events,{...fr,capabilities:['read']}]).fundraisingEnabled,false);
 assert.equal(find([core,{...events,state:'suspended'},fr]).fundraisingEnabled,false);
 assert.equal(find([core,events],'viewer').readOnly,true);
 assert.equal(find([core,{...events,state:'suspended',capabilities:['read']}]).readOnly,true);
 assert.equal(find([{...core,capabilities:['read']},events]).readOnly,true);
});

test('capability navigation keeps suspended sales read-only and removes disabled modules',()=>{
 const navigation=navigationForModules(modules,'staff');
 assert.ok(navigation.some(item=>item.key==='people'&&item.writable));
 assert.ok(navigation.some(item=>item.key==='sales'&&item.readOnly));
 assert.equal(navigation.some(item=>item.key==='automation'),false);
 const viewer=navigationForModules(modules,'viewer');
 assert.ok(viewer.every(item=>item.writable===false));
});

test('navigation groups preserve admitted links and flags, keep stable sections, and retain unknown routes',()=>{
 const entries=['sales','home','grants','people','directory','work','membership','events','volunteer','marketing','service','payments','intelligence','reports','audit','settings','accept-invitation','fundraising','future'].map(key=>({key,readOnly:key==='sales'}));
 const groups=groupNavigation(entries);
 assert.deepEqual(groups.map(group=>[group.label,group.items.map(item=>item.key)]),[
  ['Workspace',['home','people','directory','work']],
  ['Giving & growth',['sales','grants','marketing','fundraising']],
  ['Community',['membership','events','volunteer']],
  ['Operations',['service','payments','intelligence']],
  ['Management',['reports','audit','settings','accept-invitation']],
  ['Other',['future']]
 ]);
 assert.equal(groups[1].items[0],entries[0]);
 assert.deepEqual(groupNavigation([entries[1]]).map(group=>group.label),['Workspace']);
 assert.deepEqual(groupNavigation([]),[]);
});

test('navigation groups render only nonempty authorized sections with accessible labels and active indication',()=>{
 for(const role of ['staff','viewer']){
  const member={...membership,role};
  const html=renderToStaticMarkup(React.createElement(CrmWorkspace,{client:{},session:{identity,membership:member},memberships:[member],modules,initialRoute:'home',initialParties:[]}));
  const nav=html.match(/<nav\b[^>]*>([\s\S]*?)<\/nav>/)[1];
  assert.deepEqual([...nav.matchAll(/role="group" aria-label="([^"]+)"/g)].map(match=>match[1]),['Workspace','Giving &amp; growth','Management']);
  assert.match(nav,/aria-current="page"[^>]*><span>Operating brief<\/span>/);
  assert.match(html,/class="prod-topbar-context"[^>]*aria-label="Current workspace: Operating brief"/);
  assert.match(html,/Current workspace<\/span><strong>Operating brief<\/strong><small>Workspace<\/small>/);
  assert.match(nav,/Sales<\/span>.*?Read-only/);
  assert.doesNotMatch(nav,/Automation|Payments|Intelligence|Workspace settings|Audit log/);
 }
});

test('payment source choices follow current source grants and discard recovery on revocation',()=>{
 const h=statefulComponent('src/production/CrmWorkspace.jsx');
 const member={...membership,role:'owner',version:1};
 const core=modules[0],payments={...core,code:'payments',version:1},gift={...core,code:'fundraising',version:3},dues={...core,code:'membership',version:1};
 const props={initialParties:[],client:{},initialRoute:'payments',session:{identity,membership:member},memberships:[member]};
 const view=(...grants)=>findNode(h.render({...props,modules:[core,payments,...grants]}),el=>el.props?.recoveryRef).props;
 assert.deepEqual(view().sources,{gift:false,dues:false});
 const all=view(gift,dues);
 assert.deepEqual(all.sources,{gift:true,dues:true});
 all.recoveryRef.current={kind:'source'};
 assert.equal(view(gift,dues).recoveryRef.current.kind,'source');
 const revoked=view({...gift,state:'suspended'},dues);
 assert.deepEqual(revoked.sources,{gift:false,dues:true});
 assert.equal(revoked.recoveryRef.current,null);
 assert.deepEqual(view({...gift,capabilities:['read']},{...dues,capabilities:['write']}).sources,{gift:true,dues:false});
});

test('a pending payment follows its workspace without crossing access changes',()=>{
 const h=statefulComponent('src/production/CrmWorkspace.jsx');
 const member={...membership,role:'owner',version:1};
 const payments={...modules[0],code:'payments',version:1};
 const props={initialParties:[],client:{},initialRoute:'payments',session:{identity,membership:member},memberships:[member],modules:[modules[0],payments]};
 const read=changes=>findNode(h.render({...props,...changes}),node=>node.props?.recoveryRef)?.props.recoveryRef;
 const original=read();
 assert.ok(original);
 original.current={requestId:'retry'};
 assert.equal(read().current.requestId,'retry');
 for(const changes of [
  {client:{}},{session:{identity,membership:{...member,membershipId:'other'}}},
  {session:{identity,membership:{...member,version:2}}},{session:{identity,membership:{...member,role:'admin'}}},
  {modules:[modules[0],{...payments,version:2}]},{modules:[modules[0],{...payments,capabilities:['read']}]},
  {modules:[modules[0]]}
 ]){
  const before=read();
  before.current={requestId:'old'};
  assert.equal(read(changes)?.current??null,null);
  assert.equal(read().current,null);
 }
});

test('the workspace identifies organizations without using a raw ID as the primary label',()=>{
 const second={...membership,membershipId:'other-member',tenantId:'44444444-4444-4444-8444-444444444444'};
 const home=(memberships,config)=>renderToStaticMarkup(React.createElement(CrmWorkspace,{
  client:{},session:{identity,membership},memberships,initialParties:[],initialRoute:'home',modules:[{...modules[0],config}]
 }));
 const one=home([membership],{brandingName:'River & Park'});
 assert.match(one,/>River &amp; Park<\/option>/);
 assert.ok(!one.includes(membership.tenantId));
 assert.match(one,/wimblo-gather-48.webp/);
 const multiple=home([membership,{...second,tenantName:'South <Branch>'}]);
 assert.match(multiple,/>Workspace 3333…3333<\/option>/);
 assert.match(multiple,/>South &lt;Branch&gt;<\/option>/);
 const collision=home([membership,{...second,tenantId:'33333333-4444-4444-8444-444444443333'}]);
 assert.ok(collision.includes('>'+membership.tenantId+'</option>'));
 assert.match(home([membership]),/>Current workspace<\/option>/);
});

test('the in-workspace guide describes the first tip without claiming a business action',()=>{
 const html=renderToStaticMarkup(React.createElement(workspaceModule.GuidedTips,{route:'intelligence',dismiss:()=>{}}));
 assert.match(html,/Tip 1 of 3/);
 assert.match(html,/Check that priorities are enabled/);
 assert.match(html,/Next tip/);
 assert.match(html,/Dismiss guide/);
 assert.doesNotMatch(html,/completed|saved|verified/i);
});

test('the guide only suggests permitted work and the preview describes the loaded directory',()=>{
 const party={partyId:'p1',partyType:'person',displayName:'Jules Sample'};
 const render=role=>renderToStaticMarkup(React.createElement(CrmWorkspace,{
  client:{},session:{identity,membership:{...membership,role}},memberships:[membership],
  initialRoute:'home',initialParties:[party],modules:[modules[0],{...modules[0],code:'payments'}]
 }));
 const owner=render('owner'),viewer=render('viewer');
 const staff=renderToStaticMarkup(React.createElement(CrmWorkspace,{
  client:{},session:{identity,membership},memberships:[membership],initialRoute:'home',initialParties:[],
  modules:[modules[0],{...modules[0],code:'marketing'}]
 }));
 assert.match(staff,/Check email permissions/);
 assert.doesNotMatch(staff,/Review a campaign/);
 assert.match(owner,/Choose a task/);
 assert.match(owner,/Review a payment intent/);
 assert.match(owner,/Directory preview/);
 assert.match(owner,/Jules Sample/);
 assert.doesNotMatch(owner,/Recent relationships|Open pipeline/);
 assert.match(owner,/Add relationship/);
 assert.match(owner,/Import CSV/);
 assert.match(viewer,/Find a contact/);
 assert.doesNotMatch(viewer,/Review a payment intent|Add relationship|Import CSV/);
});

test('directory dashboard counts all loaded records, not just preview rows or total tenant records',()=>{
 const loaded=Array.from({length:100},(_,index)=>({partyId:'local-'+index,displayName:'Record '+index,partyType:index<64?'person':'organization',status:'active'}));
 const html=renderToStaticMarkup(React.createElement(CrmWorkspace,{client:{},session:{identity,membership},memberships:[membership],modules:[modules[0]],initialRoute:'home',initialParties:loaded}));
 assert.match(html,/Relationships in view/);
 assert.match(html,/Counts reflect loaded records, not directory totals\. Select a group to filter\./);
 for(const [key,count] of Object.entries({all:100,person:64,organization:36})){
  assert.match(html,new RegExp('id="directory-preview-'+key+'-count"[^>]*>'+count+'<'));
  assert.match(html,new RegExp('aria-describedby="directory-preview-'+key+'-count directory-preview-scope"'));
  assert.match(html,new RegExp('brief-mix-label[^>]*>[^<]*(?:<[^>]+>)*'+(key==='all'?'All':key==='person'?'People':'Organizations')));
 }
 assert.match(html,/class="brief-mix-bar" aria-hidden="true"/);
 assert.match(html,/Preview limited to loaded records/);
 assert.doesNotMatch(html,/Record 99</);
});

test('directory dashboard hides counts and chart until the directory is ready',()=>{
 const html=renderToStaticMarkup(React.createElement(CrmWorkspace,{client:{},session:{identity,membership},memberships:[membership],modules:[modules[0]],initialRoute:'home'}));
 assert.match(html,/Loading relationships/);
 assert.doesNotMatch(html,/id="directory-preview-(?:all|person|organization)-count"|class="brief-mix-bar"/);
});

test('directory dashboard never presents stale counts after a failure and handles an empty loaded view',()=>{
 const DirectoryPreview=workspaceModule.DirectoryPreview;
 const party={partyId:'previous',displayName:'Previous record',partyType:'person',status:'active'};
 const failed=renderToStaticMarkup(React.createElement(DirectoryPreview,{parties:[party],status:'error',more:true}));
 assert.match(failed,/Couldn’t load the directory/);
 assert.doesNotMatch(failed,/Previous record|id="directory-preview-(?:all|person|organization)-count"|class="brief-mix-bar"/);
 const empty=renderToStaticMarkup(React.createElement(DirectoryPreview,{parties:[],status:'ready',more:false}));
 assert.match(empty,/No relationships yet/);
 assert.match(empty,/id="directory-preview-all-count"[^>]*>0</);
 assert.doesNotMatch(empty,/class="brief-mix-bar"/);
});

test('workspace launchpad exposes only admitted destinations with differentiated accessible names',()=>{
 const render=role=>renderToStaticMarkup(React.createElement(CrmWorkspace,{
  client:{},session:{identity,membership:{...membership,role}},memberships:[membership],
  initialRoute:'home',initialParties:[],modules:[modules[0],modules[1],{...modules[0],code:'payments'},{...modules[0],code:'marketing'},{...modules[0],code:'service',state:'disabled'}]
 }));
 const owner=render('owner'),viewer=render('viewer'),staff=render('staff');
 for(const html of [owner,staff,viewer]){
  assert.match(html,/aria-labelledby="brief-workspaces-heading"/);
  assert.match(html,/id="brief-workspaces-heading">Workspaces<\/h2>/);
  assert.match(html,/The areas your role can open/);
 }
 assert.match(owner,/aria-label="Open Payments workspace"/);assert.match(owner,/<strong>Payments<\/strong>/);
 assert.match(staff,/aria-label="Open Marketing workspace"/);
 assert.doesNotMatch(staff,/Open Payments workspace/);
 assert.doesNotMatch(viewer,/Open Payments workspace|Open Marketing workspace/);
 for(const html of [owner,staff,viewer])assert.doesNotMatch(html,/Open Service workspace/);
 assert.match(owner,/aria-label="Open pipeline"/);
 assert.match(owner,/Sales is read-only/);
 assert.match(owner,/aria-describedby="brief-sales-mode"/);
 assert.match(owner,/id="brief-sales-mode" aria-hidden="true">Read-only/);assert.match(owner,/aria-describedby="brief-sales-mode"/);
});

test('the operating brief only offers the pipeline when Sales can be read',()=>{
 const home=sales=>renderToStaticMarkup(React.createElement(CrmWorkspace,{
  client:{},session:{identity,membership},memberships:[membership],initialRoute:'home',initialParties:[],
  modules:sales?[modules[0],{code:'sales',...sales}]:[modules[0]]
 }));
 for(const sales of [{state:'disabled',capabilities:[]},null,{state:'disabled',capabilities:['read']},{state:'enabled',capabilities:[]}]){
  const html=home(sales);
  assert.match(html,/Find a contact/);
  assert.doesNotMatch(html,/Sales|Pipeline pulse|Opportunity movement|Open pipeline/);
 }
 for(const state of ['suspended','retiring']){
  const html=home({state,capabilities:['read','export']});
  assert.match(html,/Sales is read-only/);
  assert.match(html,/aria-label="Open pipeline"/);
 }
 const active=home({state:'enabled',capabilities:['read','write']});
 assert.match(active,/Sales pipeline/);
 assert.match(active,/aria-label="Open pipeline"/);
});

test('production workspace renders an operating brief, escaped content and explicit read-only state',()=>{
 const hostileMarkup='<'+ 'img onerror=alert(1)>';
 const html=renderToStaticMarkup(React.createElement(CrmWorkspace,{client:{request:async()=>({})},session:{identity,membership},memberships:[membership],modules,initialRoute:'home',initialParties:[{partyId:'p1',displayName:hostileMarkup,partyType:'person'}]}));
 assert.match(html,/Today’s operating brief/);
 assert.match(html,/Search people and organizations/);
 assert.match(html,/Sales is read-only/);
 assert.match(html,/&lt;img onerror=alert\(1\)&gt;/);
 assert.doesNotMatch(html,/<img onerror=/);
 assert.match(html,/Skip to workspace/);
});

test('retained-source navigation opens only the matching actual survivor returned by lineage',()=>{
 const sourceParty={partyId:'source-party',displayName:'Retained source',partyType:'person',status:'merged',version:2};
 const target={partyId:'target-party',displayName:'Saved survivor',partyType:'person',status:'active',version:2};
 const h=statefulComponent('src/production/CrmWorkspace.jsx'),props={client:{request:async()=>({})},session:{identity,membership},memberships:[membership],modules,initialRoute:'people',initialParties:[sourceParty]};
 let tree=h.render(props);findNode(findNode(tree,node=>node.props?.className==='party-list'),node=>node.type==='button').props.onClick();
 tree=h.render(props);const detail=findNode(tree,node=>node.props?.onOpenParty&&node.props.party?.partyId===sourceParty.partyId);assert.equal(typeof detail.props.onOpenParty,'function');
 detail.props.onOpenParty(target.partyId,{...target,partyId:'mismatched'});assert.ok(findNode(h.render(props),node=>node.props?.onOpenParty&&node.props.party?.partyId===sourceParty.partyId));
 detail.props.onOpenParty(target.partyId,target);tree=h.render(props);assert.ok(findNode(tree,node=>node.props?.onOpenParty&&node.props.party?.partyId===target.partyId));
 assert.match(renderToStaticMarkup(tree),/Saved survivor/);assert.match(renderToStaticMarkup(tree),/Retained source/);
});

test('pipeline, timeline and reports expose accessible non-drag workflows and explicit states',()=>{
 const pipeline=renderToStaticMarkup(React.createElement(PipelineBoard,{client:{request:async()=>({})},readOnly:false,initialData:{pipelines:[{pipelineId:'p',name:'Default',stages:[{stageId:'s1',name:'Discovery',position:1},{stageId:'s2',name:'Won',position:2}]}],opportunities:[{opportunityId:'o1',name:'Acme renewal',stageId:'s1',version:1,amountCents:12500,currency:'USD'}]}}));
 assert.match(pipeline,/Move opportunity/);assert.match(pipeline,/Stage/);assert.doesNotMatch(pipeline,/draggable/);
 const timeline=renderToStaticMarkup(React.createElement(RecordTimeline,{client:{request:async()=>({})},subjectId:'p1',initialData:{items:[{kind:'activity',sourceId:'a1',summary:'Met & reviewed',occurredAt:'2026-11-11T10:00:00Z'}],nextCursor:'next'}}));
 assert.match(timeline,/Relationship timeline/);assert.match(timeline,/Load more/);assert.match(timeline,/Met &amp; reviewed/);
 const reports=renderToStaticMarkup(React.createElement(ReportsWorkspace,{client:{request:async()=>({})},writable:true,initialDashboard:{total:0}}));
 assert.match(reports,/Preview people import/);assert.match(reports,/Commit import/);assert.match(reports,/Complete export or refuse/);
});

test('an import review pins one idempotency key to the exact in-memory CSV',()=>{
 const review=createImportReview('people.csv','name,email\nAvery,avery@example.com','fixed-key');
 assert.deepEqual(review,{fileName:'people.csv',source:'name,email\nAvery,avery@example.com',idempotencyKey:'fixed-key'});
 assert.equal(review.idempotencyKey,'fixed-key');
});

test('production UI source has explicit entry isolation, lazy route chunks and no unsafe browser storage or raw HTML',()=>{
 const main=source('src/main.jsx'),app=source('src/production/ProductionApp.jsx'),workspace=source('src/production/CrmWorkspace.jsx'),css=source('src/production/production.css');
 assert.match(main,/VITE_WIMBLO_APP_MODE/);assert.match(main,/synthetic-evaluation/);assert.match(main,/import\('\.\/production\/syntheticEvaluationClient/);assert.match(main,/import\('\.\/App/);
 assert.match(workspace,/React\.lazy|lazy\(/);
 for(const text of [main,app,workspace])assert.doesNotMatch(text,/dangerouslySetInnerHTML|\.innerHTML\s*=|localStorage|sessionStorage/);
 assert.match(css,/min-height:\s*44px/);assert.match(css,/@media\s*\(max-width:\s*700px\)/);assert.match(css,/@media\s*\(prefers-reduced-motion:\s*reduce\)/);assert.match(css,/@media\s*\(forced-colors:\s*active\)/);assert.match(css,/:focus-visible/);
});

test('mobile navigation is hidden while closed and exposes keyboard-safe drawer semantics',()=>{
 const html=renderToStaticMarkup(React.createElement(CrmWorkspace,{client:{request:async()=>({})},session:{identity,membership},memberships:[membership],modules,initialRoute:'home',initialParties:[],initialMobile:true}));
 assert.match(html,/aria-label="Workspace navigation"[^>]*aria-hidden="true"[^>]*inert=""/);
 assert.match(html,/aria-label="Workspace sections"/);
 assert.match(html,/class="prod-topbar-context"[^>]*aria-label="Current workspace: Operating brief"/);
 assert.match(html,/class="prod-org-switch"/);
 assert.match(html,/class="brief-primary"/);
 assert.match(html,/aria-label="Menu, open navigation"[^>]*aria-expanded="false"/);
 const sourceText=source('src/production/CrmWorkspace.jsx');
 assert.match(sourceText,/Escape/);assert.match(sourceText,/first\.focus\(\)/);assert.match(sourceText,/menuRef\.current\?\.focus/);assert.match(sourceText,/inert=/);
});

test('mobile drawer renders open background isolation and Escape closes it',()=>{
 const closed=renderToStaticMarkup(React.createElement(CrmWorkspace,{client:{request:async()=>({})},session:{identity,membership},memberships:[membership],modules,initialRoute:'home',initialParties:[],initialMobile:true}));
 assert.match(closed,/class="prod-menu" aria-label="Menu, open navigation" aria-expanded="false"/);
 assert.match(closed,/aria-label="Workspace navigation"[^>]*aria-hidden="true"[^>]*inert=""/);
 const sourceText=source('src/production/CrmWorkspace.jsx');
 assert.match(sourceText,/mobile&&drawer\?<button className="prod-scrim" aria-label="Close navigation"/);
 assert.match(sourceText,/aria-hidden=\{mobile&&drawer\|\|undefined\} inert=\{mobile&&drawer\}/);
 assert.match(sourceText,/drawer\?'Menu, close navigation':'Menu, open navigation'/);
 assert.match(sourceText,/prod-drawer-heading/);assert.match(sourceText,/prod-drawer-done/);
 assert.match(sourceText,/event\.key==='Escape'/);assert.match(sourceText,/closeDrawer\(\)/);
});

test('mobile drawer owns a Tab and Shift+Tab focus trap that enters the first actionable control',()=>{
 const sourceText=source('src/production/CrmWorkspace.jsx');
 assert.match(sourceText,/querySelector\(FOCUSABLE\)/);
 assert.doesNotMatch(sourceText,/const drawer=navRef\.current/,'drawer DOM lookup must not shadow React drawer state');
 assert.match(sourceText,/event\.shiftKey/);
 assert.match(sourceText,/event\.key!=='Tab'/);
 assert.match(sourceText,/last\.focus\(\)/);
 assert.match(sourceText,/first\.focus\(\)/);
 assert.match(sourceText,/menuRef\.current\?\.focus/);
 assert.match(sourceText,/onDrawerKeyDown/);
});

test('Marketing and Volunteer render only through admitted navigation entries',()=>{
 const sourceText=source('src/production/CrmWorkspace.jsx');
 assert.match(sourceText,/route==='marketing'&&admitted\('marketing'\)/);
 assert.match(sourceText,/route==='volunteer'&&admitted\('volunteer'\)/);
 assert.match(sourceText,/const admitted=key=>navigation\.some\(item=>item\.key===key\)/);
});

test('document client sends original bytes with CSRF and downloads a private blob',async()=>{
 const original=globalThis.fetch,calls=[],bytes=new Uint8Array([0,255,1]),blob=new Blob([bytes]);
 globalThis.fetch=async(path,options)=>{calls.push({path,options});return calls.length===1?new Response(JSON.stringify({document:{version:1}}),{headers:{'content-type':'application/json'}}):new Response(blob,{headers:{'content-type':'application/octet-stream'}});};
 try{
  setProductionCsrf('write-token');
  await productionApi.upload('/crm/subjects/person/documents',{bytes,query:{fileName:'private & signed.pdf',contentType:'application/pdf'}});
  assert.equal(calls[0].options.body,bytes);assert.equal(calls[0].options.headers['Content-Type'],'application/octet-stream');
  assert.equal(calls[0].options.headers['X-CSRF-Token'],'write-token');assert.equal(calls[0].options.credentials,'same-origin');
  assert.equal(new URL(calls[0].path,'https://local.invalid').searchParams.get('fileName'),'private & signed.pdf');
  const downloaded=await productionApi.download('/crm/subjects/person/documents/doc/revisions/1/content');
  assert.deepEqual(new Uint8Array(await downloaded.arrayBuffer()),bytes);
  globalThis.fetch=async()=>new Response(JSON.stringify({error:'Session expired',code:'UNAUTHENTICATED'}),{status:401,headers:{'content-type':'application/json'}});
  await assert.rejects(()=>productionApi.download('/crm/subjects/person/documents/doc/revisions/1/content'),e=>e.status===401&&e.code==='UNAUTHENTICATED');
 }finally{globalThis.fetch=original;clearProductionSession();}
});

test('only the signed-in membership supplies manager access and compact role labels',()=>{
 const manager={...membership,coreProfile:'manager',coreTitle:'Outreach Lead',coreBulk:true,coreExport:true};
 const render=(current,initialRoute='home')=>statefulComponent('src/production/CrmWorkspace.jsx').render({client:{},session:{identity,membership:current},memberships:[manager],modules,initialRoute,initialParties:[]});
 const role=current=>[...renderToStaticMarkup(render(current)).matchAll(/<footer[^>]*>([\s\S]*?)<\/footer>/g)].at(-1)?.[1]||'';
 assert.match(role(manager),/Manager · Outreach Lead/);
 assert.match(role({...manager,coreTitle:null}),/>Manager</);
 assert.match(role({...manager,coreProfile:'member'}),/>Member</);
 assert.match(role(membership),/>Member</);
 assert.doesNotMatch(role({...manager,role:'viewer'}),/Manager|Outreach Lead/);
 for(const route of ['directory','reports']){
   const child=findNode(render(manager,route),node=>node.props?.membership===manager);
   assert.ok(child,route);assert.equal(child.props.role,'staff');
 }
 const html=renderToStaticMarkup(render(manager));
 assert.doesNotMatch(html,/Workspace settings|Audit log/);
});

test('workspace teams mount only for the owner under settings',()=>{
 for(const role of ['owner','admin','staff','viewer']){
   const current={...membership,role,coreProfile:'manager',coreBulk:true,coreExport:true};
   const tree=statefulComponent('src/production/CrmWorkspace.jsx').render({client:{},session:{identity,membership:current},modules,initialRoute:'settings'});
   const mounted=findNode(tree,node=>node.key?.endsWith('teams-'+membership.membershipId));
   assert.equal(Boolean(mounted),role==='owner',role);
   if(mounted)assert.equal(mounted.props.role,'owner');
 }
});

test('workspace connection lives below teams and only owners can mount it',()=>{
 for(const role of ['owner','admin','staff','viewer']){
  const current={...membership,role,coreProfile:'manager',coreExport:true,coreBulk:true};
  const tree=statefulComponent('src/production/CrmWorkspace.jsx').render({client:{},session:{identity,membership:current},modules,initialRoute:'settings'});
  const panel=findNode(tree,node=>node.key?.endsWith('connection-'+membership.membershipId));
  assert.equal(Boolean(panel),role==='owner');
  if(panel)assert.equal(panel.props.role,'owner');
 }
});
