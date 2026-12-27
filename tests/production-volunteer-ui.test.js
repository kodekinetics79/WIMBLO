import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createVolunteerApi,volunteerCommand,volunteerAccess,verifyVolunteerSave} from '../src/production/VolunteerApi.js';

function component(react=React,source='VolunteerWorkspace'){
 const entry=fileURLToPath(new URL('../src/production/'+source+'.jsx',import.meta.url));
 const result=buildSync({entryPoints:[entry],write:false,platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react']});
 const module={exports:{}};
 new Function('require','module','exports',result.outputFiles[0].text)(id=>{assert.equal(id,'react');return react===React?react:{...react,useContext:context=>context._currentValue};},module,module.exports);
 return module.exports;
}
const opportunityId=randomUUID(),shiftId=randomUUID(),partyId=randomUUID(),signupId=randomUUID(),actorIdentityId=randomUUID();
const fields={name:'Map supplies',description:'Prepare trail maps.',location:'Visitor center'};
const shiftFields={name:'Morning',startsAt:'2027-01-02T10:00',endsAt:'2027-01-02T12:00',capacity:'1'};
const opportunity={opportunityId,...fields,version:1,status:'open',shiftCount:1,confirmedCount:1,waitlistedCount:1};
const shift={shiftId,name:shiftFields.name,capacity:1,startsAt:'2027-01-02T10:00:00.000Z',endsAt:'2027-01-02T12:00:00.000Z',confirmedCount:1,waitlistedCount:1};
const signup={signupId,partyId,shiftId,eligible:true,hoursLocked:false,displayName:'Lee King',version:1,status:'confirmed',createdAt:shift.startsAt};
const waiter={...signup,signupId:randomUUID(),partyId:randomUUID(),status:'waitlisted'};
const history=[{activityId:randomUUID(),actorIdentityId,action:'created',signupId:null,shiftId:null,at:shift.startsAt}];
const paged=items=>({items,nextCursor:null});
const detail={opportunity,shifts:[shift],signups:[signup,waiter],history};
const closed={...detail,opportunity:{...opportunity,status:'closed',version:2}};
const access={read:true,write:true,admin:true};
const props={access,detail,shift,signup};
const command=(action,draft={},options={})=>volunteerCommand({...props,action,...options},draft);
const base='/volunteer/opportunities';
const person={partyId,displayName:signup.displayName};
const tick=()=>new Promise(done=>setImmediate(done));
const fail=status=>{throw Object.assign(new Error('private diagnostic'),{status});};
const receipt=(body,extras={})=>({requestId:body.requestId,opportunityId,replayed:false,...extras});
const render=(name,props)=>renderToStaticMarkup(React.createElement(component()[name],props));
// The screen loads each list from an effect, so static renders draw the rows directly.
function schedule({detail,access,locale}){
 const parts=component(React,'VolunteerSchedule'),write=access.write,act=()=>{};
 return render('OpportunityDetail',{detail:{opportunity:detail.opportunity},access,locale})+
  renderToStaticMarkup(React.createElement(React.Fragment,null,
   ...detail.shifts.map(item=>React.createElement(parts.ShiftCard,{key:item.shiftId,shift:item,write,act,locale,
     open:detail.opportunity.status==='open',expanded:true,toggle:act},
    React.createElement(parts.SignupList,{shift:item,rows:detail.signups.filter(row=>row.shiftId===item.shiftId),write,act}))),
   React.createElement(parts.HistoryEntries,{items:detail.history,locale})));
}
function find(node,predicate){
 if(!React.isValidElement(node))return;
 if(predicate(node))return node;
 for(const child of React.Children.toArray(node.props.children)){const hit=find(child,predicate);if(hit)return hit;}
}
function setup(name,reply,props={},source){
 const state=[],calls=[],effects=[];
 let i=0;
 const Component=component({...React,
  useState(v){const k=i++;if(!(k in state))state[k]=typeof v==='function'?v():v;return [state[k],n=>state[k]=typeof n==='function'?n(state[k]):n];},
  useRef(v){return state[i++]??={current:v};},useEffect(fn){effects.push(fn);},useMemo(fn){return fn();}},source)[name];
 const client={request:async(path,options)=>{calls.push({path,...options});return reply(path,options,calls.length);}};
 const tree=()=>{i=0;effects.length=0;return Component({client,access,...props});};
 const click=label=>{
  const el=find(tree(),n=>n.type==='button'&&(n.props.children===label||n.props['aria-label']===label));
  assert.ok(el,label);assert.ok(!el.props.disabled);return el.props.onClick();
 };
 const mount=async()=>{tree();const cleanup=effects[0]();await tick();return cleanup;};
 // Children rendered statically start with fresh state, not the slots another view left behind.
 const html=()=>{const node=tree();state.length=i;return renderToStaticMarkup(node);};
 return {calls,tree,click,mount,html,submit:()=>find(tree(),n=>n.type==='form').props.onSubmit({preventDefault(){}})};
}




test('owners and admins may close, staff manage shifts, viewers read only and helpers stay out',()=>{
 for(const [role,write,admin] of [['staff',true,false],['owner',true,true],['admin',true,true],['viewer',false,false]]){
  const permission=volunteerAccess({membership:{role,status:'active'}},false);
  assert.deepEqual(permission,{read:true,write,admin});
  const html=schedule({detail,access:permission});
  assert.equal(html.includes('Add shift'),write);assert.equal(html.includes('Close opportunity'),admin);
  assert.equal(html.includes('Sign up volunteer'),write);assert.equal(html.includes('Cancel signup'),write);
 }
 assert.equal(volunteerAccess({membership:{role:'helper',status:'active'}}).read,false);
 assert.equal(volunteerAccess({membership:{role:'owner',status:'suspended'}}).read,false);
 assert.equal(volunteerAccess({membership:{role:'owner',status:'active'}},true).write,false);
});
test('a closed opportunity keeps cancellations and history, with no new shifts or new reservations',()=>{
 const html=schedule({detail:closed,access});
 assert.match(html,/Cancelled|Cancel signup/);assert.match(html,/Opportunity history/);assert.match(html,/Created/i);
 assert.doesNotMatch(html,/Add shift|Sign up volunteer|Close opportunity/);
 for(const action of ['signup','close','shift'])assert.throws(()=>command(action,{person,...shiftFields},{detail:closed}));
 const cancel=command('cancel',{reason:'Unable to attend'},{detail:closed});
 assert.equal(cancel.path,base+'/'+opportunityId+'/shifts/'+shiftId+'/signups/'+signupId+'/cancel');
 assert.deepEqual(cancel.body,{requestId:cancel.body.requestId,expectedVersion:1,reason:'Unable to attend'});
 assert.throws(()=>command('cancel',{reason:' '}));
 assert.throws(()=>command('cancel',{reason:'New date'},{signup:{...signup,status:'cancelled'}}));
});
test('opportunities and shifts use bounded fields and exact UTC instants, including historical dates',()=>{
 const create=command('create',fields);assert.equal(create.path,base);assert.deepEqual(create.body,{requestId:create.body.requestId,...fields});
 for(const patch of [{description:' '},{description:'X'.repeat(1001)},{location:' '},{name:'x'.repeat(161)}])assert.throws(()=>command('create',{...fields,...patch}));
 const add=command('shift',shiftFields);
 assert.deepEqual(add.body,{requestId:add.body.requestId,name:shift.name,startsAt:shift.startsAt,endsAt:shift.endsAt,capacity:1});
 assert.equal(command('shift',{...shiftFields,startsAt:'2020-01-01T10:00'}).body.startsAt,'2020-01-01T10:00:00.000Z');
 for(const patch of [{name:' '},{startsAt:shiftFields.endsAt},{endsAt:'2027-02-29T11:00'},{capacity:'10001'},{capacity:'1.2'},{capacity:'0'}]){
  assert.throws(()=>command('shift',{...shiftFields,...patch}));
 }
});
test('signup requires an explicit person and a known shift, closure requires permission and saved version',()=>{
 const c=command('signup',{person});assert.equal(c.path,base+'/'+opportunityId+'/shifts/'+shiftId+'/signups');
 assert.deepEqual(c.body,{requestId:c.body.requestId,partyId});
 assert.throws(()=>command('signup',{}));assert.throws(()=>command('signup',{person},{shift:{...shift,shiftId:randomUUID()}}));
 assert.equal(command('close').body.expectedVersion,1);
 assert.throws(()=>command('close',{},{access:{write:true,admin:false}}));
});
test('foreign records, broken rows, duplicate signups and invalid history fail closed',async()=>{
 const api=reply=>createVolunteerApi({request:async()=>reply});
 assert.deepEqual(await api({opportunity}).opportunity(opportunityId),opportunity);
 assert.deepEqual(await api(paged([opportunity])).list(),paged([opportunity]));
 assert.deepEqual(await api(paged([shift])).shifts(opportunityId,{}),paged([shift]));
 assert.deepEqual(await api(paged([signup,waiter])).signups(opportunityId,shiftId,{}),paged([signup,waiter]));
 assert.deepEqual(await api(paged(history)).history(opportunityId,{}),paged(history));
 await assert.rejects(api({opportunity:{...opportunity,opportunityId:randomUUID()}}).opportunity(opportunityId));
 await assert.rejects(api(paged([opportunity,opportunity])).list());
 await assert.rejects(api({opportunities:[opportunity]}).list());
 await assert.rejects(api({items:[opportunity]}).list());
 await assert.rejects(api(paged([{...shift,capacity:0}])).shifts(opportunityId,{}));
 for(const rows of [[signup,{...waiter,partyId}],[signup,{...waiter,shiftId:randomUUID()}],[{...signup,hoursLocked:undefined}]]){
  await assert.rejects(api(paged(rows)).signups(opportunityId,shiftId,{}));
 }
 for(const row of [{...history[0],action:'unknown'},{...history[0],signupId:randomUUID()}]){
  await assert.rejects(api(paged([row])).history(opportunityId,{}));
 }
});
test('a saved change is checked against its own shift and signups, on whichever page they are',async()=>{
 const paths=[];
 const api=createVolunteerApi({request:async path=>{
  paths.push(path);
  return paged(path.includes('/signups')?[path.endsWith(signupId)?signup:waiter]:[shift]);
 }});
 const proof=await api.evidence(opportunity,{shiftId,signupId,promotedSignupId:waiter.signupId});
 assert.deepEqual(proof,{opportunity,shifts:[shift],signups:[signup,waiter]});
 assert.deepEqual(paths,[base+'/'+opportunityId+'/shifts?shiftId='+shiftId,
  base+'/'+opportunityId+'/shifts/'+shiftId+'/signups?q='+signupId,
  base+'/'+opportunityId+'/shifts/'+shiftId+'/signups?q='+waiter.signupId]);
 paths.length=0;await api.evidence(opportunity,{});assert.deepEqual(paths,[]);
});
test('same-name people, multiple shifts and rebooked cancellations remain distinguishable',()=>{
 const second={...shift,name:'Evening',shiftId:randomUUID(),startsAt:shift.endsAt,endsAt:'2027-01-02T14:00:00.000Z',confirmedCount:0,waitlistedCount:0};
 const cancelled={...signup,signupId:randomUUID(),status:'cancelled'};
 const html=schedule({access,detail:{...detail,opportunity:{...opportunity,shiftCount:2},shifts:[shift,second],signups:[cancelled,signup,waiter]}});
 for(const key of [signupId,partyId,waiter.partyId,waiter.signupId,cancelled.signupId,second.name])assert.ok(html.includes(key));
 assert.equal(html.match(/>Cancel signup</g)?.length,2);assert.match(html,/Cancelled/);
});
test('unexpected receipt IDs or missing status/promoted fields are never treated as accepted',async()=>{
 const c=command('signup',{person});
 for(const patch of [{requestId:randomUUID()},{opportunityId:randomUUID()},{shiftId:randomUUID()},{signupId:null},{status:undefined}]){
  const api=createVolunteerApi({request:async()=>receipt(c.body,{shiftId,signupId,status:'confirmed',...patch})});
  await assert.rejects(api.save(c));
 }
 const cancel=command('cancel',{reason:'Schedule change'});
 for(const promotedSignupId of [undefined,signupId,'not an id']){
  await assert.rejects(createVolunteerApi({request:async()=>receipt(cancel.body,{shiftId,signupId,promotedSignupId})}).save(cancel));
 }
});
test('promotion after a cancellation is verified against the correct shift and current signup',()=>{
 const cancel=command('cancel',{reason:'Schedule change'});
 const result=receipt(cancel.body,{shiftId,signupId,promotedSignupId:waiter.signupId});
 const changed={...detail,signups:[{...signup,status:'cancelled',version:2},{...waiter,status:'confirmed',version:2}]};
 assert.match(verifyVolunteerSave(changed,cancel,result),/promoted.*roster/i);
 assert.throws(()=>verifyVolunteerSave(detail,cancel,result));
 assert.throws(()=>verifyVolunteerSave(changed,cancel,{...result,promotedSignupId:randomUUID()}));
});
test('a replay after a waiter is promoted reports the current status instead of the old receipt',()=>{
 const c=command('signup',{person});
 const result=receipt(c.body,{shiftId,signupId,status:'waitlisted',replayed:true});
 assert.match(verifyVolunteerSave(detail,c,result),/confirmed/i);
 assert.throws(()=>verifyVolunteerSave(detail,c,{...result,signupId:waiter.signupId}));
});
test('lost or ambiguous saves retry the identical request',async()=>{
 const saved=[];
 const h=setup('VolunteerDialog',(path,{body},n)=>n===1?fail(0):receipt(body,n===2?{opportunityId:randomUUID()}:{replayed:true}),
  {...props,action:'close',onSaved:(cmd,result)=>saved.push(result)},'VolunteerDialog');
 await h.submit();assert.match(h.html(),/Save unconfirmed/);
 await h.submit();assert.match(h.html(),/Retry save/);assert.equal(saved.length,0);
 await h.submit();assert.equal(saved[0].replayed,true);assert.ok(h.calls.every(c=>c.body===h.calls[0].body));
});
test('conflicting reservations explain overlaps and access refusal gives sign-in guidance',async()=>{
 for(const status of [403,409]){
  const h=setup('VolunteerDialog',()=>fail(status),{...props,action:'signup'},'VolunteerDialog');
  find(h.tree(),n=>n.type.name==='PeopleSearch').props.choose(person);
  await h.submit();assert.match(h.html(),status===403?/Sign out and sign in again/:/overlap/);
  assert.doesNotMatch(h.html(),/private diagnostic|Retry save/);
 }
});
test('late opportunity detail cannot replace refreshed data or a tenant switch',async()=>{
 let finish;const delay=new Promise(done=>{finish=done;});
 const h=setup('VolunteerSession',(path,opts,n)=>n===1?paged([opportunity]):delay);
 const leave=await h.mount();const pending=h.click('Open '+fields.name);leave();finish({opportunity});await pending;
 assert.ok(h.calls[1].signal.aborted);assert.doesNotMatch(h.html(),/Visitor center|Opportunity history/);
});
test('a verified write followed by a failed read only retries the read',async()=>{
 const h=setup('VolunteerSession',(path,opts,n)=>n===1?paged([]):n===2?fail(503):{opportunity});
 await h.mount();assert.match(h.html(),/No opportunities yet/);h.click('New opportunity');
 const c=command('create',fields);
 await find(h.tree(),n=>n.type.name==='VolunteerDialog').props.onSaved(c,receipt(c.body));
 assert.match(h.html(),/accepted/);await h.click('Reload');assert.ok(h.html().includes(opportunityId));
 assert.ok(h.calls.every(c=>!c.method));
});

test('the shared person picker uses Core without requiring Events and filters inactive and deceased people',async()=>{
 const h=setup('VolunteerDialog',()=>{},{...props,action:'signup'},'VolunteerDialog');
 const picker=find(h.tree(),n=>n.type.name==='PeopleSearch');
 assert.ok(picker);assert.equal(picker.type.name,'PeopleSearch');
 const personRow={partyId,partyType:'person',status:'active',person:{isDeceased:false},displayName:'王'};
 const search=setup('PeopleSearch',()=>({parties:[personRow,{...personRow,partyId:randomUUID(),displayName:'Inactive',status:'inactive'},
  {...personRow,partyId:randomUUID(),displayName:'Deceased',person:{isDeceased:true}}]}),{},'EventsDialog');
 find(search.tree(),n=>n.type==='input').props.onChange({target:{value:'王'}});
 const cleanup=await search.mount();await new Promise(done=>setTimeout(done,245));
 const html=search.html();cleanup();
 assert.equal(search.calls.length,1);assert.match(search.calls[0].path,/^\/crm\/parties\?/);assert.ok(html.includes(partyId));assert.doesNotMatch(html,/Inactive|Deceased/);
});
test('closing a pending cancellation keeps the original reason and ignores late approval',async()=>{
 let finish,held;
 const h=setup('VolunteerDialog',()=>new Promise(resolve=>{finish=resolve;}),
  {...props,action:'cancel',onClose:request=>{held=request;},onSaved:()=>assert.fail('late approval')},'VolunteerDialog');
 find(h.tree(),n=>n.props.name==='reason').props.onChange({target:{value:'Schedule change'}});
 const saving=h.submit();h.click('Keep for retry');assert.ok(h.calls[0].signal.aborted);
 finish(receipt(held.command.body,{shiftId,signupId,promotedSignupId:null}));await saving;
 const retry=setup('VolunteerDialog',(path,{body})=>receipt(body,{shiftId,signupId,promotedSignupId:null,replayed:true}),
  {...props,action:'cancel',recovery:held,onSaved:()=>{}},'VolunteerDialog');
 assert.match(retry.html(),/Schedule change/);await retry.submit();assert.equal(retry.calls[0].body,h.calls[0].body);
});
test('the opportunity description supports line breaks but not embedded tab characters',()=>{
 assert.equal(command('create',{...fields,description:'First line\r\nSecond line'}).body.description,'First line\nSecond line');
 assert.throws(()=>command('create',{...fields,description:'First\tSecond'}));
 assert.throws(()=>command('cancel',{reason:'First\nSecond'}));
});

test('unavailable volunteers keep places, waitlist records, cancellation and history without disclosing personal reasons',async()=>{
 const signups=detail.signups.map(item=>({...item,eligible:false}));
 const retained={...detail,signups};
 const read=rows=>createVolunteerApi({request:async()=>paged(rows)}).signups(opportunityId,shiftId,{});
 assert.deepEqual(await read(signups),paged(signups));
 await assert.rejects(read([{...signup,eligible:null},waiter]));
 const html=schedule({detail:retained,access});
 assert.equal(html.match(/>Unavailable</g)?.length,2);
 assert.equal(html.match(/>Cancel signup</g)?.length,2);
 assert.match(html,/Confirmed/);assert.match(html,/Waitlisted/);assert.match(html,/Opportunity history/);
 assert.doesNotMatch(html,/inactive|deceased|retired/i);
 assert.equal(command('cancel',{reason:'Volunteer request'},{detail:retained,signup:signups[0]}).body.expectedVersion,1);
 assert.doesNotMatch(schedule({detail,access}),/>Unavailable</);
});
test('display keeps non-minute UTC shift boundaries in the schedule and the confirmation',()=>{
 const precise={...shift,startsAt:'2027-01-02T10:00:12.345Z',endsAt:'2027-01-02T12:00:53.000Z'};
 const html=schedule({detail:{...detail,shifts:[precise]},access,locale:'en-US'}).replace(/<[^>]*>/g,'');
 const dialog=setup('VolunteerDialog',()=>{},{...props,action:'cancel',shift:precise},'VolunteerDialog').html().replace(/<[^>]*>/g,'');
 for(const view of [html,dialog]){
  assert.match(view,/10:00:12\.345/);assert.match(view,/12:00:53/);assert.match(view,/UTC/);
 }
});
test('a plain refresh after a verified save does not repeat its notice',async()=>{
 const h=setup('VolunteerSession',(path,opts,n)=>n===1?paged([]):{opportunity});
 await h.mount();h.click('New opportunity');
 const c=command('create',fields);
 await find(h.tree(),n=>n.type.name==='VolunteerDialog').props.onSaved(c,receipt(c.body));
 const notice=()=>find(h.tree(),n=>n.props.className==='ev-notice');
 assert.ok(notice());
 find(h.tree(),n=>n.type.name==='OpportunityDetail').props.refresh();await tick();
 assert.ok(find(h.tree(),n=>n.type.name==='OpportunityDetail'));
 assert.equal(notice(),undefined);
});

test('a signup lacking a required qualification is marked and a refused signup names that reason',async()=>{
 const html=schedule({access,detail:{...detail,signups:[{...signup,qualificationNeeded:true},waiter]}});
 assert.equal(html.match(/Qualification needed/g)?.length,1);
 assert.equal((await createVolunteerApi({request:async()=>paged([{...signup,qualificationNeeded:true}])}).signups(opportunityId,shiftId,{})).items[0].qualificationNeeded,true);
 const h=setup('VolunteerDialog',()=>fail(409),{...props,action:'signup'},'VolunteerDialog');
 find(h.tree(),n=>n.type.name==='PeopleSearch').props.choose(person);
 await h.submit();assert.match(h.html(),/missing or expired required qualification/);
});
