import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {createSsoService,normalizeIssuer,verifiedEmail} from '../server/production/ssoService.js';

const refused=error=>typeof error.detail?.refusal==='string';

test('issuers must be a plain https address, and Microsoft must name one directory',()=>{
 assert.equal(normalizeIssuer('https://accounts.google.com/'),'https://accounts.google.com');
 assert.equal(normalizeIssuer('https://example.okta.com/oauth2/default'),'https://example.okta.com/oauth2/default');
 const tenant='https://login.microsoftonline.com/0f8fad5b-d9cb-469f-a165-70867728950e/v2.0';
 assert.equal(normalizeIssuer(tenant),tenant);
 for(const bad of ['http://idp.example.org','nonsense','https://user:pass@idp.example.org','https://idp.example.org:8443','https://idp.example.org?x=1','https://idp.example.org#a',
  'https://login.microsoftonline.com/common/v2.0','https://login.microsoftonline.com/organizations/v2.0'])
  assert.throws(()=>normalizeIssuer(bad),refused,bad);
});

test('an email counts only when the provider says it is verified',()=>{
 assert.equal(verifiedEmail({email:' A@Example.org ',email_verified:true}),'a@example.org');
 assert.equal(verifiedEmail({email:'a@example.org',xms_edov:'1'}),'a@example.org');
 for(const claims of [{email:'a@example.org'},{email:'a@example.org',email_verified:'true'},{email:'a@example.org',email_verified:false,xms_edov:true},{email_verified:true},{email:'not an address',email_verified:true},{preferred_username:'a@example.org'}])
  assert.equal(verifiedEmail(claims),null,JSON.stringify(claims));
});

const service=({connection=null,domains=[],mode='on',memberships=[{tenantId:'t',status:'active'}]}={})=>createSsoService({key:randomBytes(32).toString('hex'),appOrigin:'https://app.example.org',network:{},mode:async()=>mode,controlRepository:{listMemberships:async()=>memberships},
 repository:{connection:async()=>connection,domains:async()=>domains,links:async()=>[],addDomain:async()=>'added'}});

test('requiring single sign-on spares owners, other domains and a switched-off function',async()=>{
 const setup={connection:{tenantId:'t',enabled:true,required:true},domains:[{domain:'example.org',verified:true},{domain:'pending.org',verified:false}]};
 const sso=service(setup),member={tenantId:'t',role:'staff'};
 assert.equal(await sso.required(member,'a@example.org'),true);
 assert.equal(await sso.required({...member,role:'owner'},'a@example.org'),false);
 assert.equal(await sso.required(member,'a@personal.net'),false);
 assert.equal(await sso.required(member,'a@pending.org'),false);
 assert.equal(await service({...setup,mode:'off'}).required(member,'a@example.org'),false);
 assert.equal(await service({...setup,connection:{...setup.connection,enabled:false}}).required(member,'a@example.org'),false);
});

test('public email domains cannot be claimed',async()=>{
 await assert.rejects(service().addDomain({tenantId:'t',identityId:'i'},'gmail.com'),refused);
 await assert.rejects(service().addDomain({tenantId:'t',identityId:'i'},'https://example.org'),refused);
});

test('each workspace has its own redirect address',async()=>{
 const sso=service();
 assert.equal((await sso.settings('tenant-a')).redirectUri,'https://app.example.org/api/auth/sso/callback/tenant-a');
 assert.equal((await sso.settings('tenant-b')).redirectUri,'https://app.example.org/api/auth/sso/callback/tenant-b');
});

test('an answer arriving at another workspace’s address is refused before the provider is contacted',async()=>{
 let contacted=0,read=0;
 const sso=createSsoService({key:randomBytes(32).toString('hex'),appOrigin:'https://app.example.org',controlRepository:{},
  network:{fetch:async()=>{contacted++;throw new Error('contacted');}},
  repository:{takeSignIn:async()=>({tenantId:'tenant-a',purpose:'signin'}),connection:async()=>{read++;return null;}}});
 assert.deepEqual(await sso.callback({search:'?state=s&code=c',browser:'b',workspace:'tenant-b'}),{ok:false,code:'expired'});
 assert.equal(contacted+read,0);
});

test('confirming a sign-in offers single sign-on only where it opens the workspace that is open',async()=>{
 const setup={connection:{tenantId:'t',enabled:true,required:true},domains:[{domain:'example.org',verified:true}]};
 const sso=service(setup),member={tenantId:'t',role:'staff'};
 const session=({membership=member,email='a@example.org',ssoTenantId='t'}={})=>({membership,ssoTenantId,identityId:'i',identity:{normalizedEmail:email}});
 assert.deepEqual(await sso.confirmOptions(session()),{available:true,required:true});
 assert.deepEqual(await sso.confirmOptions(session({membership:{...member,role:'owner'}})),{available:true,required:false});
 const none={available:false,required:false};
 assert.deepEqual(await sso.confirmOptions(session({email:'a@personal.net'})),none);
 assert.deepEqual(await service({...setup,mode:'off'}).confirmOptions(session()),none);
 assert.deepEqual(await service().confirmOptions(session()),none);
 // A password session that also opens another workspace is confirmed with the password, not by one workspace's provider.
 const two=service({...setup,memberships:[{tenantId:'t',status:'active'},{tenantId:'u',status:'active'}]});
 assert.deepEqual(await two.confirmOptions(session({ssoTenantId:null})),none);
 assert.equal((await two.confirmOptions(session())).available,true);
 assert.equal((await service(setup).confirmOptions(session({ssoTenantId:null}))).available,true);
});
