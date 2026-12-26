import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';

const root=new URL('../',import.meta.url);
function hookHarness(path){
  let index=0,state=[],effects=[];
  const mock={...React,
    useState(initial){const i=index++;if(!(i in state))state[i]=typeof initial==='function'?initial():initial;return [state[i],value=>{state[i]=typeof value==='function'?value(state[i]):value;}];},
    useRef(initial){const i=index++;return state[i]??=({current:initial});},
    useEffect(fn){index++;effects.push(fn);}
  };
  const result=buildSync({entryPoints:[fileURLToPath(new URL(path,root))],bundle:true,write:false,format:'cjs',platform:'node',external:['react'],logLevel:'silent'});
  const module={exports:{}};
  new Function('require','module','exports',result.outputFiles[0].text)(()=>mock,module,module.exports);
  return {render(props){index=0;effects=[];return module.exports.default(props);},effects:()=>effects};
}
const findAll=(node,predicate,found=[])=>{
  if(!node||typeof node!=='object')return found;
  if(predicate(node))found.push(node);
  for(const child of React.Children.toArray(node.props?.children))findAll(child,predicate,found);
  return found;
};
const find=(node,predicate)=>findAll(node,predicate)[0]??null;
const textOf=node=>typeof node==='string'||typeof node==='number'?String(node):React.Children.toArray(node?.props?.children).map(textOf).join('');
const button=(tree,label)=>find(tree,node=>node.type==='button'&&textOf(node).trim()===label);
const field=(tree,name)=>find(tree,node=>node.props?.name===name);
const said=(tree,role)=>findAll(tree,node=>node.props?.role===role).map(textOf).join(' | ');
const settle=()=>new Promise(resolve=>setImmediate(resolve));

const modules=[{code:'core',name:'Core CRM',state:'enabled'},{code:'events',name:'Events',state:'suspended'},{code:'fundraising',name:'Fundraising',state:'enabled'}];
const item=(key,extra={})=>({key,sourceStates:{core:'enabled',fundraising:'enabled'},signInNeeded:false,canExport:true,...extra});
const listing=(reports=['members_giving','event_then_giving','volunteers_giving','dues_settled'].map(key=>item(key)),events=[{eventId:'e-1',name:'Spring gala',startsAt:'2026-03-04T18:00:00.000Z'}])=>({reports,events});
const giftRow={personName:'Ada Lovelace',personId:'p-1',giftCount:2,giftTotalText:'USD 12.00',giftTotalMinor:1200,currency:'USD',currencyScale:2,plans:'Friends',memberSince:'2026-01-01',membershipEnds:'2027-01-01',eventName:'Spring gala',eventStartsAt:'2026-03-04T18:00:00.000Z',checkedInAt:'2026-03-04T18:30:00.000Z'};
const fail=(status,code,message)=>Object.assign(new Error(message),{status,code});
function screen({lists=[listing()],answer=()=>({rows:[giftRow],truncated:false,sourceStates:{core:'enabled'}})}={}){
  const h=hookHarness('src/production/CrossReports.jsx'),calls=[];
  let read=0;
  const client={request:async(path,options={})=>{
    calls.push({path,...options});
    if(path==='/crm/cross-reports'){const value=lists[Math.min(read++,lists.length-1)];if(value instanceof Error)throw value;return value;}
    const value=answer(path,options.body);if(value instanceof Error)throw value;return value;
  }};
  const props={client,modules};
  let tree=h.render(props);
  const draw=()=>(tree=h.render(props));
  return {calls,draw,tree:()=>tree,async load(){h.effects()[0]();await settle();return draw();},
    change(name,value){field(tree,name).props.onChange({target:{value,checked:true}});return draw();},
    choose(key){find(tree,node=>node.props?.name==='cross-question'&&node.props.value===key).props.onChange({target:{value:key}});return draw();},
    async run(){find(tree,node=>node.type==='form').props.onSubmit({preventDefault(){}});await settle();return draw();},
    async press(label){button(tree,label).props.onClick();await settle();return draw();}};
}

