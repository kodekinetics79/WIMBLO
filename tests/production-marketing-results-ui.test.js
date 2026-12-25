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

function component(react,source='MarketingResults'){
 const entry=fileURLToPath(new URL('../src/production/'+source+'.jsx',import.meta.url));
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
 return {calls,refused,effects,tree,find:predicate=>find(tree(),predicate),html:()=>renderToStaticMarkup(tree())};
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
 assert.match(html,/Consent withdrawn or email blocked<\/dt><dd>0 people<\/dd>/);
 assert.match(html,/1 hr 30 min by 1 person/);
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

test('volunteer time is shown in hours and minutes, never as a fraction',async()=>{
 for(const [minutes,text] of [[50,'0 hr 50 min'],[100,'1 hr 40 min']]){
  const view=await panel(()=>({...results,volunteerHours:{status:'available',people:1,minutes}}));
  assert.ok(view.html().includes('<dd>'+text+' by 1 person</dd>'),view.html());
 }
});

test('labels say what each count holds and what drops out',async()=>{
 const view=await panel(()=>({...results,memberships:{status:'available',people:1,memberships:2}})),html=view.html();
 assert.match(html,/<dd>2 joins and renewals by 1 person<\/dd>/);
 assert.match(html,/Event registrations including waitlist, not cancelled<\/dt>/);
 assert.match(html,/Consent withdrawn or email blocked<\/dt>/);
 assert.match(html,/Voided gifts, refunded gifts, fee payments, cancelled memberships and reversed hours are left out\./);
 const one=await panel(()=>({...results,memberships:{status:'available',people:1,memberships:1}}));
 assert.match(one.html(),/<dd>1 join or renewal by 1 person<\/dd>/);
});

test('the refresh button stays in place while loading and ignores a second press',async()=>{
 let release;
 const view=await panel((url,options,n)=>n===1?results:new Promise(done=>release=done));
 const refresh=()=>view.find(node=>node.type==='button'&&node.props.children==='Refresh results');
 assert.equal(refresh().props['aria-disabled'],false);
 refresh().props.onClick();
 assert.ok(refresh(),'the focused control must not be removed');
 assert.equal(refresh().props['aria-disabled'],true);
 refresh().props.onClick();
 assert.equal(view.calls.length,2);
 release(results);await tick();
 assert.equal(refresh().props['aria-disabled'],false);
});

test('only a manual load moves focus to its error',async()=>{
 const view=await panel(()=>{throw Object.assign(new Error('private'),{status:500});});
 const focused=()=>{
  let count=0;
  view.tree();
  view.find(node=>node.props.role==='alert').ref.current={focus(){count++;}};
  view.effects.at(-1)();
  return count;
 };
 assert.equal(focused(),0);
 view.find(node=>node.type==='button'&&node.props.children==='Refresh results').props.onClick();await tick();
 assert.equal(focused(),1);
});

test('a late answer for an earlier day choice does not replace the chosen one',async()=>{
 let late;
 const answer=days=>({...results,days,events:{status:'available',people:days,registrations:days}});
 const view=await panel(url=>{
  const days=Number(url.split('days=')[1]);
  return days===90?new Promise(done=>late=()=>done(answer(90))):answer(days);
 });
 const choose=days=>view.find(node=>node.type==='select').props.onChange({target:{value:String(days)}});
 choose(90);choose(7);await tick();
 late();await tick();
 assert.match(view.html(),/7 registrations by 7 people/);
 assert.doesNotMatch(view.html(),/90 registrations/);
});

test('the campaign screen removes the results panel while a test run save is unconfirmed',async()=>{
 const state=[];let i=0,effects=[];
 const Screen=component({...React,
  useState(v){const k=i++;if(!(k in state))state[k]=typeof v==='function'?v():v;return [state[k],n=>state[k]=typeof n==='function'?n(state[k]):n];},
  useRef(v){return state[i++]??={current:v};},useEffect(fn){effects.push(fn);},useMemo(fn){return fn();}},'MarketingCampaigns');
 const row={...campaign,name:'Garden update',audienceId:randomUUID(),audienceName:'Supporters',audienceVersion:1,
  templateId:randomUUID(),templateName:'Hello',templateVersion:1,sourceDigest:'f'.repeat(64),recipientCount:1};
 const recipient={partyId:randomUUID(),partyName:'A',partyVersion:1,contactId:randomUUID(),contactVersion:1,consentVersion:1,email:'a@example.test'};
 const client={request:async path=>path.includes(row.campaignId)
  ?{campaign:row,template:{subject:'Activity update',body:'Thanks.'},current:true,recipients:[recipient],page:1,hasMore:false}
  :{campaigns:[row],page:1,hasMore:false}};
 const tree=()=>{i=0;effects=[];return Screen({client,access:{role:'owner',admin:true,writable:true},onRecovery(){}});};
 const named=name=>find(tree(),node=>node.type.name===name);
 tree();effects[0]();await tick();
 await find(tree(),node=>node.type==='button'&&node.props.children==='Open campaign').props.onClick();await tick();
 assert.ok(named('MarketingResults'));
 const first=named('MarketingResults').key;
 named('MarketingRuns').props.onRecovery(true);
 assert.equal(named('MarketingResults'),undefined,'its refusal would clear the unconfirmed request');
 named('MarketingRuns').props.onRecovery(false);
 assert.equal(named('MarketingResults').key,first);
});
