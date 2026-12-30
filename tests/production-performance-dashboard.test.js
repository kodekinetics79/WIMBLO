import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {fiscalWindow,monthlySeries,pipelineStages} from '../src/production/performanceData.js';
import {createSyntheticEvaluationClient,SYNTHETIC_BASELINE} from '../src/production/syntheticEvaluationClient.js';

function bundle(path,react=React){
  const result=buildSync({entryPoints:[fileURLToPath(new URL('../'+path,import.meta.url))],bundle:true,write:false,format:'cjs',platform:'node',external:['react'],loader:{'.css':'empty'},logLevel:'silent'});
  const module={exports:{}};
  new Function('require','module','exports',result.outputFiles[0].text)(id=>{if(id==='react')return react;throw new Error(`Unexpected require ${id}`);},module,module.exports);
  return module.exports;
}
const screen=bundle('src/production/PerformanceDashboard.jsx');
const html=(Component,props)=>renderToStaticMarkup(React.createElement(Component,props));

const window=fiscalWindow('2026-09-15',7);
const giving={configured:true,currency:'USD',window,change:25,hasGifts:true,
  series:monthlySeries(window,[{key:'2026-07',cashCents:250000},{key:'2025-07',cashCents:100000}])};

test('the giving chart draws both years on one axis with a legend and the comparison in words', () => {
  const out=html(screen.GivingTrend,{giving,locale:'en-US'});
  assert.match(out,/2026–2027/);
  assert.match(out,/2025–2026/);
  assert.match(out,/25% more than by the same date last year/);
  assert.equal(out.match(/class="perf-month"/g).length,12);
  assert.match(out,/class="perf-axis"[^>]*><span>\$5K<\/span><span>\$2\.5K<\/span><span>\$0<\/span>/);
  assert.match(out,/height:50%/);
  assert.match(out,/Jul: \$2,500\.00 in 2026–2027, \$1,000\.00 in 2025–2026/);
  assert.match(out,/<table/);
});

test('future months are announced as not reached yet, never as zero', () => {
  const out=html(screen.GivingTrend,{giving,locale:'en-US'});
  assert.match(out,/Jun: not yet reached in 2026–2027/);
});

test('with no gifts the chart is replaced by an explanation, and missing setup says what to set up', () => {
  const empty=html(screen.GivingTrend,{giving:{...giving,hasGifts:false,change:null},locale:'en-US'});
  assert.match(empty,/No cash gifts posted/);
  assert.doesNotMatch(empty,/perf-month/);
  assert.match(html(screen.GivingTrend,{giving:{configured:false},locale:'en-US'}),/Set up fundraising/);
});

test('each campaign goal shows what is raised, what is left, and an accessible progress bar', () => {
  const out=html(screen.CampaignGoals,{locale:'en-US',data:{currency:'USD',campaigns:[
    {id:'a',name:'Annual Fund',goalCents:5000000,raisedCents:262500,remainingCents:4737500,percent:5,met:false},
    {id:'b',name:'Roof',goalCents:1000,raisedCents:1500,remainingCents:0,percent:150,met:true}]}});
  assert.match(out,/\$47,375\.00 to go/);
  assert.match(out,/role="progressbar"[^>]*aria-valuenow="5"/);
  assert.match(out,/Goal met/);
  assert.match(out,/aria-valuenow="100"/);
});

test('with no campaign goals the panel says how to add one', () => {
  assert.match(html(screen.CampaignGoals,{locale:'en-US',data:{currency:'USD',campaigns:[]}}),/Add a goal to an active campaign/);
});

test('the grant pipeline shows each stage with its count and requested amount', () => {
  const groups=pipelineStages([{currency:'USD',stages:{prospect:{count:1,requestedCents:100000},submitted:{count:2,requestedCents:400000}}}]);
  const out=html(screen.GrantPipeline,{groups,locale:'en-US'});
  assert.match(out,/Submitted/);
  assert.match(out,/\$4,000\.00/);
  assert.match(out,/2 grants/);
  assert.match(out,/width:100%/);
  assert.match(out,/width:25%/);
});

