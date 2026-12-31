// The staff panel for volunteer applications: what it says, and what it sends.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

function component(react){
 const entry=fileURLToPath(new URL('../src/production/VolunteerApplications.jsx',import.meta.url));
 const result=buildSync({entryPoints:[entry],write:false,platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react']});
 const module={exports:{}};
 new Function('require','module','exports',result.outputFiles[0].text)(()=>({...react,useContext:context=>context._currentValue}),module,module.exports);
 return module.exports.VolunteerApplications;
}
const applicationId=randomUUID(),partyId=randomUUID();
const application={applicationId,firstName:'Ada',lastName:'Okafor',email:'ada@example.invalid',phone:'0700 900123',message:'Weekends.',
 receivedAt:'2027-01-02T10:00:00.000Z',matches:[{partyId,displayName:'Ada O.'}]};
const data=(over={})=>({page:{status:'open',slug:'helpers-0123456789ab',version:3},applications:[application],more:false,approved:[],...over});
const tick=()=>new Promise(done=>setImmediate(done));
function find(node,predicate){
 if(!React.isValidElement(node))return;
 if(predicate(node))return node;
 for(const child of React.Children.toArray(node.props.children)){const hit=find(child,predicate);if(hit)return hit;}
}
function setup(reply,props={write:true,admin:true}){
 const state=[],calls=[],effects=[];
 let i=0;
 const Component=component({...React,
  useState(v){const k=i++;if(!(k in state))state[k]=typeof v==='function'?v():v;return [state[k],n=>state[k]=typeof n==='function'?n(state[k]):n];},
  useRef(v){return state[i++]??={current:v};},useEffect(fn){effects.push(fn);},useMemo(fn){return fn();}});
 const client={request:async(path,options={})=>{calls.push({path,method:options.method??'GET',body:options.body});return reply(path,options);}};
 const tree=()=>{i=0;effects.length=0;return Component({client,...props});};
 const button=label=>find(tree(),n=>n.type==='button'&&(n.props.children===label||n.props['aria-label']===label));
 const click=async label=>{const el=button(label);assert.ok(el,label);assert.ok(!el.props.disabled,label);await el.props.onClick();await tick();};
 const mount=async()=>{tree();effects[0]();await tick();};
 return {calls,click,button,mount,tree,html:()=>renderToStaticMarkup(tree())};
}

test('staff see the address, what each person sent and the records with the same email',async()=>{
 const h=setup(()=>data());await h.mount();
 const html=h.html();
 for(const words of ['Ada Okafor','ada@example.invalid','0700 900123','Weekends.','/volunteer-apply/helpers-0123456789ab','Turn off page','Ada O.','Decline'])
  assert.ok(html.includes(words),words);
});

test('approving onto a matching record, or a new one, sends that choice and reloads',async()=>{
 const h=setup(()=>data());await h.mount();
 await h.click('Approve Ada Okafor as Ada O.');
 assert.deepEqual(h.calls.map(c=>[c.method,c.path,c.body]).slice(1,3),[['POST',`/volunteer/applications/${applicationId}/approve`,{partyId}],['GET','/volunteer/applications',undefined]]);
 assert.equal(h.button('Create a new record and approve Ada Okafor'),undefined,'their email is already on that record');
});

test('with no record for the email, a new one can be made, and what was left off is said',async t=>{
 const h=setup((path,options)=>options.method==='POST'?{notAdded:['phone']}:data({applications:[{...application,matches:[]}]}));await h.mount();
 await h.click('Create a new record and approve Ada Okafor');
 assert.deepEqual(h.calls[1].body,{createRecord:true});
 assert.match(h.html(),/Not added to their record: phone 0700 900123/);
});

test('approving onto an existing record says beforehand that nothing is added to it, and afterwards what was not',async()=>{
 const h=setup((path,options)=>options.method==='POST'?{notAdded:['email','phone']}:data());await h.mount();
 assert.match(h.html(),/does not add their email or phone/);
 await h.click('Approve Ada Okafor as Ada O.');
 assert.match(h.html(),/Not added to their record: email ada@example\.invalid and phone 0700 900123/);
});

test('declining is confirmed first',async()=>{
 const h=setup(()=>data());await h.mount();
 await h.click('Decline Ada Okafor');
 assert.equal(h.calls.length,1);
 assert.match(h.html(),/cannot be undone/);
 await h.click('Decline and delete details');
 assert.deepEqual(h.calls[1],{path:`/volunteer/applications/${applicationId}/decline`,method:'POST',body:{}});
});

test('only an administrator turns the page on, and someone who cannot change anything sees no buttons',async()=>{
 const off=setup(()=>data({page:null,applications:[]}));await off.mount();
 assert.match(off.html(),/page is off/);
 await off.click('Turn on page');
 assert.deepEqual(off.calls[1].body,{status:'open',expectedVersion:0});
 const staff=setup(()=>data(),{write:true,admin:false});await staff.mount();
 assert.equal(staff.button('Turn off page'),undefined);
 const reader=setup(()=>data(),{write:false,admin:false});await reader.mount();
 assert.doesNotMatch(reader.html(),/<button/);
});

test('a refusal is shown in words, without the applicant having been changed',async()=>{
 const h=setup((path,options)=>{
  if(options.method==='POST')throw Object.assign(new Error('This function is read-only for your workspace.'),{status:403,code:'FUNCTION_READ_ONLY'});
  return data();
 });
 await h.mount();
 await h.click('Approve Ada Okafor as Ada O.');
 assert.match(h.html(),/read-only for your workspace/);
});

test('the Volunteers list offers applications to people who may change it, not to viewers',async()=>{
 const workspace=fileURLToPath(new URL('../src/production/VolunteerWorkspace.jsx',import.meta.url));
 const built=buildSync({stdin:{contents:`export {VolunteerSession} from ${JSON.stringify(workspace)};export {VolunteerApplications} from ${JSON.stringify(fileURLToPath(new URL('../src/production/VolunteerApplications.jsx',import.meta.url)))};`,resolveDir:fileURLToPath(new URL('.',import.meta.url)),loader:'js'},
  write:false,outdir:'out',platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react']});
 for(const [access,shown] of [[{read:true,write:true,admin:false},true],[{read:true,write:false,admin:false},false]]){
  const state=[],effects=[];let i=0;
  const react={...React,useContext:context=>context._currentValue,
   useState(v){const k=i++;if(!(k in state))state[k]=typeof v==='function'?v():v;return [state[k],n=>state[k]=typeof n==='function'?n(state[k]):n];},
   useRef(v){return state[i++]??={current:v};},useEffect(fn){effects.push(fn);},useMemo(fn){return fn();}};
  const module={exports:{}};
  new Function('require','module','exports',built.outputFiles.find(f=>f.path.endsWith('.js')).text)(()=>react,module,module.exports);
  const client={request:async()=>({opportunities:[],nextCursor:null})};
  const tree=()=>{i=0;effects.length=0;return module.exports.VolunteerSession({client,access});};
  tree();effects[0]();await tick();await tick();
  const panel=find(tree(),n=>n.type===module.exports.VolunteerApplications);
  assert.equal(Boolean(panel),shown);
  if(shown)assert.deepEqual([panel.props.write,panel.props.admin],[access.write,access.admin]);
 }
});

test('the day something was sent is the workspace day, not the browser day',async()=>{
 const h=setup(()=>data({applications:[{...application,receivedAt:'2027-01-02T22:30:00.000Z'}]}),{write:true,admin:true,locale:'en-GB',timeZone:'Asia/Riyadh'});
 await h.mount();assert.match(h.html(),/3 Jan 2027/);
});

const approved=over=>({applicationId,name:'Ada Okafor',partyId,decidedAt:'2027-01-03T10:00:00.000Z',email:'ada@example.invalid',phone:'0700 900123',message:'Mornings.',detailsRemoved:false,...over});

test('approved applications keep what was sent, and only an administrator removes it, after confirming',async()=>{
 const h=setup(()=>data({applications:[],approved:[approved()]}));await h.mount();
 for(const words of ['ada@example.invalid','0700 900123','Mornings.'])assert.ok(h.html().includes(words),words);
 await h.click('Remove details of Ada Okafor');
 assert.equal(h.calls.length,1);
 assert.match(h.html(),/email or phone that is not on their person record will be lost/);
 await h.click('Remove what they sent');
 assert.deepEqual(h.calls[1],{path:`/volunteer/applications/${applicationId}/remove-details`,method:'POST',body:{}});
 const staff=setup(()=>data({approved:[approved()]}),{write:true,admin:false});await staff.mount();
 assert.equal(staff.button('Remove details of Ada Okafor'),undefined);
 const gone=setup(()=>data({approved:[approved({email:null,phone:null,message:null,detailsRemoved:true})]}));await gone.mount();
 assert.match(gone.html(),/Details removed/);
 assert.equal(gone.button('Remove details of Ada Okafor'),undefined);
});

test('an approved application keeps saying which details are not on the person record',async()=>{
 const h=setup(()=>data({applications:[],approved:[approved({notAdded:['email']})]}));await h.mount();
 assert.match(h.html(),/Not on their person record: email/);
});

test('an administrator changes the daily limit and replaces the address after confirming',async()=>{
 const h=setup(()=>data({page:{status:'open',slug:'helpers-0123456789ab',version:3,dailyLimit:100}}));await h.mount();
 find(h.tree(),n=>n.type==='input'&&n.props.type==='number').props.onChange({target:{value:'25'}});
 await find(h.tree(),n=>n.type==='form').props.onSubmit({preventDefault(){}});await tick();
 assert.deepEqual(h.calls[1].body,{status:'open',expectedVersion:3,dailyLimit:25});
 await h.click('Get a new address');
 assert.equal(h.calls.length,3);
 await h.click('Replace the address');
 assert.deepEqual(h.calls[3].body,{status:'open',expectedVersion:3,newAddress:true});
});

test('applications past the first page are reachable',async()=>{
 const h=setup(path=>data({more:!path.includes('offset=50'),approvedMore:true}));await h.mount();
 await h.click('Newer applications');
 assert.equal(h.calls.at(-1).path,'/volunteer/applications?offset=50');
 await h.click('Earlier approvals');
 assert.equal(h.calls.at(-1).path,'/volunteer/applications?offset=50&approvedOffset=20');
 await h.click('Older applications');
 assert.equal(h.calls.at(-1).path,'/volunteer/applications?approvedOffset=20');
});
