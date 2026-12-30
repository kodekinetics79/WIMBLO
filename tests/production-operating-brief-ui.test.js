import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import * as fundraisingApi from '../src/production/fundraisingApi.js';
import * as fundraisingLabels from '../src/production/fundraisingLabels.js';
import * as fundraisingMoney from '../src/production/fundraisingMoney.js';
import * as workspaceTime from '../src/production/workspaceTime.js';
import * as screenGuide from '../src/production/screenGuide.js';
import * as performanceData from '../src/production/performanceData.js';
import * as fundraisingDonors from '../src/production/fundraisingDonors.js';
import {wordingModules} from './wording-test-support.js';

// The brief keeps every hook in one component, so this small harness can run its loads and render the result.
function harness(screen='src/production/OperatingBrief.jsx'){
 let index=0,effects=[];const state=[];
 const mock={...React,useState(initial){const i=index++;if(!(i in state))state[i]=typeof initial==='function'?initial():initial;return [state[i],value=>state[i]=typeof value==='function'?value(state[i]):value];},
  useRef(initial){const i=index++;return state[i]??=({current:initial});},useEffect(fn){index++;effects.push(fn);}};
 const load=path=>{const module={exports:{}},code=transformSync(readFileSync(new URL('../'+path,import.meta.url),'utf8'),{loader:'jsx',format:'cjs'}).code;
  const require=id=>id==='react'?mock:id==='./screenGuide.js'?screenGuide:id==='./performanceData.js'?performanceData:id==='./fundraisingDonors.js'?fundraisingDonors:id==='./PerformanceDashboard.jsx'?{GivingTrend:({giving})=>React.createElement('div',null,giving.configured?'Monthly chart for '+giving.window.label:'Set up fundraising to chart gifts by month.'),CampaignGoals:function CampaignGoals(){return null;},GrantPipeline:function GrantPipeline(){return null;}}:id==='./FundraisingStates.jsx'?load('src/production/FundraisingStates.jsx'):id==='./fundraisingApi.js'?fundraisingApi:id==='./fundraisingLabels.js'?fundraisingLabels:id==='./fundraisingMoney.js'?fundraisingMoney:id==='./workspaceTime.js'?workspaceTime:id==='./OperatingBrief.jsx'?load('src/production/OperatingBrief.jsx'):id==='./AtAGlance.jsx'?load('src/production/AtAGlance.jsx'):wordingModules[id];
  new Function('require','module','exports',code)(require,module,module.exports);return module.exports;};
 const Screen=load(screen).default;
 return {render(props){index=0;effects=[];return Screen(props);},run:async()=>{effects.forEach(fn=>fn());await new Promise(resolve=>setTimeout(resolve,0));}};
}
const nodes=(node,found=[])=>{if(Array.isArray(node))node.forEach(child=>nodes(child,found));else if(node&&typeof node==='object'){found.push(node);nodes(node.props?.children,found);}return found;};
const textOf=node=>Array.isArray(node)?node.map(textOf).join(''):node&&typeof node==='object'?textOf(node.props?.children):typeof node==='string'||typeof node==='number'?String(node):'';
const button=(tree,label)=>nodes(tree).find(node=>node.type==='button'&&(node.props['aria-label']===label||textOf(node).includes(label)));
const html=tree=>renderToStaticMarkup(tree);

const nav=(...keys)=>keys.map(key=>({key,writable:true,label:key}));
const ALL=nav('home','people','work','reports','fundraising','grants','service','settings');
const summary={groupBy:'fiscal_year',currency:'EUR',rows:[
 {key:'2023–2024',label:'2023–2024',giftCount:1,donorCount:1,totalCents:100},
 {key:'2025–2026',label:'2025–2026',giftCount:4,donorCount:3,totalCents:250000},
 {key:'2026–2027',label:'2026–2027',giftCount:2,donorCount:2,cashCents:123456,totalCents:123456}],totals:{giftCount:7,donorCount:5,totalCents:373556}};
const grants={asOf:'2026-12-26',pipeline:[{currency:'EUR',stages:{prospect:{count:1,requestedCents:1000},preparing:{count:1,requestedCents:2000},submitted:{count:1,requestedCents:3000},awarded:{count:4,requestedCents:9000},declined:{count:0,requestedCents:0},closed:{count:0,requestedCents:0}}}],
 decisionsLast365:[{currency:'EUR',awardedCount:2,awardedCents:500000,declinedCount:1}],milestones:{open:3,overdue:1,dueNext30:2,completedLast30:0},
 upcoming:[{milestoneId:'m1',grantId:'g1',name:'Interim report',grantName:'Youth fund',dueDate:'2026-12-01',overdue:true},
  {milestoneId:'m2',grantId:'g1',name:'Budget due',grantName:'Youth fund',dueDate:'2026-12-26',overdue:false},
  {milestoneId:'m3',grantId:'g1',name:'Far milestone',grantName:'Youth fund',dueDate:'2027-03-01',overdue:false}]};
