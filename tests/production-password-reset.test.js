import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac,randomUUID} from 'node:crypto';
import {request as httpRequest} from 'node:http';
import {PERSISTENCE_CODES,persistenceFail} from '../server/persistence/contract.js';
import {createProductionApp} from '../server/production/app.js';
import {identitySecurityBinding} from '../server/production/mfaService.js';
import {createPasswordResets,derivePasswordResetSecret,RESET_TTL_MS} from '../server/production/passwordReset.js';

const origin='https://crm.example.test',sessionSecret='s'.repeat(48);
const secret=derivePasswordResetSecret(sessionSecret);
const password='A long enough new passphrase 1';
const actor={identityId:null,label:'ops-test'};
const start=Date.parse('2026-12-25T12:00:00.000Z');
const claimsOf=token=>JSON.parse(Buffer.from(token.split('.')[0],'base64url'));
const tokenOf=link=>link.slice(link.indexOf('#reset=')+7);
const signed=(claims,key=secret)=>{const payload=Buffer.from(JSON.stringify(claims)).toString('base64url');return payload+'.'+createHmac('sha256',key).update(payload).digest('base64url');};

function fixture({status='active',mfa='active'}={}){
 let time=start;
 const identity={identityId:randomUUID(),normalizedEmail:'person@example.test',passwordHash:'old-hash',status,securityVersion:3};
 const seen={issued:[],completed:[],cancelled:[],hashed:[]};
 const repository={
  async findIdentityByEmail(email){return email===identity.normalizedEmail?{...identity}:null;},
  async getMfaState(){return mfa?{state:mfa}:null;},
  async issuePasswordReset(input){seen.issued.push(input);},
  async completePasswordReset(input){seen.completed.push(input);},
  async cancelPasswordReset(input){seen.cancelled.push(input);return {cancelled:true};}
 };
 const service=createPasswordResets({repository,secret,linkOrigin:origin,clock:()=>new Date(time),passwordHash:async value=>{seen.hashed.push(value);return 'hash-of-new';}});
 return {identity,seen,repository,service,advance:ms=>{time+=ms;}};
}

test('issue prints a fragment link bound to the identity, its security state and thirty minutes',async()=>{
 const f=fixture();
 const result=await f.service.issue({email:'  Person@Example.test ',actor});
 assert.match(result.link,/^https:\/\/crm\.example\.test\/#reset=[\w-]+\.[\w-]+$/);
 assert.equal(RESET_TTL_MS,30*60*1000);
 assert.equal(result.expiresAt,new Date(start+RESET_TTL_MS).toISOString());
 const token=tokenOf(result.link),claims=claimsOf(token);
 assert.equal(claims.kind,'password-reset-v1');
 assert.equal(claims.identityId,f.identity.identityId);
 assert.equal(claims.resetId,result.resetId);
 assert.equal(claims.expiresAt,result.expiresAt);
 assert.equal(claims.binding,identitySecurityBinding(f.identity));
 assert.equal(f.seen.issued.length,1);
 assert.equal(f.seen.issued[0].token,token);
 assert.equal(f.seen.issued[0].operator,'ops-test');
 assert.equal(f.seen.issued[0].binding,claims.binding);
});

test('issue refuses unknown, suspended and closed accounts and writes nothing',async()=>{
 for(const [options,email] of [[{},'nobody@example.test'],[{status:'suspended'},'person@example.test'],[{status:'closed'},'person@example.test']]){
  const f=fixture(options);
  await assert.rejects(f.service.issue({email,actor,allowWithoutTwoStep:true}));
  assert.equal(f.seen.issued.length,0);
 }
});

test('an account without two-step verification needs the second confirmation',async()=>{
 for(const mfa of [null,'enrolling','disabled']){
  const f=fixture({mfa});
  await assert.rejects(f.service.issue({email:'person@example.test',actor}),/two-step/i);
  assert.equal(f.seen.issued.length,0);
  await f.service.issue({email:'person@example.test',actor,allowWithoutTwoStep:true});
  assert.equal(f.seen.issued[0].withoutTwoStep,true);
 }
});

test('the password rule is checked before the link is used',async()=>{
 const f=fixture(),token=tokenOf((await f.service.issue({email:'person@example.test',actor})).link);
 for(const value of ['short',' '.repeat(20),'x'.repeat(257),undefined])
  await assert.rejects(f.service.complete({token,password:value}),error=>error.code==='PERSISTENCE_INVALID');
 await assert.rejects(f.service.complete({token,password,role:'owner'}));
 assert.equal(f.seen.completed.length,0);
 assert.equal(f.seen.hashed.length,0);
});

test('a bad signature, a foreign token and an expired link are refused alike before any hashing',async()=>{
 const f=fixture(),token=tokenOf((await f.service.issue({email:'person@example.test',actor})).link),claims=claimsOf(token);
 const [payload,signature]=token.split('.');
 const bad=['',undefined,'junk','a.b.c',payload+'.'+[...signature].reverse().join(''),signed(claims,derivePasswordResetSecret('z'.repeat(48))),
  signed(claims,createHmac('sha256',sessionSecret).update('wimblo/invitation-signing/v1').digest('base64url')),
  signed({...claims,kind:'workspace-invitation'}),signed({...claims,extra:true})];
 const failures=[];
 for(const value of bad)failures.push(await f.service.complete({token:value,password}).catch(error=>error));
 f.advance(RESET_TTL_MS);
 failures.push(await f.service.complete({token,password}).catch(error=>error));
 for(const error of failures){assert.equal(error.message,failures[0].message);assert.equal(error.code,failures[0].code);}
 assert.equal(failures[0].code,'PERSISTENCE_CONFLICT');
 assert.equal(f.seen.hashed.length,0);
 assert.equal(f.seen.completed.length,0);
});

test('a good link hands the new hash to the repository once, with what the link was bound to',async()=>{
 const f=fixture(),issued=await f.service.issue({email:'person@example.test',actor}),token=tokenOf(issued.link);
 assert.deepEqual(await f.service.complete({token,password}),{ok:true});
 assert.deepEqual(f.seen.hashed,[password]);
 assert.deepEqual(f.seen.completed,[{identityId:f.identity.identityId,resetId:issued.resetId,token,binding:identitySecurityBinding(f.identity),passwordHash:'hash-of-new'}]);
});

test('cancel names the account by email and records the operator',async()=>{
 const f=fixture();
 assert.deepEqual(await f.service.cancel({email:'person@example.test',actor}),{cancelled:true});
 assert.deepEqual(f.seen.cancelled,[{identityId:f.identity.identityId,actorIdentityId:null,operator:'ops-test'}]);
});

async function web(t,f){
 const logs=[],pool={healthy:async()=>true};
 const app=createProductionApp({config:{processRole:'web',appOrigin:origin,cookieName:'c',mfaEncryptionKey:'11'.repeat(32),sessionSecret,network:{trustedProxyCidrs:['127.0.0.1/32']},limits:{dbPoolMax:4,jobConcurrency:2,jobLeaseMs:30000},publicMetadata:()=>({mode:'saas',processRole:'web'})},
  controlPool:pool,tenantPool:pool,clock:()=>new Date(start),log:line=>logs.push(line),
  services:{identityService:{},mfaService:{},sessionService:{cookieName:'c',authenticate:async()=>null},moduleService:{list:async()=>[]},passwordResetService:f.service}});
 const server=app.listen(0,'127.0.0.1');
 await new Promise(resolve=>server.once('listening',resolve));
 t.after(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve);}));
 const post=(path,body,{from=origin,address='203.0.113.1'}={})=>new Promise((resolve,reject)=>{
  const request=httpRequest({host:'127.0.0.1',port:server.address().port,method:'POST',path,
   headers:{'Content-Type':'application/json','X-Forwarded-Proto':'https','X-Forwarded-For':address,...(from?{Origin:from}:{})}},response=>{
    let raw='';response.setEncoding('utf8');response.on('data',part=>{raw+=part;});
    response.on('end',()=>resolve({status:response.statusCode,data:raw.startsWith('{')?JSON.parse(raw):raw,cookie:response.headers['set-cookie']}));
   });
  request.on('error',reject);request.end(JSON.stringify(body));
 });
 return {post,logs};
}
const route='/api/auth/password-reset/complete';

