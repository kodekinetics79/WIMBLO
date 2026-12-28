import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const workflow=readFileSync(new URL('../.github/workflows/migrate-production.yml',import.meta.url),'utf8');

test('the production migration only starts by hand, from main',()=>{
 assert.match(workflow,/^on:\n {2}workflow_dispatch:\n(?=\S)/m,'no push, schedule or pull_request trigger');
 assert.match(workflow,/if: github\.ref != 'refs\/heads\/main'\n\s+run: .*exit 1/);
});

test('the database URLs come from the protected environment and reach only the migration step',()=>{
 assert.match(workflow,/^ {4}environment: production-database$/m);
 const [before,step]=workflow.split('- run: npm run migrate:saas:production\n');
 assert.doesNotMatch(before,/secrets\./,'dependency installation must not see the database owner credential');
 for(const name of ['MIGRATION_DATABASE_URL','DATABASE_URL','CONTROL_DATABASE_URL'])
  assert.ok(step.includes(`${name}: \${{ secrets.${name} }}`),`${name} must be passed to the migration step`);
});

test('two migrations never run at once, and a running one is not cancelled',()=>{
 assert.match(workflow,/^concurrency:\n {2}group: migrate-production\n {2}cancel-in-progress: false$/m);
});
