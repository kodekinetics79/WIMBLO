import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createProductionApp} from '../server/production/app.js';
import {FUNCTIONS,NOT_SWITCHABLE,functionFor,onlyReads,stopsAccess} from '../server/production/functionCatalog.js';
import {createFunctionControls} from '../server/production/functionControls.js';
import {installFundraisingReceiptRoutes} from '../server/production/fundraisingReceiptRoutes.js';
import {CAPABILITY_CATALOG} from '../server/production/moduleService.js';
import {createGivingService} from '../server/production/giving/givingService.js';
import {createRegistrationService} from '../server/production/registration/registrationService.js';
import {createAutomationService} from '../server/production/automationService.js';
import {describeFundraisingError} from '../src/production/fundraisingApi.js';
import {describeGrantsError} from '../src/production/grantsApi.js';

const ORIGIN='https://crm.example.test';
const config={processRole:'web',appOrigin:ORIGIN,cookieName:'wimblo_session',mfaEncryptionKey:'11'.repeat(32),sessionSecret:'s'.repeat(40),
 network:{trustedProxyCidrs:['127.0.0.1/32']},limits:{dbPoolMax:4,jobConcurrency:2,jobLeaseMs:30_000},publicMetadata:()=>({mode:'saas',processRole:'web'}),
 giving:{secretKey:'sk_test_'+'a'.repeat(24),webhookSecret:'whsec_'+'a'.repeat(24),monthly:true}};
const never=()=>assert.fail('No database is needed here.');
const pool=extra=>({healthy:never,withAdminSession:never,withTenantSession:never,withTransaction:never,end:never,...extra});
// Where each nested router is mounted; a router mounted anywhere else fails the listing below.
const ROUTERS=['/api/fundraising','/api/fundraising/quickbooks','/api/events','/api/grants','/api/volunteer/opportunities','/api/volunteer/applications'];

function mountedRoutes(){
 const app=createProductionApp({config,controlPool:pool(),tenantPool:pool()}),found=new Map();
 const add=(path,route)=>{for(const method of Object.keys(route.methods))if(method!=='_all'&&path.startsWith('/api/'))found.set(`${method.toUpperCase()} ${path}`,{method:method.toUpperCase(),path});};
 for(const layer of app.router.stack){
  if(layer.route){
   for(const path of [layer.route.path].flat()){
    assert.equal(typeof path,'string',`A route declared as ${path} cannot be checked for a function switch.`);
    add(path,layer.route);
   }
   continue;
  }
  const children=layer.handle?.stack?.filter(child=>child.route);
  if(!children?.length)continue;
  const prefix=ROUTERS.find(item=>layer.match(item)&&layer.path===item);
  assert.ok(prefix,`A router with ${children[0].route.path} is mounted somewhere this test does not know.`);
  for(const child of children)add(prefix+(child.route.path==='/'?'':child.route.path),child.route);
 }
 return [...found.values()];
}
const concrete=path=>path.replace(/:[A-Za-z]+|\*[A-Za-z]+/g,'x');

test('every API route has a function switch or is on the list that deliberately has none',()=>{
 const routes=mountedRoutes();
 assert.ok(routes.length>250,`only ${routes.length} routes were listed`);
 const uncovered=routes.filter(({path})=>!functionFor(concrete(path))&&!NOT_SWITCHABLE.some(rule=>rule.test(concrete(path))));
 assert.deepEqual(uncovered.map(item=>`${item.method} ${item.path}`),[]);
});

test('every function has at least one route and belongs to a module of the product',()=>{
 const routes=mountedRoutes(),used=new Set(routes.map(({path})=>functionFor(concrete(path))?.key));
 assert.deepEqual(FUNCTIONS.filter(item=>!used.has(item.key)).map(item=>item.key),[]);
 const modules=new Set(CAPABILITY_CATALOG.map(item=>item.code));
 assert.deepEqual(FUNCTIONS.filter(item=>!modules.has(item.module)).map(item=>item.key),[]);
});

test('paths are matched the way Express matches them, and reading stays possible in read-only',()=>{
 assert.equal(functionFor('/API/CRM/Exports/').key,'core.export');
 assert.equal(functionFor('/api/crm/exportsx'),null);
 assert.equal(functionFor('/api/auth/invitations/accept'),null);
 assert.equal(functionFor('/api/auth/invitations').key,'core.team');
 assert.equal(functionFor('/api/crm/contacts/x/permission'),null);
 assert.ok(onlyReads('GET','/api/crm/leads'));
 assert.ok(onlyReads('POST','/api/crm/reports/execute'));
 assert.ok(!onlyReads('POST','/api/crm/leads'));
 assert.ok(!onlyReads('DELETE','/api/crm/leads/x'));
});

