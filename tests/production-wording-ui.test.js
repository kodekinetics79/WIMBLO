import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {resolveTerms} from '../shared/organizationWording.js';

// One bundle, so the screens and the provider share a single context.
function load(react=React){
 const code=buildSync({stdin:{contents:`export * from './wording.jsx';
   export {default as Reports,REPORT_DATASETS,reportDatasets} from './ReportsWorkspace.jsx';
   export {default as LeadDesk} from './LeadDesk.jsx';
   export {default as FunderPicker} from './GrantsFunderPicker.jsx';
   export {default as Schedules} from './ReportSchedules.jsx';`,resolveDir:fileURLToPath(new URL('../src/production/',import.meta.url)),loader:'jsx'},
  bundle:true,write:false,format:'cjs',platform:'node',external:['react'],loader:{'.css':'empty'},logLevel:'silent'}).outputFiles[0].text;
 const module={exports:{}};
 new Function('require','module','exports',code)(id=>{if(id==='react')return react;throw new Error('Unexpected require '+id);},module,module.exports);
 return module.exports;
}
const app=load();
const words={organizationType:'small_business',wording:{opportunity:{singular:'Order',plural:'Orders'}},version:4};
const html=(Component,props,settings)=>renderToStaticMarkup(React.createElement(app.WordingProvider,{client:{request:async()=>({})},initialSettings:settings},
 React.createElement(Component,props)));
const core={code:'core',state:'enabled',capabilities:{read:true,write:true}};
const modules=[core,...['sales','fundraising'].map(code=>({...core,code}))];
const client={request:async()=>({})};

test('report names are unchanged for a charity and follow saved words otherwise',()=>{
 assert.deepEqual(app.reportDatasets(resolveTerms()),app.REPORT_DATASETS);
 const worded=app.reportDatasets(resolveTerms(words.organizationType,words.wording));
 assert.equal(worded.parties.label,'People and companies');
 assert.equal(worded.parties.caption,'people and companies');
 assert.equal(worded.opportunities.label,'Orders');
 assert.deepEqual([worded.gifts.label,worded.gifts.pulse,worded.gifts.dateBasis,worded.gifts.fields.partyId.label,worded.pledges.fields.partyId.label],
  ['Payments','Payment pulse','Payment date','Customer ID','Customer ID']);
 assert.deepEqual(Object.keys(worded.gifts.fields),Object.keys(app.REPORT_DATASETS.gifts.fields));
});
test('the reports screen shows the saved words',()=>{
 const out=html(app.Reports,{client,modules,role:'owner'},words);
 assert.match(out,/>Orders<\/option>/);assert.match(out,/>Payments<\/option>/);assert.match(out,/People and companies/);
 assert.doesNotMatch(out,/orders/);
 assert.doesNotMatch(out,/organizations|Gifts|Opportunities/);
 assert.match(html(app.Reports,{client,modules,role:'owner'},null),/>Opportunities<\/option>/);
});
test('the reports screen counts rows with the workspace word and keeps a saved word\'s capitals',()=>{
 const deals={organizationType:'small_business',wording:{},version:4};
 const count=(settings)=>html(app.Reports,{client,modules:[core,{...core,code:'fundraising'}],role:'owner',initialDashboard:{total:0}},settings);
 const out=html(app.Reports,{client,modules,role:'owner',initialDashboard:{total:0}},words);
 assert.match(out,/open People &amp; companies and select Import CSV/);
 assert.match(out,/To import companies, contact details or links/);
 assert.match(count(deals),/open People &amp; companies/);
 const ngos=html(app.Reports,{client,modules,role:'owner'},{organizationType:'charity',wording:{organization:{singular:'NGO',plural:'NGOs'},person:{singular:'Patron',plural:'Patrons'}},version:4});
 assert.match(ngos,/Patrons and NGOs/);assert.match(ngos,/Preview Patrons import/);
});
test('the lead screen and funder search use the saved words and keep charity text otherwise',()=>{
 const pipeline={pipelineId:'11111111-1111-4111-8111-111111111111',stages:[{stageId:'s',name:'Open',kind:'open',probability:5,position:1}]};
 const lead=settings=>html(app.LeadDesk,{client,pipeline},settings);
 assert.match(lead(words),/Person or company/);assert.match(lead(words),/find an active contact/);assert.doesNotMatch(lead(words),/constituent|opportunit/i);
 assert.match(lead(null),/Person or organization/);assert.match(lead(null),/find an active constituent/);
 const funder=settings=>html(app.FunderPicker,{client,onChange(){}},settings);
 assert.match(funder(words),/Search companies by name/);assert.match(funder(words),/Funders come from existing company records/);
 assert.match(funder(words),/People &amp; companies \(opens in a new tab\)<\/a>/);
 assert.match(funder(null),/Funders come from existing organization records\. Find or add one in <a href="\?view=people" target="_blank" rel="noopener">People &amp; organizations \(opens in a new tab\)<\/a>/);
});

