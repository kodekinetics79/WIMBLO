import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {chmodSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const workflow=readFileSync(new URL('../.github/workflows/migrate-production.yml',import.meta.url),'utf8');
const ci=readFileSync(new URL('../.github/workflows/ci.yml',import.meta.url),'utf8');
const at=text=>{const index=workflow.indexOf(text);assert.ok(index>0,`missing: ${text}`);return index;};

test('a release starts after the checks pass on main, or by hand from main, and never on a pull request',()=>{
 assert.match(ci,/^name: Build and tests$/m);
 assert.match(workflow,/^on:\n {2}workflow_run:\n {4}workflows: \['Build and tests'\]\n {4}types: \[completed\]\n {4}branches: \[main\]\n {2}workflow_dispatch:\n(?=\S)/m,'no other trigger');
 assert.match(workflow,/if: github\.ref != 'refs\/heads\/main'\n\s+run: .*exit 1/);
});

// A pull request from a fork's own "main" branch passes the branch filter above, so each of these matters.
test('an automatic release needs the switch on and a passing push to this repository',()=>{
 for(const condition of ["vars.AUTO_RELEASE == 'on'","github.event.workflow_run.conclusion == 'success'","github.event.workflow_run.event == 'push'","github.event.workflow_run.head_branch == 'main'",'github.event.workflow_run.head_repository.full_name == github.repository'])
  assert.ok(workflow.includes(condition),condition);
});

test('the database URLs come from the protected environment and reach only the migration step',()=>{
 assert.match(workflow,/^ {4}environment: production-database$/m);
 const [before,step]=workflow.split('- id: migrate\n');
 assert.doesNotMatch(before,/secrets\.(MIGRATION_DATABASE_URL|DATABASE_URL|CONTROL_DATABASE_URL)/);
 assert.doesNotMatch(before.split('- run: npm ci ')[0],/secrets\./,'dependency installation must not see a secret');
 for(const name of ['MIGRATION_DATABASE_URL','DATABASE_URL','CONTROL_DATABASE_URL'])
  assert.ok(step.includes(`${name}: \${{ secrets.${name} }}`),`${name} must be passed to the migration step`);
});

test('the database changes first, then Render deploys that commit, then the live site is checked',()=>{
 assert.ok(at('No Render deploy hook')<at('- id: migrate'),'never upgrade the database with nothing to deploy');
 assert.ok(at('- id: migrate')<at('&ref=$RELEASE_SHA'));
 assert.ok(at('&ref=$RELEASE_SHA')<at('did not put'));
 assert.match(workflow,/x-wimblo-commit:/);
 assert.match(workflow,/&ref=\$RELEASE_SHA/);
 assert.match(workflow,/- if: failure\(\)\n\s+run: .*may already be upgraded/);
});

// Runs the workflow's own selection script against a real repository, with GitHub's run list stubbed.
function release({green,trigger=''}){
 const script=workflow.split('- id: pick\n')[1].split('run: |\n')[1].split(/\n {6}[-#]/)[0].replace(/^ {10}/gm,'');
 const dir=mkdtempSync(join(tmpdir(),'wimblo-release-'));
 try{
  const git=(...args)=>execFileSync('git',['-C',dir,'-c','user.name=test','-c','user.email=test@example.test','-c','commit.gpgsign=false',...args],{encoding:'utf8'}).trim();
  const commit=name=>{git('commit','-q','--allow-empty','-m',name);return git('rev-parse','HEAD');};
  git('init','-q','-b','main');
  const sha={older:commit('older'),newer:commit('newer')};
  git('checkout','-q','-b','side');sha.unmerged=commit('unmerged');git('checkout','-q','main');
  git('update-ref','refs/remotes/origin/main',sha.newer);
  writeFileSync(join(dir,'gh'),`#!/bin/sh\nprintf '%s\\n' ${green.map(name=>sha[name]).join(' ')}\n`);chmodSync(join(dir,'gh'),0o755);
  const out=join(dir,'github-env');writeFileSync(out,'');
  execFileSync('bash',['-e','-c',script],{cwd:dir,stdio:'pipe',env:{...process.env,PATH:`${dir}:${process.env.PATH}`,RUNNER_TEMP:dir,GITHUB_ENV:out,GITHUB_REPOSITORY:'example/repo',TRIGGER_SHA:sha[trigger]??''}});
  const picked=readFileSync(out,'utf8').match(/^RELEASE_SHA=(.+)$/m)?.[1];
  assert.equal(git('rev-parse','HEAD'),picked,'the picked commit is the one checked out');
  return Object.keys(sha).find(name=>sha[name]===picked);
 }finally{rmSync(dir,{recursive:true,force:true});}
}

// Checks can finish out of order and GitHub keeps only one waiting run, so any run releases the newest passing commit.
test('a run for an older commit releases the newest one that passed',()=>{
 assert.equal(release({green:['newer','older'],trigger:'older'}),'newer');
 assert.equal(release({green:['older'],trigger:'older'}),'older','a newer commit that has not passed waits');
 assert.equal(release({green:['older'],trigger:'newer'}),'newer','the triggering commit counts even if the list lags');
});

test('a commit that is not on main is never released',()=>{
 assert.equal(release({green:['unmerged','older'],trigger:'unmerged'}),'older');
 assert.throws(()=>release({green:['unmerged'],trigger:'unmerged'}),/Command failed/);
});

test('the commit is chosen before dependencies are installed or secrets are read',()=>{
 assert.ok(at('- id: pick')<at('- run: npm ci '));
 assert.match(workflow,/^ {2}actions: read$/m);
});

test('two releases never run at once, a running one is not cancelled, and a skipped run displaces none',()=>{
 assert.match(workflow,/^ {4}concurrency:\n {6}group: migrate-production\n {6}cancel-in-progress: false$/m,'job level: evaluated only for runs that pass the condition');
 assert.doesNotMatch(workflow,/^concurrency:/m);
});
