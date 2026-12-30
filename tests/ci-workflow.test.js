import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const read=path=>readFileSync(new URL(`../${path}`,import.meta.url),'utf8');
const workflow=read('.github/workflows/ci.yml');
const scripts=JSON.parse(read('package.json')).scripts;
const steps=[...workflow.matchAll(/^\s+- run:\s*(.+)$/gm)].map(match=>match[1].trim());
const indexOfStep=command=>steps.findIndex(step=>step===command||step.startsWith(`${command} `));
const runsScript=name=>indexOfStep(name==='test'?'npm test':`npm run ${name}`)>=0;

// Every gate-like npm script must be run by CI, or be exempted here with the reason. A new verify:/check:/test: script that
// is neither wired nor exempted fails this test, so a gate cannot be added to package.json and then quietly never run.
const EXEMPT={
 'check:delivery-order':'operator-run local admission gate with exact candidate and evidence reconciliation; structural rules are exercised by the full test suite without hosted activity',
 'test:production-foundation':'composite of steps CI runs individually (production tests, verify:postgres-foundation, test:discipline)',
 'check:production-foundation':'readiness report against a configured production runtime and operator evidence; not a build gate',
 'certify:production-foundation:local':'operator-run composite of the steps CI runs individually',
 'certify:crm:local':'operator-run composite of the steps CI runs individually'
};

test('every verify:, check:, and test script in package.json is run by CI or explicitly exempted',()=>{
 const gates=Object.keys(scripts).filter(name=>/^(?:verify|check|test)(?::|$)/.test(name));
 assert.ok(gates.length>=6,`expected to find the gate scripts, found ${gates.join(', ')}`);
 const unwired=gates.filter(name=>!runsScript(name)&&!(EXEMPT[name]));
 assert.deepEqual(unwired,[],`these package.json gates are never run by CI: ${unwired.join(', ')}`);
 for(const [name,reason] of Object.entries(EXEMPT)){
  assert.ok(name in scripts,`exemption for ${name} is stale: the script no longer exists`);
  assert.ok(reason.length>20,`exemption for ${name} needs a real reason`);
 }
});

test('CI runs the test discipline gate, the real PostgreSQL tests, and the real backup/restore verifier',()=>{
 for(const name of ['test:discipline','test:postgres','verify:postgres'])assert.ok(runsScript(name),`${name} must be a CI step`);
 assert.ok(scripts['test:postgres']?.includes('scripts/test-postgres.mjs'));
 assert.match(scripts['test:postgres'],/tests\/postgres\//,'test:postgres must target the PostgreSQL-only tests, which no other script runs');
});

test('CI builds the checked-out application before tests require built evaluator assets',()=>{
 const build=indexOfStep('npm run build'),tests=indexOfStep('npm test');
 assert.ok(build>=0,'CI must build the application.');
 assert.ok(tests>=0,'CI must run the complete test suite.');
 assert.ok(build<tests,'CI must build before tests start evaluator processes that serve dist.');
});

test('bundle provenance is checked after the build that produces dist',()=>{
 const build=indexOfStep('npm run build'),provenance=indexOfStep('npm run check:bundle-provenance');
 assert.ok(provenance>build&&build>=0,'the provenance check must run after the build');
 assert.equal(scripts['check:bundle-provenance'],'node scripts/check-bundle-provenance.mjs');
});

test('CI supplies the dedicated disposable PostgreSQL endpoint used by real foundation tests',()=>{
 assert.match(workflow,/services:\s*\n\s+postgres:/);
 assert.match(workflow,/image:\s*postgres:17-alpine/);
 assert.match(workflow,/POSTGRES_USER:\s*wimblo_admin/);
 assert.match(workflow,/POSTGRES_PASSWORD:\s*wimblo-foundation/);
 assert.match(workflow,/POSTGRES_DB:\s*wimblo_foundation/);
 assert.match(workflow,/127\.0\.0\.1:57733:5432/);
});

test('the harness PostgreSQL service matches the endpoint scripts/test-postgres.mjs and the tests/postgres files hard-code',()=>{
 const harness=read('scripts/test-postgres.mjs').match(/process\.env\.WIMBLO_PG_URL\|\|'postgres:\/\/([^:]+):([^@]+)@127\.0\.0\.1:(\d+)\/(\w+)'/);
 assert.ok(harness,'could not read the harness default URL');
 const [,user,password,port,database]=harness;
 assert.match(workflow,new RegExp(`POSTGRES_USER:\\s*${user}\\b`));
 assert.match(workflow,new RegExp(`POSTGRES_PASSWORD:\\s*${password}\\b`));
 assert.match(workflow,new RegExp(`POSTGRES_DB:\\s*${database}\\b`));
 assert.match(workflow,new RegExp(`127\\.0\\.0\\.1:${port}:5432`));
 assert.equal(read('tests/postgres/harness/preload.mjs').includes(`@127.0.0.1:${port}/${database}`),true,'preload default must agree with the harness script');
});

test('the backup/restore verifier gets the PostgreSQL and MinIO endpoints it reads, derived from the script',()=>{
 const verifier=read('scripts/postgres-verify.mjs');
 const endpoint=verifier.match(/WIMBLO_VERIFY_S3_ENDPOINT\|\|'http:\/\/127\.0\.0\.1:(\d+)'/)?.[1];
 const accessKey=verifier.match(/WIMBLO_VERIFY_S3_ACCESS_KEY\|\|'([^']+)'/)?.[1];
 const secretKey=verifier.match(/WIMBLO_VERIFY_S3_SECRET_KEY\|\|'([^']+)'/)?.[1];
 assert.ok(endpoint&&accessKey&&secretKey,'could not read the verifier defaults');
 assert.match(workflow,new RegExp(`MINIO_ROOT_USER=${accessKey}\\b`));
 assert.match(workflow,new RegExp(`MINIO_ROOT_PASSWORD=${secretKey}\\b`));
 assert.match(workflow,new RegExp(`127\\.0\\.0\\.1:${endpoint}:9000`));
 assert.match(workflow,/WIMBLO_VERIFY_PG_URL:\s*postgres:\/\/wimblo_admin:wimblo-foundation@127\.0\.0\.1:57733\//,'verify:postgres must be pointed at the CI PostgreSQL service');
 const minio=workflow.indexOf('MINIO_ROOT_USER'),verify=workflow.indexOf('npm run verify:postgres\n');
 assert.ok(minio>=0&&verify>minio,'MinIO must be started before verify:postgres runs');
 assert.ok(workflow.indexOf('npm run test:e2e')>minio,'Private-document browser journeys require MinIO before E2E');
 assert.ok(workflow.indexOf('npm run verify:postgres-boundaries')>minio,'Private-document integration requires MinIO before PostgreSQL boundary checks');
});

