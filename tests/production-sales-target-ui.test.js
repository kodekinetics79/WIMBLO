import {wordingModules} from './wording-test-support.js';
import {SIGN_IN_AGAIN,SIGN_IN_AGAIN_MESSAGE} from '../shared/signInAgain.js';
import test from 'node:test';
import * as salesMoney from '../shared/salesMoney.js';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {transformSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {loadFocusModule} from './load-focus-module.js';
const failure=status=>Object.assign(new Error('Private server details'),{status});
const find=(node,predicate)=>{
 if(!node||typeof node!=='object')return null;
 if(predicate(node))return node;
 for(const child of React.Children.toArray(node.props?.children)){
  const match=find(child,predicate);if(match)return match;
 }
 return null;
};
function harness({readOnly=false,synthetic=false,respond,settings={defaultCurrency:'USD'}}={}){
 const code=transformSync(readFileSync(new URL('../src/production/SalesTargets.jsx',import.meta.url),'utf8'),{loader:'jsx',format:'cjs'}).code;
 let index=0;
 const state=[],effects=[],calls=[],module={exports:{}};
 const react={...React,
  useState(initial){const i=index++;if(!(i in state))state[i]=typeof initial==='function'?initial():initial;return [state[i],value=>state[i]=typeof value==='function'?value(state[i]):value];},
  useRef(value){const i=index++;return state[i]??={current:value};},
  useEffect(run,deps){const i=index++,prior=state[i];if(!prior||deps.some((dep,j)=>dep!==prior.deps[j]))effects.push(()=>{prior?.cleanup?.();state[i]={deps,cleanup:run()};});}
 };
 new Function('require','module','exports',code)(name=>name==='./loadFocus.js'?loadFocusModule(react):name==='react'?react:name==='./wording.jsx'?{useWording:()=>({...wordingModules['./wording.jsx'].useWording(),...settings})}:name.endsWith('salesMoney.js')?salesMoney:wordingModules[name]??{},module,module.exports);
 const client={synthetic,request:async(path,options={})=>{
  const {method='GET',body}=options;calls.push({path,...options,method});

  return respond(path,options);
 }};
 const render=()=>{index=0;const tree=module.exports.default({client,readOnly});for(const effect of effects.splice(0))effect();return tree;};
 const field=name=>find(render(),n=>n.props?.name===name);
 const change=(name,value)=>{assert.ok(field(name),name);return field(name).props.onChange({target:{value}});};
 const locate=label=>node=>node.type==='button'&&React.Children.toArray(node.props.children).includes(label);
 const button=label=>find(render(),locate(label));
 const click=label=>{
  const tree=render(),control=find(tree,locate(label));assert.ok(control,label);
  if(control.props.type==='submit'){
   const form=find(tree,n=>n.type==='form'&&find(n,locate(label)));
   return form.props.onSubmit({preventDefault(){}});
  }
  return control.props.onClick();
 };
 render();
 return {button,field,change,click,calls,writes:()=>calls.filter(c=>c.method!=='GET'),html:()=>renderToStaticMarkup(render()),
  deny(){readOnly=true;render();},unmount:()=>state.forEach(s=>s?.cleanup?.())};
}

const team={teamId:randomUUID(),name:'Field team',rosterToken:'a'.repeat(64),version:3,memberCount:2};
const target={teamId:team.teamId,teamName:'Original team',teamVersion:1,memberCount:1,version:2,
 targetCents:300,wonCents:'100',openCents:'9007199254740993',weightedCents:'200',wonCount:1,openCount:2};
function report(path,targets=[]){
 const {month,currency}=Object.fromEntries(new URL(path,'https://local.test').searchParams);
 return {month,currency,teams:[team],targets};
}
async function edit(h){
 await h.click('Team targets');
 h.change('targetTeam',team.teamId);
 h.change('targetAmount','4.35');
}

test('JPY and KWD targets retain the explicit scale on read, save and reload',async()=>{
 for(const [currency,currencyScale,value,units] of [['JPY',0,'125',125],['KWD',3,'1.235',1235]]){
  let saved;
  const h=harness({respond(path,{method,body}){
   if(method==='POST'){saved=body;return {...body,version:1};}
   const result=report(path,saved?[{...target,targetCents:units,version:1}]:[]);
   if(result.currency===currency){
    assert.equal(new URL(path,'https://local.test').searchParams.get('currencyScale'),String(currencyScale));
    result.currencyScale=currencyScale;
   }
   return result;
  }});
  await h.click('Team targets');
  h.change('targetCurrency',currency);
  await h.click('Load targets');
  h.change('targetTeam',team.teamId);
  h.change('targetAmount',value);
  await h.click('Save target');
  assert.equal(saved.targetCents,units);
  assert.equal(saved.currencyScale,currencyScale);
  assert.ok(h.html().includes(currency+' '+value));
 }
});
test('target report preserves exact totals and hides editors for read-only access',async()=>{
 const h=harness({readOnly:true,respond:path=>report(path,[target])});
 assert.equal(h.calls.length,0);
 await h.click('Team targets');
 assert.match(h.html(),/90071992547409.93/);
 assert.match(h.html(),/33.3%/);
 assert.match(h.html(),/USD 2.00/);
 assert.equal(h.button('Save target'),null);
});
test('target report rejects incomplete, mismatched or duplicated data',async()=>{
 for(const patch of [{currency:'EUR'},{teams:[team,team]},{targets:[target,target]},{targets:[{...target,wonCents:'NaN'}]}]){
  const h=harness({respond:path=>({...report(path),...patch})});
  await h.click('Team targets');
  assert.match(h.html(),/role="alert"/);
  assert.equal(h.button('Save target'),null);
 }
});
test('invalid target amount or unsupported currency never writes',async()=>{
 const h=harness({respond:path=>report(path)});
 await edit(h);
 for(const amount of ['0','-9','2.003','3e3','90071992547409.92']){
  h.change('targetAmount',amount);
  await h.click('Save target');
  assert.equal(h.writes().length,0);
 }
 h.change('targetCurrency','ZZZ');
 await h.click('Load targets');
 assert.equal(h.calls.length,1);
 assert.equal(h.button('Save target'),null);
});
test('lost response replays only the original versioned request and reads back the report',async()=>{
 let saved;
 const h=harness({respond(path,{method,body}){
  if(method!=='POST')return report(path,saved?[{...target,targetCents:435,version:3}]:[target]);
  if(!saved){saved=body;throw failure(503);}
  assert.deepEqual(body,saved);
  return {...body,version:3};
 }});
 await edit(h);
 await h.click('Save target');
 assert.equal(saved.expectedVersion,2);
 assert.equal(saved.teamVersion,1);
 assert.ok(!Object.hasOwn(saved,'rosterToken'));
 assert.equal(saved.targetCents,435);
 assert.ok(saved.requestId);
 assert.equal(h.field('targetAmount').props.disabled,true);
 await h.click('Retry save');
 assert.equal(h.writes().length,2);
 assert.match(h.html(),/USD 4\.35/);
 assert.equal(h.button('Retry save'),null);
});
test('a stale first save requires reload and never silently adopts a later revision',async()=>{
 const h=harness({respond(path,{method}){
  if(method==='POST')throw failure(409);
  return report(path);
 }});
 await edit(h);
 await h.click('Save target');
 assert.equal(h.writes()[0].body.expectedVersion,0);
 assert.equal(h.writes()[0].body.teamVersion,3);
 assert.equal(h.writes()[0].body.rosterToken,team.rosterToken);
 assert.equal(h.button('Retry save'),null);
 assert.ok(h.button('Reload targets'));
 assert.doesNotMatch(h.html(),/Private server details/);
});

test('a one-cent shortfall never displays full attainment, even for large targets',async()=>{
 for(const [wonCents,label] of [['999999','&lt;100%'],['1000000','100.0%'],['1000001','&gt;100%']]){
  const h=harness({respond:path=>report(path,[{...target,targetCents:1000000,wonCents}])});
  await h.click('Team targets');
  assert.ok(h.html().includes('<dt>Attainment</dt><dd>'+label+'</dd>'));
 }
});
test('team selector has an explicit label and reports explain when to refresh',async()=>{
 const h=harness({respond:path=>report(path,[target])});
 await h.click('Team targets');
 assert.equal(h.field('targetTeam').props['aria-label'],'Team');
 assert.match(h.html(),/Snapshot.*Load targets.*moving.*assigning/);
});

const staleSignIn=()=>Object.assign(new Error(SIGN_IN_AGAIN_MESSAGE),{status:403,code:SIGN_IN_AGAIN});
test('a stale sign-in on sales targets asks for a new sign-in, on load and on save',async()=>{
 const load=harness({respond:async()=>{throw staleSignIn();}});await load.click('Team targets');
 assert.ok(load.html().includes(SIGN_IN_AGAIN_MESSAGE));assert.doesNotMatch(load.html(),/Check your access/);
 const save=harness({respond:async(path,{method})=>{if(method==='POST')throw staleSignIn();return report(path);}});
 await edit(save);await save.click('Save target');
 assert.ok(save.html().includes(SIGN_IN_AGAIN_MESSAGE));assert.doesNotMatch(save.html(),/Access changed|Verify your access/);
});

test('cancelling the sign-in confirmation keeps the report and the typed target, and Save can be pressed again',async()=>{
 const h=harness({respond:async(path,{method})=>{if(method==='POST')throw Object.assign(new Error(SIGN_IN_AGAIN_MESSAGE),{status:440,code:SIGN_IN_AGAIN});return report(path);}});
 await edit(h);await h.click('Save target');
 assert.ok(h.html().includes(SIGN_IN_AGAIN_MESSAGE),h.html());assert.doesNotMatch(h.html(),/Could not save|Access changed|unconfirmed/);
 assert.equal(h.field('targetAmount').props.value,'4.35');
 await h.click('Save target');assert.equal(h.writes().length,2);
});

test('cancelling the sign-in confirmation on a retry keeps the same request ready to retry',async()=>{
 let posts=0;
 const h=harness({respond:async(path,{method})=>{if(method!=='POST')return report(path);if(++posts===1)throw Object.assign(new Error('Offline'),{status:503});throw Object.assign(new Error(SIGN_IN_AGAIN_MESSAGE),{status:440,code:SIGN_IN_AGAIN});}});
 await edit(h);await h.click('Save target');await h.click('Retry save');
 assert.match(h.html(),/The save is still unconfirmed\./);
 await h.click('Retry save');
 assert.equal(h.writes().length,3);assert.equal(h.writes()[2].body.requestId,h.writes()[0].body.requestId);
});

test('sales targets start in the workspace default currency and follow it until the person chooses another',()=>{
 const settings={defaultCurrency:undefined},h=harness({settings,respond:async path=>report(path)});
 h.click('Team targets');
 assert.equal(h.field('targetCurrency').props.value,'');
 settings.defaultCurrency='GBP';assert.equal(h.field('targetCurrency').props.value,'GBP');
 h.change('targetCurrency','cad');settings.defaultCurrency='EUR';
 assert.equal(h.field('targetCurrency').props.value,'CAD');
});

test('targets wait for the workspace settings and offer a retry instead of asking for a currency code',async()=>{
 let retried=0;
 const settings={defaultCurrency:undefined,settingsFailed:false,reloadSettings:()=>retried++},h=harness({settings,respond:path=>report(path)});
 await h.click('Team targets');
 assert.doesNotMatch(h.html(),/supported currency code|role="alert"/);
 assert.match(h.html(),/role="status">Reading workspace settings/);
 settings.settingsFailed=true;
 assert.match(h.html(),/Could not read the workspace settings/);
 await h.click('Retry settings');
 assert.equal(retried,1);
 assert.equal(h.calls.length,0);
 settings.settingsFailed=false;settings.defaultCurrency='GBP';h.html();
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(h.calls.length,1);
 assert.match(h.calls[0].path,/currency=GBP/);
});

test('an unconfirmed target met by an old sign-in says to check before trying again',async()=>{
 let posts=0;
 const h=harness({respond:async(path,{method})=>{if(method!=='POST')return report(path);if(++posts===1)throw Object.assign(new Error('Offline'),{status:503});throw staleSignIn();}});
 await edit(h);await h.click('Save target');await h.click('Retry save');
 assert.match(h.html(),/The save is still unconfirmed\./);assert.ok(h.html().includes(SIGN_IN_AGAIN_MESSAGE),h.html());
 assert.match(h.html(),/After confirming, check whether it was saved before trying again\./);
});

test('the two section toggles on Sales are headings with an open or closed mark, not primary buttons',()=>{
 const read=name=>readFileSync(new URL('../src/production/'+name,import.meta.url),'utf8');
 assert.match(harness({respond:async()=>({})}).html(),/<h2><button type="button" aria-expanded="false">Team targets<\/button><\/h2>/);
 assert.match(read('SalesCatalog.jsx'),/<h2><button id="catalog-toggle"/);
 const css=read('WorkspaceSystem.css'),sections=':is(.sales-targets,.sales-catalog)';
 assert.ok(css.includes(`.production-main ${sections} button:not([aria-expanded]):not(.catalog-secondary)`),'the filled button rule leaves the toggles alone');
 assert.ok(css.includes(`.production-main ${sections} h2 button{`));
 assert.ok(css.includes(`.production-main ${sections} h2 button::after{`));
 assert.ok(css.includes(`.production-main ${sections} h2 button[aria-expanded=true]::after{`));
 assert.doesNotMatch(read('SalesTargets.css')+read('SalesCatalog.css'),/h2 button::after/);
});