// Stands in for any service: every property and call is another stand-in, so nothing behind the gate can do anything.
const standIn=()=>new Proxy(function(){},{get:(target,key)=>key==='then'?undefined:standIn(),apply:()=>standIn()});
const service=()=>new Proxy({},{get:(target,key)=>key==='then'?undefined:standIn()});

async function serve(modes){
 const session={tenantId:'11111111-1111-4111-8111-111111111111',identityId:'22222222-2222-4222-8222-222222222222',
  membership:{role:'owner'},mfaVerifiedAt:new Date(),recentAuthenticatedAt:new Date()};
 const controls=createFunctionControls({controlPool:{withAdminSession:async work=>work({query:async()=>({rows:Object.entries(modes).map(([function_key,mode])=>({function_key,mode}))})})}});
 const given={functionControls:controls,
  sessionService:{cookieName:'wimblo_session',authenticate:async()=>session,isRecent:()=>true,verifyCsrf:()=>true},
  fundraisingReceiptInstaller:(router,{guards})=>installFundraisingReceiptRoutes(router,{receiptService:service(),annualReceiptService:service(),statementService:service(),
   documentService:service(),reconciliationService:service(),guards})};
 const services=new Proxy(given,{get:(target,key)=>key in target?target[key]:service()});
 let time=Date.now();
 const app=createProductionApp({config,controlPool:pool(),tenantPool:pool(),services,clock:()=>new Date(time+=3_600_000),log:()=>{}});
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 const base=`http://127.0.0.1:${server.address().port}`;
 const call=async(method,path)=>{
  const response=await fetch(base+path,{method,headers:{'x-forwarded-proto':'https',origin:ORIGIN,cookie:'wimblo_session=t','x-csrf-token':'t'}});
  return {status:response.status,body:await response.json().catch(()=>({}))};
 };
 return {call,close:()=>new Promise(done=>server.close(done))};
}
// Signed with a connection credential, not a sign-in: its service checks the switch (real PostgreSQL test).
const signedIn=({path})=>functionFor(concrete(path))&&!path.startsWith('/api/v1/');

test('with every function off, every signed-in route refuses',async()=>{
 const server=await serve(Object.fromEntries(FUNCTIONS.map(item=>[item.key,'off'])));
 try{
  const open=[];
  // The few routes that only show or shut off outside access are covered by their own test below.
  for(const route of mountedRoutes().filter(signedIn).filter(item=>!stopsAccess(item.method,concrete(item.path)))){
   const {status,body}=await server.call(route.method,concrete(route.path));
   if(status!==403||body.code!=='FUNCTION_OFF')open.push(`${route.method} ${route.path} -> ${status} ${body.code??''}`);
  }
  assert.deepEqual(open,[]);
 }finally{await server.close();}
});

test('with every function read-only, every change is refused and no read is',async()=>{
 const server=await serve(Object.fromEntries(FUNCTIONS.map(item=>[item.key,'read_only'])));
 try{
  const wrong=[];
  for(const route of mountedRoutes().filter(signedIn)){
   if(stopsAccess(route.method,concrete(route.path)))continue;
   const path=concrete(route.path),{body}=await server.call(route.method,path),refused=body.code==='FUNCTION_READ_ONLY';
   if(refused===onlyReads(route.method,path))wrong.push(`${route.method} ${route.path} ${refused?'refused':'allowed'}`);
  }
  assert.deepEqual(wrong,[]);
 }finally{await server.close();}
});

test('a switch that cannot be read refuses the request',async()=>{
 const controls=createFunctionControls({controlPool:{withAdminSession:async()=>{throw new Error('down');}}});
 const passed=await new Promise(done=>controls.gate((req,res,next)=>next())({productionSession:{tenantId:'t'},baseUrl:'',path:'/api/crm/leads',method:'GET'},{},done));
 assert.equal(passed?.message,'down');
});

test('public pages and background follow-ups of a switched-off function do nothing',async()=>{
 const page={tenantId:'t',name:'Page',tickets:[]},open=async()=>false;
 const repository={publicPage:async()=>page};
 assert.equal(await createGivingService({repository,open}).publicPage('slug'),null);
 await assert.rejects(createGivingService({repository,open}).checkout('slug',{}));
 assert.equal(await createRegistrationService({repository,open}).publicPage('slug'),null);
 const automation=createAutomationService({open,tenantPool:{withTransaction:never}});
 assert.deepEqual(await automation.sweep('11111111-1111-4111-8111-111111111111'),{created:0,cancelled:0});
});

