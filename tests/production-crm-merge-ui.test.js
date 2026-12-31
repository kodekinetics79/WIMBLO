import {wordingModules} from './wording-test-support.js';
import {SIGN_IN_AGAIN,SIGN_IN_AGAIN_MESSAGE} from '../shared/signInAgain.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import * as workspaceTime from '../src/production/workspaceTime.js';
import {declined} from './declined-support.js';

const source = {partyId:'20000000-0000-4000-8000-000000000001',partyType:'person',displayName:'Élodie 王',status:'active',version:2};
const target = {...source,partyId:'20000000-0000-4000-8000-000000000002',displayName:'Élodie 王',version:5};
const reason = 'Confirmed these are duplicate records.';
const preview = (changes={}) => ({source,target,eligible:true,blockers:[],reviewedToken:'opaque-reviewed-token',expiresAt:new Date(Date.now()+600_000).toISOString(),policy:'history-v2',...changes});
const receipt = (changes={}) => ({merge:{mergeId:'30000000-0000-4000-8000-000000000001',sourcePartyId:source.partyId,targetPartyId:target.partyId,sourceVersion:3,targetVersion:6,createdAt:new Date().toISOString()},source:{...source,status:'merged',version:3},target:{...target,version:6},replayed:false,...changes});
const earlierList = (earlier=[],earlierMore=false) => ({earlier,earlierMore});
const deferred = () => {let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};};
const failure = (status,message='private dependency details') => Object.assign(new Error(message),{status});
const flush = () => new Promise(resolve=>setTimeout(resolve,0));
function api(handle) {
  const calls=[];
  return {calls,async request(path,options={}) {
    calls.push({path,...options});
    const response=handle?.(path,options);if(response!==undefined)return response;
    if(path.includes('/duplicates?'))return {source,candidates:[target],nextOffset:null,truncated:false};
    if(path.startsWith('/crm/parties?'))return {parties:[source,target,{...target,partyId:'20000000-0000-4000-8000-000000000003',status:'inactive'}]};
    if(path===`/crm/parties/${source.partyId}`)return {party:source};
    if(path===`/crm/parties/${target.partyId}`)return {party:target};
    if(path==='/crm/merges/preview')return preview();
    if(path==='/crm/merges')return receipt();
    if(path.endsWith('/earlier'))return earlierList();
    throw new Error(`Unexpected ${path}`);
  }};
}
function harness(client,extra={}) {
  const code=transformSync(readFileSync(new URL('../src/production/RelationshipMerge.jsx',import.meta.url),'utf8'),{loader:'jsx',format:'cjs'}).code;
  let index=0,changed=false,effects=[];const slots=[],deps=[],cleanups=[];
  const mock={...React,useId:()=>'reason-hint',useState(initial){const i=index++;if(!(i in slots))slots[i]=typeof initial==='function'?initial():initial;return [slots[i],value=>{const next=typeof value==='function'?value(slots[i]):value;if(!Object.is(next,slots[i]))changed=true;slots[i]=next;}];},useRef(initial){return slots[index++]??={current:initial};},useEffect(fn,next){const i=index++;if(!deps[i]||next.some((value,j)=>!Object.is(value,deps[i][j])))effects.push(()=>{cleanups[i]?.();deps[i]=next;cleanups[i]=fn();});}};
  const module={exports:{}};new Function('require','module','exports',code)(id=>{if(wordingModules[id])return wordingModules[id];if(id==='./workspaceTime.js')return workspaceTime;assert.equal(id,'react');return mock;},module,module.exports);
  const props={client,party:source,writable:true,administrator:true,...extra};
  return {props,unmount(){cleanups.forEach(fn=>fn?.());},render(){for(let pass=0;pass<12;pass++){index=0;changed=false;effects=[];const tree=module.exports.default(props);effects.forEach(fn=>fn());if(!changed)return tree;}throw new Error('Render did not settle');}};
}
function find(node,predicate){if(!node||typeof node!=='object')return null;if(predicate(node))return node;for(const child of React.Children.toArray(node.props?.children)){const found=find(child,predicate);if(found)return found;}return null;}
const button=(h,label)=>find(h.render(),node=>node.type==='button'&&React.Children.toArray(node.props.children).includes(label));
const field=(h,name)=>find(h.render(),node=>node.props?.name===name);
const markup=h=>renderToStaticMarkup(h.render());
const click=(h,label)=>{const control=button(h,label);assert.ok(control,`Missing button: ${label}`);return control.props.onClick({preventDefault(){}});};
const change=(h,name,value)=>{const control=field(h,name);assert.ok(control,`Missing field: ${name}`);control.props.onChange({target:{name,value,checked:value}});};
async function ready(client=api(),extra={}){const h=harness(client,extra);h.render();await flush();h.render();return h;}
async function review(h){change(h,'targetPartyId',target.partyId);await click(h,'Preview merge');}
function approve(h){change(h,'reason',reason);change(h,'confirmed',true);}

