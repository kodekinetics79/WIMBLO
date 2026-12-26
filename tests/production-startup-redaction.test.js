import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {resolve} from 'node:path';

const root=resolve(import.meta.dirname,'..');
// Configuration errors are fixed text naming settings, so operators see them. Any other startup error can quote a
// rejected value, so only its identifiers are printed. No setting's value may ever reach the output.
const SECRET='Zq7marker';
const settings=role=>({
 NODE_ENV:'production',WIMBLO_RUNTIME:'saas',PROCESS_ROLE:role,APP_ORIGIN:'https://wimblo.example.test',
 DATABASE_URL:`postgresql://tenant:${SECRET}@127.0.0.1:1/wimblo?sslmode=verify-full`,CONTROL_DATABASE_URL:`postgresql://control:${SECRET}@127.0.0.1:1/wimblo?sslmode=verify-full`,
 MFA_ENCRYPTION_KEY:'a'.repeat(64),BACKUP_ENCRYPTION_KEY:'b'.repeat(64),SESSION_SECRET:SECRET.repeat(8),TRUSTED_PROXY_CIDRS:'10.0.0.0/8',
 DOCUMENT_STORAGE_PROVIDER:'s3',DOCUMENT_STORAGE_BUCKET:'wimblo-docs',DOCUMENT_STORAGE_NAMESPACE:'docs',DOCUMENT_STORAGE_PRIVATE_CONFIRMED:'true',AWS_REGION:'us-east-1',
 BACKUP_STORAGE_BUCKET:'wimblo-backups',BACKUP_STORAGE_NAMESPACE:'backups',BACKUP_STORAGE_PRIVATE_CONFIRMED:'true',AWS_ACCESS_KEY_ID:SECRET,AWS_SECRET_ACCESS_KEY:SECRET
});
const bad=[
 ['DATABASE_URL',{DATABASE_URL:`postgresql://tenant:${SECRET}@127.0.0.1:1/wimblo?sslmode=disable`},/sslmode=verify-full/],
 ['SESSION_SECRET',{SESSION_SECRET:SECRET},/requires SESSION_SECRET/],
 ['MFA_ENCRYPTION_KEY',{MFA_ENCRYPTION_KEY:SECRET},/32-byte MFA_ENCRYPTION_KEY/],
 ['DB_POOL_MAX',{DB_POOL_MAX:SECRET},/DB_POOL_MAX must be an integer/]
];
const start=(file,env)=>{
 const run=spawnSync(process.execPath,[file],{cwd:root,env:{PATH:process.env.PATH,...env},encoding:'utf8',timeout:60_000});
 assert.equal(run.status,1,run.stderr);
 assert.ok(!`${run.stdout}${run.stderr}`.includes(SECRET),'a setting value reached the output');
 return run.stderr.trim().split('\n').at(-1);
};
for(const [name,file] of [['worker','server/production/worker.js'],['web','server/production/web.js']]){
 const prefix=`Wimblo ${name} startup failed: `;
 for(const [setting,change,reason] of bad){
  test(`a ${name} with a bad ${setting} names the setting and not its value`,()=>{
   const line=start(file,{...settings(name),...change});
   assert.ok(line.startsWith(prefix),line);assert.match(line,reason);
  });
 }
 test(`a ${name} startup failure outside configuration prints identifiers only`,()=>{
  const line=start(file,settings(name));
  assert.ok(line.startsWith(prefix),line);
  for(const value of Object.values(JSON.parse(line.slice(prefix.length))))assert.match(value,/^[A-Za-z0-9_]{1,64}$/);
 });
}
test('a web storage setting refused after the runtime settings is still explained',()=>{
 const line=start('server/production/web.js',{...settings('web'),BACKUP_STORAGE_PROVIDER:'neon',BACKUP_AWS_REGION:'ca-west-1',BACKUP_AWS_ENDPOINT_URL_S3:'https://br-quiet-1.storage.c-2.us-east-1.aws.neon.tech'});
 assert.equal(line,'Wimblo web startup failed: Neon object storage requires a supported Neon region.');
});

test('a web that starts with document uploads off says so and names the missing settings only',()=>{
 const run=spawnSync(process.execPath,['server/production/web.js'],{cwd:root,env:{PATH:process.env.PATH,...settings('web'),DOCUMENT_ENCRYPTION_KEY:'c'.repeat(64)},encoding:'utf8',timeout:60_000});
 assert.ok(!`${run.stdout}${run.stderr}`.includes(SECRET),'a setting value reached the output');
 assert.equal(run.stdout,'Wimblo documents: uploads and downloads are off. Missing: DATA_RESIDENCY_CONFIRMED=true; a file scanner (CLAMAV_SOCKET_PATH, or CLAMAV_HOST with CLAMAV_PORT).\n');
});

test('a web with documents off gets past storage composition to the database',()=>{
 const env={...settings('web'),DOCUMENT_STORAGE_PROVIDER:'none',BACKUP_STORAGE_PROVIDER:'s3'};
 for(const name of ['DOCUMENT_STORAGE_BUCKET','DOCUMENT_STORAGE_NAMESPACE','DOCUMENT_STORAGE_PRIVATE_CONFIRMED'])delete env[name];
 const run=spawnSync(process.execPath,['server/production/web.js'],{cwd:root,env:{PATH:process.env.PATH,...env},encoding:'utf8',timeout:60_000});
 assert.ok(!`${run.stdout}${run.stderr}`.includes(SECRET),'a setting value reached the output');
 assert.equal(run.stdout,'Wimblo documents: uploads and downloads are off because DOCUMENT_STORAGE_PROVIDER=none.\n');
 const line=run.stderr.trim().split('\n').at(-1),prefix='Wimblo web startup failed: ';
 assert.ok(line.startsWith(prefix),line);
 assert.equal(JSON.parse(line.slice(prefix.length)).pgCode,'ECONNREFUSED',line);
});

test('a web with documents off and Neon backups starts composing with only the backup storage settings',()=>{
 const env={...settings('web'),DOCUMENT_STORAGE_PROVIDER:'none',BACKUP_STORAGE_PROVIDER:'neon',BACKUP_AWS_REGION:'us-east-1',
  BACKUP_AWS_ENDPOINT_URL_S3:'https://br-quiet-1.storage.c-2.us-east-1.aws.neon.tech',BACKUP_AWS_ACCESS_KEY_ID:SECRET,BACKUP_AWS_SECRET_ACCESS_KEY:SECRET};
 for(const name of ['DOCUMENT_STORAGE_BUCKET','DOCUMENT_STORAGE_NAMESPACE','DOCUMENT_STORAGE_PRIVATE_CONFIRMED','AWS_REGION','AWS_ACCESS_KEY_ID','AWS_SECRET_ACCESS_KEY'])delete env[name];
 const run=spawnSync(process.execPath,['server/production/web.js'],{cwd:root,env:{PATH:process.env.PATH,...env},encoding:'utf8',timeout:60_000});
 assert.ok(!`${run.stdout}${run.stderr}`.includes(SECRET),'a setting value reached the output');
 const line=run.stderr.trim().split('\n').at(-1),prefix='Wimblo web startup failed: ';
 assert.ok(line.startsWith(prefix),line);
 assert.equal(JSON.parse(line.slice(prefix.length)).pgCode,'ECONNREFUSED',line);
});