const DONOR='a1111111-1111-4111-8111-111111111111';
const DATA={
 '/crm/due-tasks':{rows:[{title:'Call the venue',status:'open',dueAt:'2026-12-20T10:00:00Z',record:{id:'r-venue',name:'Riverside Hall'}},{title:'Send minutes',status:'open',dueAt:'2026-12-26T23:00:00Z'},{title:'Next week task',status:'open',dueAt:'2026-12-27T09:00:00Z'}],truncated:false},
 '/service/cases':{cases:[{caseId:'c1',subject:'Housing referral',partyName:'Sam Lee',dueAt:'2026-12-22T09:00:00Z',overdue:true,escalated:false}]},
 '/service/overview':{totals:{open:6,waiting:2,closed:9,unassigned:1,overdue:1,escalated:0,mine:3},queues:[{queueId:'q1'}]},
 '/grants/summary':grants,
 '/fundraising/pledges':{pledges:[{pledgeId:'p1',partyId:DONOR,name:'Annual pledge',currency:'EUR',overdueCents:5000},{pledgeId:'p2',partyId:'b',name:'Paid up pledge',currency:'EUR',overdueCents:0}]},
 '/fundraising/summary':path=>path.includes('groupBy=month')
  ?{summary:{currency:'EUR',rows:[{key:'2025-08',cashCents:100000},{key:'2026-08',cashCents:100000},{key:'2026-12',cashCents:23456}],totals:{cashCents:path.includes('to=2025-12-26')?100000:223456}}}
  :path.includes('groupBy=campaign')?{summary:{currency:'EUR',rows:[{key:'c-1',cashCents:6400000}]}}:{summary},
 '/fundraising/settings':{settings:{configured:true,fiscalYearStartMonth:7,currency:'EUR'}},
 '/fundraising/campaigns':{campaigns:[{campaignId:'c-1',name:'Year-end appeal',status:'active',goalCents:10000000,currency:'EUR'}]},
 '/fundraising/gifts':{gifts:[{giftId:'g-1',partyId:DONOR,giftDate:'2026-12-20',amountCents:150000,currency:'EUR'}]},
 [`/crm/parties/${DONOR}`]:{party:{displayName:'Margaret Ellison'}},
 '/fundraising/designations':{designations:[{designationId:'d1'}]},
 '/crm/members':{members:[{identityId:'1'},{identityId:'2'}]}
};
function client(over={}){
 const calls=[];
 return {calls,request:async(path,options={})=>{calls.push([path,options]);const key=path.split('?')[0];const value=Object.hasOwn(over,key)?over[key]:DATA[key];if(value instanceof Error)throw value;return typeof value==='function'?value(path):value;}};
}
const props=(over={})=>({client:client(),navigation:ALL,role:'owner',timeZone:'UTC',browserZone:'UTC',locale:'en-GB',now:new Date('2026-12-26T12:00:00Z'),parties:[{partyId:'x'}],partyStatus:'ready',canImport:true,
 navigate(){},openRecord(){},onAddRelationship(){},onImport(){},onRetryParties(){},...over});
async function show(given){const h=harness();h.render(given);await h.run();return {h,tree:h.render(given)};}

test('needs attention lists overdue and due-today work from each admitted source and leaves later work out',async()=>{
 const given=props(),{tree}=await show(given),page=html(tree);
 assert.match(page,/Needs attention/);
 for(const text of ['Call the venue','Send minutes','Housing referral','Sam Lee','Interim report','Budget due','Annual pledge','€50.00'])assert.ok(page.includes(text),text);
 const attention=html(nodes(tree).find(node=>node.props?.['aria-labelledby']==='brief-attention-heading'));
 assert.doesNotMatch(attention,/Next week task|Far milestone|Paid up pledge/);
 assert.doesNotMatch(page,/Next week task|Paid up pledge/);
 assert.match(page,/Due today/);assert.match(page,/Overdue/);
 const paths=given.client.calls.map(([path])=>path);
 assert.ok(paths.includes('/service/cases?status=unresolved&attention=overdue'));
 assert.ok(paths.includes('/fundraising/pledges?status=active&limit=100&asOf=2026-12-26'));
 assert.ok(paths.includes('/grants/summary?asOf=2026-12-26'));
 assert.ok(paths.includes('/crm/due-tasks?through=2026-12-27'));
 assert.ok(given.client.calls.every(([,options])=>options.method===undefined&&options.body===undefined),'the home page only reads, so it never spends the bulk allowance');
});

test('the day a task is due follows the workspace time zone',async()=>{
 const {tree}=await show(props({timeZone:'Pacific/Auckland',now:new Date('2026-12-25T20:00:00Z')}));
 assert.match(html(tree),/Call the venue/);
 assert.doesNotMatch(html(tree),/Send minutes|Next week task/);
});

test('every attention row opens its record or screen',async()=>{
 const seen=[],{tree}=await show(props({navigate:route=>seen.push(route),openRecord:id=>seen.push(id)}));
 for(const label of ['Annual pledge','Call the venue','See all tasks','Housing referral','Interim report'])button(tree,label).props.onClick();
 assert.deepEqual(seen,[DONOR,'r-venue','work','service','grants']);
 assert.match(textOf(button(tree,'Call the venue')),/Riverside Hall/,'the row says which person or organization the task is about');
 assert.equal(button(tree,'Send minutes'),undefined,'a task sent without a record is not a button');
});