test('a switched-off function says so on screen, not that the member lacks access',()=>{
  for(const describe of [describeFundraisingError,describeGrantsError])for(const code of ['FUNCTION_OFF','FUNCTION_READ_ONLY'])
    assert.deepEqual(describe({status:403,code,message:'Server wording.'}),{kind:'refused',message:'Server wording.',status:403});
});

test('a change that writes the records of another function needs that function too',async()=>{
 const id='11111111-1111-4111-8111-111111111111';
 const cases=[
  [`giving/donations/${id}/record`,'fundraising.gifts'],
  ['fundraising/gift-imports/commit','fundraising.gifts'],
  ['fundraising/pledge-imports','fundraising.pledges'],
  [`service/cases/${id}/task`,'core.tasks'],
  [`events/${id}/registrations/${id}/follow-up`,'core.tasks'],
  [`membership/enrollments/${id}/follow-up`,'core.tasks'],
  ['crm/directory/bulk/confirm','core.records'],
  [`crm/imports/${id}/commit`,'core.records'],
  ['crm/merges','core.records']
 ];
 for(const [route,key] of cases)for(const mode of ['off','read_only']){
  const controls=createFunctionControls({controlPool:{withAdminSession:async()=>({[key]:mode})}});
  const run=method=>new Promise(done=>controls.gate((req,res,next)=>next())({productionSession:{tenantId:id},baseUrl:'',path:'/api/'+route,method},
   {status:()=>({json:body=>done(body.function)})},()=>done('passed')));
  assert.equal(await run('POST'),key,`POST ${route} with ${key} ${mode}`);
  assert.equal(await run('GET'),'passed',`GET ${route}`);
 }
});

test('gift links on an opportunity need the pipeline, gifts and pledges: off blocks everything, read-only blocks changes',async()=>{
 const id='11111111-1111-4111-8111-111111111111',base=`/api/crm/opportunities/${id}/gifts`;
 const reads=[['GET',base],['GET',base+'/eligible']],changes=[['POST',base],['POST',`${base}/${id}/unlink`]];
 for(const key of ['sales.pipeline','fundraising.gifts','fundraising.pledges'])for(const mode of ['off','read_only']){
  const server=await serve({[key]:mode});
  try{
   for(const [method,path] of [...reads,...changes]){
    const {status,body}=await server.call(method,path),label=`${method} ${path} with ${key} ${mode}`;
    if(mode==='read_only'&&method==='GET')assert.ok(!body.function,label);
    else assert.deepEqual([status,body.code,body.function],[403,mode==='off'?'FUNCTION_OFF':'FUNCTION_READ_ONLY',key],label);
   }
  }finally{await server.close();}
 }
});

// Turning a part of the workspace off must never stop someone shutting off a key or a webhook that is already out.
test('keys and webhooks can still be seen and switched off while outside connections are off or read-only',async()=>{
 for(const mode of ['off','read_only']){
  const controls=createFunctionControls({controlPool:{withAdminSession:run=>run({query:async()=>({rows:[{function_key:'core.connections',mode}]})})}});
  const gate=controls.gate((req,res,next)=>next());
  const reaches=(method,path,body)=>new Promise((resolve,reject)=>gate({method,baseUrl:'',path,body,productionSession:{tenantId:'t'}},
   {status:()=>({json:()=>resolve(false)})},error=>error?reject(error):resolve(true)));
  for(const [method,path,body] of [['GET','/api/crm/api-keys'],['GET','/api/crm/webhooks'],['GET','/api/crm/webhooks/x/deliveries'],
   ['POST','/api/crm/api-keys/x/revoke',{}],['POST','/API/crm/webhooks/x/',{action:'disable'}],['POST','/api/crm/webhooks/x',{action:'remove'}]]){
   assert.equal(await reaches(method,path,body),true,`${mode} ${method} ${path} ${body?.action??''}`);
  }
  for(const [path,body] of [['/api/crm/api-keys',{}],['/api/crm/webhooks',{}],['/api/crm/webhooks/x',{action:'enable'}],['/api/crm/webhooks/x',{action:'update'}],
   ['/api/crm/webhooks/x',{action:'test'}],['/api/crm/webhooks/x',{action:'rotate'}],['/api/crm/webhooks/x',undefined],['/api/crm/webhooks/x/deliveries/y/retry',{action:'remove'}]])
   assert.equal(await reaches('POST',path,body),false,`${mode} ${path} ${body?.action??''}`);
 }
});
