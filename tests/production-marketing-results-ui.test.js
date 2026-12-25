import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createResultsApi} from '../src/production/MarketingResultsApi.js';

const campaign={campaignId:randomUUID(),version:2,status:'approved',recipientCount:5};
const none={status:'unavailable'};
const base={campaignId:campaign.campaignId,version:2};
const results={...base,basis:'test_run',sent:0,startedAt:'2026-12-01T16:30:00.000Z',startDay:'2026-12-01',endDay:'2026-12-31',days:30,recipientCount:5,
 gifts:{status:'available',people:2,totals:[{currency:'JPY',scale:2,gifts:1,cashMinor:100000,inKindMinor:0},{currency:'USD',scale:2,gifts:3,cashMinor:1005,inKindMinor:250}]},
 events:{status:'available',people:2,registrations:3},memberships:none,
 volunteerHours:{status:'available',people:1,minutes:90},consentWithdrawn:{status:'available',people:0}};

function component(react){
 const entry=fileURLToPath(new URL('../src/production/MarketingResults.jsx',import.meta.url));
 const built=buildSync({entryPoints:[entry],write:false,platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react']});
 const module={exports:{}};
 new Function('require','module','exports',built.outputFiles[0].text)(id=>{assert.equal(id,'react');return react;},module,module.exports);
 return module.exports.default;
}
const tick=()=>new Promise(done=>setImmediate(done));
function find(node,predicate){
 if(!React.isValidElement(node))return;
 if(predicate(node))return node;
 for(const child of React.Children.toArray(node.props.children)){const hit=find(child,predicate);if(hit)return hit;}
}
async function panel(reply){
 const state=[],effects=[],calls=[],refused=[];
 let i=0;
 const Panel=component({...React,
  useState(v){const k=i++;if(!(k in state))state[k]=typeof v==='function'?v():v;return [state[k],n=>state[k]=typeof n==='function'?n(state[k]):n];},
  useRef(v){return state[i++]??={current:v};},useEffect(fn){effects.push(fn);}});
 const client={request:async(path,options)=>{calls.push(path);return reply(path,options,calls.length);}};
 const tree=()=>{i=0;effects.length=0;return Panel({client,campaign,onRefused:status=>refused.push(status)});};
 tree();effects[0]();await tick();
 return {calls,refused,tree,find:predicate=>find(tree(),predicate),html:()=>renderToStaticMarkup(tree())};
}
const path='/marketing/campaigns/'+campaign.campaignId+'/results?version=2&days=';

test('no test run says plainly that there are no results',async()=>{
 const view=await panel(()=>({...base,basis:null}));
 const html=view.html();
 assert.deepEqual(view.calls,[path+'30']);
 assert.match(html,/No email was sent, so there are no results\./);
 assert.doesNotMatch(html,/After the test run|<dt>/);
});

test('after a test run the panel says nothing was sent, labels UTC, says followed and shows each currency alone',async()=>{
 const view=await panel(()=>results),html=view.html();
 assert.match(html,/<h3[^>]*>After the test run\. No email was sent\.<\/h3>/);
 assert.match(html,/UTC/);assert.match(html,/followed/);
 assert.doesNotMatch(html,/caused|raised|because of|delivered|attribut/i);
 assert.match(html,/role="status"/);
 assert.match(html,/JPY|¥/);assert.match(html,/\$10\.05/);assert.match(html,/\$2\.50/);assert.match(html,/1,000\.00/);
 assert.doesNotMatch(html,/1,010\.05/);
 assert.match(html,/Membership[^<]*<\/dt><dd>Unavailable<\/dd>/);
 assert.match(html,/Withdrew email consent<\/dt><dd>0 people<\/dd>/);
 assert.match(html,/1\.5 hours/);
 assert.match(html,/more than one campaign/);
});

test('a labelled day choice reads the chosen window',async()=>{
 const view=await panel(url=>({...results,days:Number(url.split('days=')[1])}));
 const select=view.find(node=>node.type==='select');
 assert.ok(view.find(node=>node.type==='label'&&find(node,child=>child.type==='select')));
 select.props.onChange({target:{value:'90'}});await tick();
 assert.deepEqual(view.calls,[path+'30',path+'90']);
});

test('a failed read offers a retry, and a refusal is handed to the campaign screen',async()=>{
 const failed=await panel((url,options,n)=>{if(n===1)throw Object.assign(new Error('private'),{status:500});return results;});
 assert.match(failed.html(),/role="alert"/);assert.doesNotMatch(failed.html(),/private|<dt>/);
 failed.find(node=>node.type==='button'&&node.props.children==='Refresh results').props.onClick();await tick();
 assert.match(failed.html(),/After the test run/);
 for(const status of [401,403,404]){
  const view=await panel(()=>{throw Object.assign(new Error('private'),{status});});
  assert.deepEqual(view.refused,[status]);
 }
});

test('unverified result data is not shown',async()=>{
 const gift=results.gifts.totals[0];
 for(const change of [{campaignId:randomUUID()},{version:1},{basis:'delivery'},{sent:1},{days:31},{startDay:'yesterday'},
  {memberships:{status:'unavailable',people:0}},{events:{status:'available',people:-1,registrations:0}},
  {gifts:{status:'available',people:1,totals:[gift,gift]}},{gifts:{status:'available',people:1,totals:[{...gift,cashMinor:1.5}]}}]){
  const api=createResultsApi({request:async()=>({...results,...change})});
  await assert.rejects(api.results(campaign,30),JSON.stringify(change));
 }
});
