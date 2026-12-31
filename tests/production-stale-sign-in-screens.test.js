import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync,readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {SIGN_IN_AGAIN,SIGN_IN_AGAIN_MESSAGE} from '../shared/signInAgain.js';

// A screen refused only because the sign-in is old must pass on the server's sentence. Any other refusal keeps its own.
const stale=()=>Object.assign(new Error(SIGN_IN_AGAIN_MESSAGE),{status:403,code:SIGN_IN_AGAIN});
// A write whose confirmation the person cancelled: nothing was done, and the screen must still say why.
const cancelled=()=>Object.assign(new Error(SIGN_IN_AGAIN_MESSAGE),{status:440,code:SIGN_IN_AGAIN});
const refused=()=>Object.assign(new Error('Request was refused.'),{status:403,code:'REQUEST_REFUSED'});

const bundles=new Map();
function component(source,react){
 if(!bundles.has(source)){
  const entry=fileURLToPath(new URL('../src/production/'+source+'.jsx',import.meta.url));
  bundles.set(source,buildSync({entryPoints:[entry],write:false,platform:'node',bundle:true,format:'cjs',
   loader:{'.css':'empty'},external:['react']}).outputFiles[0].text);
 }
 const module={exports:{}};
 new Function('require','module','exports',bundles.get(source))(()=>react,module,module.exports);
 return module.exports;
}
const tick=async()=>{for(let i=0;i<5;i++)await new Promise(done=>setImmediate(done));};
function find(node,predicate){
 if(!React.isValidElement(node))return;
 if(predicate(node))return node;
 for(const child of React.Children.toArray(node.props.children)){const hit=find(child,predicate);if(hit)return hit;}
}
function screen(source,name,props,reply){
 const state=[],effects=[];let i=0;
 const Component=component(source,{...React,
  useState(v){const k=i++;if(!(k in state))state[k]=typeof v==='function'?v():v;return [state[k],n=>state[k]=typeof n==='function'?n(state[k]):n];},
  useRef(v){return state[i++]??={current:v};},useEffect(fn){effects.push(fn);},useMemo(fn){return fn();},
  useContext:context=>context._currentValue})[name];
 const client={request:async(path,options)=>reply(path,options)};
 const tree=()=>{i=0;effects.length=0;return Component({client,...props});};
 const html=()=>renderToStaticMarkup(tree());
 const mount=async()=>{tree();for(const effect of [...effects])effect();await tick();html();await tick();};
 const click=label=>{const button=find(tree(),n=>n.type==='button'&&n.props.children===label);assert.ok(button,label);button.props.onClick();};
 return {tree,html,mount,click};
}
const escaped=text=>renderToStaticMarkup(React.createElement('i',null,text)).slice(3,-4);
const says=(html,text)=>assert.ok(html.includes(escaped(text)),'expected "'+text+'" in '+html);

const access={role:'owner',admin:true,writable:true,write:true};
const id=randomUUID();
const opportunity={opportunityId:id,name:'Library weekend',location:'Town hall',assignmentVersion:1,status:'open',shiftCount:1};
const enrollment={enrollmentId:id,version:1,partyActive:true,status:'active',startsOn:'2028-01-01',assignmentVersion:1,planName:'Supporters'};
const posted={settlementId:id,postingId:id,status:'posted',currency:'USD',currencyScale:2,grossMinor:100,netMinor:100};
const session={membership:{membershipId:randomUUID(),role:'helper',status:'active'},identity:{identityId:randomUUID()}};
const noop=()=>{};

const loads=[
 ['Membership','MembershipWorkspace','MembershipSession',{access},'check your access to Membership.'],
 ['Service','ServiceWorkspace','ServiceSession',{access},'check your access to Service.'],
 ['Payments','PaymentsWorkspace','PaymentsSession',{access,recoveryRef:{current:null},sources:{}},'check your Payments access.'],
 ['Payouts','PaymentsSettlements','default',{access,provider:'test',sources:{},recoveryRef:{current:null},onGuard:noop,onIntent:noop},'check your Payments access.'],
 ['Settlement source','PaymentsSources','default',{access,provider:'test',row:posted,sources:{},recoveryRef:{current:null},onGuard:noop},'Check your access to Membership or Fundraising'],
 ['Marketing contacts','MarketingWorkspace','MarketingSession',{access},'check your access to Marketing.'],
 ['Marketing audiences','MarketingDefinitions','default',{access,kind:'audiences',onRecovery:noop},'check your access to Marketing.'],
 ['Marketing campaigns','MarketingCampaigns','default',{access,onRecovery:noop},'check your access to Marketing.'],
 ['Member’s own memberships','MemberSelf','MemberSession',{session,memberships:[]},'check your access to Membership.'],
 ['Volunteer opportunities','VolunteerWorkspace','VolunteerSession',{access,identityId:id},'check your access to Volunteer.'],
 ['Volunteer hours','VolunteerHours','VolunteerHours',{access,detail:{opportunity,shifts:[],signups:[]},identityId:id},'Only a different owner or administrator'],
 ['Volunteer reminders','VolunteerReminders','VolunteerReminders',{access,opportunity,onRecovery:noop},'check your access to Volunteer.'],
 ['Volunteer’s own shifts','VolunteerSelf','SelfSession',{session,memberships:[]},'check with an organizer.'],
 ['Intelligence','IntelligenceWorkspace','IntelligenceSession',{access},'Access needs to be checked.']
];