test('the banner shows what came in this fiscal year, against last year, with the campaign goal and open figures',async()=>{
 const page=html((await show(props())).tree);
 assert.match(page,/Raised this fiscal year/);assert.match(page,/€1,234\.56/);
 assert.match(page,/23% more than by the same date last year/);
 assert.match(page,/2 gifts from 2 donors/);
 assert.match(page,/Year-end appeal/);assert.match(page,/€64,000\.00 of €100,000\.00/);assert.match(page,/64% of goal/);
 assert.match(page,/Open applications/);assert.match(page,/€60\.00/);
 assert.match(page,/Awarded, last 365 days/);assert.match(page,/€5,000\.00/);
 assert.match(page,/Unassigned/);assert.match(page,/Assigned to you/);
});

test('gifts by month, the latest gifts and what is coming up each have their own panel',async()=>{
 const seen=[],given=props({openRecord:id=>seen.push(id)}),{tree}=await show(given),page=html(tree);
 assert.match(page,/Monthly chart for 2026–2027/);
 assert.match(page,/Recent gifts/);assert.match(page,/Margaret Ellison/);assert.match(page,/€1,500\.00/);
 button(tree,'Margaret Ellison').props.onClick();
 assert.deepEqual(seen,[DONOR]);
 const soon=html(nodes(tree).find(node=>node.props?.['aria-labelledby']==='brief-soon-heading'));
 assert.match(soon,/Far milestone/);assert.doesNotMatch(soon,/Interim report|Budget due/);
 assert.ok(given.client.calls.some(([path])=>path==='/fundraising/gifts?status=posted&limit=5'));
});

test('home asks what the person wants to do, in plain words, and starts the walk-through',async()=>{
 const asked=[],previous={window:globalThis.window,CustomEvent:globalThis.CustomEvent};
 globalThis.window={dispatchEvent:event=>asked.push([event.type,event.detail])};
 try{
  const {tree}=await show(props()),page=html(tree);
  assert.match(page,/What would you like to do\?/);
  button(tree,'Record a gift').props.onClick();
  button(tree,'Add a person or organization').props.onClick();
  assert.deepEqual(asked,[['wimblo:guide','record-gift'],['wimblo:guide','add-person']]);
 }finally{globalThis.window=previous.window;}
});

test('someone who can only read is offered no job that changes anything',async()=>{
 const page=html((await show(props({role:'viewer',canImport:false,navigation:ALL.map(item=>({...item,writable:false}))}))).tree);
 assert.doesNotMatch(page,/Record a gift|Add a person or organization|Add a grant application/);
 assert.match(page,/Find a person or organization/);
});

test('only admitted modules are asked for and shown',async()=>{
 const given=props({navigation:nav('home','people','work','reports'),role:'viewer',canImport:false}),page=html((await show(given)).tree);
 assert.deepEqual(given.client.calls.map(([path])=>path),['/crm/due-tasks?through=2026-12-27']);
 assert.match(page,/Call the venue/);
 assert.doesNotMatch(page,/Giving|Grant|Service|Pledge|Getting started/);
});

test('each panel has its own loading state',()=>{
 const page=html(harness().render(props()));
 for(const name of ['tasks','service cases','grant milestones','pledges','giving','grant applications','cases still to finish','gifts by month','recent gifts'])assert.match(page,new RegExp('role="status"[^>]*>Loading '+name));
});

test('one failing endpoint leaves the other panels and offers a retry of that one',async()=>{
 let fail=true;
 const given=props({client:client({'/grants/summary':()=>{if(fail)throw Object.assign(new Error('Server unavailable'),{status:500});return grants;},'/service/overview':Object.assign(new Error('old'),{status:403,code:'SIGN_IN_AGAIN'})})});
 const {h,tree}=await show(given),page=html(tree);
 assert.match(page,/Couldn’t load grant milestones/);assert.match(page,/Server unavailable/);
 assert.match(page,/Call the venue/);assert.match(page,/€1,234\.56/);
 assert.match(page,/sign-in is more than 15 minutes old/);
 fail=false;button(tree,'Try again: grant milestones').props.onClick();
 await new Promise(resolve=>setTimeout(resolve,0));
 assert.match(html(h.render(given)),/Interim report/);
});

test('panels with nothing to report say so without inventing figures',async()=>{
 const empty=client({'/crm/due-tasks':{rows:[],truncated:false},'/service/cases':{cases:[]},'/service/overview':{totals:{open:0,waiting:0,closed:0,unassigned:0,overdue:0,escalated:0,mine:0},queues:[{queueId:'q'}]},
  '/grants/summary':{pipeline:[],decisionsLast365:[],milestones:{open:0,overdue:0,dueNext30:0,completedLast30:0},upcoming:[]},'/fundraising/pledges':{pledges:[]},
  '/fundraising/summary':{summary:{currency:null,rows:[],totals:{giftCount:0,donorCount:0,totalCents:0}}},
  '/fundraising/settings':{settings:{configured:false}},'/fundraising/campaigns':{campaigns:[]},'/fundraising/gifts':{gifts:[]}});
 const page=html((await show(props({client:empty}))).tree);
 assert.match(page,/No tasks due/);assert.match(page,/No overdue service cases/);assert.match(page,/No milestones due/);assert.match(page,/No overdue pledges/);
 assert.match(page,/No gifts recorded/);assert.match(page,/No grant applications/);
 assert.doesNotMatch(page,/[$€£]/);
});

