import test from 'node:test';
import assert from 'node:assert/strict';
import {productionApi} from '../src/production/productionApi.js';

test('audit reads request 25 events, preserve abort signals and encode a continuation cursor',async t=>{
  const response={events:[],hasMore:false,nextCursor:null};
  const fetch=t.mock.method(globalThis,'fetch',async()=>Response.json(response));
  const {signal}=new AbortController();
  assert.deepEqual(await productionApi.listAuditEvents(),response);
  await productionApi.listAuditEvents({cursor:'next+/=&',signal});
  const [first,next]=fetch.mock.calls.map(call=>call.arguments);
  assert.equal(first[0],'/api/crm/audit?limit=25');
  assert.equal(next[0],'/api/crm/audit?limit=25&cursor=next%2B%2F%3D%26');
  assert.equal(next[1].method,'GET');assert.equal(next[1].signal,signal);
});
