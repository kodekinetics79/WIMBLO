import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

const entry=fileURLToPath(new URL('../src/production/VolunteerQualifications.jsx',import.meta.url));
const built=buildSync({entryPoints:[entry],write:false,platform:'node',bundle:true,format:'cjs',loader:{'.css':'empty'},external:['react']});
const module_={exports:{}};
new Function('require','module','exports',built.outputFiles[0].text)(()=>React,module_,module_.exports);
const ui=module_.exports;
const render=(name,props)=>renderToStaticMarkup(React.createElement(ui[name],props));
const act=()=>{};
const application=(state,extra={})=>({applicationId:randomUUID(),partyId:randomUUID(),displayName:'Lee King',state,version:state==='pending'?1:2,
 reason:null,submittedAt:'2027-01-02T10:00:00.000Z',decidedAt:null,...extra});
const held=(state,daysLeft=null)=>({qualificationId:randomUUID(),typeId:randomUUID(),name:'First aid',version:1,validFrom:'2027-01-01',
 expiresOn:daysLeft===null?null:'2027-02-01',reason:state==='revoked'?'Card withdrawn':null,state,daysLeft});

test('only a waiting application offers a decision, and a declined one keeps its reason',()=>{
 const pending=render('ApplicationList',{items:[application('pending')],act});
 assert.match(pending,/Lee King/);
 assert.match(pending,/Approve/);
 assert.match(pending,/Decline/);
 const declined=render('ApplicationList',{items:[application('declined',{reason:'No places this term'}),application('approved')],act});
 assert.match(declined,/No places this term/);
 assert.match(declined,/Approved/);
 assert.doesNotMatch(declined,/<button/);
});

test('each qualification says in words whether it counts, and a revoked one cannot be revoked again',()=>{
 for(const [row,words] of [[held('valid'),'Current'],[held('valid',31),'Current'],[held('valid',30),'Expires in 30 days'],
   [held('valid',1),'Expires in 1 day'],[held('valid',0),'Expires today'],[held('upcoming'),'Not yet valid'],[held('expired'),'Expired']]){
  const html=render('QualificationList',{items:[row],act});
  assert.ok(html.includes('>'+words+'<'),words);
  assert.match(html,/Renew/);
  assert.match(html,/Revoke/);
 }
 const revoked=render('QualificationList',{items:[held('revoked')],act});
 assert.match(revoked,/Card withdrawn/);
 assert.doesNotMatch(revoked,/>Revoke</);
});

test('requirements are labelled tick boxes that only an administrator can change',()=>{
 const items=[{typeId:randomUUID(),name:'First aid',version:2,required:true},{typeId:randomUUID(),name:'Food handling',version:0,required:false}];
 const admin=render('RequirementList',{items,admin:true,change:act});
 assert.match(admin,/<label[^>]*><input type="checkbox" checked=""[^>]*\/>First aid<\/label>/);
 assert.doesNotMatch(admin,/disabled/);
 assert.equal(render('RequirementList',{items,admin:false,change:act}).match(/disabled=""/g).length,2);
});

test('each action sends only its own fields to its own address',()=>{
 const partyId=randomUUID(),type={typeId:randomUUID(),name:'First aid',version:3,active:true};
 const waiting=application('pending'),row=held('valid');
 const request=(action,values,item)=>{const {path,method,body}=ui.qualificationRequest(action,values,item);
  const {requestId,...rest}=body;assert.match(requestId,/^[0-9a-f-]{36}$/);return [method,path,rest];};
 assert.deepEqual(request('apply',{person:{partyId}}),['POST','/volunteer/applications',{partyId}]);
 assert.deepEqual(request('approve',{},waiting),['POST',`/volunteer/applications/${waiting.applicationId}/approve`,{expectedVersion:1}]);
 assert.deepEqual(request('decline',{reason:' Full '},waiting),['POST',`/volunteer/applications/${waiting.applicationId}/decline`,{expectedVersion:1,reason:'Full'}]);
 assert.deepEqual(request('addType',{name:' First aid '}),['POST','/volunteer/qualification-types',{name:'First aid'}]);
 assert.deepEqual(request('editType',{name:'First aid',active:false},type),
  ['PUT',`/volunteer/qualification-types/${type.typeId}`,{expectedVersion:3,name:'First aid',active:false}]);
 assert.deepEqual(request('verify',{typeId:type.typeId,validFrom:'2027-01-01',expiresOn:''},{partyId}),
  ['POST',`/volunteer/people/${partyId}/qualifications`,{typeId:type.typeId,validFrom:'2027-01-01',expiresOn:null}]);
 assert.deepEqual(request('renew',{validFrom:'2027-01-01',expiresOn:'2028-01-01'},row),
  ['POST',`/volunteer/qualifications/${row.qualificationId}/renew`,{expectedVersion:1,validFrom:'2027-01-01',expiresOn:'2028-01-01'}]);
 assert.deepEqual(request('revoke',{reason:'Withdrawn'},row),
  ['POST',`/volunteer/qualifications/${row.qualificationId}/revoke`,{expectedVersion:1,reason:'Withdrawn'}]);
});

test('the dialog labels every field it asks for',()=>{
 const html=render('RecordDialog',{action:'verify',item:{partyId:randomUUID()},types:[{typeId:randomUUID(),name:'First aid',active:true},
  {typeId:randomUUID(),name:'Retired card',active:false}],client:{},onClose:act,onSaved:act});
 for(const label of ['Qualification type','Valid from','Expires on'])assert.ok(html.includes('<label>'+label),label);
 assert.match(html,/First aid/);
 assert.doesNotMatch(html,/Retired card/);
});
