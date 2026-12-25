import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const gate=fileURLToPath(new URL('../scripts/check-repository-payload.mjs',import.meta.url));
const cap=512*1024;
// A caller may be checking an alternate index; never let its GIT_* overrides
// redirect temporary-repository writes into the caller's checkout.
const env=Object.fromEntries(Object.entries(process.env).filter(([name])=>!name.startsWith('GIT_')));
function repository(t){
 const cwd=mkdtempSync(join(tmpdir(),'wimblo-payload-test-'));
 t.after(()=>rmSync(cwd,{recursive:true,force:true}));
 const git=(...args)=>execFileSync('git',args,{cwd,env,encoding:'utf8',stdio:['pipe','pipe','pipe']});
 git('init','--quiet');
 const write=(path,content)=>{mkdirSync(dirname(join(cwd,path)),{recursive:true});writeFileSync(join(cwd,path),content);};
 const stage=(path,content)=>{write(path,content);git('add','--force','--',path);};
 const run=(at=cwd)=>{
  const result=spawnSync(process.execPath,[gate],{cwd:at,env,encoding:'utf8'});
  assert.ifError(result.error);
  return {status:result.status,output:result.stdout+result.stderr};
 };
 return {cwd,git,write,stage,run};
}

test('index size rejects a staged large blob masked by a small working copy',t=>{
 const r=repository(t);r.stage('src/large.js',Buffer.alloc(cap,120));r.write('src/large.js','small');
 const result=r.run();assert.equal(result.status,1);assert.match(result.output,/512 KiB/);assert.match(result.output,/524288/);
});

test('index size permits a small staged blob despite oversized or missing working copies',t=>{
 const r=repository(t);r.stage('src/keep.js','small');r.write('src/keep.js',Buffer.alloc(cap));
 assert.equal(r.run().status,0);
 rmSync(join(r.cwd,'src/keep.js'));assert.equal(r.run().status,0);
});

test('nested generated trees are rejected at any depth',t=>{
 const r=repository(t);
 const paths=['packages/ui/node_modules/pkg/index.js','apps/ui/dist/app.js','nested/coverage/report.json','nested/.vite/cache.js','nested/playwright-report/index.html'];
 for(const path of paths)r.stage(path,'generated');
 const result=r.run();assert.equal(result.status,1);
 for(const path of paths)assert.ok(result.output.includes(path),path);
});

test('runtime database and journal paths are rejected without reading their contents',t=>{
 const r=repository(t),sentinel='PRIVATE_DATABASE_CONTENT_DO_NOT_PRINT';
 const paths=['data/live.db','nested/live.sqlite','nested/live.sqlite3','data/live.db-wal','data/live.sqlite-shm','data/live.db-journal','data/archive.wal','data/cache.shm'];
 for(const path of paths)r.stage(path,sentinel);
 const result=r.run();assert.equal(result.status,1);
 for(const path of paths)assert.ok(result.output.includes(path),path);
 assert.ok(!result.output.includes(sentinel));
});

test('environment files are rejected with only exact sanitized template names exempted',t=>{
 const r=repository(t),sentinel='PRIVATE_ENV_VALUE_DO_NOT_PRINT';
 const paths=['.env','nested/.env.local','nested/.env.production','nested/.env.example.local'];
 for(const path of paths)r.stage(path,sentinel);
 const result=r.run();assert.equal(result.status,1);
 for(const path of paths)assert.ok(result.output.includes(path),path);
 assert.ok(!result.output.includes(sentinel));
});

test('source, lockfiles and sanitized environment templates pass with exact index totals',t=>{
 const r=repository(t);
 const files={'src/main.js':'export {};','package-lock.json':'{}','pnpm-lock.yaml':'lockfileVersion: 9\n','.env.example':'TOKEN=','config/.env.sample':'HOST=localhost','nested/.env.template':'PORT=','docs/node_modules-guide.md':'guide','src/sqlite.js':'source'};
 for(const [path,content] of Object.entries(files))r.stage(path,content);
 const result=r.run();assert.equal(result.status,0,result.output);
 const bytes=Object.values(files).reduce((sum,value)=>sum+Buffer.byteLength(value),0);
 assert.match(result.output,new RegExp(`total ${bytes} bytes`));assert.match(result.output,/Largest index paths/);
 assert.match(result.output,/pnpm-lock.yaml/);assert.match(result.output,/8 indexed files/);
});

test('staged deletions remove forbidden paths cleanly, including an empty index',t=>{
 const r=repository(t);r.stage('data/live.db','data');r.git('rm','--cached','--force','--','data/live.db');
 const result=r.run();assert.equal(result.status,0,result.output);assert.match(result.output,/0 indexed files, total 0 bytes/);
});

test('symlink modes are rejected without following node_modules or file targets',t=>{
 const r=repository(t);r.write('target.txt','private link target');
 symlinkSync('missing-directory',join(r.cwd,'node_modules'));
 symlinkSync('target.txt',join(r.cwd,'source-link.js'));
 r.git('add','--force','--','node_modules','source-link.js');
 const result=r.run();assert.equal(result.status,1);assert.match(result.output,/node_modules/);assert.match(result.output,/source-link.js/);assert.match(result.output,/symlink/i);
 assert.ok(!result.output.includes('private link target'));
});

test('a file immediately below the cap passes while the exact cap fails',t=>{
 const r=repository(t);r.stage('source.txt',Buffer.alloc(cap-1));assert.equal(r.run().status,0);
 r.stage('source.txt',Buffer.alloc(cap));assert.equal(r.run().status,1);
});

test('subdirectory invocation still checks the entire index and escapes unusual paths',t=>{
 const r=repository(t);r.stage('odd\nname.txt','abc');r.stage('outside/.env','private');
 mkdirSync(join(r.cwd,'nested'));
 const result=r.run(join(r.cwd,'nested'));assert.equal(result.status,1);assert.match(result.output,/outside\/\.env/);assert.ok(result.output.includes('odd\\nname.txt'));assert.ok(!result.output.includes('odd\nname.txt'));
});

test('unmerged stages fail explicitly rather than counting conflict versions as a candidate',t=>{
 const r=repository(t);r.stage('conflict.txt','ours');
 const oid=r.git('rev-parse',':conflict.txt').trim();r.git('rm','--cached','--force','--','conflict.txt');
 execFileSync('git',['update-index','--index-info'],{cwd:r.cwd,env,input:`100644 ${oid} 1\tconflict.txt\n100644 ${oid} 2\tconflict.txt\n`,stdio:['pipe','pipe','pipe']});
 const result=r.run();assert.equal(result.status,1);assert.match(result.output,/unmerged/i);
});
