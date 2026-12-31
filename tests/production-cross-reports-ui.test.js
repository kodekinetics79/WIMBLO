import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {resolveTerms} from '../shared/organizationWording.js';

const root=new URL('../',import.meta.url);
// The workspace's words, as a screen reads them with useWording().
let terms=resolveTerms();
function hookHarness(path){
  let index=0,state=[],effects=[];
  const mock={...React,
    useState(initial){const i=index++;if(!(i in state))state[i]=typeof initial==='function'?initial():initial;return [state[i],value=>{state[i]=typeof value==='function'?value(state[i]):value;}];},
    useRef(initial){const i=index++;return state[i]??=({current:initial});},
    useEffect(fn){index++;effects.push(fn);},
    useContext:()=>({terms})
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
const giftRow={personName:'Ada Lovelace',personId:'p-1',giftCount:2,cashTotalText:'USD 12.00',cashTotalMinor:1200,inKindText:'USD 3.50',inKindMinor:350,currency:'USD',currencyScale:2,plans:'Friends',memberSince:'2026-01-01',membershipEnds:'2027-01-01',eventName:'Spring gala',eventStartsAt:'2026-03-04T18:00:00.000Z',checkedInAt:'2026-03-04T18:30:00.000Z'};
const fail=(status,code,message)=>Object.assign(new Error(message),{status,code});
function screen({view={locale:'en-US'},lists=[listing()],answer=()=>({rows:[giftRow],truncated:false,sourceStates:{core:'enabled'}})}={}){
  const h=hookHarness('src/production/CrossReports.jsx'),calls=[];
  let read=0;
  const client={request:async(path,options={})=>{
    calls.push({path,...options});
    if(path==='/crm/cross-reports'){const value=lists[Math.min(read++,lists.length-1)];if(value instanceof Error)throw value;return value;}
    const value=answer(path,options.body);if(value instanceof Error)throw value;return value;
  }};
  const props={client,modules,...view};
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
  assert.match(textOf(tree),/Mar 4, 2026, 6:30 PM UTC/);
  assert.doesNotMatch(textOf(tree),/because of/i);
});

test('event and check-in times are shown in the workspace zone, named',async()=>{
  const row={...giftRow,eventName:'Spring gala',eventStartsAt:'2026-03-04T18:00:00.000Z',checkedInAt:'2026-03-04T18:30:00.000Z'};
  const s=screen({view:{timeZone:'Pacific/Auckland',locale:'en-US'},answer:()=>({rows:[row],sourceStates:{core:'enabled'}})});
  await s.load();s.choose('event_then_giving');
  assert.match(textOf(s.tree()),/Spring gala \(2026-03-05\)/);
  s.change('cross-event','e-1');s.change('cross-from','2026-01-01');s.change('cross-to','2026-12-31');
  const tree=await s.run();
  assert.match(textOf(tree),/Mar 5, 2026, 7:30 AM Pacific\/Auckland/);
  assert.doesNotMatch(textOf(find(tree,node=>node.type==='table')),/UTC/);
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
  const row={personName:'Bea',enrollmentId:'m-1',termVersion:1,assessedAt:'2026-05-01T10:00:00.000Z',assessedText:'BHD 1.005',netSettledText:'BHD 1.005',settlementSource:'Settlements entered by staff',recordType:'Test only',settlementStatus:'Posted, test only, no money moved'};
  const s=screen({answer:()=>({rows:[row],truncated:false,sourceStates:{}})});await s.load();
  s.choose('dues_settled');
  const text=textOf(await s.run());
  assert.match(text,/Settlements entered by staff/);assert.match(text,/Test only/);assert.match(text,/BHD 1\.005/);
  assert.doesNotMatch(text,/\bpaid\b/i);assert.doesNotMatch(text,/balance owed|outstanding/i);
});

test('sign-in needed is said before anything is sent',async()=>{
  const s=screen({lists:[listing([item('members_giving',{signInNeeded:true})])]});
  const tree=await s.load();
  assert.match(said(tree,'status'),/asked to confirm it’s you when you run it/);
  // Pressing Run is what asks for the confirmation, so it must be offered.
  assert.equal(button(tree,'Run report').props.disabled,false);
  assert.equal(button(tree,'Export CSV').props.disabled,false);
});

test('a refusal reads the list again: closed, or a sign-in that has aged',async()=>{
  const refused=()=>fail(403,'REQUEST_REFUSED','Request was refused.');
  const closed=screen({lists:[listing(),listing([item('event_then_giving')])],answer:refused});await closed.load();
  let tree=await closed.run();
  assert.match(said(tree,'alert'),/You can't open one of the records this report uses\./);
  assert.equal(find(tree,node=>node.type==='table'),null);
  const aged=screen({lists:[listing(),listing([item('members_giving',{signInNeeded:true})])],answer:refused});await aged.load();
  tree=await aged.run();
  assert.match(said(tree,'status')+said(tree,'alert'),/asked to confirm it’s you when you run it/);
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

test('the dues question also covers payments recorded by hand, and a hand row is not called a test',async()=>{
  const row={personName:'Bea',enrollmentId:'m-1',termVersion:1,assessedAt:'2026-05-01T10:00:00.000Z',assessedText:'BHD 1.005',netSettledText:'BHD 0.500',settlementSource:'Payments recorded by hand',recordType:'Recorded by hand',settlementStatus:'Received, entered by staff'};
  const s=screen({answer:()=>({rows:[row],truncated:false,sourceStates:{}})});await s.load();
  let tree=s.choose('dues_settled');
  assert.match(textOf(tree),/Which assessed dues have a posted, linked settlement or a payment recorded by hand\?/);
  assert.match(textOf(tree),/Settlement rows are entered by staff and are test only: no money moved\./);
  assert.match(textOf(tree),/Rows recorded by hand are money staff received and still hold, less money returned; void payments are left out\./);
 assert.match(textOf(tree),/Money held for dues that are now void, or in another currency, is not listed here; see Payments recorded by hand\./);
  tree=await s.run();
  const table=textOf(find(tree,node=>node.type==='table'));
  assert.match(table,/Assessed dues with a settlement or a recorded payment.*Net settled or held.*Payments recorded by hand.*Recorded by hand/);
  assert.doesNotMatch(table,/test/i);
  const empty=screen({answer:()=>({rows:[],truncated:false,sourceStates:{}})});await empty.load();
  empty.choose('dues_settled');
  assert.match(said(await empty.run(),'status'),/No dues with a settlement or a recorded payment in this period\./);
});

test('rows on screen clear as soon as the question or a date changes',async()=>{
  const s=screen();await s.load();await s.run();
  assert.equal(find(s.change('cross-to','2026-06-01'),node=>node.type==='table'),null);
  await s.run();
  assert.equal(find(s.choose('volunteers_giving'),node=>node.type==='table'),null);
});

test('cash and gifts in kind stand in their own columns and the note says so',async()=>{
  const s=screen();await s.load();
  const tree=await s.run(),table=textOf(find(tree,node=>node.type==='table'));
  assert.match(table,/Cash total.*In-kind value.*USD 12\.00.*USD 3\.50/);
  assert.match(textOf(tree),/Cash total leaves out gifts in kind/);
  assert.doesNotMatch(textOf(tree),/including gifts in kind/);
});

test('dues rows show no refund column, since the net already takes off refunds and losses',async()=>{
  const s=screen({answer:()=>({rows:[{personName:'Bea'}],truncated:false,sourceStates:{}})});await s.load();
  s.choose('dues_settled');
  assert.doesNotMatch(textOf(find(await s.run(),node=>node.type==='table')),/Refund/);
  assert.match(textOf(s.tree()),/Net settled takes off refunds and losses made after posting\. Dues with an open dispute are left out\./);
});

test('a period longer than 366 days is refused on screen and nothing is sent',async()=>{
  const s=screen();await s.load();
  s.change('cross-from','2025-01-01');s.change('cross-to','2026-01-03');
  let tree=await s.run();
  assert.equal(s.calls.length,1);
  assert.match(said(tree,'alert'),/Choose dates no more than 366 days apart\./);
  assert.match(textOf(tree),/Choose dates up to 366 days apart\./);
  s.change('cross-to','2026-01-02');await s.run();
  assert.equal(s.calls.length,2);
});

test('a cut event list says so',async()=>{
  const events=listing().events;
  for(const eventsTruncated of [false,true]){
    const s=screen({lists:[{...listing(),events,eventsTruncated}]});await s.load();
    assert.equal(/Only the 500 most recent events are listed\./.test(textOf(s.choose('event_then_giving'))),eventsTruncated);
  }
});

test('a refused report names the question that was refused, not the one now shown',async()=>{
  const s=screen({lists:[listing(),listing([item('members_giving')])],answer:()=>fail(403,'REQUEST_REFUSED','Request was refused.')});
  await s.load();
  s.choose('volunteers_giving');
  const tree=await s.run();
  assert.equal(field(tree,'cross-question').props.value,'members_giving');
  assert.match(said(tree,'alert'),/Who had approved volunteer hours in this period and also gave\?.*You can't open one of the records this report uses\./);
});

test('one status region says running, then finished',async()=>{
  let release;
  const waiting=new Promise(resolve=>{release=resolve;});
  const s=screen({answer:()=>waiting});await s.load();
  const statuses=tree=>findAll(tree,node=>node.props?.role==='status').map(textOf);
  assert.deepEqual(statuses(s.tree()),['']);
  find(s.tree(),node=>node.type==='form').props.onSubmit({preventDefault(){}});
  assert.deepEqual(statuses(s.draw()),['Running the report…']);
  release({rows:[giftRow],truncated:false,sourceStates:{}});
  await settle();await settle();
  assert.deepEqual(statuses(s.draw()),['Report finished. 1 row.']);
});

test('too many requests says it may take up to five minutes',async()=>{
  for(const act of ['run','export']){
    const s=screen({answer:()=>fail(429,'RATE_LIMITED','Too many requests. Please try again shortly.')});await s.load();
    const tree=act==='run'?await s.run():await s.press('Export CSV');
    assert.match(said(tree,'alert'),/it may take up to five minutes/i,act);
  }
});

test('the report screen mounts the section once, anew for each role, membership and module state, and not offline',()=>{
  const source=readFileSync(new URL('src/production/ReportsWorkspace.jsx',root),'utf8');
  assert.equal(source.match(/<CrossReports /g)?.length,1);
  assert.match(source,/offline\?null:<CrossReports key=\{JSON\.stringify\(\[role,membership\?\.membershipId,modules\.map\(item=>\[item\.code,item\.state\]\)\]\)\}/);
});

test("the questions, headings and notes use the organization's words",async()=>{
  terms=resolveTerms('charity',{member:{singular:'Partner',plural:'Partners'},gift:{singular:'Offering',plural:'Offerings'},
    volunteer:{singular:'Steward',plural:'Stewards'},person:{singular:'Neighbour',plural:'Neighbours'}});
  try{
    const s=screen();
    let tree=await s.load();
    assert.match(textOf(tree),/Which Partners also gave in this period\?/);
    assert.match(textOf(tree),/Who had approved Steward hours in this period and also gave\?/);
    assert.match(textOf(tree),/Offerings count posted Offerings and leave out fee payments, voided Offerings and refunds\. Cash total leaves out Offerings in kind/);
    tree=await s.run();
    assert.match(textOf(find(tree,node=>node.type==='table')),/^Partners who gave.*Partner since.*Offerings.*Cash total/);
    s.choose('volunteers_giving');tree=await s.run();
    assert.match(textOf(find(tree,node=>node.type==='table')),/^Stewards who gave/);
    s.choose('event_then_giving');
    assert.match(textOf(s.tree()),/Counts Neighbours checked in to the event, and their Offerings from the day of the event/);
    const empty=screen({answer:()=>({rows:[],truncated:false,sourceStates:{}})});await empty.load();
    assert.match(said(await empty.run(),'status'),/No Partners gave in this period\./);
    empty.choose('volunteers_giving');assert.match(said(await empty.run(),'status'),/No Stewards gave in this period\./);
  }finally{terms=resolveTerms();}
});

test('default words keep the text exactly',async()=>{
  const s=screen();
  let tree=await s.load();
  for(const text of ['Which members also gave in this period?','Who had approved volunteer hours in this period and also gave?',
    'Gifts count posted gifts and leave out fee payments, voided gifts and refunds. Cash total leaves out gifts in kind, which have their own column. Each currency has its own row.'])
    assert.ok(textOf(tree).includes(text),text);
  tree=await s.run();
  assert.match(textOf(find(tree,node=>node.type==='table')),/^Members who gaveNameMembership plansMember sinceMembership endsGiftsCash totalIn-kind value/);
  s.choose('event_then_giving');
  assert.ok(textOf(s.tree()).includes("Counts people checked in to the event, and their gifts from the day of the event to the number of days after it that also fall between your two dates."));
  s.choose('volunteers_giving');
  assert.match(textOf(find(await s.run(),node=>node.type==='table')),/^Volunteers who gave/);
});
