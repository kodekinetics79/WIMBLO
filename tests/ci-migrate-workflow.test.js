import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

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
 assert.match(workflow,/ref: \$\{\{ env\.RELEASE_SHA \}\}/,'releases the commit the checks ran on');
});

test('the database URLs come from the protected environment and reach only the migration step',()=>{
 assert.match(workflow,/^ {4}environment: production-database$/m);
 const [before,step]=workflow.split('- run: npm run migrate:saas:production\n');
 assert.doesNotMatch(before,/secrets\.(MIGRATION_DATABASE_URL|DATABASE_URL|CONTROL_DATABASE_URL)/);
 assert.doesNotMatch(before.split('- run: npm ci ')[0],/secrets\./,'dependency installation must not see a secret');
 for(const name of ['MIGRATION_DATABASE_URL','DATABASE_URL','CONTROL_DATABASE_URL'])
  assert.ok(step.includes(`${name}: \${{ secrets.${name} }}`),`${name} must be passed to the migration step`);
});

test('the database changes first, then Render deploys that commit, then the live site is checked',()=>{
 assert.ok(at('No Render deploy hook')<at('- run: npm run migrate:saas:production'),'never upgrade the database with nothing to deploy');
 assert.ok(at('- run: npm run migrate:saas:production')<at('&ref=$RELEASE_SHA'));
 assert.ok(at('&ref=$RELEASE_SHA')<at('did not put'));
 assert.match(workflow,/x-wimblo-commit:/);
});

test('an older commit is never released over a newer one',()=>{
 assert.match(workflow,/git merge-base --is-ancestor "\$RELEASE_SHA" "\$live"/);
 assert.ok(at('--is-ancestor')<at('- run: npm run migrate:saas:production'));
});

test('two releases never run at once, a running one is not cancelled, and a skipped run displaces none',()=>{
 assert.match(workflow,/^ {4}concurrency:\n {6}group: migrate-production\n {6}cancel-in-progress: false$/m,'job level: evaluated only for runs that pass the condition');
 assert.doesNotMatch(workflow,/^concurrency:/m);
});
