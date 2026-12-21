import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {createProductionApp} from '../server/production/app.js';
import {CAPABILITY_CATALOG} from '../server/production/moduleService.js';
import {MIGRATIONS} from '../server/persistence/index.js';

function mountedRoutes(){
 const config={
  processRole:'web',appOrigin:'https://crm.example.test',cookieName:'wimblo_session',mfaEncryptionKey:'11'.repeat(32),sessionSecret:'s'.repeat(40),
  network:{trustedProxyCidrs:['127.0.0.1/32']},limits:{dbPoolMax:4,jobConcurrency:2,jobLeaseMs:30_000},
  publicMetadata:()=>({mode:'saas',processRole:'web'})
 };
 const never=()=>assert.fail('Building the route catalog must not require an open database.');
 const pool=()=>({healthy:never,withAdminSession:never,withTenantSession:never,withTransaction:never,end:never});
 const app=createProductionApp({config,controlPool:pool(),tenantPool:pool()});
 const paths=[];
 // Express retains nested Router paths relative to the actual mount point.
 // Use the registered matcher for each advertised prefix so an unrelated
 // router with the same child paths cannot stand in for a missing mount.
 const prefixes=new Set(CAPABILITY_CATALOG.flatMap(item=>item.implementation.routes)
  .flatMap(route=>{
   const segments=route.split('/').slice(1);
   return segments.map((_,i)=>'/'+segments.slice(0,i+1).join('/'));
  }));
 for(const layer of app.router.stack){
  if(layer.route){
   if(typeof layer.route.path==='string')paths.push(layer.route.path);
   continue;
  }
  if(!Array.isArray(layer.handle?.stack))continue;
  for(const prefix of prefixes){
   if(!layer.match(prefix)||layer.path!==prefix)continue;
   for(const child of layer.handle.stack){
    const path=child.route?.path;
    if(typeof path==='string')paths.push(prefix+(path==='/'?'':path));
   }
  }
 }
 return paths;
}

test('the default application mounts every route advertised by its available modules',()=>{
 const paths=mountedRoutes();
 const missing=[];
 for(const {code,implementation:impl} of CAPABILITY_CATALOG){
  if(impl.status!=='available')continue;
  for(const route of impl.routes){
   const match=route.endsWith('/*')?paths.some(path=>path.startsWith(route.slice(0,-1))):paths.includes(route);
   if(!match)missing.push({code,route});
  }
 }
 assert.deepEqual(missing,[]);
});
test('each available module points to real migration versions, a browser suite and existing interface files',()=>{
 const versions=new Set(MIGRATIONS.map(item=>Number(item.version)));
 const root=new URL('../',import.meta.url);
 for(const {code,implementation:impl} of CAPABILITY_CATALOG){
  if(impl.status!=='available')continue;
  for(const file of [...impl.ui,impl.e2e])assert.ok(existsSync(new URL(file,root)),code+' missing '+file);
  for(const spec of impl.migrations){
   assert.match(spec,/^[1-9]\d*(?:-[1-9]\d*)?$/);
   const [start,end=start]=spec.split('-').map(Number);
   assert.ok(start<=end);
   for(let version=start;version<=end;version++)assert.ok(versions.has(version),code+' missing migration '+version);
  }
 }
});