test('each screen shows the server’s sentence for a stale sign-in, and its own words for other refusals',async t=>{
 const had={window:globalThis.window,document:globalThis.document};
 globalThis.window={setTimeout:()=>0,clearTimeout:noop,setInterval:()=>0,clearInterval:noop,addEventListener:noop,removeEventListener:noop};
 globalThis.document={hidden:false,visibilityState:'visible',addEventListener:noop,removeEventListener:noop};
 t.after(()=>Object.assign(globalThis,had));
 for(const [label,source,name,props,own] of loads)await t.test(label,async()=>{
  const old=screen(source,name,props,async()=>{throw stale();});await old.mount();
  says(old.html(),SIGN_IN_AGAIN_MESSAGE);assert.doesNotMatch(old.html(),/check your access|check your Payments access|Access needs to be checked|check with an organizer|Check access to the source/i);
  const left=screen(source,name,props,async()=>{throw cancelled();});await left.mount();says(left.html(),SIGN_IN_AGAIN_MESSAGE);
  const other=screen(source,name,props,async()=>{throw refused();});await other.mount();
  says(other.html(),own);assert.ok(!other.html().includes(SIGN_IN_AGAIN_MESSAGE));
 });
});

// A dialog or panel hands its refusal up as (status, error); the parent chooses the words.
const listing=key=>({[key]:[],page:1,hasMore:false});
const parents=[
 ['Membership dialog','MembershipWorkspace','MembershipSession',{access},()=>({...listing('enrollments'),asOf:'2028-02-29'}),'Enroll member',
  'onRefused',error=>[403,'',error]],
 ['Service dialog','ServiceWorkspace','ServiceSession',{access},path=>path.startsWith('/crm/members')?{members:[]}:
  path.startsWith('/service/queues')?listing('queues'):listing('cases'),'New case','onRefused',error=>[403,error]],
 ['Payments dialog','PaymentsWorkspace','PaymentsSession',{access,recoveryRef:{current:null},sources:{}},
  ()=>({...listing('intents'),provider:'test'}),'New planned payment','onRefused',error=>[403,error,'prepare']],
 ['Settlement dialog','PaymentsSettlements','default',{access,provider:'test',sources:{},recoveryRef:{current:null},onGuard:noop,onIntent:noop},
  ()=>listing('settlements'),null,'onDenied',error=>[403,error]],
 ['Audience dialog','MarketingDefinitions','default',{access,kind:'audiences',onRecovery:noop},()=>listing('audiences'),'New audience',
  'onRefused',error=>[403,error]],
 ['Campaign dialog','MarketingCampaigns','default',{access,onRecovery:noop},()=>listing('campaigns'),'New campaign','onRefused',error=>[403,error]]
];

test('a refusal handed up by a dialog keeps the stale sign-in sentence',async t=>{
 for(const [label,source,name,props,reply,button,prop,args] of parents)await t.test(label,async()=>{
  const view=screen(source,name,props,async path=>reply(path));await view.mount();
  if(button)view.click(button);
  else find(view.tree(),n=>n.type==='button'&&/payout|settlement/i.test(n.props.children)).props.onClick();
  find(view.tree(),n=>typeof n.props[prop]==='function').props[prop](...args(stale()));
  says(view.html(),SIGN_IN_AGAIN_MESSAGE);
  const again=screen(source,name,props,async path=>reply(path));await again.mount();
  if(button)again.click(button);
  else find(again.tree(),n=>n.type==='button'&&/payout|settlement/i.test(n.props.children)).props.onClick();
  find(again.tree(),n=>typeof n.props[prop]==='function').props[prop](...args(cancelled()).map(value=>value===403?440:value));
  says(again.html(),SIGN_IN_AGAIN_MESSAGE);
 });
});

test('panels hand the refusal up with its error',async t=>{
 const panels=[
  ['Member access','MemberSelf','MemberSelfAccess',{access,enrollment,onRecovery:noop,onReset:noop}],
  ['Dues','MembershipDues','MembershipDues',{access,enrollment,onRecovery:noop}]
 ];
 for(const [label,source,name,props] of panels)await t.test(label,async()=>{
  const error=stale(),seen=[];
  const view=screen(source,name,{...props,onRefused:(...args)=>seen.push(args)},async()=>{throw error;});await view.mount();
  assert.ok(seen[0]?.includes(error),label);
 });
});

// The dialogs need whole forms to submit, so their hand-up is pinned in the source instead.
test('no screen that hands a refusal up drops the error',()=>{
 const root=fileURLToPath(new URL('../src/production/',import.meta.url));
 const covered=readdirSync(root).filter(file=>/^(Member|Membership|Service|Payments|Marketing|Volunteer|Intelligence).*\.jsx$/.test(file));
 const dropped=covered.flatMap(file=>[...readFileSync(root+file,'utf8').matchAll(/\bon(?:Refused|Denied)\((\w+)(\??\.status)([^)]*)\)/g)]
  .filter(([,error,,rest])=>!new RegExp('\\b'+error+'\\b').test(rest)).map(match=>file+' '+match[0]));
 assert.deepEqual(dropped,[]);
});