test('getting started lists the setup an empty workspace still needs and drops each step once it is done',async()=>{
 const bare={'/fundraising/summary':{summary:{currency:null,rows:[],totals:{giftCount:0,donorCount:0,totalCents:0}}},'/grants/summary':{...grants,pipeline:[],upcoming:[]},'/service/overview':{totals:DATA['/service/overview'].totals,queues:[]},'/crm/members':{members:[{identityId:'1'}]}};
 const seen=[],first=await show(props({client:client(bare),parties:[],onAddRelationship:()=>seen.push('add'),navigate:route=>seen.push(route)}));
 const page=html(first.tree);
 for(const step of ['Add your first person or organization','Set the fundraising currency and fiscal year','Add a grant application','Create a service queue','Invite a colleague'])assert.ok(page.includes(step),step);
 assert.doesNotMatch(page,/Add a designation|Record or import a gift/);
 button(first.tree,'Add your first person or organization').props.onClick();
 button(first.tree,'Invite a colleague').props.onClick();
 assert.deepEqual(seen,['add','settings']);

 const configured=client({...bare,'/fundraising/summary':{summary:{currency:'EUR',rows:[],totals:{giftCount:0,donorCount:0,totalCents:0}}},'/fundraising/designations':{designations:[]}});
 const next=html((await show(props({client:configured,parties:[]}))).tree);
 assert.match(next,/Add a designation/);assert.match(next,/Record or import a gift/);
 assert.doesNotMatch(next,/Set the fundraising currency/);

 assert.doesNotMatch(html((await show(props())).tree),/Getting started/);
});

test('an owner or admin whose times still show in UTC is asked once to choose a time zone',async()=>{
 const label='Choose your time zone';
 const page=async over=>html((await show(props({browserZone:'America/Chicago',timeZone:undefined,...over}))).tree);
 const seen=[],first=await show(props({browserZone:'America/Chicago',timeZone:undefined,navigate:route=>seen.push(route)}));
 button(first.tree,label).props.onClick();assert.deepEqual(seen,['settings']);
 assert.equal(html(first.tree).split(label).length,2);
 // The server writes UTC with any other saved setting, so a stored UTC does not show that anyone chose it.
 assert.ok((await page({timeZone:'UTC',role:'admin'})).includes(label));
 for(const over of [{timeZone:'America/Chicago'},{browserZone:'UTC'},{browserZone:'Etc/UTC'},{role:'staff'},{navigation:ALL.map(item=>({...item,writable:item.key!=='settings'}))}])
  assert.ok(!(await page(over)).includes(label),JSON.stringify(over));
});

test('getting started never offers setup to someone who cannot do it',async()=>{
 const given=props({role:'viewer',canImport:false,parties:[],navigation:ALL.map(item=>({...item,writable:false}))});
 const page=html((await show(given)).tree);
 assert.doesNotMatch(page,/Getting started/);
 assert.ok(!given.client.calls.some(([path])=>path==='/crm/members'||path==='/fundraising/designations'));
});

test('a failed directory load is reported with a retry instead of an empty-workspace step',async()=>{
 let retried=false;
 const {tree}=await show(props({parties:[],partyStatus:'error',onRetryParties:()=>{retried=true;}}));
 assert.doesNotMatch(html(tree),/Add your first/);
 button(tree,'Try again: directory').props.onClick();
 assert.equal(retried,true);
});

test('the home page shows the brief in place of the quick guide, the directory counts and the second menu',()=>{
 let given;
 const module={exports:{}},code=transformSync(readFileSync(new URL('../src/production/CrmWorkspace.jsx',import.meta.url),'utf8'),{loader:'jsx',format:'cjs'}).code;
 const require=id=>id==='react'?React:id.endsWith('.css')?{}:id==='./OperatingBrief.jsx'?{__esModule:true,default:received=>{given=received;return React.createElement('div',null,'brief panels');}}:id==='./workspaceTime.js'?workspaceTime:id==='./loadFocus.js'?{useLoadFocus:()=>({current:null}),keepFocus:()=>{},useKeptFocus:()=>({current:null})}:wordingModules[id]||{__esModule:true,default:()=>null};
 new Function('require','module','exports',code)(require,module,module.exports);
 const membership={membershipId:'m',tenantId:'t',role:'owner'},core={code:'core',state:'enabled',capabilities:{read:true,write:true},config:{displayTimezone:'Europe/Paris',locale:'fr-FR'}};
 const page=renderToStaticMarkup(React.createElement(module.exports.default,{client:{},session:{identity:{identityId:'i',displayName:'Avery'},membership},memberships:[membership],modules:[core],initialRoute:'home',initialParties:[]}));
 assert.match(page,/brief panels/);
 assert.doesNotMatch(page,/Quick guide|Choose a task|Relationships in view|Directory preview|The areas your role can open/);
 assert.equal(given.timeZone,'Europe/Paris');assert.equal(given.locale,'fr-FR');assert.equal(given.role,'owner');
 assert.equal(given.partyStatus,'ready');assert.equal(given.canImport,true);
 assert.ok(given.navigation.some(item=>item.key==='settings'));
});

test('a capped page from the server is never presented as the whole list',async()=>{
 const capped=client({'/service/cases':{...DATA['/service/cases'],hasMore:true},
  '/grants/summary':{...grants,milestones:{...grants.milestones,overdue:14}},
  '/fundraising/pledges':{pledges:Array.from({length:100},(_,index)=>({pledgeId:'p'+index,partyId:DONOR,name:'Pledge '+index,currency:'EUR',overdueCents:0}))}});
 const page=html((await show(props({client:capped}))).tree);
 assert.equal(page.match(/More not shown\./g)?.length,2);
 assert.match(page,/No overdue pledges among the 100 most recent active pledges\./);
});

