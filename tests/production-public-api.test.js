// The parts of the public API that need no database: the published description, scopes and cursors.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {openApiDocument} from '../server/production/publicApi/openapi.js';
import {allows,createCursors} from '../server/production/publicApi/routes.js';
import {ENDPOINTS} from '../server/production/publicApi/resources.js';
import {SCOPES,WEBHOOK_EVENTS} from '../server/production/publicApi/scopes.js';
import {functionFor} from '../server/production/functionCatalog.js';

test('the committed OpenAPI document is the one the server builds',async()=>{
 const committed=JSON.parse(await readFile(new URL('../docs/api/openapi.json',import.meta.url),'utf8'));
 assert.deepEqual(committed,JSON.parse(JSON.stringify(openApiDocument())),'run: node scripts/write-openapi.mjs');
});

test('every endpoint needs a real scope and function, and nothing writes money',()=>{
 for(const endpoint of ENDPOINTS){
  assert.ok(SCOPES.includes(endpoint.scope),endpoint.path);
  assert.ok(endpoint.functionKey,endpoint.path);
  assert.equal(endpoint.scope.endsWith('.read'),endpoint.method==='GET',endpoint.path);
 }
 assert.deepEqual(ENDPOINTS.filter(e=>/gifts|payments|donations/.test(e.path)&&e.method!=='GET'),[]);
 const operations=Object.values(openApiDocument().paths).flatMap(path=>Object.values(path).map(operation=>operation.operationId));
 assert.equal(new Set(operations).size,ENDPOINTS.length);
 const readme=Object.keys(openApiDocument().webhooks);
 assert.deepEqual(readme,[...WEBHOOK_EVENTS]);
 assert.equal(functionFor('/api/v1/people').key,'core.connections');
 for(const path of ['/api/crm/api-keys','/api/crm/webhooks'])assert.equal(functionFor(path).key,'core.connections',path);
});

test('a write scope reads, a read scope does not write',()=>{
 assert.equal(allows(['people.write'],'people.read'),true);
 assert.equal(allows(['people.read'],'people.write'),false);
 assert.equal(allows(['gifts.read'],'people.read'),false);
});

test('a cursor works only for the list and workspace it came from, and cannot be edited',()=>{
 const cursors=createCursors('secret'),where={path:'/api/v1/people',params:{},filters:{},tenantId:'t1'};
 const cursor=cursors.encode(where,'position');
 assert.equal(cursors.decode(where,cursor),'position');
 assert.equal(cursors.decode(where,undefined),null);
 for(const [other,value] of [[{...where,tenantId:'t2'},cursor],[{...where,filters:{status:'x'}},cursor],[where,`${cursor}x`],[where,'junk'],[where,`x${cursor}`]])
  assert.throws(()=>cursors.decode(other,value),{code:'PERSISTENCE_INVALID'});
});
