// The donor portal over HTTP: the real application and routes, with a stand-in service.
import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createProductionApp} from '../server/production/app.js';
import {createDonorPortalService} from '../server/production/donorPortal/donorPortalService.js';
import {dashboardPage,linkSentPage} from '../server/production/donorPortal/donorPortalPages.js';

const origin='https://crm.example.test';
const config={processRole:'web',appOrigin:origin,cookieName:'wimblo_session',mfaEncryptionKey:'11'.repeat(32),sessionSecret:'s'.repeat(40),
 network:{trustedProxyCidrs:['127.0.0.1/32']},limits:{dbPoolMax:4,jobConcurrency:2,jobLeaseMs:30_000},publicMetadata:()=>({})};
const pool=()=>({healthy:async()=>true,withAdminSession:async()=>assert.fail('no database'),withTransaction:async()=>assert.fail('no database'),end:async()=>{}});
const link='L'.repeat(43),session='S'.repeat(43),receiptId=randomUUID(),monthlyId=randomUUID();

async function setup(t){
 const calls=[],portal={tenantId:randomUUID(),name:'Hope <b>fund</b>',slug:'hope-1234abcd'};
 // Validation is the real service's; only the records are stood in for.
 const real=createDonorPortalService({tenantPool:{withTransaction:async()=>[],withAdminSession:async()=>assert.fail('no database')},moduleService:{},auditService:{},appOrigin:origin,deliver:async()=>{},log:()=>{}});
 const service={...real,
  portal:async slug=>slug===portal.slug?portal:null,
  requestLink:(found,input)=>{real.requestLink(found,input);calls.push(['link',input.email]);},
  signIn:async(found,token)=>token===link?session:null,
  dashboard:async(found,secret)=>secret===session?{email:'dana@example.test',known:true,canStopMonthly:true,
   monthly:[{monthlyId,title:'Friends <i>',amountMinor:2500,currency:'USD',state:'active'}],gifts:[{date:'2026-01-15',amountMinor:10000,currency:'USD',refunded:false}],
   receipts:[{kind:'receipt',id:receiptId,number:'R-1',issuedOn:'2026-01-20',year:null,amountMinor:10000,currency:'USD'}],emails:{allowed:false,stopped:false,held:false,canAllow:true,canStop:true}}:null,
  receipt:async(found,secret,kind,id)=>secret===session&&kind==='receipt'&&id===receiptId?{content:Buffer.from('%PDF-1.7'),filename:'receipt-R-1.pdf'}:null,
  cancelMonthly:async(found,secret,id)=>{calls.push(['stop',id]);return secret!==session?null:id===monthlyId;},
  chooseEmail:async(found,secret,choice)=>{calls.push(['email',secret,choice]);},
  signOut:async(found,secret)=>{calls.push(['signOut',secret]);}};
 const app=createProductionApp({config,controlPool:pool(),tenantPool:pool(),log:()=>{},services:{identityService:{},mfaService:{},
  sessionService:{cookieName:'wimblo_session',authenticate:async()=>null},moduleService:{},donorPortalService:service}});
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
 const send=async(path,{method='GET',form,headers={}}={})=>{
  const response=await fetch(`http://127.0.0.1:${server.address().port}${path}`,{method,redirect:'manual',body:form?new URLSearchParams(form).toString():undefined,
   headers:{'X-Forwarded-Proto':'https',...(method==='POST'?{'Content-Type':'application/x-www-form-urlencoded',Origin:origin}:{}),...headers}});
  return {status:response.status,headers:response.headers,text:await response.text()};
 };
 const post=(path,form={},headers={})=>send(path,{method:'POST',form,headers});
 const signedIn={Cookie:`wimblo_donor=${session}`};
 return {send,post,calls,signedIn};
}
const base='/donor/hope-1234abcd';

test('the sign-in page is public and escaped, and says the same thing for any address',async t=>{
 const {send,post,calls}=await setup(t),page=await send(base);
 assert.equal(page.status,200);
 assert.match(page.text,/Hope &lt;b&gt;fund/);assert.match(page.text,/<label for="email">/);
 assert.equal(page.headers.get('cache-control'),'no-store');assert.equal(page.headers.get('x-robots-tag'),'noindex');
 assert.equal((await send('/donor/assets/portal.js')).status,200);
 assert.equal((await send('/donor/nobody-00000000')).status,404);
 const known=await post(base+'/link',{email:'dana@example.test'}),unknown=await post(base+'/link',{email:'stranger@example.test'});
 assert.deepEqual([known.status,unknown.status],[200,200]);
 assert.equal(known.text,unknown.text);
 assert.equal((await post(base+'/link',{email:'not an address'})).status,400);
 assert.equal(calls.length,2);
});

test('every donor page is styled from its own address, also where online giving is not set up',async t=>{
 const {send}=await setup(t);
 for(const path of [base,'/donor/nobody-00000000']){
  const [,href]=(await send(path)).text.match(/<link rel="stylesheet" href="([^"]+)">/);
  assert.equal(href,'/donor/assets/give.css');
  const style=await send(href);
  assert.equal(style.status,200);assert.match(style.headers.get('content-type'),/css/);
 }
});