test('the four questions are sentences, only those the server opens, with two labelled dates',async()=>{
  const s=screen({lists:[listing([item('members_giving'),item('event_then_giving')])]});
  assert.match(said(s.tree(),'status'),/Loading cross-module reports/);
  const tree=await s.load();
  assert.equal(textOf(find(tree,node=>node.type==='h2')),'Across modules');
  assert.deepEqual(findAll(tree,node=>node.props?.name==='cross-question').map(node=>node.props.value),['members_giving','event_then_giving']);
  assert.match(textOf(tree),/Which members also gave in this period\?/);
  assert.equal(field(tree,'cross-from').props.type,'date');assert.equal(field(tree,'cross-to').props.type,'date');
  assert.equal(field(tree,'cross-event'),null);
});

test('a failed list offers a retry, and no open report is said in words',async()=>{
  const s=screen({lists:[fail(500,'REQUEST_REFUSED','Internal service error.'),listing([])]});
  let tree=await s.load();
  assert.match(said(tree,'alert'),/could not be loaded/i);
  tree=await s.press('Try again');
  assert.match(textOf(tree),/No cross-module reports are open to you/);
});

test('a run sends the two dates only and shows each person with exact totals',async()=>{
  const s=screen();await s.load();
  s.change('cross-from','2026-01-01');s.change('cross-to','2026-12-31');
  const tree=await s.run();
  assert.deepEqual(s.calls.at(-1),{path:'/crm/cross-reports/members_giving/run',method:'POST',body:{from:'2026-01-01',to:'2026-12-31'}});
  assert.match(textOf(find(tree,node=>node.type==='table')),/Members who gave.*Ada Lovelace.*Friends.*USD 12\.00/);
  assert.equal(textOf(find(tree,node=>node.type==='th'&&node.props.scope==='row')),'Ada Lovelace');
  assert.match(said(tree,'status'),/1 row\./);
  assert.match(textOf(tree),/leave out fee payments/);
});

test('the event question takes an event and a number of days and says gave after attending',async()=>{
  const s=screen();await s.load();
  s.choose('event_then_giving');
  let tree=await s.run();
  assert.equal(s.calls.length,1,'nothing is sent without an event');
  const summary=find(tree,node=>node.props?.role==='alert');
  assert.equal(summary.props.tabIndex,-1);assert.ok(summary.props.ref,'the summary can take focus');
  assert.match(textOf(summary),/Choose an event/);
  assert.equal(field(tree,'cross-event').props['aria-invalid'],'true');
  s.change('cross-event','e-1');s.change('cross-days','0');
  tree=await s.run();
  assert.match(said(tree,'alert'),/1 to 366/);
  s.change('cross-days','14');s.change('cross-from','2026-01-01');s.change('cross-to','2026-12-31');
  tree=await s.run();
  assert.deepEqual(s.calls.at(-1).body,{from:'2026-01-01',to:'2026-12-31',eventId:'e-1',withinDays:14});
  assert.match(textOf(tree),/Gave after attending/);
  assert.match(textOf(tree),/2026-03-04 18:30 UTC/);
  assert.doesNotMatch(textOf(tree),/because of/i);
});

test('dates the wrong way round are refused on screen',async()=>{
  const s=screen();await s.load();
  s.change('cross-from','2026-12-31');s.change('cross-to','2026-01-01');
  const tree=await s.run();
  assert.equal(s.calls.length,1);
  assert.match(said(tree,'alert'),/From date must be on or before the to date/);
});

test('empty and paused results are said in words',async()=>{
  const s=screen({answer:()=>({rows:[],truncated:false,sourceStates:{core:'enabled',events:'suspended'}})});await s.load();
  let tree=await s.run();
  assert.match(said(tree,'status'),/No members gave in this period\./);
  assert.match(said(tree,'status'),/Events is paused\. These figures include only what was recorded before the pause\./);
  assert.equal(find(tree,node=>node.type==='table'),null);
});

test('a cut list says so',async()=>{
  const s=screen({answer:()=>({rows:[giftRow],truncated:true,sourceStates:{}})});await s.load();
  assert.match(said(await s.run(),'status'),/Only the first 1 rows are shown/);
});