test('giving shows money received and names in-kind value separately',async()=>{
 const rows=[{key:'y',label:'2026–2027',giftCount:2,donorCount:2,cashCents:100000,noncashCents:5000000,totalCents:5100000}];
 const month={summary:{currency:'EUR',rows:[{key:'2026-08',cashCents:100000}],totals:{cashCents:100000}}};
 const page=html((await show(props({client:client({'/fundraising/summary':path=>path.includes('groupBy=month')?month:{summary:{...summary,rows:rows.map(row=>({...row,key:'2026–2027'}))}}})}))).tree);
 assert.match(page,/€1,000\.00/);assert.match(page,/plus €50,000\.00 in kind/);assert.doesNotMatch(page,/51,000/);
});

test('grant figures name their currency when there are two and count applications, not requests',async()=>{
 const two={...grants,pipeline:[grants.pipeline[0],{...grants.pipeline[0],currency:'USD'}],decisionsLast365:[grants.decisionsLast365[0],{...grants.decisionsLast365[0],currency:'USD'}]};
 const page=html((await show(props({client:client({'/grants/summary':two})}))).tree);
 for(const label of ['Open applications (EUR)','Open applications (USD)','Awarded, last 365 days (EUR)','Awarded, last 365 days (USD)','3 applications'])assert.ok(page.includes(label),label);
 assert.doesNotMatch(page,/3 requested|\(1\)/);
});

test('a case already past its time today reads as overdue',async()=>{
 const one=client({'/crm/due-tasks':{rows:[],truncated:false},'/grants/summary':{...grants,upcoming:[],milestones:{...grants.milestones,overdue:0}},'/service/cases':{cases:[{...DATA['/service/cases'].cases[0],dueAt:'2026-12-26T08:00:00Z'}]}});
 const page=html((await show(props({client:one}))).tree);
 assert.match(page,/Overdue/);assert.doesNotMatch(page,/Due today/);
});

test('a full list of due milestones says there may be more',async()=>{
 const upcoming=Array.from({length:10},(_,index)=>({...grants.upcoming[1],milestoneId:'u'+index}));
 const page=html((await show(props({client:client({'/grants/summary':{...grants,upcoming,milestones:{...grants.milestones,overdue:0}}})}))).tree);
 assert.match(page,/At least 5 more not shown\./);
});

const section=(tree,id)=>html(nodes(tree).find(node=>node.props?.['aria-labelledby']===id));
const reminded=(over={})=>client({'/grants/summary':{...grants,milestones:{...grants.milestones,overdue:0},upcoming:[{...grants.upcoming[2],milestoneId:'r1',name:'Site visit',dueDate:'2027-01-02',reminderDaysBefore:7,...over}]}});

test('a milestone needs attention from the day its reminder window opens, labelled with its due date',async()=>{
 const {tree}=await show(props({client:reminded()})),attention=section(tree,'brief-attention-heading');
 assert.match(attention,/Site visit.*Due 2 Jan 2027/);assert.doesNotMatch(attention,/Overdue · 2 Jan|No milestones due/);
 const soon=section(tree,'brief-soon-heading');
 assert.doesNotMatch(soon,/Site visit/);assert.match(soon,/No other milestones coming up\./);
 for(const reminderDaysBefore of [6,null]){
  const outside=(await show(props({client:reminded({reminderDaysBefore})}))).tree;
  assert.doesNotMatch(section(outside,'brief-attention-heading'),/Site visit/,String(reminderDaysBefore));
  assert.match(section(outside,'brief-soon-heading'),/Site visit/,String(reminderDaysBefore));
 }
});

test('a reminder window opens by today in the workspace time zone',async()=>{
 const at={now:new Date('2026-12-25T20:00:00Z'),client:reminded()};
 const auckland=(await show(props({...at,timeZone:'Pacific/Auckland'}))).tree;
 assert.match(section(auckland,'brief-attention-heading'),/Site visit/);
 const utc=(await show(props({...at,client:reminded()}))).tree;
 assert.doesNotMatch(section(utc,'brief-attention-heading'),/Site visit/);
});

test('a full list of milestones inside their reminder windows says there may be more',async()=>{
 const upcoming=Array.from({length:10},(_,index)=>({...grants.upcoming[2],milestoneId:'w'+index,dueDate:'2027-01-02',reminderDaysBefore:30}));
 const {tree}=await show(props({client:client({'/grants/summary':{...grants,upcoming,milestones:{...grants.milestones,overdue:0}}})}));
 assert.match(section(tree,'brief-attention-heading'),/At least 5 more not shown\./);
});

const noMoneyByMonth={summary:{currency:'EUR',rows:[],totals:{cashCents:0}}};
const giving=(rows,totals)=>client({'/fundraising/summary':path=>path.includes('groupBy=month')?noMoneyByMonth:{summary:{...summary,rows,totals}}});
const raisedCell=tree=>html(nodes(tree).find(node=>String(node.props?.className).includes('home-raised')));

