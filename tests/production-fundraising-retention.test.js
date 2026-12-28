import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createFundraisingRetention} from '../server/production/fundraisingRetention.js';
import {installFundraisingRoutes} from '../server/production/fundraisingRoutes.js';
import {requireModule} from '../server/production/moduleService.js';
import {createFundraisingApi} from '../src/production/fundraisingApi.js';

const tenantId=randomUUID(),partyId=randomUUID();

const only=codes=>({authorize:async({code})=>({allowed:codes.includes(code)})});
function serviceFixture({codes=['core','fundraising'],zone='Pacific/Auckland',settings={base_currency:'USD',fiscal_year_start_month:7},now='2025-12-31T20:00:00Z'}={}){
  const calls=[];
  const tenantPool={withTransaction:async(tenant,fn,options)=>{
    assert.equal(tenant,tenantId);assert.deepEqual(options,{readOnlySnapshot:true});
    return fn({query:async(sql,values)=>{
      calls.push({sql,values});
      if(sql.includes('/*fundraising:settings*/'))return {rows:settings?[settings]:[]};
      if(sql.includes('/*fr-workspace:zone*/'))return {rows:[{zone}]};
      return {rows:[]};
    }});
  }};
  return {calls,retention:createFundraisingRetention({tenantPool,moduleService:only(codes),clock:()=>new Date(now)})};
}
const read={tenantId,actorRole:'viewer',basis:'calendar',limit:25,offset:0};

test('the current year is the workspace day, not the server day',async()=>{
  // 20:00 UTC on 31 December is already 2026 in Auckland.
  const {retention}=serviceFixture();
  const result=await retention.report(read);
  assert.equal(result.year,2026);assert.equal(result.priorYearLabel,'2025');assert.equal(result.inProgress,true);
  assert.equal(result.retentionRatePercent,null,'nobody gave the year before, so there is no rate');
  assert.equal((await serviceFixture({zone:'America/New_York'}).retention.report(read)).year,2025);
  // Fiscal year from July: 31 December 2025 sits in the year that started in 2025.
  assert.equal((await serviceFixture({zone:'America/New_York'}).retention.report({...read,basis:'fiscal'})).yearLabel,'2025–2026');
});

test('retention needs a reporting role, both modules, a real year that has started and a bounded page',async()=>{
  const {retention,calls}=serviceFixture();
  await assert.rejects(()=>retention.report({...read,actorRole:'member'}),/reporting role/i);
  await assert.rejects(()=>serviceFixture({codes:['core']}).retention.report(read),/unavailable/i);
  await assert.rejects(()=>serviceFixture({codes:['fundraising']}).retention.report(read),/unavailable/i);
  for(const [patch,pattern] of [[{basis:'rolling'},/basis/i],[{year:1800},/year/i],[{year:2025.5},/year/i],[{limit:0},/limit/i],[{limit:101},/limit/i],[{offset:-1},/offset/i]])
    await assert.rejects(()=>retention.report({...read,...patch}),pattern);
  assert.equal(calls.length,0,'nothing was read');
  await assert.rejects(()=>retention.report({...read,year:2027}),/not started/i);
  const unconfigured=await serviceFixture({settings:null}).retention.report(read);
  assert.equal(unconfigured.currency,null);assert.equal(unconfigured.lapsed.total,0);
});

test('every retention query is tenant scoped and reads posted gifts in the base currency without fee payments',async()=>{
  const {retention,calls}=serviceFixture();
  await retention.report({...read,year:2025});
  const queries=calls.filter(call=>call.sql.includes('fundraising_gifts'));
  assert.equal(queries.length,2);
  for(const {sql,values} of queries){
    assert.match(sql,/g\.tenant_id=\$1 AND g\.status='posted' AND g\.currency=\$2/);assert.match(sql,/g\.gift_type<>'fee_payment'/);
    assert.deepEqual(values.slice(0,6),[tenantId,'USD',false,null,null,2025]);
  }
});

const session=role=>(req,res,next)=>{req.productionSession={tenantId,identityId:randomUUID(),membership:{role}};next();};
async function get(path,{role='viewer',state='enabled'}={}){
  const calls=[],app=express(),pass=(req,res,next)=>next();
  app.locals.moduleService={authorize:async({code,action})=>({allowed:state==='enabled'||action==='read'&&state==='suspended',state,code,action})};
  installFundraisingRoutes(app,{fundraisingService:{donorRetention:async input=>{calls.push(input);return {ok:true};}},requireTenantSession:session(role),requireCsrf:pass,requireRecentAuthentication:pass,requireModule});
  app.use((error,req,res,next)=>res.status(error.code==='PERSISTENCE_INVALID'?400:403).json({code:error.code}));
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    const response=await fetch(`http://127.0.0.1:${server.address().port}/api/fundraising${path}`);
    return {status:response.status,json:await response.json(),calls};
  }finally{await new Promise(resolve=>server.close(resolve));}
}

