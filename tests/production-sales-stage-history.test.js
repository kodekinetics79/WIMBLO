import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createCrmRepository,createCrmService} from '../server/production/crmService.js';
import {PERSISTENCE_CODES} from '../server/persistence/index.js';

const tenantId=randomUUID(),opportunityId=randomUUID();
const input={tenantId,opportunityId,actorRole:'viewer',expectedVersion:12,offset:0};
function fixture(rows=[],allowed=true){
 const calls=[];
 const tenantPool={withTransaction(){assert.fail('Unexpected mutation');},withTenantSession:async(id,fn)=>{
  assert.equal(id,tenantId);
  return fn({query:async(sql,values)=>{calls.push({sql,values});return {rows};}});
 }};
 const repository=createCrmRepository({tenantPool});
 const moduleService={authorize:async request=>{
  assert.deepEqual(request,{tenantId,code:'sales',action:'read'});
  return {allowed};
 }};
 return {calls,service:createCrmService({repository,moduleService})};
}

test('stage history limits the page, binds both IDs and omits actor, private details and request digest',async()=>{
 const rows=Array.from({length:11},()=>({version:12,event_id:randomUUID(),from_stage_id:randomUUID(),to_stage_id:randomUUID(),at:'2026-12-01T00:00:00Z',actor_identity_id:randomUUID(),details:{requestHash:'private'}}));
 const {calls,service}=fixture(rows);
 const page=await service.listOpportunityHistory(input);
 assert.deepEqual(calls[0].values,[tenantId,opportunityId,0]);
 assert.match(calls[0].sql,/ORDER BY .*at DESC,.*event_id DESC/);
 assert.equal(page.hasMore,true);
 assert.equal(page.events.length,10);
 assert.deepEqual(page.events[0],{eventId:rows[0].event_id,fromStageId:rows[0].from_stage_id,toStageId:rows[0].to_stage_id,at:rows[0].at});
 const last=fixture([{version:12,event_id:null}]);
 assert.deepEqual(await last.service.listOpportunityHistory({...input,offset:20}),{events:[],hasMore:false});
});

test('history denies unauthorized roles, disabled Sales, foreign or stale records and invalid pages',async()=>{
 const {ISOLATION,NOT_FOUND,CONFLICT,INVALID}=PERSISTENCE_CODES;
 for(const [rows,allow,params,code] of [[[],false,{},ISOLATION],[[],true,{actorRole:'outsider'},ISOLATION],[[],true,{},NOT_FOUND],[[{version:13}],true,{},CONFLICT],[[],true,{offset:-1},INVALID]]){
  const {service,calls}=fixture(rows,allow);
  await assert.rejects(service.listOpportunityHistory({...input,...params}),{code});
  if(code===ISOLATION||code===INVALID)assert.equal(calls.length,0);
 }
});