test('gifts that are not this year or last year\u2019s money are not reported as no gifts',async()=>{
 const inKind={key:'2026–2027',label:'2026–2027',giftCount:1,donorCount:1,cashCents:0,noncashCents:5000,totalCents:5000};
 const now=raisedCell((await show(props({client:giving([inKind],{giftCount:1,donorCount:1,totalCents:5000})}))).tree);
 assert.doesNotMatch(now,/No gifts recorded/);assert.match(now,/€0\.00/);assert.match(now,/plus €50\.00 in kind/);
 const older=raisedCell((await show(props({client:giving([],{giftCount:3,donorCount:2,totalCents:900})}))).tree);
 assert.doesNotMatch(older,/No gifts recorded/);assert.match(older,/€0\.00/);
});

test('the headline is the fiscal year figure Fundraising shows, without a comparison worked out another way',async()=>{
 const moved={key:'2026–2027',label:'2026–2027',giftCount:3,donorCount:3,cashCents:200000,noncashCents:0,totalCents:200000};
 const cell=raisedCell((await show(props({client:client({'/fundraising/summary':path=>path.includes('groupBy=month')?DATA['/fundraising/summary'](path):{summary:{...summary,rows:[moved]}}})}))).tree);
 assert.match(cell,/€2,000\.00/);assert.doesNotMatch(cell,/€1,234\.56/);
 assert.doesNotMatch(cell,/than by the same date|home-trend/);
});

test('a full list of earlier milestones does not say nothing is coming',async()=>{
 const full=Array.from({length:10},(_,index)=>({...grants.upcoming[0],milestoneId:'o'+index}));
 const seen=[],{tree}=await show(props({navigate:route=>seen.push(route),client:client({'/grants/summary':{...grants,upcoming:full}})}));
 const soon=nodes(tree).find(node=>node.props?.['aria-labelledby']==='brief-soon-heading');
 assert.doesNotMatch(html(soon),/No milestones coming up/);assert.match(html(soon),/Open grants to see later milestones\./);
 button(soon,'Open grants').props.onClick();
 assert.deepEqual(seen,['grants']);
});

test('a full list with some later milestones says there may be more',async()=>{
 const mixed=Array.from({length:10},(_,index)=>({...grants.upcoming[index<8?0:2],milestoneId:'x'+index}));
 const {tree}=await show(props({client:client({'/grants/summary':{...grants,upcoming:mixed}})}));
 assert.match(html(nodes(tree).find(node=>node.props?.['aria-labelledby']==='brief-soon-heading')),/Far milestone.*More not shown\./);
});

test('a gift that is not money says what it is in the recent list',async()=>{
 const gift=DATA['/fundraising/gifts'].gifts[0];
 const gifts=[{...gift,giftId:'k',giftType:'in_kind'},{...gift,giftId:'f',giftType:'fee_payment'},{...gift,giftId:'c',giftType:'cash'}];
 const page=html((await show(props({client:client({'/fundraising/gifts':{gifts}})}))).tree);
 assert.equal(page.match(/In-kind/g)?.length,1);assert.equal(page.match(/Fee payment/g)?.length,1);
 assert.doesNotMatch(page,/· Cash/);
});

const WORK='src/production/WorkTasks.jsx';
const workProps=(over={})=>({client:client(),timeZone:'UTC',locale:'en-GB',now:new Date('2026-12-26T12:00:00Z'),openRecord(){},...over});
async function showWork(given){const h=harness(WORK);h.render(given);await h.run();return {h,tree:h.render(given)};}
const task=(title,dueAt,record)=>({title,status:'open',dueAt,...(record?{record}:{})});

test('the work screen lists every overdue and coming task with its record',async()=>{
 const overdue=Array.from({length:7},(_,index)=>task('Overdue '+(index+1),'2026-12-0'+(index+1)+'T09:00:00Z',{id:'o'+index,name:'Person '+(index+1)}));
 const rows=[...overdue,task('Today task','2026-12-26T09:00:00Z'),task('Coming task','2027-01-10T09:00:00Z',{id:'c1',name:'Harbor Trust'}),task('Too far off','2027-01-26T09:00:00Z',{id:'f1',name:'Far Org'})];
 const seen=[],given=workProps({client:client({'/crm/due-tasks':{rows,truncated:false}}),openRecord:id=>seen.push(id)});
 const {tree}=await showWork(given),page=html(tree);
 assert.deepEqual(given.client.calls.map(([path])=>path),['/crm/due-tasks?through=2027-01-26']);
 assert.match(page,/<h1[^>]*>Tasks and history<\/h1>/);
 for(const text of ['Overdue 1','Overdue 7','Person 7','Today task','Due today','Coming task','Harbor Trust','Due 10 Jan 2027'])assert.ok(page.includes(text),text);
 assert.doesNotMatch(page,/Too far off|Far Org|more shown|more in the full list/i);
 button(tree,'Coming task').props.onClick();button(tree,'Overdue 7').props.onClick();
 assert.deepEqual(seen,['c1','o6']);
 assert.equal(button(tree,'Today task'),undefined,'a task sent without a record is not a button');
});

test('the work screen says when nothing is due, but not when the list was cut short',async()=>{
 const empty=html((await showWork(workProps({client:client({'/crm/due-tasks':{rows:[],truncated:false}})}))).tree);
 assert.match(empty,/No tasks overdue or due today\./);assert.match(empty,/No tasks due in the next 30 days\./);
 const cut=html((await showWork(workProps({client:client({'/crm/due-tasks':{rows:[task('Old one','2026-12-01T09:00:00Z')],truncated:true}})}))).tree);
 assert.match(cut,/Old one/);assert.match(cut,/More not shown\./);assert.doesNotMatch(cut,/No tasks due in the next 30 days/);
});