test('only the areas this person can open are shown, and nothing when neither is', () => {
  const client=createSyntheticEvaluationClient();
  assert.equal(html(screen.default,{client,navigation:[{key:'people'}]}),'');
  const fundraising=html(screen.default,{client,navigation:[{key:'fundraising'}]});
  assert.match(fundraising,/by month/);
  assert.match(fundraising,/Campaign goals/);
  assert.doesNotMatch(fundraising,/Grant pipeline/);
  const grants=html(screen.default,{client,navigation:[{key:'grants'}]});
  assert.match(grants,/Grant pipeline/);
  assert.doesNotMatch(grants,/Campaign goals/);
});

function harness(name){
  let index=0,state=[],effects=[];
  const mock={...React,
    useContext:context=>context._currentValue,
    useState(initial){const i=index++;if(!(i in state))state[i]=typeof initial==='function'?initial():initial;return [state[i],value=>{state[i]=typeof value==='function'?value(state[i]):value;}];},
    useRef(initial){const i=index++;return state[i]??=({current:initial});},
    useEffect(fn){index++;effects.push(fn);},
    useMemo(fn){index++;return fn();},
    useCallback(fn){index++;return fn;}
  };
  const exports=bundle('src/production/PerformanceDashboard.jsx',mock);
  return {render(props){index=0;effects=[];return exports[name](props);},run:()=>effects.map(effect=>effect()),exports};
}
const settle=()=>new Promise(resolve=>setTimeout(resolve,20));
const find=(node,predicate)=>{
  if(!node||typeof node!=='object')return null;
  if(predicate(node))return node;
  for(const child of React.Children.toArray(node.props?.children)){const match=find(child,predicate);if(match)return match;}
  return null;
};

test('the pipeline panel loads from the offline demo and then charts it', async () => {
  assert.ok(SYNTHETIC_BASELINE);
  const panel=harness('PipelinePanel'),props={client:createSyntheticEvaluationClient(),locale:'en-US'};
  panel.render(props);panel.run();
  await settle();
  const tree=panel.render(props);
  const chart=find(tree,node=>Array.isArray(node.props?.groups));
  assert.ok(chart,'loaded data reaches the chart');
  assert.equal(chart.props.groups[0].currency,'USD');
});

test('a failed load says so and offers a retry that loads again', async () => {
  let calls=0;
  const client={request:async()=>{calls++;throw Object.assign(new Error('boom'),{status:500});}};
  const panel=harness('PipelinePanel'),props={client,locale:'en-US'};
  panel.render(props);panel.run();
  await settle();
  const alert=find(panel.render(props),node=>node.props?.role==='alert');
  assert.ok(alert);
  const retry=find(alert,node=>node.type==='button');
  await retry.props.onClick();
  assert.equal(calls,2);
});

test('a refused grants panel never talks about fundraising', async () => {
  const client={request:async()=>{throw Object.assign(new Error('no'),{status:403,code:'MODULE_UNAVAILABLE'});}};
  const panel=harness('PipelinePanel'),props={client,locale:'en-US'};
  panel.render(props);panel.run();
  await settle();
  const alert=find(panel.render(props),node=>node.props?.role==='alert');
  const text=renderToStaticMarkup(alert);
  assert.doesNotMatch(text,/Fundraising/);
  assert.match(text,/not available for this organization/);
});

test('the giving chart can be switched between each month and a running total', () => {
  const byMonth=html(screen.GivingTrend,{giving,locale:'en-US'});
  assert.match(byMonth,/aria-pressed="true"[^>]*>By month</);
  assert.match(byMonth,/aria-pressed="false"[^>]*>Running total</);
  const total=html(screen.GivingTrend,{giving,locale:'en-US',view:'running'});
  assert.match(total,/aria-pressed="true"[^>]*>Running total</);
  assert.match(total,/Aug: \$2,500\.00 in 2026–2027, \$1,000\.00 in 2025–2026/);
});

test('a chart row opens its area only when a way to open it is given', () => {
  const groups=pipelineStages([{currency:'USD',stages:{prospect:{count:1,requestedCents:100}}}]);
  assert.match(html(screen.GrantPipeline,{groups,locale:'en-US',onOpen(){}}),/<button type="button" class="perf-link">/);
  assert.doesNotMatch(html(screen.GrantPipeline,{groups,locale:'en-US'}),/perf-link/);
});