test('the public route completes a reset, sets no cookie and keeps the link and password out of the log',async t=>{
 const f=fixture(),token=tokenOf((await f.service.issue({email:'person@example.test',actor})).link),{post,logs}=await web(t,f);
 const done=await post(route,{token,password});
 assert.equal(done.status,200);
 assert.deepEqual(done.data,{ok:true});
 assert.equal(done.cookie,undefined);
 const bad=await post(route,{token:'junk',password});
 assert.equal(bad.status,409);
 const logged=JSON.stringify(logs);
 assert.ok(!logged.includes(token)&&!logged.includes(password));
 assert.ok(!JSON.stringify([done.data,bad.data]).includes(token));
});

test('the route needs this origin, a JSON body and no query',async t=>{
 const f=fixture(),token=tokenOf((await f.service.issue({email:'person@example.test',actor})).link),{post}=await web(t,f);
 assert.equal((await post(route,{token,password},{from:null})).status,403);
 assert.equal((await post(route,{token,password},{from:'https://evil.example'})).status,403);
 assert.equal((await post(route+'?token=x',{token,password})).status,400);
 assert.equal((await post(route,{token,password,email:'person@example.test'})).status,400);
 assert.equal(f.seen.completed.length,0);
});

test('no web route starts a reset',async t=>{
 const f=fixture(),{post}=await web(t,f);
 for(const path of ['/api/auth/password-reset','/api/auth/password-reset/issue','/api/auth/password-reset/request','/api/auth/forgot-password','/api/auth/password-reset/cancel']){
  const reply=await post(path,{email:'person@example.test'});
  assert.ok([401,404].includes(reply.status),path+' answered '+reply.status);
 }
 assert.equal(f.seen.issued.length,0);
});

test('five tries per link and ten per address in five minutes',async t=>{
 const f=fixture(),token=tokenOf((await f.service.issue({email:'person@example.test',actor})).link),{post}=await web(t,f);
 f.repository.completePasswordReset=async()=>{persistenceFail(PERSISTENCE_CODES.CONFLICT,'no');};
 const same=[];
 for(let i=0;i<6;i++)same.push((await post(route,{token,password},{address:'198.51.100.'+i})).status);
 assert.deepEqual(same,[409,409,409,409,409,429]);
 const spread=[];
 for(let i=0;i<11;i++)spread.push((await post(route,{token:signed({kind:'x',n:i}),password},{address:'192.0.2.9'})).status);
 assert.equal(spread.at(-1),429);
 assert.equal(spread.filter(status=>status===429).length>=1,true);
});