test('the pages say which address a yes is for, and what to do when no email arrives',()=>{
 const organization={name:'Hope',slug:'hope-1234abcd'};
 assert.match(linkSentPage(organization),/spam/);assert.match(linkSentPage(organization),/wait 15 minutes and ask again/);assert.match(linkSentPage(organization),/contact Hope/i);
 const page=emails=>dashboardPage(organization,{email:'dana@example.test',known:true,canStopMonthly:true,monthly:[],gifts:[],receipts:[],emails});
 assert.match(page({allowed:false,stopped:false,held:false,canAllow:true,canStop:true}),/Yes applies to dana@example\.test\. Stop applies to every email address we have for you\./);
 assert.doesNotMatch(page({allowed:false,stopped:true,held:false,canAllow:false,canStop:false}),/Yes applies to/);
});

test('link requests are limited per address and per caller',async t=>{
 const {post,calls}=await setup(t);
 for(let i=0;i<5;i++)assert.equal((await post(base+'/link',{email:'dana@example.test'})).status,200);
 assert.equal((await post(base+'/link',{email:' DANA@example.test'})).status,429);
 for(let i=0;i<14;i++)assert.equal((await post(base+'/link',{email:`p${i}@example.test`})).status,200,`address ${i}`);
 assert.equal((await post(base+'/link',{email:'one-more@example.test'})).status,429);
 assert.equal(calls.length,19);
});

test('signing in sets a cookie for this organization’s portal only, and signing out clears it',async t=>{
 const {send,post,calls,signedIn}=await setup(t);
 const bad=await post(base+'/session',{token:'x'.repeat(43)});
 assert.equal(bad.status,400);assert.equal(bad.headers.get('set-cookie'),null);
 const good=await post(base+'/session',{token:link});
 assert.equal(good.status,303);assert.equal(good.headers.get('location'),base);
 const cookie=good.headers.get('set-cookie');
 for(const part of [`wimblo_donor=${session}`,'HttpOnly','Secure','SameSite=Strict',`Path=${base}`,'Max-Age=3600'])assert.ok(cookie.includes(part),part);
 const page=await send(base,{headers:signedIn});
 assert.match(page.text,/dana@example\.test/);assert.match(page.text,/Friends &lt;i&gt;/);
 assert.match(page.text,new RegExp(`${base}/receipts/receipt/${receiptId}\\.pdf`));
 assert.doesNotMatch((await send(base)).text,/dana@/);
 const out=await post(base+'/sign-out',{},signedIn);
 assert.equal(out.status,303);assert.match(out.headers.get('set-cookie'),/wimblo_donor=;/);
 assert.deepEqual(calls.at(-1),['signOut',session]);
});

test('every donor action refuses another origin, and a donor cookie opens no staff route',async t=>{
 const {send,post,calls,signedIn}=await setup(t);
 for(const path of ['/link','/session',`/monthly/${monthlyId}/stop`,'/email/stop','/sign-out'])for(const origin of ['https://evil.example.test','null'])
  assert.equal((await post(base+path,{},{...signedIn,Origin:origin})).status,403,path);
 assert.equal((await send(base+'/sign-out',{method:'POST',form:{},headers:{Origin:''}})).status,403);
 assert.equal(calls.length,0);
 for(const path of ['/api/donor-portal','/api/session'])assert.ok([401,403,404].includes((await send(path,{headers:signedIn})).status),path);
 assert.equal((await send('/api/donor-portal',{headers:signedIn})).status,401);
});

test('receipts and monthly stops answer only for the signed-in donor',async t=>{
 const {send,post,signedIn}=await setup(t),file=`${base}/receipts/receipt/${receiptId}.pdf`;
 const ok=await send(file,{headers:signedIn});
 assert.equal(ok.status,200);assert.equal(ok.headers.get('content-type'),'application/pdf');
 assert.equal(ok.headers.get('content-disposition'),'attachment; filename="receipt-R-1.pdf"');
 assert.equal((await send(file)).status,404);
 assert.equal((await send(`${base}/receipts/receipt/${randomUUID()}.pdf`,{headers:signedIn})).status,404);
 assert.equal((await send(`${base}/receipts/receipt/..%2f..%2fetc.pdf`,{headers:signedIn})).status,404);
 assert.equal((await post(`${base}/monthly/${monthlyId}/stop`,{},signedIn)).status,303);
 assert.equal((await post(`${base}/monthly/${randomUUID()}/stop`,{},signedIn)).status,404);
 assert.equal((await post(`${base}/email/stop`,{},signedIn)).status,303);
});

test('the emailed link only offers a button: the page script fills the form and drops the secret from the address',()=>{
 const code=readFileSync(new URL('../server/production/donorPortal/assets/portal.js',import.meta.url),'utf8');
 const open=hash=>{
  const seen={submitted:0,focused:0,address:null};
  const form={hidden:true,elements:{token:{value:''}},submit:()=>seen.submitted++,querySelector:()=>({focus:()=>seen.focused++})};
  new Function('location','document','history',code)({hash,pathname:'/donor/hope-1234abcd'},{getElementById:()=>form},{replaceState:(state,title,path)=>seen.address=path});
  return {form,seen};
 };
 const used=open('#signin='+link);
 assert.deepEqual([used.form.hidden,used.form.elements.token.value,used.seen.address,used.seen.submitted,used.seen.focused],[false,link,'/donor/hope-1234abcd',0,1]);
 for(const hash of ['','#signin=short','#reset='+link])assert.equal(open(hash).form.hidden,true,hash);
});