test('the work screen says so when tasks cannot be loaded and offers another try',async()=>{
 const page=html((await showWork(workProps({client:client({'/crm/due-tasks':new Error('offline')})}))).tree);
 assert.match(page,/Couldn’t load tasks/);assert.match(page,/Try again/);assert.doesNotMatch(page,/No tasks/);
});

// At a glance: charts for the areas outside fundraising and grants, each drawn from a complete count.
const AREAS=nav('home','people','work','reports','service','membership','events','volunteer','settings');
const months=(values={})=>Array.from({length:12},(_,index)=>{const month=`2026-${String(index+1).padStart(2,'0')}`;return {month,approvedMinutes:values[month]??0};});
const happening=(eventId,name,day,over={})=>({eventId,name,startsAt:day+'T18:00:00Z',endsAt:day+'T21:00:00Z',capacity:40,status:'open',confirmedCount:12,waitlistedCount:0,...over});
const EVENTS={events:[happening('past','Past gala','2026-12-01'),happening('later','Spring walk','2027-04-03',{capacity:100,confirmedCount:5}),
 happening('soon','Winter supper','2027-01-08',{waitlistedCount:2}),happening('shut','Closed tour','2027-01-02',{status:'closed'})]};
const TOTALS={memberships:{active:240,grace:3,scheduled:0,lapsed:7,cancelled:0},volunteerHours:{months:months({'2026-11':150,'2026-12':600}),pendingMinutes:90,hasRecords:true}};
const areaClient=(over={})=>client({'/events':EVENTS,'/home/totals':TOTALS,...over});
const areas=(over={})=>props({navigation:AREAS,client:areaClient(),...over});
const glance=tree=>nodes(tree).find(node=>node.props?.['aria-labelledby']==='home-glance-heading');
const asked=(given,path)=>given.client.calls.filter(([called])=>called===path).length;

test('home draws the other areas at a glance, in words a screen reader can read',async()=>{
 const given=areas(),{tree}=await show(given),page=html(glance(tree));
 assert.match(page,/At a glance/);
 for(const text of ['Cases still to finish','Waiting','1 overdue','9 closed so far',
  'Memberships by status','Active','240','In grace period','Lapsed',
  'Sign-ups for upcoming events','Winter supper','12 of 40 places confirmed','8 Jan 2027','2 on the waitlist','Spring walk','5 of 100 places confirmed',
  'Volunteer hours approved by month','Show as a table','December 2026: 10 hours','November 2026: 2.5 hours','January 2026: 0 hours','1.5 hours waiting for approval'])assert.ok(page.includes(text),text);
 assert.doesNotMatch(page,/Past gala|Closed tour|Scheduled|Cancelled|more not shown/);
 assert.ok(page.indexOf('Winter supper')<page.indexOf('Spring walk'),'the soonest event comes first');
 assert.match(page,/<table><thead><tr><th scope="col">Month<\/th><th scope="col">Hours approved<\/th>/);
 assert.equal(page.match(/<div class="perf-track" aria-hidden="true">/g).length,7,'the bars repeat words already on the page');
 assert.deepEqual(['/home/totals','/events','/service/overview'].map(path=>asked(given,path)),[1,1,1]);
 assert.ok(given.client.calls.every(([,options])=>options.method===undefined&&options.body===undefined));
 const loading=html(harness().render(areas()));
 for(const name of ['cases still to finish','memberships by status','sign-ups for upcoming events','volunteer hours approved by month'])assert.match(loading,new RegExp('role="status"[^>]*>Loading '+name));
});

test('an area that is off or not open to the role has no panel and is not asked for',async()=>{
 const none=areas({navigation:nav('home','people','work','reports')});
 assert.doesNotMatch(html((await show(none)).tree),/At a glance/);
 assert.deepEqual([asked(none,'/home/totals'),asked(none,'/events'),asked(none,'/service/overview')],[0,0,0]);
 const viewer=areas({role:'viewer',canImport:false,navigation:nav('home','people','events','volunteer').map(item=>({...item,writable:false}))});
 const seen=html(glance((await show(viewer)).tree));
 assert.match(seen,/Winter supper/);assert.doesNotMatch(seen,/Volunteer hours|Membership|Cases/);
 assert.equal(asked(viewer,'/home/totals'),0,'a viewer may not read hours or memberships');
 const paused=areas({navigation:nav('home','volunteer').map(item=>({...item,state:item.key==='volunteer'?'suspended':'enabled'}))});
 assert.doesNotMatch(html((await show(paused)).tree),/At a glance|Volunteer hours/);
 assert.equal(asked(paused,'/home/totals'),0);
 const refused=areas({client:areaClient({'/home/totals':{memberships:null,volunteerHours:null}})});
 const page=html(glance((await show(refused)).tree));
 assert.doesNotMatch(page,/Memberships|Volunteer hours/);assert.match(page,/Winter supper/);
});

const nothing={'/service/overview':{totals:{open:0,waiting:0,closed:0,unassigned:0,overdue:0,escalated:0,mine:0},queues:[{queueId:'q'}]},'/events':{events:[]},
 '/home/totals':{memberships:{active:0,grace:0,scheduled:0,lapsed:0,cancelled:0},volunteerHours:{months:months(),pendingMinutes:0,hasRecords:false}}};