function provider(request){
 let index=0;const state=[],effects=[];
 const mock={...React,useState(initial){const i=index++;if(!(i in state))state[i]=typeof initial==='function'?initial():initial;return [state[i],next=>state[i]=typeof next==='function'?next(state[i]):next];},
  useEffect(fn,deps){const i=index++;effects[i]={fn,deps};},useCallback:fn=>fn,useMemo:fn=>fn()};
 const {WordingProvider}=load(mock),client={request};
 const render=()=>{index=0;return WordingProvider({client,children:null}).props.value;};
 return {render,deps:()=>effects.filter(Boolean)[0].deps.slice(1),start(){render();return effects.filter(Boolean)[0].fn();}};
}
const tick=()=>new Promise(resolve=>setImmediate(resolve));
test('the provider reads settings once and applies a later save without reading again',async()=>{
 const calls=[],h=provider(async path=>{calls.push(path);return {settings:words};});
 h.start();await tick();
 assert.equal(h.render().terms.opportunity.plural,'Orders');
 h.render().apply({organizationType:'charity',wording:{},version:5});
 assert.equal(h.render().terms.opportunity.plural,'Opportunities');
 assert.deepEqual(calls,['/crm/settings']);
});
test('a failed settings read is reported and can be read again',async()=>{
 let fail=true;
 const h=provider(async()=>{if(fail)throw new Error('offline');return {settings:words};});
 h.start();await tick();
 assert.equal(h.render().settingsFailed,true);
 const before=h.deps();
 h.render().reloadSettings();h.render();
 assert.notDeepEqual(h.deps(),before);
 assert.equal(h.render().settingsFailed,false);
 fail=false;h.start();await tick();
 assert.equal(h.render().settingsFailed,false);
 assert.equal(h.render().terms.opportunity.plural,'Orders');
});
test('a failed load falls back to the preset, and a slow old read never replaces a newer save',async()=>{
 const failed=provider(async()=>{throw Object.assign(new Error('denied'),{status:403});});
 failed.start();await tick();
 assert.equal(failed.render().terms.gift.plural,'Gifts');
 const pending=Promise.withResolvers(),late=provider(()=>pending.promise);
 late.start();late.render().apply({organizationType:'association',wording:{},version:9});
 pending.resolve({settings:words});await tick();
 assert.equal(late.render().terms.gift.plural,'Contributions');
});