test('the job timeout leaves room for the added PostgreSQL steps',()=>{
 assert.ok(Number(workflow.match(/timeout-minutes:\s*(\d+)/)?.[1])>=20);
});

test('the isolated object-store fixture uses pinned source and caches its image outside Git',()=>{
 const dockerfile=read('.github/ci/minio.Dockerfile');
 assert.match(dockerfile,/FROM golang:[^\s]+@sha256:[a-f0-9]{64} AS build/);
 assert.match(dockerfile,/ADD --checksum=sha256:[a-f0-9]{64} https:\/\/codeload\.github\.com\/minio\/minio\/tar\.gz\/[a-f0-9]{40}/);
 assert.match(workflow,/docker build -t wimblo-ci-minio - < \.github\/ci\/minio\.Dockerfile/);
 assert.match(workflow,/hashFiles\('\.github\/ci\/minio\.Dockerfile'\)/);
 assert.match(workflow,/docker save wimblo-ci-minio -o "\$RUNNER_TEMP\/wimblo-minio-image\/minio\.tar"/);
 assert.match(workflow,/docker load -i "\$RUNNER_TEMP\/wimblo-minio-image\/minio\.tar"/);
 assert.doesNotMatch(workflow,/minio\/minio:latest/);
});

test('the browser job shares the journeys between machines and every journey still runs exactly once',async()=>{
 const job=workflow.match(/^ {2}browser:\n[\s\S]*?(?=^ {2}\w)/m)[0];
 const parts=job.match(/part:\s*\[([^\]]+)\]/)?.[1].split(',').map(part=>part.trim().replaceAll("'",''));
 assert.ok(parts?.length>1,'The journeys take too long for one machine');
 assert.match(job,/fail-fast: false/);
 assert.match(job,/E2E_PART: \$\{\{ matrix\.part \}\}/);
 const spec=read('tests/e2e/product.spec.mjs');
 assert.match(spec,/^import test from '\.\/part\.mjs';$/m);
 assert.doesNotMatch(spec,/node:test/);
 const {inPart}=await import('./e2e/part.mjs');
 const seen=Array(65).fill(0);
 for(const part of parts){const mine=inPart(part);seen.forEach((_,index)=>{if(mine())seen[index]++;});}
 assert.deepEqual([...new Set(seen)],[1]);
 const all=inPart();assert.equal(seen.every(()=>all()),true,'without a part every journey runs');
 for(const wrong of ['','3/2','0/2','1','all'])assert.throws(()=>inPart(wrong),/E2E_PART/);
});

test('the database job runs every integration file once, split into two parts',()=>{
 const job=workflow.slice(workflow.indexOf('\n  database:'));
 assert.match(job,/fail-fast: false\n\s+matrix:\n\s+part: \['1\/2', '2\/2'\]\n\s+env:\n\s+DB_PART: \$\{\{ matrix\.part \}\}/);
 assert.match(job,/- run: npm run verify:postgres-boundaries\n(?!\s+if:)/,'both parts run their share');
 assert.match(scripts['verify:postgres-boundaries'],/--test-shard=\$\{DB_PART:-1\/1\} /,'without a part, all files run');
 for(const name of ['verify:postgres-foundation','test:postgres','verify:postgres'])
  assert.match(job,new RegExp(`- run: npm run ${name}\\n\\s+if: matrix\\.part == '1/2'`),`${name} runs once`);
});

test('CI refuses a library with a known weakness, build tools included, and a daily scan watches the code already released',()=>{
 assert.ok(steps.includes('npm audit --audit-level=moderate'),'every library, not only the shipped ones, moderate and worse');
 const scan=read('.github/workflows/library-scan.yml');
 assert.match(scan,/schedule:\s*\n\s+- cron:/,'a weakness published after a merge must still be noticed');
 assert.match(scan,/- run: npm audit --audit-level=low\n/);
});
