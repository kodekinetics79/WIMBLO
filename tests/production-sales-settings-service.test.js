import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createCrmService} from '../server/production/crmService.js';
import {PERSISTENCE_CODES} from '../server/persistence/index.js';

test('only authorized Sales workspace owners and administrators can edit default pipeline settings',async()=>{
 const tenantId=randomUUID(),calls=[];
 let enabled=true;
 const service=createCrmService({
  repository:{createPerson(){},updatePipelineSettings:async input=>{calls.push(input);return {version:2};}},
  moduleService:{authorize:async request=>{
   assert.deepEqual(request,{tenantId,code:'sales',action:'write'});
   return {allowed:enabled};
  }}
 });
 for(const actorRole of ['staff','viewer','unknown']){
  await assert.rejects(service.updatePipelineSettings({tenantId,actorRole}),{code:PERSISTENCE_CODES.ISOLATION});
 }
 for(const actorRole of ['owner','admin'])assert.deepEqual(await service.updatePipelineSettings({tenantId,actorRole}),{version:2});
 enabled=false;
 await assert.rejects(service.updatePipelineSettings({tenantId,actorRole:'owner'}),{code:PERSISTENCE_CODES.ISOLATION});
 assert.deepEqual(calls.map(row=>row.actorRole),['owner','admin']);
});