test('an area with no records says so and offers the first step, without an empty chart',async()=>{
 const seen=[],{tree}=await show(areas({client:areaClient(nothing),navigate:route=>seen.push(route)})),page=html(glance(tree));
 for(const text of ['No cases yet.','No memberships yet.','No events yet.','No volunteer hours recorded yet.'])assert.ok(page.includes(text),text);
 assert.doesNotMatch(page,/perf-track|perf-plot|<table/);
 for(const label of ['Add your first case','Add your first membership','Add your first event','Record the first hours'])button(glance(tree),label).props.onClick();
 assert.deepEqual(seen,['service','membership','events','volunteer']);
 const reader=areas({client:areaClient(nothing),navigation:AREAS.map(item=>({...item,writable:false}))});
 assert.doesNotMatch(html(glance((await show(reader)).tree)),/<button/,'someone who cannot add is not offered it');
});

test('finished work, past events and old hours are described, not charted as nothing',async()=>{
 const {tree}=await show(areas({client:areaClient({'/service/overview':{totals:{open:0,waiting:0,closed:9,unassigned:0,overdue:0,escalated:0,mine:0},queues:[{queueId:'q'}]},
  '/events':{events:[EVENTS.events[0]]},'/home/totals':{...TOTALS,volunteerHours:{months:months(),pendingMinutes:0,hasRecords:true}}})})),page=html(glance(tree));
 assert.match(page,/Nothing left to finish\. 9 closed so far\./);
 assert.match(page,/No upcoming events are open for sign-up\./);assert.ok(button(glance(tree),'Add an event'));
 assert.match(page,/No hours approved in the last 12 months\./);
 assert.doesNotMatch(page,/perf-plot|No events yet|No volunteer hours recorded|waiting for approval/);
});

test('a long list of events says how many it is showing',async()=>{
 const many={events:Array.from({length:8},(_,index)=>happening('e'+index,'Event '+index,'2027-01-1'+index))};
 const page=html(glance((await show(areas({client:areaClient({'/events':many})}))).tree));
 assert.match(page,/Showing the next 5 of 8 upcoming events\./);
 assert.match(page,/Event 4/);assert.doesNotMatch(page,/Event 5/);
});

test('the hours chart scale stays close to the busiest month',async()=>{
 const given=areas({client:areaClient({'/home/totals':{...TOTALS,volunteerHours:{months:months({'2026-10':1350}),pendingMinutes:0,hasRecords:true}}})});
 const page=html(glance((await show(given)).tree));
 assert.ok(page.includes('<span>25</span><span>12.5</span><span>0</span>'),'22.5 hours is not drawn on a scale of 50');
});

test('totals that fail to load say so in their own panels and can be tried again',async()=>{
 let fail=true;
 const given=areas({client:areaClient({'/home/totals':()=>{if(fail)throw new Error('Server unavailable');return TOTALS;}})});
 const {h,tree}=await show(given),page=html(glance(tree));
 assert.match(page,/Couldn’t load memberships by status/);assert.match(page,/Couldn’t load volunteer hours approved by month/);
 assert.match(page,/Winter supper/);
 fail=false;button(glance(tree),'Try again: memberships by status').props.onClick();
 await new Promise(resolve=>setTimeout(resolve,0));
 assert.match(html(glance(h.render(given))),/In grace period/);
});

test('the overview draws giving and grants as graphs that open their area',async()=>{
 const seen=[],given=props({navigate:route=>seen.push(route)}),{tree}=await show(given),page=html(glance(tree));
 for(const text of ['Gifts by month','Monthly chart for 2026–2027','Grant applications by stage','Campaign goals','Gifts by fund this fiscal year'])assert.ok(page.includes(text),text);
 assert.ok(given.client.calls.some(([path])=>path==='/fundraising/summary?groupBy=designation&from=2026-07-01&to=2026-12-26'));
 const chart=name=>nodes(glance(tree)).find(node=>node.type?.name===name);
 chart('GrantPipeline').props.onOpen();chart('CampaignGoals').props.onOpen();
 assert.deepEqual(seen,['grants','fundraising']);
});

test('owners and admins see the overview first; others see their usual jobs first',async()=>{
 const order=async role=>{const page=html((await show(props({role}))).tree);return page.indexOf('home-glance-heading')<page.indexOf('home-jobs-heading');};
 assert.equal(await order('owner'),true);assert.equal(await order('admin'),true);assert.equal(await order('staff'),false);
});

test('no heading level is skipped when the overview comes first',async()=>{
 for(const role of ['owner','admin','staff']){
  const levels=[...html((await show(props({role}))).tree).matchAll(/<h([1-6])/g)].map(match=>Number(match[1]));
  // The route title is the page's h1, so Home starts below it.
  assert.ok(levels.every((level,at)=>level<=(levels[at-1]??1)+1),`${role}: ${levels.join()}`);
 }
});

// A shortened transition still starts one. A button that appears under a resting pointer must not move at all.
test('reduced motion starts no transition on Home',()=>{
 const css=readFileSync(new URL('../src/production/production.css',import.meta.url),'utf8');
 assert.match(css,/@media \(prefers-reduced-motion:reduce\)\{\.brief-panels \*\{transition:none\}\}/);
});
