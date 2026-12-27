import test from 'node:test';
import assert from 'node:assert/strict';
import {readdirSync} from 'node:fs';
import express from 'express';
import {requireRecentAuthentication} from '../server/production/authRoutes.js';

const ROLES=['owner','admin','staff','viewer','helper'],ORIGIN='https://app.example.test';
// Any dependency an installer asks for: every property and call answers with itself.
const fake=new Proxy(function(){},{get:(target,key)=>key==='then'?undefined:fake,apply:()=>fake});
const pass=(req,res,next)=>next();
const service=new Proxy({},{get:(target,key)=>key==='then'?undefined:fake});

async function routes(){
 let recent=true;
 const sessionService={isRecent:()=>recent,verifyCsrf:()=>true,cookieName:'wimblo_session'};
 const app=express();
 const age=requireRecentAuthentication(sessionService);
 const deps=new Proxy({requireTenantSession:pass,requireCsrf:pass,requireRecentAuthentication:age,requireModule:()=>pass,
  appOrigin:ORIGIN,reviewSecret:'r'.repeat(64),auditCursorSecret:'a'.repeat(64),clock:Date.now,sessionService},
  {get:(target,key)=>key in target?target[key]:/service$/i.test(key)?service:fake,has:()=>true});
 const dir=new URL('../server/production/',import.meta.url);
 let receipt=null;const installers=[];
 for(const file of readdirSync(dir).filter(name=>name.endsWith('.js')&&name!=='app.js'))
  for(const [name,value] of Object.entries(await import(new URL(file,dir)))){
   if(name==='installFundraisingReceiptRoutes')receipt=value;
   else if(/^install.*Routes$/.test(name)&&name!=='installProductionAuthRoutes')installers.push([name,value]);
  }
 for(const [name,install] of installers){
  const own=name==='installFundraisingRoutes'?{receiptInstaller:(router,{guards})=>receipt(router,{guards,receiptService:service,
   annualReceiptService:service,statementService:service,reconciliationService:service,documentService:service})}:{};
  install(app,new Proxy(own,{get:(target,key)=>key in target?target[key]:deps[key],
   // Installers spread their remaining dependencies into the guards, so the guards must be own keys.
   ownKeys:target=>[...new Set([...Reflect.ownKeys(target),'requireTenantSession','requireCsrf','requireRecentAuthentication','requireModule'])],
   getOwnPropertyDescriptor:(target,key)=>({configurable:true,enumerable:true,writable:true,value:key in target?target[key]:deps[key]})}));
 }
 const found=[];
 const walk=stack=>{for(const layer of stack){
  if(layer.route){const handles=layer.route.stack.map(entry=>entry.handle);if(handles.includes(age))found.push(layer.route);}
  else if(layer.handle?.stack)walk(layer.handle.stack);
 }};
 walk(app.router.stack);
 return {found,setRecent:value=>{recent=value;}};
}

// Runs the middleware ahead of the handler and returns the first refusal.
async function refusal(route,role){
 const req={route,method:Object.keys(route.methods)[0].toUpperCase(),query:{},body:{},params:{},headers:{},
  get:name=>name==='Origin'?ORIGIN:'application/json',is:()=>true,productionSession:{membership:{role}}};
 const res={locals:{},set(){return this;},setHeader(){return this;}};
 for(const {handle} of route.stack.slice(0,-1)){
  const error=await new Promise(resolve=>{try{handle(req,res,resolve)?.then?.(()=>{},resolve);}catch(thrown){resolve(thrown);}});
  if(error)return error;
 }
 return null;
}

test('a person without the role is not told to sign in again, whatever the age of their sign-in',async()=>{
 const {found,setRecent}=await routes(),wrong=[];
 let barred=0,stale=0;
 for(const route of found)for(const role of ROLES){
  const label=Object.keys(route.methods)[0].toUpperCase()+' '+route.path+' as '+role;
  setRecent(true);const fresh=await refusal(route,role);
  setRecent(false);const old=await refusal(route,role);
  if(fresh){
   barred++;
   if(old?.detail?.signInAgain||old?.message!==fresh.message)wrong.push(label+': '+old?.message);
  }else{stale++;assert.equal(old?.detail?.signInAgain,true,label);}
 }
 assert.ok(barred>100&&stale>100,`vacuous: ${found.length} routes, ${barred} refused for role, ${stale} for age`);
 assert.deepEqual(wrong,[]);
});
