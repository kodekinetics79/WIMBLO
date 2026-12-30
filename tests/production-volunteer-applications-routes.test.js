// The public volunteer application page over HTTP: the real application, routes and service, with stand-in records.
import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {createProductionApp} from '../server/production/app.js';
import {createVolunteerApplicationService} from '../server/production/volunteerApplications/applicationService.js';
import {functionFor,alsoNeeded,NOT_SWITCHABLE} from '../server/production/functionCatalog.js';
import {PERSISTENCE_CODES as C} from '../server/persistence/contract.js';
import {CAPABILITY_CATALOG} from '../server/production/moduleService.js';

const origin='https://crm.example.test',tenantId=randomUUID();
const config={processRole:'web',appOrigin:origin,cookieName:'wimblo_session',mfaEncryptionKey:'11'.repeat(32),sessionSecret:'s'.repeat(40),
 network:{trustedProxyCidrs:['127.0.0.1/32']},limits:{dbPoolMax:4,jobConcurrency:2,jobLeaseMs:30_000},publicMetadata:()=>({})};
const pool=()=>({healthy:async()=>true,withAdminSession:async()=>assert.fail('no database'),withTransaction:async()=>assert.fail('no database'),end:async()=>{}});
const person=(more={})=>({firstName:'Ada',lastName:'Okafor',email:'Ada@Example.invalid',consent:true,...more});

async function setup(t,{open=async()=>true,full=false,clock}={}){
 const submitted=[],known=new Set();
 const repository={
  publicPage:async slug=>['helpers-0123456789ab','second-0123456789ab'].includes(slug)?{tenantId,name:'Riverside <Trust>'}:null,
  submit:async input=>{
   if(full)throw Object.assign(new Error('secret detail'),{code:C.CONFLICT,status:409,detail:{constraint:'volunteer_apply_daily_limit'}});
   submitted.push(input);
   const stored=!known.has(input.email);known.add(input.email);
   return {stored};
  }
 };
 const service=createVolunteerApplicationService({repository,open});
 const app=createProductionApp({config,...(clock?{clock}:{}),controlPool:pool(),tenantPool:pool(),log:()=>{},services:{identityService:{},mfaService:{},
  sessionService:{cookieName:'wimblo_session',authenticate:async()=>null},moduleService:{},volunteerApplicationService:service}});
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
 const send=async(path,{method='GET',body,headers={}}={})=>{
  const response=await fetch(`http://127.0.0.1:${server.address().port}${path}`,{method,redirect:'manual',body:typeof body==='object'?JSON.stringify(body):body,
   headers:{'X-Forwarded-Proto':'https',...(body===undefined?{}:{'Content-Type':'application/json'}),...headers}});
  return {status:response.status,headers:response.headers,text:await response.text()};
 };
 const apply=(body=person(),headers={Origin:origin},slug='helpers-0123456789ab')=>send(`/api/volunteer-apply/${slug}`,{method:'POST',body,headers});
 return {send,apply,submitted};
}

test('the page is plain HTML with its script and style as files, and escapes the organization name',async t=>{
 const {send}=await setup(t),page=await send('/volunteer-apply/helpers-0123456789ab');
 assert.equal(page.status,200);
 assert.match(page.text,/Riverside &lt;Trust&gt;/);
 assert.match(page.text,/<script src="\/volunteer-apply\/assets\/apply\.js" defer>/);
 assert.doesNotMatch(page.text,/<script>|onsubmit=|style=/);
 assert.match(page.text,/<form id="apply" method="post"/);
 for(const name of ['firstName','lastName','email','phone','message','consent'])assert.match(page.text,new RegExp(`name="${name}"`));
 assert.match(page.headers.get('content-security-policy'),/script-src 'self'/);
 assert.equal((await send('/volunteer-apply/assets/apply.js')).status,200);
 assert.equal((await send('/volunteer-apply/assets/give.css')).status,200);
 const missing=await send('/volunteer-apply/nothing-here-0000');
 assert.equal(missing.status,404);assert.match(missing.text,/not open/i);
});

test('the reply is identical whether or not the email address is already known',async t=>{
 const {apply,submitted}=await setup(t),first=await apply(),again=await apply(),other=await apply(person({email:'new@example.invalid'}));
 assert.deepEqual([first.status,first.text],[200,'{"received":true}']);
 for(const reply of [again,other])assert.deepEqual([reply.status,reply.text,reply.headers.get('content-type')],[first.status,first.text,first.headers.get('content-type')]);
 assert.equal(submitted.length,3);
 assert.deepEqual(submitted[0],{tenantId,slug:'helpers-0123456789ab',firstName:'Ada',lastName:'Okafor',email:'ada@example.invalid',phone:null,message:null});
});

