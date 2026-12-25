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
   export {default as FunderPicker} from './GrantsFunderPicker.jsx';`,resolveDir:fileURLToPath(new URL('../src/production/',import.meta.url)),loader:'jsx'},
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
 assert.equal(worded.opportunities.label,'Orders');
 assert.deepEqual([worded.gifts.label,worded.gifts.pulse,worded.gifts.dateBasis,worded.gifts.fields.partyId.label,worded.pledges.fields.partyId.label],
  ['Payments','Payment pulse','Payment date','Customer ID','Customer ID']);
 assert.deepEqual(Object.keys(worded.gifts.fields),Object.keys(app.REPORT_DATASETS.gifts.fields));
});
test('the reports screen shows the saved words',()=>{
 const out=html(app.Reports,{client,modules,role:'owner'},words);
 assert.match(out,/>Orders<\/option>/);assert.match(out,/>Payments<\/option>/);assert.match(out,/People and companies/);
 assert.match(out,/Orders<\/|0<small> orders in range/);assert.doesNotMatch(out,/organizations|Gifts|Opportunities/);
 assert.match(html(app.Reports,{client,modules,role:'owner'},null),/>Opportunities<\/option>/);
});
test('the lead screen and funder search use the saved words and keep charity text otherwise',()=>{
 const pipeline={pipelineId:'11111111-1111-4111-8111-111111111111',stages:[{stageId:'s',name:'Open',kind:'open',probability:5,position:1}]};
 const lead=settings=>html(app.LeadDesk,{client,pipeline},settings);
 assert.match(lead(words),/Person or company/);assert.match(lead(words),/find an active contact/);assert.doesNotMatch(lead(words),/constituent|opportunit/i);
 assert.match(lead(null),/Person or organization/);assert.match(lead(null),/find an active constituent/);
 const funder=settings=>html(app.FunderPicker,{client,onChange(){}},settings);
 assert.match(funder(words),/Search companies by name/);assert.match(funder(words),/must already be a company/);assert.doesNotMatch(funder(words),/organization/i);
 assert.match(funder(null),/A funder must already be an organization\. Find or add it in <a href="\?view=people">People &amp; organizations<\/a>/);
});

function provider(request){
 let index=0;const state=[],effects=[];
 const mock={...React,useState(initial){const i=index++;if(!(i in state))state[i]=typeof initial==='function'?initial():initial;return [state[i],next=>state[i]=typeof next==='function'?next(state[i]):next];},
  useEffect(fn){if(!effects[index++])effects[index-1]={fn};},useCallback:fn=>fn,useMemo:fn=>fn()};
 const {WordingProvider}=load(mock),client={request};
 const render=()=>{index=0;return WordingProvider({client,children:null}).props.value;};
 return {render,start(){render();return effects.filter(Boolean)[0].fn();}};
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
test('a failed load falls back to the preset, and a slow old read never replaces a newer save',async()=>{
 const failed=provider(async()=>{throw Object.assign(new Error('denied'),{status:403});});
 failed.start();await tick();
 assert.equal(failed.render().terms.gift.plural,'Gifts');
 const pending=Promise.withResolvers(),late=provider(()=>pending.promise);
 late.start();late.render().apply({organizationType:'association',wording:{},version:9});
 pending.resolve({settings:words});await tick();
 assert.equal(late.render().terms.gift.plural,'Contributions');
});