test('real Unicode suggestions are weak, never preselected or treated as approval',async()=>{
  const client=api(),h=await ready(client);
  assert.equal(client.calls[0].path,`/crm/parties/${source.partyId}/duplicates?limit=20&offset=0`);
  assert.match(markup(h),/weak suggestions/i);assert.ok(markup(h).includes(source.displayName));assert.ok(markup(h).includes(target.displayName));
  assert.equal(field(h,'targetPartyId').props.value,'');assert.equal(button(h,'Commit merge'),null);
  assert.equal(client.calls.filter(call=>call.method==='POST').length,0);
});

test('manual search uses actual same-type active parties and rejects injected IDs',async()=>{
  const client=api(),h=await ready(client);change(h,'query','王');await click(h,'Search records');
  assert.equal(client.calls.at(-1).path,'/crm/parties?type=person&search=%E7%8E%8B&limit=20');
  change(h,'targetPartyId','invented-id');await click(h,'Preview merge');assert.equal(client.calls.filter(call=>call.method==='POST').length,0);
  change(h,'targetPartyId',target.partyId);await click(h,'Preview merge');
  assert.deepEqual(client.calls.at(-1).body,{sourcePartyId:source.partyId,targetPartyId:target.partyId,sourceVersion:2,targetVersion:5});
  assert.match(markup(h),/Source retained/);assert.match(markup(h),/Survivor/);assert.match(markup(h),/version 2/);assert.match(markup(h),/version 5/);
});

test('manual search accepts 100 characters and rejects 101 before requesting records',async()=>{
  const client=api(),h=await ready(client),term='a'.repeat(100);
  change(h,'query',term);await click(h,'Search records');
  assert.equal(client.calls.at(-1).path,`/crm/parties?type=person&search=${term}&limit=20`);
  const count=client.calls.length;
  change(h,'query',term+'b');await click(h,'Search records');
  assert.equal(client.calls.length,count);assert.match(markup(h),/Enter a name of 1 to 100 characters/);
  assert.equal(field(h,'query').props.maxLength,100);h.unmount();
});

test('trimmed merge reason requires 10 code points and at most 1000 UTF-16 units',async()=>{
  for(const [value,valid] of [['  12345678🙂  ',false],['  123456789🙂  ',true],['🙂'.repeat(500),true],['🙂'.repeat(500)+'x',false]]){
    const client=api(),h=await ready(client);await review(h);
    change(h,'reason',value);change(h,'confirmed',true);
    assert.equal(button(h,'Commit merge').props.disabled,!valid);
    await click(h,'Commit merge');
    const writes=client.calls.filter(call=>call.path==='/crm/merges');
    assert.deepEqual(writes.map(call=>call.body.reason),valid?[value.trim()]:[]);h.unmount();
  }
});

test('review and success messages can receive focus without entering the tab order',async()=>{
  const h=await ready();await review(h);
  assert.equal(find(h.render(),node=>node.type==='h4').props.tabIndex,-1);
  approve(h);await click(h,'Commit merge');
  assert.equal(find(h.render(),node=>node.props?.role==='status').props.tabIndex,-1);
  h.props.party=receipt().source;
  assert.equal(find(h.render(),node=>node.type==='p'&&node.props.children[0]==='Retained original: ').props.tabIndex,-1);
  h.unmount();
});

test('commit requires explicit direction review and reason; emits only a valid saved receipt',async()=>{
  const saved=[],client=api(),h=await ready(client,{onMerged:value=>saved.push(value)});await review(h);
  const hint=field(h,'reason').props['aria-describedby'];assert.ok(hint);
  assert.ok(markup(h).includes(`id="${hint}">10–1,000 characters`));
  await click(h,'Commit merge');assert.equal(client.calls.filter(call=>call.path==='/crm/merges').length,0);
  for(const value of ['short','x'.repeat(1001)]){change(h,'reason',value);change(h,'confirmed',true);await click(h,'Commit merge');}
  assert.equal(client.calls.filter(call=>call.path==='/crm/merges').length,0);
  approve(h);await click(h,'Commit merge');
  const sent=client.calls.at(-1);assert.deepEqual(sent.body,{reviewedToken:'opaque-reviewed-token',reason});assert.match(sent.headers['Idempotency-Key'],/^[\da-f-]{36}$/);
  assert.equal(saved.length,1);assert.equal(saved[0].merge.sourcePartyId,source.partyId);assert.match(markup(h),/Merge confirmed/);
});