test('the public form is rate limited by address',async t=>{
 const {apply,submitted}=await setup(t);
 for(let n=0;n<10;n++)assert.equal((await apply(person({email:`p${n}@example.invalid`}))).status,200);
 const refused=await apply();
 assert.equal(refused.status,429);assert.ok(Number(refused.headers.get('retry-after'))>0);
 assert.equal(submitted.length,10);
});

// Ten minutes apart, so only the daily allowance can refuse.
const later=()=>{let now=Date.parse('2027-01-02T00:00:00Z');return {clock:()=>new Date(now),pass:(ms=10*60_000)=>now+=ms};};

test('one address may send thirty a day to one page, however they are spread out',async t=>{
 const {clock,pass}=later(),{apply,submitted}=await setup(t,{clock});
 for(let n=0;n<30;n++){assert.equal((await apply(person({email:`p${n}@example.invalid`}))).status,200,String(n));pass();}
 assert.equal((await apply()).status,429);pass();
 assert.equal((await apply()).status,429);
 assert.equal(submitted.length,30);
 assert.equal((await apply(person(),{Origin:origin},'second-0123456789ab')).status,200,'another page has its own allowance');
 pass(24*60*60_000);
 assert.equal((await apply()).status,200);
});

test('refused input and closed pages do not use up the daily allowance',async t=>{
 let isOpen=false;
 const {clock,pass}=later(),{apply,submitted}=await setup(t,{clock,open:async()=>isOpen});
 for(let n=0;n<40;n++){
  isOpen=n%2===1;
  assert.equal((await apply(isOpen?person({consent:false}):person())).status,isOpen?400:404);pass();
 }
 isOpen=true;
 for(let n=0;n<30;n++){assert.equal((await apply()).status,200,String(n));pass();}
 assert.equal(submitted.length,30);
});

test('a request from another site, or with too much or the wrong thing in it, is refused and stored nowhere',async t=>{
 const {apply,submitted}=await setup(t);
 assert.equal((await apply(person(),{})).status,403);
 assert.equal((await apply(person(),{Origin:'https://elsewhere.example'})).status,403);
 for(const body of [person({consent:false}),person({firstName:''}),person({email:'not-an-address'}),person({message:'x'.repeat(1001)}),
  person({lastName:'a\u202eb'}),person({phone:'call me'}),person({phone:'(((( ----'}),person({partyId:randomUUID()})])
  assert.equal((await apply(body)).status,400,JSON.stringify(body).slice(0,80));
 assert.equal((await apply('{"firstName":"'+'x'.repeat(9000)+'"}')).status,413);
 assert.equal(submitted.length,0);
});

test('a full day answers the same for every address and says nothing of why',async t=>{
 const {apply}=await setup(t,{full:true}),a=await apply(),b=await apply(person({email:'other@example.invalid'}));
 assert.equal(a.status,429);assert.deepEqual([a.status,a.text],[b.status,b.text]);assert.doesNotMatch(a.text,/secret/);
});

test('switched off or read-only, the page and its form are closed',async t=>{
 let asked;
 const {send,apply,submitted}=await setup(t,{open:async id=>{asked=id;return false;}});
 assert.equal((await send('/volunteer-apply/helpers-0123456789ab')).status,404);
 assert.equal((await apply()).status,404);
 assert.equal(asked,tenantId);assert.equal(submitted.length,0);
});

test('staff routes have their own switch, and approving also needs People to be on',()=>{
 assert.equal(functionFor('/api/volunteer/applications').key,'volunteer.applications');
 assert.equal(functionFor('/api/volunteer/applications/page').key,'volunteer.applications');
 assert.deepEqual(alsoNeeded('/api/volunteer/applications/x/approve'),['core.records']);
 assert.deepEqual(alsoNeeded('/api/volunteer/applications/x/decline'),[]);
 assert.equal(functionFor('/api/volunteer/opportunities').key,'volunteer.opportunities');
 assert.ok(NOT_SWITCHABLE.some(rule=>rule.test('/api/volunteer-apply/x')));
});

test('every staff route is listed for the Volunteer module',()=>{
 const {routes}=CAPABILITY_CATALOG.find(item=>item.code==='volunteer').implementation;
 for(const path of ['','/page','/:applicationId/approve','/:applicationId/decline','/:applicationId/remove-details'])
  assert.ok(routes.includes('/api/volunteer/applications'+path),path||'/');
});