test('the retention route validates its query, keeps the session tenant and follows the read guards',async()=>{
  const ok=await get('/retention?basis=fiscal&year=2025&limit=10&offset=20');
  assert.equal(ok.status,200);assert.deepEqual(ok.json,{retention:{ok:true}});
  assert.equal(ok.calls[0].tenantId,tenantId);assert.equal(ok.calls[0].year,2025);assert.equal(ok.calls[0].limit,10);assert.equal(ok.calls[0].offset,20);assert.equal(ok.calls[0].basis,'fiscal');
  const plain=await get('/retention');
  assert.equal(plain.calls[0].basis,'calendar');assert.equal(plain.calls[0].limit,25);assert.equal(plain.calls[0].offset,0);assert.equal(plain.calls[0].year,undefined);
  for(const bad of ['/retention?basis=week','/retention?year=25x','/retention?limit=1000',`/retention?tenantId=${randomUUID()}`]){
    const refused=await get(bad);assert.equal(refused.status,400,bad);assert.equal(refused.calls.length,0);
  }
  assert.equal((await get('/retention',{role:'member'})).status,403);
  assert.equal((await get('/retention',{state:'disabled'})).status,403);
  assert.equal((await get('/retention',{state:'suspended'})).status,200);
});

const root=new URL('../',import.meta.url);
function load(path,react=React){
  const result=buildSync({entryPoints:[fileURLToPath(new URL(path,root))],bundle:true,write:false,format:'cjs',platform:'node',external:['react'],loader:{'.css':'empty'},logLevel:'silent'});
  const module={exports:{}};
  new Function('require','module','exports',result.outputFiles[0].text)(()=>react,module,module.exports);
  return module.exports;
}
const screen=load('src/production/FundraisingRetention.jsx');
const html=(props={})=>renderToStaticMarkup(React.createElement(screen.default,{client:{request:async()=>({})},locale:'en-US',...props}));
const group=(donors,priorCashCents,cashCents)=>({donors,priorCashCents,priorNoncashCents:0,cashCents,noncashCents:0});
const report={basis:'calendar',year:2025,yearLabel:'2025',priorYearLabel:'2024',inProgress:false,currency:'USD',priorDonors:3,retentionRatePercent:33.3,
  groups:{retained:group(1,1000,2500),new:group(1,0,400),reactivated:group(0,0,0),lapsed:group(2,4567,0)},
  lapsed:{total:30,limit:25,offset:0,rows:[{partyId,displayName:'Ada <Lovelace>',lastGiftDate:'2024-11-09',priorCashCents:4500,priorNoncashCents:67}]},basis_note:undefined,basisText:'Posted gifts.'};

test('the report shows the rate, the four groups and each lapsed donor linked to their record',()=>{
  const markup=html({seed:{retention:report}});
  assert.match(markup,/<h2[^>]*>Donor retention<\/h2>/);assert.match(markup,/33\.3%/);assert.match(markup,/1 of 3/);
  for(const word of ['Retained','New','Reactivated','Lapsed'])assert.match(markup,new RegExp(`<th scope="row">${word}`));
  assert.match(markup,/\$25\.00/);assert.match(markup,/\$45\.67/);assert.match(markup,/>2024 cash</);assert.match(markup,/>2025 in-kind</);
  assert.match(markup,new RegExp(`<a href="/\\?view=people&amp;id=${partyId}">Ada &lt;Lovelace&gt;</a>`));
  assert.match(markup,/2024-11-09/);assert.match(markup,/1–1 of 30/);assert.match(markup,/<button[^>]*aria-disabled="true"[^>]*>Previous page<\/button>/);
  assert.match(markup,/<button(?![^>]*aria-disabled="true")[^>]*>Next page<\/button>/);
  for(const [id,label] of [['fr-retention-basis','Year type'],['fr-retention-year','Year']])assert.match(markup,new RegExp(`<label for="${id}">${label}`));
});

test('loading, empty, unfinished-year and no-rate states are stated in words',()=>{
  assert.match(html(),/role="status"/);
  const none={donors:0,priorCashCents:0,priorNoncashCents:0,cashCents:0,noncashCents:0};
  const empty=html({seed:{retention:{...report,inProgress:true,priorDonors:0,retentionRatePercent:null,groups:{retained:none,new:none,reactivated:none,lapsed:none},lapsed:{total:0,limit:25,offset:0,rows:[]}}}});
  assert.match(empty,/No rate/);assert.match(empty,/No lapsed/);assert.match(empty,/2025 is not over/);
});