test('every blocker is listed in its own words, the list takes focus, and nothing can be confirmed',async()=>{
  const blockers=[{code:'VOLUNTEER_SHIFT_CONFLICT',message:'Both people are signed up for overlapping shifts. Cancel one.'},{code:'SOMETHING_NEW',message:'Blocked for another reason. Ask support.'}];
  const client=api(path=>path==='/crm/merges/preview'?preview({eligible:false,reviewedToken:null,expiresAt:null,blockers}):undefined);
  const h=await ready(client);await review(h);
  const list=find(h.render(),node=>node.type==='ul');assert.equal(React.Children.toArray(list.props.children).length,2);
  assert.equal(list.props.tabIndex,-1);assert.ok(list.props.ref);assert.ok(list.props['aria-label']);
  for(const {code,message} of blockers){assert.ok(markup(h).includes(`<li>${message}</li>`),message);assert.doesNotMatch(markup(h),new RegExp(code));}
  assert.equal(field(h,'reason'),null);assert.equal(button(h,'Commit merge'),null);assert.ok(button(h,'Preview merge'));h.unmount();
});

test('the screen says what a merge does, and that it cannot be undone before the confirm box',async()=>{
  const h=await ready();await review(h);const html=markup(h);
  assert.doesNotMatch(html,/unreferenced|nothing is transferred|Survivor fields remain unchanged/i);
  for(const said of [/becomes read-only and stays readable/,/Its gifts, bookings, volunteer signups, memberships, cases, grants and payments show under the survivor in their modules\./,/Links to other people and organizations, contact details, timeline entries, tasks, notes and documents stay on the source\. The survivor lists it under “Earlier records of this person”\./,/blank custom fields are filled/,/tags and lists are combined/,/Name, birth date and address are not copied/])assert.match(html,said);
  assert.ok(html.indexOf('A merge cannot be undone')>0&&html.indexOf('A merge cannot be undone')<html.indexOf('name="confirmed"'));h.unmount();
});

test('the review names the facts that differ, in words, and shows an unrecorded value as such',async()=>{
  const left={...source,person:{firstName:'Ann',lastName:'Lee',birthDate:'1980-01-02'}},right={...target,displayName:'Anne Lee',person:{firstName:'Anne',lastName:'Lee'}};
  const client=api(path=>path==='/crm/merges/preview'?preview({source:left,target:right}):undefined),h=await ready(client);await review(h);
  const html=markup(h);
  assert.match(html,/These facts differ between the two records: Name, First name, Birth date\./);
  assert.match(html,/<dt>Birth date \(differs\)<\/dt><dd>Not recorded<\/dd>/);assert.doesNotMatch(html,/Last name \(differs\)/);h.unmount();
  const same=await ready();await review(same);assert.match(markup(same),/No differences in the facts shown/);same.unmount();
});

test('malformed, expired, wrong-direction and overflowing previews never authorize a commit',async()=>{
  for(const value of [preview({source:target,target:source}),preview({policy:'unknown'}),preview({policy:'unreferenced-v1'}),preview({reviewedToken:null}),preview({expiresAt:'2000-01-01T00:00:00Z'}),preview({blockers:Array.from({length:21},()=>({code:'blocked',message:'Review'}))}),preview({eligible:true,blockers:[{code:'blocked',message:'Review'}]})]){
    const client=api(path=>path==='/crm/merges/preview'?value:undefined),h=await ready(client);await review(h);assert.equal(button(h,'Commit merge'),null);assert.match(markup(h),/role="alert"/);h.unmount();
  }
});

test('initial 409 retains reason but requires a fresh preview and another explicit approval',async()=>{
  let fail=true;const client=api(path=>{if(path==='/crm/merges'&&fail)throw failure(409);}),h=await ready(client);await review(h);approve(h);await click(h,'Commit merge');
  assert.equal(field(h,'reason').props.value,reason);assert.equal(button(h,'Commit merge'),null);assert.match(markup(h),/new review/i);
  fail=false;await click(h,'Preview merge');assert.equal(field(h,'confirmed').props.checked,false);approve(h);await click(h,'Commit merge');assert.match(markup(h),/Merge confirmed/);
});