// Calls a screen as a function, keeping its state between renders.
function screen(name,settings){
 let index=0;const state=[],effects=[];let value=settings;
 const terms=()=>({organizationType:value.organizationType,terms:resolveTerms(value.organizationType,value.wording),apply(){}});
 const mock={...React,useContext:()=>terms(),useState(initial){const i=index++;if(!(i in state))state[i]=typeof initial==='function'?initial():initial;return [state[i],next=>state[i]=typeof next==='function'?next(state[i]):next];},
  useRef(initial){return state[index++]??={current:initial};},useEffect(fn){index++;effects.push(fn);},useMemo:fn=>fn(),useCallback:fn=>fn};
 const component=load(mock)[name];
 return {render(props){index=0;effects.length=0;return component(props);},words(next){value=next;},effects:()=>[...effects]};
}
const find=(node,check)=>{
 if(!node||typeof node!=='object')return null;
 if(check(node))return node;
 for(const child of React.Children.toArray(node.props?.children)){const match=find(child,check);if(match)return match;}
 return null;
};
const charity={organizationType:'charity',wording:{}};
test('words arriving after load do not remount the schedule panel, but an access change does',()=>{
 const h=screen('Reports',charity),props={client,modules,role:'owner'};
 const panel=extra=>find(h.render({...props,...extra}),node=>node.props?.savedReports&&node.props.renderResult);
 const before=panel().key;h.words(words);
 assert.equal(panel().key,before);
 assert.notEqual(panel({modules:[{...core,capabilities:{read:true,write:false}},...modules.slice(1)]}).key,before);
 assert.notEqual(panel({role:'admin'}).key,before);
 assert.notEqual(panel({modules:[core]}).key,before);
});
test('prepared work reports name their scope with the workspace words',async()=>{
 const report={reportId:'r',version:1,name:'Work',definition:{dataset:'tasks',columns:['title']}};
 const row={scheduleId:'s',reportId:'r',reportVersion:1,dueAt:'2099-01-01T00:00:00.000Z',status:'ready'};
 for(const [workScope,expected] of [['party','People and companies only'],['sales','People, companies, leads and orders']]){
  const h=screen('Schedules',{organizationType:'small_business',wording:{opportunity:{singular:'order',plural:'orders'}}});
  const props={client:{request:async path=>path.endsWith('/result')?{schedule:row,result:{dataset:'tasks',workScope,columns:['title'],rows:[],truncated:false}}:{schedules:[row],hasMore:false}},
   savedReports:{status:'ready',reports:[report]},options:[{dataset:'tasks',canSave:true}],canWrite:true,display:{zone:'UTC'},datasets:{tasks:{fields:{title:{}}}},renderResult:()=>null};
  h.render(props);h.effects()[0]();await tick();
  find(h.render(props),node=>node.type==='button'&&node.props.children==='View prepared report').props.onClick({currentTarget:null});await tick();
  const scope=find(h.render(props),node=>typeof node.type==='function'&&node.props?.result);
  const out=renderToStaticMarkup(scope?React.createElement(scope.type,scope.props):h.render(props));
  assert.ok(out.includes('Scope at preparation · '+expected),out);
 }
});
test('a found funder is labelled with the workspace word, not the stored record type',async()=>{
 for(const [settings,word] of [[charity,'organization'],[words,'company'],[{organizationType:'charity',wording:{organization:{singular:'NGO',plural:'NGOs'}}},'NGO']]){
  const h=screen('FunderPicker',settings),party={partyId:'p',displayName:'Harbor',partyType:'organization'};
  const props={client:{request:async()=>({parties:[party]})},onChange(){},delay:0};
  find(h.render(props),node=>node.type==='input').props.onChange({target:{value:'Har'}});
  h.render(props);h.effects()[0]();await new Promise(resolve=>setTimeout(resolve,5));
  assert.match(renderToStaticMarkup(h.render(props)),new RegExp(`<strong>Harbor</strong> <small>${word}</small>`));
 }
});
test('the in-range count names the selected records with the workspace word',async()=>{
 const all=[core,...['sales','fundraising'].map(code=>({...core,code}))];
 for(const [dataset,word] of [['opportunities','Orders'],['gifts','payments']]){
  const h=screen('Reports',words),props={client:{request:async()=>({total:3,summary:{},reports:[],hasMore:false})},modules:all,role:'owner'};
  find(h.render(props),node=>node.props?.name==='dataset').props.onChange({target:{value:dataset}});
  const count=()=>find(h.render(props),node=>node.props?.className==='report-number');
  // Run whatever the screen schedules until the figure for the newly chosen dataset arrives.
  for(let turn=0;turn<3&&!count();turn++){for(const effect of h.effects())effect();await tick();}
  assert.ok(renderToStaticMarkup(count()).includes(`<small> ${word} in range</small>`),renderToStaticMarkup(count()));
 }
});

test('screens get the workspace locale and default currency, and neither is assumed before settings load',async()=>{
 const h=provider(async()=>({settings:{...words,locale:'fr-CA',defaultCurrency:'CAD'}}));
 assert.equal(h.render().defaultCurrency,undefined);assert.equal(h.render().locale,undefined);
 h.start();await tick();
 assert.deepEqual([h.render().locale,h.render().defaultCurrency],['fr-CA','CAD']);
});

test('volunteer, service and payer report names follow saved words, with the same codes',()=>{
 const worded=app.reportDatasets(resolveTerms('charity',{volunteer:{singular:'Steward',plural:'Stewards'},case:{singular:'Matter',plural:'Matters'},person:{singular:'Patron',plural:'Patrons'}}));
 assert.deepEqual(['volunteer_signups','volunteer_hours','service_cases'].map(key=>[worded[key].label,worded[key].noun,worded[key].caption,worded[key].pulse]),[
  ['Steward shift sign-ups','Steward shift sign-ups','Steward shift sign-ups','Sign-up pulse'],
  ['Steward hours','Steward hour entries','Steward hours','Hours pulse'],
  ['Service Matters','service Matters','service Matters','Matter pulse']]);
 assert.equal(worded.payment_records.fields.partyId.label,'Patron ID');
 for(const [key,spec] of Object.entries(app.REPORT_DATASETS)){
  assert.deepEqual(Object.keys(worded[key].fields),Object.keys(spec.fields),key);
  assert.deepEqual([worded[key].pack,worded[key].defaultColumns],[spec.pack,spec.defaultColumns],key);
 }
});

test('a custom word is used when only its plural was changed, and when only its singular was',()=>{
 const only=(singular,plural)=>app.reportDatasets(resolveTerms('charity',{case:{singular,plural}})).service_cases;
 const plural=only('Case','Matters');
 assert.equal(plural.label,'Service Matters');assert.equal(plural.noun,'service Matters');assert.equal(plural.pulse,'Case pulse');
 assert.equal(only('Matter','Cases').pulse,'Matter pulse');
});