test('dues rows carry the test-only and entered-by-staff wording and never say paid',async()=>{
  const row={personName:'Bea',enrollmentId:'m-1',termVersion:1,assessedAt:'2026-05-01T10:00:00.000Z',assessedText:'BHD 1.005',netSettledText:'BHD 1.005',refundText:'BHD 0.000',settlementSource:'Settlements entered by staff',recordType:'Test only',settlementStatus:'Posted, test only, no money moved'};
  const s=screen({answer:()=>({rows:[row],truncated:false,sourceStates:{}})});await s.load();
  s.choose('dues_settled');
  const text=textOf(await s.run());
  assert.match(text,/Settlements entered by staff/);assert.match(text,/Test only/);assert.match(text,/BHD 1\.005/);
  assert.doesNotMatch(text,/\bpaid\b/i);assert.doesNotMatch(text,/balance owed|outstanding/i);
});

test('sign-in needed is said before anything is sent',async()=>{
  const s=screen({lists:[listing([item('members_giving',{signInNeeded:true})])]});
  const tree=await s.load();
  assert.match(said(tree,'status'),/Sign in again to run this report/);
  assert.equal(button(tree,'Run report').props.disabled,true);
  assert.equal(button(tree,'Export CSV').props.disabled,true);
});

test('a refusal reads the list again: closed, or a sign-in that has aged',async()=>{
  const refused=()=>fail(403,'REQUEST_REFUSED','Request was refused.');
  const closed=screen({lists:[listing(),listing([item('event_then_giving')])],answer:refused});await closed.load();
  let tree=await closed.run();
  assert.match(said(tree,'alert'),/You can't open one of the records this report uses\./);
  assert.equal(find(tree,node=>node.type==='table'),null);
  const aged=screen({lists:[listing(),listing([item('members_giving',{signInNeeded:true})])],answer:refused});await aged.load();
  tree=await aged.run();
  assert.match(said(tree,'status')+said(tree,'alert'),/Sign in again to run this report/);
  assert.doesNotMatch(textOf(tree),/can't open/);
  const exported=screen({answer:refused});await exported.load();
  assert.match(said(await exported.press('Export CSV'),'alert'),/Sign in again to export this report/);
  const named=screen({answer:()=>fail(403,'SIGN_IN_AGAIN','Sign in again to continue.')});await named.load();
  assert.match(said(await named.run(),'alert'),/Sign in again to continue\./);
});

test('too slow and too large keep the server advice to shorten the dates, and export is offered only where allowed',async()=>{
  const s=screen({answer:path=>path.endsWith('/run')?fail(503,'REPORT_TIMEOUT','The report took too long. Shorten the dates.'):fail(422,'REPORT_TOO_LARGE','The report is too large to export. Shorten the dates.')});
  await s.load();
  assert.match(said(await s.run(),'alert'),/took too long\. Shorten the dates/);
  assert.match(said(await s.press('Export CSV'),'alert'),/too large to export\. Shorten the dates/);
  assert.equal(s.calls.at(-1).response,'text');
  const viewer=screen({lists:[listing([item('event_then_giving',{canExport:false})])]});
  assert.equal(button(await viewer.load(),'Export CSV'),null);
});

test('rows on screen clear as soon as the question or a date changes',async()=>{
  const s=screen();await s.load();await s.run();
  assert.equal(find(s.change('cross-to','2026-06-01'),node=>node.type==='table'),null);
  await s.run();
  assert.equal(find(s.choose('volunteers_giving'),node=>node.type==='table'),null);
});

test('the report screen mounts the section once, anew for each role, membership and module state, and not offline',()=>{
  const source=readFileSync(new URL('src/production/ReportsWorkspace.jsx',root),'utf8');
  assert.equal(source.match(/<CrossReports /g)?.length,1);
  assert.match(source,/offline\?null:<CrossReports key=\{JSON\.stringify\(\[role,membership\?\.membershipId,modules\.map\(item=>\[item\.code,item\.state\]\)\]\)\}/);
});