test('network and 5xx ambiguity freezes exact body/key for explicit recovery, including a recovery 409',async()=>{
  for(const status of [undefined,503]){
    let posts=0;const client=api(path=>{if(path==='/crm/merges'){posts++;if(posts===1)throw failure(status);if(posts===2)throw failure(409);return receipt({replayed:true});}}),h=await ready(client);
    await review(h);approve(h);const staleChange=field(h,'reason').props.onChange;await click(h,'Commit merge');
    staleChange({target:{value:'Alter this request',name:'reason'}});assert.equal(field(h,'reason').props.value,reason);
    assert.equal(posts,1);assert.doesNotMatch(markup(h),/Merge confirmed/);assert.ok(button(h,'Check or retry this merge'));
    await click(h,'Check or retry this merge');assert.ok(button(h,'Check or retry this merge'));assert.equal(button(h,'Preview merge'),null);
    await click(h,'Check or retry this merge');assert.equal(posts,3);assert.match(markup(h),/Merge confirmed/);
    const writes=client.calls.filter(call=>call.path==='/crm/merges');assert.deepEqual(writes.map(call=>call.body),[writes[0].body,writes[0].body,writes[0].body]);assert.equal(new Set(writes.map(call=>call.headers['Idempotency-Key'])).size,1);h.unmount();
  }
});

test('a lost request the server can prove unsaved unlocks on recovery; any other recovery refusal stays locked',async()=>{
  for(const [status,code,unlocks] of [[409,'MERGE_NOT_SAVED',true],[409,'REQUEST_REFUSED',false],[409,'CONFLICT_REFUSED',false],[403,'MERGE_NOT_SAVED',false],[503,'MERGE_NOT_SAVED',false]]){
    let posts=0;const client=api(path=>{if(path==='/crm/merges'){posts++;if(posts===1)throw failure(undefined);throw Object.assign(failure(status),{code});}}),h=await ready(client);
    await review(h);approve(h);await click(h,'Commit merge');
    h.props.party={...source,version:3};h.render();await click(h,'Check or retry this merge');
    assert.equal(button(h,'Check or retry this merge')===null,unlocks,`${status} ${code}`);assert.equal(button(h,'Preview merge')!==null,unlocks,`${status} ${code}`);
    assert.equal(field(h,'reason').props.value,reason);
    if(unlocks){assert.match(markup(h),/new review/i);assert.equal(button(h,'Commit merge'),null);assert.doesNotMatch(markup(h),/could not confirm/i);}
    h.unmount();
  }
});

test('double commit and captured retry cannot send concurrently',async()=>{
  const pending=deferred(),client=api(path=>path==='/crm/merges'?pending.promise:undefined),h=await ready(client);await review(h);approve(h);
  const commit=button(h,'Commit merge').props.onClick,first=commit();await commit();assert.equal(client.calls.filter(call=>call.path==='/crm/merges').length,1);
  pending.resolve(receipt());await first;assert.match(markup(h),/Merge confirmed/);
});

test('malformed successful receipts never clear the request, invoke onMerged or claim success',async()=>{
  for(const value of [{},receipt({source:{...source,status:'active'}}),receipt({merge:{...receipt().merge,targetPartyId:source.partyId}}),receipt({target:{...target,version:5}})]){
    const saved=[],client=api(path=>path==='/crm/merges'?value:undefined),h=await ready(client,{onMerged:row=>saved.push(row)});await review(h);approve(h);await click(h,'Commit merge');
    assert.deepEqual(saved,[]);assert.doesNotMatch(markup(h),/Merge confirmed/);assert.ok(button(h,'Check or retry this merge'));h.unmount();
  }
});

test('read-only and permission revocation fence captured commits and delayed successes',async()=>{
  for(const extra of [{writable:false},{administrator:false}]){const client=api(),h=await ready(client,extra);assert.equal(button(h,'Preview merge'),null);assert.deepEqual(client.calls.map(call=>call.path),[`/crm/parties/${source.partyId}/earlier`]);assert.match(markup(h),/read-only/i);}
  const pending=deferred(),saved=[],client=api(path=>path==='/crm/merges'?pending.promise:undefined),h=await ready(client,{onMerged:row=>saved.push(row)});await review(h);approve(h);
  const commit=button(h,'Commit merge').props.onClick,first=commit();h.props.writable=false;h.render();await commit();pending.resolve(receipt());await first;
  assert.equal(client.calls.filter(call=>call.path==='/crm/merges').length,1);assert.deepEqual(saved,[]);assert.doesNotMatch(markup(h),/Merge confirmed/);
});

