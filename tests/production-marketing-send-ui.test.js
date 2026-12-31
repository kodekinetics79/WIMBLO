import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {definitionCommand,givingFrom} from '../src/production/MarketingDefinitionsApi.js';
import {declined,saysNotSent,saysStillUnconfirmed} from './declined-support.js';

const source=buildSync({entryPoints:[fileURLToPath(new URL('../src/production/MarketingSend.jsx',import.meta.url))],write:false,platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react']}).outputFiles[0].text;
const tick=()=>new Promise(done=>setImmediate(done));
function find(node,match){
 if(!React.isValidElement(node))return;
 if(match(node))return node;
 for(const child of React.Children.toArray(node.props.children)){const hit=find(child,match);if(hit)return hit;}
}
const access={role:'owner',admin:true,writable:true,timeZone:'UTC',locale:'en-GB'};
const campaign={campaignId:randomUUID(),version:2,name:'Spring',status:'approved',sourceDigest:'f'.repeat(64),recipientCount:3};
const sendId=randomUUID(),path='/marketing/campaigns/'+campaign.campaignId+'/send';
const before={campaignId:campaign.campaignId,version:2,delivery:'on',current:true,sourceDigest:campaign.sourceDigest,recipientCount:3,page:1,send:null,defaults:null,willReceive:2,
 reasons:[{reason:'withdrawn',count:1}],people:[{partyName:'Bea',outcome:'skipped',reason:'withdrawn'},{partyName:'Ada',outcome:'will_receive'}],hasMore:false};
const counts=over=>({sent:0,skipped:0,refused:0,notSent:0,unconfirmed:0,unsubscribed:0,remaining:0,...over});
const after=over=>({...before,send:{sendId,version:2,at:'2026-12-28T10:00:00.000Z',senderName:'Hope Fund',postalAddress:'1 High St',replyTo:'hi@hope.example',counts:counts(over)},
 people:[{partyName:'Ada',outcome:'sent'},{partyName:'Bea',outcome:'skipped',reason:'withdrawn'}]});
const fail=(status,extra)=>{throw Object.assign(new Error(extra?.message??'private diagnostic'),{status,...extra});};
function setup(reply,props={}){
 const state=[],effects=[],calls=[],locks=[],refusals=[];
 let i=0;
 const react={...React,useRef(v){return state[i++]??={current:v};},useEffect(fn){effects.push(fn);},
  useState(v){const k=i++;if(!(k in state))state[k]=typeof v==='function'?v():v;return [state[k],n=>{state[k]=typeof n==='function'?n(state[k]):n;}];}};
 const module={exports:{}};
 new Function('require','module','exports',source)(()=>react,module,module.exports);
 const client={request:async(url,options)=>{calls.push({url,...options});return reply(url,options,calls.length);}};
 const tree=()=>{i=0;effects.length=0;return module.exports.default({client,access,campaign,current:true,onRecovery:v=>locks.push(v),onRefused:v=>refusals.push(v),...props});};
 return {calls,locks,refusals,html:()=>renderToStaticMarkup(tree()),
  mount:async()=>{tree();effects[0]();await tick();},
  click:label=>{const el=find(tree(),n=>n.type==='button'&&n.props.children===label);assert.ok(el,label);return el.props.onClick();},
  type:(name,value)=>find(tree(),n=>n.props.name===name).props.onChange({target:{value}}),
  submit:()=>find(tree(),n=>n.type==='form').props.onSubmit({preventDefault(){}})};
}
const fill=h=>{h.type('senderName','Hope Fund');h.type('postalAddress','1 High St');h.type('replyTo','hi@hope.example');};

test('before sending, everyone sees who gets the email and why not; only an administrator with delivery on can send',async()=>{
 const h=setup(()=>before);await h.mount();
 const html=h.html();
 assert.equal(h.calls[0].url,path+'?version=2&page=1');
 assert.match(html,/<dt>Will receive<\/dt><dd>2<\/dd>/);assert.match(html,/<dt>Will not receive<\/dt><dd>1<\/dd>/);
 assert.match(html,/Said no · 1/);assert.match(html,/Will not receive · Said no/);assert.match(html,/Send campaign/);
 for(const [data,props] of [[{...before,delivery:'off'},{}],[before,{access:{...access,role:'staff',admin:false}}],[before,{current:false}],[{...before,current:false},{}]]){
  const other=setup(()=>data,props);await other.mount();
  assert.match(other.html(),/Will receive/);assert.doesNotMatch(other.html(),/Send campaign/);
 }
 const off=setup(()=>({...before,delivery:'off'}));await off.mount();
 assert.match(off.html(),/no email provider is connected/);
 const bad=setup(()=>({...before,willReceive:3}));await bad.mount();
 assert.match(bad.html(),/Could not load who will receive/);
});

test('sending asks for the sender, then runs batch after batch and shows the outcome',async()=>{
 const h=setup((url,options,n)=>n===1?before:url===path?{requestId:options.body.requestId,campaignId:campaign.campaignId,version:2,sendId,recipientCount:3,replayed:false}:
  url===path+'/continue'?{sendId,stopped:null,done:n===4,counts:counts(n===4?{sent:2,skipped:1}:{sent:1,remaining:2})}:after({sent:2,skipped:1}));
 await h.mount();h.click('Send campaign');
 assert.match(h.html(),/a sent email cannot be taken back/);
 await h.submit();assert.equal(h.calls.length,1,'an empty form sends nothing');assert.match(h.html(),/Enter a sender name/);
 fill(h);await h.submit();
 assert.deepEqual(h.calls.slice(1,4).map(c=>c.url),[path,path+'/continue',path+'/continue']);
 assert.deepEqual({...h.calls[1].body,requestId:''},{requestId:'',expectedVersion:2,sourceDigest:campaign.sourceDigest,senderName:'Hope Fund',postalAddress:'1 High St',replyTo:'hi@hope.example'});
 assert.equal(h.locks.at(-1),false);
 const html=h.html();
 assert.match(html,/Sending is complete/);assert.match(html,/<dt>Sent<\/dt><dd>2<\/dd>/);assert.doesNotMatch(html,/Send campaign|Continue sending/);
});

test('a lost reply retries the same request, and a stopped batch explains itself and can continue',async()=>{
 const h=setup((url,options,n)=>n===1?before:n===2?fail(503):url===path?{requestId:options.body.requestId,campaignId:campaign.campaignId,version:2,sendId,recipientCount:3,replayed:true}:
  url===path+'/continue'?{sendId,stopped:'unconfirmed',done:false,counts:counts({unconfirmed:1,remaining:2})}:after({unconfirmed:1,remaining:2}));
 await h.mount();h.click('Send campaign');fill(h);await h.submit();
 assert.match(h.html(),/Not confirmed/);assert.equal(h.locks.at(-1),true);
 await h.submit();
 assert.equal(h.calls[1].body,h.calls[2].body);
 assert.match(h.html(),/may have arrived, so it is never sent again/);assert.match(h.html(),/Continue sending/);
 const refused=setup((url,o,n)=>n===1?before:fail(409,{code:'CONFLICT_REFUSED',message:'This campaign was already sent.'}));
 await refused.mount();refused.click('Send campaign');fill(refused);await refused.submit();
 assert.match(refused.html(),/This campaign was already sent\./);assert.equal(refused.locks.at(-1),false);
});

test('a giving filter is typed as money and a date, and removing it is a change',()=>{
 assert.equal(givingFrom({givingRule:''}),null);
 assert.deepEqual(givingFrom({givingRule:'gave',givingSince:'',givingAmount:'50'}),{rule:'gave',since:null,minimumCents:5000});
 assert.throws(()=>givingFrom({givingRule:'lapsed',givingSince:'',givingAmount:'1'}),/Choose the date/);
 assert.throws(()=>givingFrom({givingRule:'gave',givingAmount:'1,000'}),/Least amount/);
 const row={audienceId:randomUUID(),version:1,name:'All',partyType:'all',tag:null,list:null,giving:{rule:'lapsed',since:'2026-01-01',minimumCents:100}};
 assert.throws(()=>definitionCommand('audiences',access,row,row),/Change at least one/);
 assert.equal('giving' in definitionCommand('audiences',access,row,{...row,giving:null}).body,false);
 assert.deepEqual(definitionCommand('audiences',access,{...row,giving:undefined},row).body.giving,row.giving);
});
test('a send not sent because confirmation was cancelled releases the campaign and is not called unconfirmed',async()=>{
 const h=setup((url,options,n)=>n===1?before:declined());
 await h.mount();h.click('Send campaign');fill(h);await h.submit();
 saysNotSent(h.html());assert.equal(h.locks.at(-1),false);
 const lost=setup((url,options,n)=>n===1?before:n===2?fail(503):declined());
 await lost.mount();lost.click('Send campaign');fill(lost);await lost.submit();await lost.submit();
 saysStillUnconfirmed(lost.html());assert.equal(lost.locks.at(-1),true);
 // A batch that was never asked for says why, instead of blaming the connection.
 const paused=setup((url,options,n)=>n===1?before:n===2?{requestId:options.body.requestId,campaignId:campaign.campaignId,version:2,sendId,recipientCount:3,replayed:false}:
  n===3?declined():after({remaining:3}));
 await paused.mount();paused.click('Send campaign');fill(paused);await paused.submit();await tick();
 assert.match(paused.html(),/15 minutes old\. Confirm it/);assert.doesNotMatch(paused.html(),/connection was lost/);
});