test('the report is requested through the fundraising API',async()=>{
  const calls=[],api=createFundraisingApi({request:async path=>{calls.push(path);return {retention:report};}});
  assert.equal((await api.donorRetention({basis:'fiscal',year:'2025',limit:25,offset:0})).year,2025);
  assert.equal(calls[0],'/fundraising/retention?basis=fiscal&year=2025&limit=25&offset=0');
});

// The screen without a DOM: hooks are recorded and an effect runs when its dependencies change, as React would.
function mounted(props){
  let index=0,pending=[];
  const state=[],ran=[];
  const react={...React,
    useContext:context=>context._currentValue,
    useState(initial){const i=index++;if(!(i in state))state[i]=typeof initial==='function'?initial():initial;return [state[i],value=>{state[i]=typeof value==='function'?value(state[i]):value;}];},
    useRef(initial){const i=index++;return state[i]??=({current:initial});},
    useEffect(fn,deps){pending.push({i:index++,fn,deps});},
    useMemo(fn){index++;return fn();}
  };
  const Component=load('src/production/FundraisingRetention.jsx',react).default,requests=[];
  const all={client:{request:path=>{requests.push(path);return new Promise(()=>{});}},locale:'en-US',...props};
  let tree;
  const render=()=>{
    index=0;pending=[];tree=Component(all);
    for(const {i,fn,deps} of pending)if(!ran[i]||deps.some((value,n)=>!Object.is(value,ran[i][n]))){ran[i]=deps;fn();}
  };
  render();render();
  const walk=(predicate,node)=>{
    if(Array.isArray(node)){for(const child of node){const match=walk(predicate,child);if(match)return match;}return null;}
    if(!node?.props)return null;
    return predicate(node)?node:walk(predicate,node.props.children);
  };
  const find=predicate=>walk(predicate,tree);
  const button=label=>find(node=>node.type==='button'&&node.props.children===label);
  const settle=()=>{render();render();};
  return {requests,find,button,act(fn){fn();settle();}};
}
const submit=screen=>screen.act(()=>screen.find(node=>node.type==='form').props.onSubmit({preventDefault(){}}));
const type=(screen,value)=>screen.act(()=>screen.find(node=>node.type==='input').props.onChange({target:{value}}));

test('the workspace tab asks for the report: a missing or null seed is not data',()=>{
  const Workspace=load('src/production/FundraisingWorkspace.jsx').default;
  const capabilities={read:true,write:true,export:true};
  const markup=renderToStaticMarkup(React.createElement(Workspace,{client:{request:async()=>({})},locale:'en-US',role:'staff',initialTab:'retention',
    modules:[{code:'core',state:'enabled',capabilities},{code:'fundraising',state:'enabled',capabilities}],
    seed:{settings:{configured:true,baseCurrency:'USD'},reference:{campaigns:[],designations:[]}}}));
  assert.match(markup,/Calculating retention/);
  // In production the workspace has no seed at all and passes null down.
  assert.deepEqual(mounted({seed:null}).requests,['/fundraising/retention?basis=calendar&offset=0&limit=25']);
});

test('busy and end-of-list buttons stay focusable and ignore clicks',()=>{
  const screen=mounted({seed:{retention:report}});
  for(const label of ['Previous page','Next page','Show year'])assert.equal(screen.button(label).props.disabled,undefined,label);
  assert.equal(screen.button('Previous page').props['aria-disabled'],true);
  screen.act(()=>screen.button('Previous page').props.onClick());
  assert.equal(screen.requests.length,0,'there is no page before the first');
  screen.act(()=>screen.button('Next page').props.onClick());
  assert.deepEqual(screen.requests,['/fundraising/retention?basis=calendar&offset=25&limit=25']);
  for(const label of ['Previous page','Next page','Show year'])assert.equal(screen.button(label).props['aria-disabled'],true,label);
  screen.act(()=>screen.button('Previous page').props.onClick());
  screen.act(()=>screen.button('Next page').props.onClick());
  submit(screen);
  assert.equal(screen.requests.length,1,'nothing is asked twice while the page loads');
});

test('an invalid year moves focus to the year field, every time it is submitted',()=>{
  const screen=mounted({seed:{retention:report}});
  let focused=0;
  screen.find(node=>node.type==='form').props.ref.current={querySelector:selector=>selector==='[aria-invalid="true"]'?{focus(){focused++;}}:null};
  type(screen,'25x');submit(screen);
  assert.equal(screen.find(node=>node.type==='input').props['aria-invalid'],'true');assert.equal(focused,1);
  submit(screen);
  assert.equal(focused,2);assert.equal(screen.requests.length,0);
});

test('a loaded year and basis are announced',()=>{
  assert.match(html({seed:{retention:report}}),/<p class="sr-only" role="status">Showing 2025 compared with 2024, calendar year\.<\/p>/);
  assert.match(html(),/<p class="sr-only" role="status"><\/p>/);
});