test('client/party switches and unmount abort requests and ignore late commit callbacks',async()=>{
  for(const mode of ['client','party','unmount']){
    const pending=deferred(),saved=[],client=api(path=>path==='/crm/merges'?pending.promise:undefined),h=await ready(client,{onMerged:row=>saved.push(row)});await review(h);approve(h);
    const commit=button(h,'Commit merge').props.onClick,first=commit(),request=client.calls.at(-1);
    if(mode==='unmount')h.unmount();else{if(mode==='client')h.props.client=api();else h.props.party=target;h.render();}
    assert.equal(request.signal.aborted,true);await commit();pending.resolve(receipt());await first;assert.deepEqual(saved,[]);h.unmount();
  }
});

test('changed record props invalidate approval without silently discarding the reason',async()=>{
  const client=api(),h=await ready(client);await review(h);approve(h);const commit=button(h,'Commit merge').props.onClick;
  h.props.party={...source,version:3};h.render();await commit();assert.equal(client.calls.filter(call=>call.path==='/crm/merges').length,0);assert.equal(field(h,'reason').props.value,reason);assert.equal(button(h,'Commit merge'),null);
});

test('failed and malformed candidate reads are unavailable, never successful empty suggestions',async()=>{
  for(const handler of [()=>{throw failure(503);},()=>({source,candidates:[],nextOffset:null}),()=>({source,candidates:Array(21).fill(target),nextOffset:null,truncated:false})]){
    const h=await ready(api(handler));assert.match(markup(h),/unavailable/i);assert.doesNotMatch(markup(h),/No suggested duplicates/);h.unmount();
  }
  const h=await ready(api(path=>path.includes('/duplicates?')?{source,candidates:[],nextOffset:null,truncated:false}:undefined));assert.match(markup(h),/No suggested duplicates/);
});

test('merged original stays retained and navigates only through verified lineage; unresolved has no invented survivor',async()=>{
  const merged={...source,status:'merged',version:3};
  for(const unresolved of [false,true]){
    const opened=[],client=api(path=>path.endsWith('/merge')?{merge:unresolved?null:receipt().merge,target:unresolved?null:receipt().target,unresolved}:undefined);
    const h=await ready(client,{party:merged,writable:false,administrator:false,onOpenParty:(id,row)=>opened.push({id,row})});
    assert.ok(markup(h).includes(source.displayName));assert.equal(button(h,'Preview merge'),null);
    if(unresolved){assert.match(markup(h),/unresolved/i);assert.equal(button(h,'Open survivor'),null);}else{await click(h,'Open survivor');assert.deepEqual(opened,[{id:target.partyId,row:receipt().target}]);}
  }
});

test('captured survivor navigation is fenced after client/party changes and unmount',async()=>{
  for(const mode of ['client','party','unmount']){
    const opened=[],client=api(path=>path.endsWith('/merge')?{merge:receipt().merge,target:receipt().target,unresolved:false}:undefined);
    const h=await ready(client,{party:{...source,status:'merged',version:3},onOpenParty:(...args)=>opened.push(args)});
    const navigate=button(h,'Open survivor').props.onClick;
    if(mode==='unmount')h.unmount();else {if(mode==='client')h.props.client=api();else h.props.party=target;h.render();}
    navigate();assert.deepEqual(opened,[]);h.unmount();
  }
});

test('bounded pagination does not imply identity or eligibility and errors do not invent empty results',async()=>{
  const client=api(path=>path.includes('/duplicates?')?{source,candidates:[target],nextOffset:path.endsWith('offset=0')?20:null,truncated:true}:undefined),h=await ready(client);
  assert.match(markup(h),/Suggestions are incomplete/);assert.equal(field(h,'targetPartyId').props.value,'');
  assert.match(markup(h),/The duplicate search stopped early/);assert.match(markup(h),/Search actual records by name/);
  change(h,'targetPartyId',target.partyId);
  await click(h,'Next suggestions');assert.equal(field(h,'targetPartyId').props.value,'');
  assert.equal(client.calls.at(-1).path,`/crm/parties/${source.partyId}/duplicates?limit=20&offset=20`);
  assert.equal(button(h,'Next suggestions'),null);assert.equal(button(h,'Commit merge'),null);
});

test('editing or repeating a search requires a fresh survivor choice before preview',async()=>{
  for(const editQuery of [true,false]){
    const replacement={...target,partyId:'20000000-0000-4000-8000-000000000009',displayName:'New match'};
    let searches=0;
    const client=api(path=>{
      if(path.includes('/duplicates?'))return {source,candidates:[],nextOffset:null,truncated:false};
      if(path.startsWith('/crm/parties?'))return {parties:[++searches===1?target:replacement]};
    }),h=await ready(client);
    change(h,'query','王');await click(h,'Search records');change(h,'targetPartyId',target.partyId);
    const stalePreview=button(h,'Preview merge').props.onClick;
    if(editQuery)change(h,'query','New match');
    else await click(h,'Search records');
    assert.equal(field(h,'targetPartyId').props.value,'');assert.equal(button(h,'Preview merge').props.disabled,true);
    if(editQuery)await click(h,'Search records');
    assert.ok(!markup(h).includes(target.partyId));const count=client.calls.length;
    await stalePreview();assert.equal(client.calls.length,count);
    change(h,'targetPartyId',replacement.partyId);assert.equal(button(h,'Preview merge').props.disabled,false);h.unmount();
  }
});

