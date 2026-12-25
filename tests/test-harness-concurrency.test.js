import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

test('the full integration suite bounds file concurrency to avoid resource-driven socket resets',async()=>{
 const packageJson=JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8'));
 assert.match(packageJson.scripts.test,/--test-concurrency=4(?:\s|$)/);
 assert.match(packageJson.scripts.test,/&& node --test --test-concurrency=1 tests\/serial\/\*\.test\.js$/);
 assert.equal(packageJson.scripts.test.match(/tests\/serial\/\*\.test\.js/g)?.length,1);
});

test('the browser harness gives creating and removing its disposable database more than the default statement time',async()=>{
 const source=await readFile(new URL('./e2e/production-harness.mjs',import.meta.url),'utf8');
 const admin=source.match(/const admin=createPostgresPool\(\{([^}]*)\}\)/)?.[1];
 assert.ok(admin,'the harness admin pool was not found');
 assert.ok(Number(admin.match(/statementTimeoutMs:(\d+)/)?.[1])>=60000,'a busy machine cancels removal at the 15 second default and leaves the database behind');
});
