import test from 'node:test';
import assert from 'node:assert/strict';
import {personSections,installPersonSectionRoutes} from '../server/production/personSections.js';

const TENANT='10000000-0000-4000-8000-000000000001',PERSON='20000000-0000-4000-8000-00000000000a',SURVIVOR='20000000-0000-4000-8000-00000000000b';
const CODES=['core','sales','fundraising','grants','events','volunteer','membership','service','payments','marketing'];
// `never` is how the module service reports a module nobody has turned on: disabled, with no enabledAt.
const modules=(changes={})=>CODES.map(code=>{const never=changes[code]==='never',state=never?'disabled':changes[code]||'enabled';return{code,state,enabledAt:never?null:'2026-12-01T00:00:00.000Z',capabilities:state==='enabled'?['read','write']:state==='suspended'?['read','export']:[]};});
const keys=(role,type='person')=>personSections(role,modules(),type).map(item=>item.key);
const everyone=['overview','timeline','sales','giving','events','volunteering'];

test('each role is told only about the sections it may read, in a fixed order',()=>{
 assert.deepEqual(keys('owner'),[...everyone,'memberships','service','payments','marketing']);
 assert.deepEqual(keys('admin'),keys('owner'));
 assert.deepEqual(keys('staff'),[...everyone,'memberships','marketing']);
 assert.deepEqual(keys('viewer'),everyone);
 assert.deepEqual(keys('helper'),[]);
 assert.deepEqual(keys('viewer','organization'),['overview','timeline','sales','giving','grants','events','volunteering']);
});

test('a paused module is unavailable; one never turned on is not mentioned; no section carries a count',()=>{
 const list=personSections('staff',modules({membership:'suspended',events:'retiring',fundraising:'disabled',sales:'never',volunteer:'never'}),'person');
 for(const key of ['memberships','events','giving'])assert.deepEqual(list.find(item=>item.key===key),{key,state:'unavailable'});
 assert.deepEqual(list.map(item=>item.key),['overview','timeline','giving','events','memberships','marketing']);
 assert.deepEqual(list.find(item=>item.key==='timeline'),{key:'timeline',state:'available'});
 assert.doesNotMatch(JSON.stringify(list),/service|payments|sales|count|hidden/);
 const coreOnly=Object.fromEntries(CODES.slice(1).map(code=>[code,'never']));
 assert.deepEqual(personSections('owner',modules(coreOnly),'person').map(item=>item.key),['overview','timeline']);
});

function endpoint({states={},row={party_id:PERSON,survivor_id:PERSON,party_type:'person'}}={}){
 const queries=[];let path,guards;
 installPersonSectionRoutes({get:(route,...handlers)=>{path=route;guards=handlers;}},{
  requireTenantSession:(req,res,next)=>next(),
  moduleService:{list:async()=>modules(states)},
  tenantPool:{withTenantSession:async(tenantId,work)=>work({query:async(sql,values)=>{queries.push({tenantId,sql,values});return{rows:row?[row]:[]};}})}
 });
 const call=async(role,partyId=PERSON)=>{let body;const req={params:{partyId},productionSession:{tenantId:TENANT,membership:{role}}},res={set(){},json:value=>{body=value;},status(code){this.code=code;return this;}};
  await guards.at(-1)(req,res);return{body,code:res.code};};
 return{call,queries,get path(){return path;},get guards(){return guards;}};
}

test('the endpoint resolves the person inside the tenant and returns the list without counts',async()=>{
 const route=endpoint({row:{party_id:PERSON,survivor_id:SURVIVOR,party_type:'person'}});
 assert.equal(route.path,'/api/crm/parties/:partyId/sections');
 assert.equal(route.guards.length,2);
 const {body}=await route.call('viewer');
 assert.deepEqual(body.party,{partyId:SURVIVOR,requestedPartyId:PERSON,merged:true});
 assert.deepEqual(body.sections.map(item=>item.key),everyone);
 assert.equal(route.queries.length,1);
 assert.equal(route.queries[0].tenantId,TENANT);
 assert.deepEqual(route.queries[0].values,[TENANT,PERSON]);
});

test('role and Core checks happen before the lookup; a missing and another tenant\'s person are identical',async()=>{
 const helper=endpoint();
 await assert.rejects(()=>helper.call('helper'),{code:'PERSISTENCE_TENANT_ISOLATION'});
 assert.equal(helper.queries.length,0);
 const stopped=endpoint({states:{core:'disabled'}});
 assert.equal((await stopped.call('owner')).code,403);
 assert.equal(stopped.queries.length,0);
 const missing=endpoint({row:null});
 await assert.rejects(()=>missing.call('owner'),{code:'PERSISTENCE_NOT_FOUND',message:'Party was not found.'});
 await assert.rejects(()=>missing.call('owner','42'),{code:'PERSISTENCE_INVALID'});
});