test('out-of-order manual search results cannot replace a newer query',async()=>{
  const first=deferred(),second=deferred();let requests=0;
  const client=api(path=>path.startsWith('/crm/parties?')?(++requests===1?first.promise:second.promise):undefined),h=await ready(client);
  change(h,'query','first');const waiting=click(h,'Search records');change(h,'query','second');const newer=click(h,'Search records');
  const actual={...target,partyId:'20000000-0000-4000-8000-000000000009',displayName:'Current search result'};
  second.resolve({parties:[actual]});await newer;first.resolve({parties:[{...actual,displayName:'Stale result'}]});await waiting;
  assert.match(markup(h),/Current search result/);assert.doesNotMatch(markup(h),/Stale result/);
});

test('reason edits clear confirmation and definitive denial never creates recovery success',async()=>{
  for(const status of [400,401,403,404,422]){
    const client=api(path=>{if(path==='/crm/merges')throw failure(status);}),h=await ready(client);await review(h);approve(h);
    change(h,'reason',`${reason} Extra review.`);assert.equal(field(h,'confirmed').props.checked,false);await click(h,'Commit merge');
    assert.equal(client.calls.filter(call=>call.path==='/crm/merges').length,0);
    change(h,'confirmed',true);await click(h,'Commit merge');assert.equal(button(h,'Check or retry this merge'),null);assert.equal(button(h,'Commit merge'),null);
    assert.doesNotMatch(markup(h),/Merge confirmed|private dependency details/);assert.ok(field(h,'reason').props.value.includes('Extra review.'));h.unmount();
  }
});

test('preview uses refreshed persisted versions, not directory versions',async()=>{
  const client=api(path=>{
    if(path===`/crm/parties/${source.partyId}`)return {party:{...source,version:7}};
    if(path===`/crm/parties/${target.partyId}`)return {party:{...target,version:9}};
    if(path==='/crm/merges/preview')return preview({source:{...source,version:7},target:{...target,version:9}});
  }),h=await ready(client);await review(h);
  assert.deepEqual(client.calls.at(-1).body,{sourcePartyId:source.partyId,targetPartyId:target.partyId,sourceVersion:7,targetVersion:9});
  assert.match(markup(h),/version 7/);assert.match(markup(h),/version 9/);
});

test('unverified lineage cannot invent survivor navigation',async()=>{
  for(const result of [{merge:null,target:null,unresolved:false},{merge:receipt().merge,target:source,unresolved:false},{merge:receipt().merge,target:receipt().target,unresolved:true}]){
    const h=await ready(api(path=>path.endsWith('/merge')?result:undefined),{party:{...source,status:'merged',version:3},writable:false});
    assert.match(markup(h),/Merge history is unavailable/);assert.equal(button(h,'Open survivor'),null);h.unmount();
  }
});

test('human review distinguishes equal names with record IDs and authorized subtype fields, never arbitrary metadata',async()=>{
  const sourceDetail={...source,person:{firstName:'Élodie',lastName:'王',birthDate:'1990-01-02'},financialSecret:'Private hidden amount'};
  const targetDetail={...target,displayName:source.displayName,person:{firstName:'Élodie',lastName:'王',birthDate:'1980-03-04'}};
  const client=api(path=>{
    if(path===`/crm/parties/${source.partyId}`)return {party:sourceDetail};
    if(path===`/crm/parties/${target.partyId}`)return {party:targetDetail};
    if(path==='/crm/merges/preview')return preview({source:sourceDetail,target:targetDetail});
  }),h=await ready(client);await review(h);
  const html=markup(h);for(const value of [source.partyId,target.partyId,'1990-01-02','1980-03-04'])assert.ok(html.includes(value),value);
  assert.doesNotMatch(html,/Private hidden amount|financialSecret/);
});

