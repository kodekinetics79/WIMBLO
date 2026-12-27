import {readFileSync} from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';

const URL_WITH_SECRET='postgresql://wimblo_control:control-secret@db.example.test/neondb?sslmode=verify-full';
const SESSION_SECRET='a-synthetic-session-secret-of-sufficient-length';
const validEnv=(overrides={})=>({
 NODE_ENV:'production',RESET_PASSWORD_CONFIRM:'RESET_PASSWORD',CONTROL_DATABASE_URL:URL_WITH_SECRET,SESSION_SECRET,
 APP_ORIGIN:'https://crm.example.test',RESET_PASSWORD_EMAIL:'person@example.test',RESET_PASSWORD_OPERATOR_LABEL:'ops-test',...overrides
});
const load=()=>import('../scripts/reset-password.mjs');
const link='https://crm.example.test/#reset=aaaa.bbbb';
const harness=(overrides={})=>{
 const seen={pools:[],calls:[],roles:0,closed:0,out:[]};
 return {seen,deps:{
  poolFactory:config=>{seen.pools.push(config);return {withAdminSession:async fn=>fn({}),end:async()=>{seen.closed++;}};},
  assertRole:async()=>{seen.roles++;},
  resets:options=>{seen.options=options;return {
   issue:async input=>{seen.calls.push(['issue',input]);return {link,resetId:'r1',expiresAt:'2026-12-25T12:30:00.000Z'};},
   cancel:async input=>{seen.calls.push(['cancel',input]);return {cancelled:true};},...overrides};},
  write:text=>seen.out.push(text)
 }};
};

test('the command issues one link with the control role and prints it once',async()=>{
 const {runResetPasswordCli}=await load(),{seen,deps}=harness();
 await runResetPasswordCli({env:validEnv({RESET_PASSWORD_OPERATOR_IDENTITY_ID:'00000000-0000-4000-8000-0000000000a1'}),...deps});
 assert.equal(seen.pools[0].connectionString,URL_WITH_SECRET);
 assert.equal(seen.pools[0].max,1);
 assert.equal(seen.roles,1);
 assert.equal(seen.closed,1);
 assert.equal(seen.options.linkOrigin,'https://crm.example.test');
 assert.notEqual(seen.options.secret,SESSION_SECRET);
 assert.deepEqual(seen.calls,[['issue',{email:'person@example.test',actor:{identityId:'00000000-0000-4000-8000-0000000000a1',label:'ops-test'},allowWithoutTwoStep:false}]]);
 assert.equal(seen.out.length,1);
 assert.equal(JSON.parse(seen.out[0]).link,link);
 assert.ok(!seen.out[0].includes('control-secret')&&!seen.out[0].includes(SESSION_SECRET));
});

test('the second confirmation and cancel are explicit',async()=>{
 const {runResetPasswordCli}=await load();
 let h=harness();
 await runResetPasswordCli({env:validEnv({RESET_PASSWORD_WITHOUT_TWO_STEP:'ALLOW_ACCOUNT_WITHOUT_TWO_STEP'}),...h.deps});
 assert.equal(h.seen.calls[0][1].allowWithoutTwoStep,true);
 h=harness();
 await runResetPasswordCli({env:validEnv({RESET_PASSWORD_ACTION:'cancel'}),...h.deps});
 assert.equal(h.seen.calls[0][0],'cancel');
});

test('the command refuses incomplete or unconfirmed input before opening any pool',async()=>{
 const {runResetPasswordCli}=await load();
 for(const env of [validEnv({RESET_PASSWORD_CONFIRM:'yes'}),validEnv({NODE_ENV:'development'}),validEnv({CONTROL_DATABASE_URL:undefined}),validEnv({CONTROL_DATABASE_URL:'postgresql://u:p@h/db'}),
  validEnv({SESSION_SECRET:undefined}),validEnv({SESSION_SECRET:'short'}),validEnv({APP_ORIGIN:'http://crm.example.test'}),validEnv({APP_ORIGIN:undefined}),validEnv({RESET_PASSWORD_EMAIL:undefined}),
  validEnv({RESET_PASSWORD_OPERATOR_LABEL:undefined}),validEnv({RESET_PASSWORD_ACTION:'delete'}),validEnv({RESET_PASSWORD_WITHOUT_TWO_STEP:'yes'})]){
  const {seen,deps}=harness();
  await assert.rejects(runResetPasswordCli({env,...deps}));
  assert.equal(seen.pools.length,0);
  assert.equal(seen.out.length,0);
 }
});

test('failures close the pool and do not repeat connection settings',async()=>{
 const {runResetPasswordCli}=await load(),{seen,deps}=harness({issue:async()=>{throw new Error('connect failed for '+URL_WITH_SECRET);}});
 await assert.rejects(runResetPasswordCli({env:validEnv(),...deps}),error=>!error.message.includes('control-secret'));
 assert.equal(seen.closed,1);
 assert.equal(seen.out.length,0);
});

const text=name=>readFileSync(new URL('../'+name,import.meta.url),'utf8');

test('no operator instructions put a secret on the command line',()=>{
 const inline=/\b(MIGRATION_DATABASE_URL|CONTROL_DATABASE_URL|DATABASE_URL|SESSION_SECRET|BOOTSTRAP_OWNER_PASSWORD)=(?!'?\$)\S/;
 for(const name of ['docs/operations/WIMBLO-CRM-RUNBOOK.md','RENDER-SETUP.md','scripts/reset-password.mjs','scripts/provision-tenant.mjs'])
  // In a script only the usage comment is an instruction.
  assert.doesNotMatch(name.endsWith('.mjs')?text(name).split('\n').filter(line=>line.startsWith('//')).join('\n'):text(name),inline,name);
 const runbook=text('docs/operations/WIMBLO-CRM-RUNBOOK.md');
 assert.match(runbook,/never type a secret on the command line/i);
 assert.match(runbook,/read -rs/);
 assert.match(text('RENDER-SETUP.md'),/never type a secret on the command line/i);
});

test('the reset runbook says when to stop, who else approves and what stays in browser history',()=>{
 const section=text('docs/operations/WIMBLO-CRM-RUNBOOK.md').split('## Operator password reset')[1].split('\n## ')[0];
 for(const phrase of [/proposal/i,/stop and escalate/i,/only owner/i,/second named approver/i,/no number (is )?held/i,/several workspaces/i,
   /never by email alone/i,/never (use )?the (channel|one) the request came (from|in on)/i,/browser-wide history/i,/30 minutes/])
  assert.match(section,phrase,String(phrase));
});
