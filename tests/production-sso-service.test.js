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

const service=({connection=null,domains=[],mode='on'}={})=>createSsoService({key:randomBytes(32).toString('hex'),appOrigin:'https://app.example.org',network:{},mode:async()=>mode,controlRepository:{},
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