test('a preview that expires before commit needs a new review, but exact recovery may replay its expired token',async t=>{
  const now=Date.now(),expiresAt=new Date(now+1000).toISOString();
  let clock=now; t.mock.method(Date,'now',()=>clock);
  const client=api(path=>path==='/crm/merges/preview'?preview({expiresAt}):undefined),h=await ready(client);await review(h);approve(h);
  clock=now+2000;await click(h,'Commit merge');assert.equal(client.calls.filter(call=>call.path==='/crm/merges').length,0);assert.match(markup(h),/expired/);
  clock=now;let writes=0;const recoveryClient=api(path=>{
    if(path==='/crm/merges/preview')return preview({expiresAt});
    if(path==='/crm/merges'&&++writes===1)throw failure(503);
  }),recovery=await ready(recoveryClient);await review(recovery);approve(recovery);await click(recovery,'Commit merge');
  clock=now+2000;await click(recovery,'Check or retry this merge');assert.equal(writes,2);assert.match(markup(recovery),/Merge confirmed/);
});

test('a captured lineage retry cannot read after unmount',async()=>{
  const client=api(()=>{throw failure(503);}),h=await ready(client,{party:{...source,status:'merged',version:3},writable:false});
  const retry=button(h,'Retry merge history').props.onClick,count=client.calls.length;h.unmount();await retry();assert.equal(client.calls.length,count);
});

test('matching-ID receipts with skipped source or survivor versions remain uncertain, including recovery',async()=>{
  for(const [sourceVersion,targetVersion] of [[4,6],[3,7],[9,12]]){
    const saved=[],skipped=receipt();
    skipped.source.version=skipped.merge.sourceVersion=sourceVersion;
    skipped.target.version=skipped.merge.targetVersion=targetVersion;
    const client=api(path=>path==='/crm/merges'?skipped:undefined),h=await ready(client,{onMerged:row=>saved.push(row)});
    await review(h);approve(h);await click(h,'Commit merge');
    assert.deepEqual(saved,[]);assert.doesNotMatch(markup(h),/Merge confirmed/);assert.equal(field(h,'reason').props.value,reason);
    assert.ok(button(h,'Check or retry this merge'));await click(h,'Check or retry this merge');
    assert.deepEqual(saved,[]);assert.ok(button(h,'Check or retry this merge'));
    const writes=client.calls.filter(call=>call.path==='/crm/merges');assert.deepEqual(writes[1].body,writes[0].body);assert.equal(writes[1].headers['Idempotency-Key'],writes[0].headers['Idempotency-Key']);h.unmount();
  }
});

test('preview token bound matches the 6000-character backend limit',async()=>{
  for(const length of [6000,6001]){
    const client=api(path=>path==='/crm/merges/preview'?preview({reviewedToken:'t'.repeat(length)}):undefined),h=await ready(client);await review(h);
    assert.equal(Boolean(button(h,'Commit merge')),length===6000);
    if(length===6001)assert.match(markup(h),/role="alert"/);h.unmount();
  }
});

test('verified lineage can navigate to a survivor that legitimately advanced after the merge',async()=>{
  const evolved={...receipt().target,version:40,displayName:'Updated survivor name'},opened=[];
  const client=api(path=>path.endsWith('/merge')?{merge:receipt().merge,target:evolved,unresolved:false}:undefined);
  const h=await ready(client,{party:{...source,status:'merged',version:3},writable:false,onOpenParty:(...args)=>opened.push(args)});
  await click(h,'Open survivor');assert.deepEqual(opened,[[target.partyId,evolved]]);
});

const staleSignIn=()=>Object.assign(new Error(SIGN_IN_AGAIN_MESSAGE),{status:403,code:SIGN_IN_AGAIN});
test('an old sign-in is not reported as refused access, and an unconfirmed merge says to check first',async()=>{
 const refused=api(path=>{if(path==='/crm/merges')throw staleSignIn();}),first=await ready(refused);
 await review(first);approve(first);await click(first,'Commit merge');
 assert.ok(markup(first).includes(SIGN_IN_AGAIN_MESSAGE),markup(first));assert.doesNotMatch(markup(first),/Check your access/);
 assert.equal(field(first,'reason').props.value,reason);
 let posts=0;const client=api(path=>{if(path==='/crm/merges'){if(++posts===1)throw failure(503);throw staleSignIn();}}),h=await ready(client);
 await review(h);approve(h);await click(h,'Commit merge');await click(h,'Check or retry this merge');
 assert.match(markup(h),/The merge is still unconfirmed\./);assert.ok(markup(h).includes(SIGN_IN_AGAIN_MESSAGE));
 assert.match(markup(h),/After confirming, check whether it was saved before trying again\./);assert.ok(button(h,'Check or retry this merge'));
});

const EARLIER_SENTENCE='Links to other people and organizations, contact details, timeline entries, tasks, notes and documents from before the merge are kept there.';
const earlierRow=(digit,displayName)=>({partyId:`20000000-0000-4000-8000-00000000001${digit}`,displayName,mergedAt:'2026-12-20T12:00:00.000Z'});
const earlierPath=`/crm/parties/${source.partyId}/earlier`;

test('a survivor lists its earlier records with their merge date to every reader and opens one by its saved record',async()=>{
  const rows=[earlierRow(1,'Ann Earlier'),earlierRow(2,'Bea Earliest')],record={...source,partyId:rows[1].partyId,status:'merged',version:3};
  // Noon UTC is already the next day in Kiritimati: the merge date is the workspace's, not the computer's.
  for(const extra of [{},{writable:false,administrator:false,timeZone:'Pacific/Kiritimati'}]){
    const opened=[],client=api(path=>path===earlierPath?earlierList(rows):path===`/crm/parties/${record.partyId}`?{party:record}:undefined);
    const h=await ready(client,{...extra,onOpenParty:(...args)=>opened.push(args)}),html=markup(h),date=new Date(rows[0].mergedAt).toLocaleDateString(undefined,{timeZone:extra.timeZone||'UTC'});
    assert.match(html,/<h3>Earlier records of this person<\/h3>/);assert.ok(html.includes(EARLIER_SENTENCE));
    assert.ok(html.indexOf('Ann Earlier')<html.indexOf('Bea Earliest'));assert.ok(html.includes(`merged ${date}`),html);
    assert.doesNotMatch(html,/most recent/);
    const open=find(h.render(),node=>node.type==='button'&&node.props['data-party']===record.partyId);
    await open.props.onClick();assert.deepEqual(opened,[[record.partyId,record]]);h.unmount();
  }
});

test('organizations use their own word, more than 50 is said, and no earlier records shows nothing',async()=>{
  const company={...source,partyType:'organization'};
  const h=await ready(api(path=>path===earlierPath?earlierList([earlierRow(1,'Old Ltd')],true):undefined),{party:company,writable:false});
  assert.match(markup(h),/Earlier records of this organization/);assert.match(markup(h),/Only the most recent are listed/);h.unmount();
  const none=await ready(api(),{writable:false});
  assert.doesNotMatch(markup(none),/<h3>Earlier records/);assert.doesNotMatch(markup(none),/kept there|Reading earlier/);none.unmount();
});

test('loading, a failed or malformed read and a failed open say so, and never look like no earlier records',async()=>{
  const pending=deferred(),waiting=harness(api(path=>path===earlierPath?pending.promise:undefined),{writable:false});waiting.render();
  assert.match(markup(waiting),/role="status">Reading earlier records…/);waiting.unmount();
  for(const bad of [()=>{throw failure(503);},()=>({earlier:[]}),()=>earlierList([{partyId:'x',displayName:'No',mergedAt:'never'}])]){
    let broken=true;const client=api(path=>path===earlierPath?(broken?bad():earlierList([earlierRow(1,'Found again')])):undefined);
    const h=await ready(client,{writable:false});
    assert.match(markup(h),/role="alert">Earlier records are unavailable\./);assert.doesNotMatch(markup(h),/private dependency|Found again/);
    broken=false;await click(h,'Retry earlier records');assert.match(markup(h),/Found again/);assert.doesNotMatch(markup(h),/unavailable/);h.unmount();
  }
  const opened=[],row=earlierRow(1,'Gone');
  const h=await ready(api(path=>{if(path===earlierPath)return earlierList([row]);if(path===`/crm/parties/${row.partyId}`)throw failure(503);}),{writable:false,onOpenParty:(...args)=>opened.push(args)});
  await find(h.render(),node=>node.type==='button'&&node.props['data-party']===row.partyId).props.onClick();
  assert.deepEqual(opened,[]);assert.match(markup(h),/That record could not be opened\. Try again\./);h.unmount();
});
test('a cancelled confirmation merges nothing and keeps the reviewed pair ready to commit again',async()=>{
  let stale=true;const client=api(path=>{if(path==='/crm/merges'&&stale)declined();}),h=await ready(client);
  await review(h);approve(h);await click(h,'Commit merge');
  assert.ok(markup(h).includes(SIGN_IN_AGAIN_MESSAGE),markup(h));assert.doesNotMatch(markup(h),/still unconfirmed|could not confirm/i);
  assert.equal(field(h,'reason').props.value,reason);assert.equal(field(h,'confirmed').props.checked,true);
  assert.ok(button(h,'Commit merge'));assert.equal(button(h,'Check or retry this merge'),null);
  stale=false;await click(h,'Commit merge');assert.match(markup(h),/Merge confirmed/);
});
