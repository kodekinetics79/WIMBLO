import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync,readFileSync,statSync} from 'node:fs';

const files=execFileSync('git',['ls-files','-z'],{encoding:'buffer'}).toString().split('\0').filter(Boolean);
const forbidden=/^(node_modules|dist|dist-evaluation|coverage|playwright-report|test-results|\.vercel|\.worktrees|graphify-out|work|\.superpowers|\.codesight)\//;
const read=path=>readFileSync(new URL(`../${path}`,import.meta.url),'utf8');

test('tracked payload contains no generated, local or agent-only state',()=>{
 assert.deepEqual(files.filter(path=>forbidden.test(path)),[]);
});

// Reviewed exceptions, pinned to an exact path and byte size. The PDF font must cover names in many scripts.
const allowedLarge={'server/production/fonts/NotoSans-Regular.ttf':621572};

test('tracked files keep a measured size ceiling until a reviewed exception is added',()=>{
 const oversized=files.map(path=>({path,size:statSync(new URL(`../${path}`,import.meta.url)).size})).filter(item=>item.size>=512*1024&&allowedLarge[item.path]!==item.size);
 assert.deepEqual(oversized,[],'tracked files of 512 KiB or more need a reviewed exception rather than silently inflating clones');
});

test('runtime branding is a flat vector mark and keeps a small PNG favicon',()=>{
 const brand=read('src/components/Brand.jsx'),login=read('src/App.jsx'),about=read('src/features/About.jsx'),html=read('index.html');
 for(const text of [brand,login,about])assert.doesNotMatch(text,/wimblo-gather\.png/);
 assert.match(brand,/<svg[^>]*viewBox/,'the workspace brand mark is inline vector, not a rendered raster');
 assert.match(html,/wimblo-gather-32\.png/);
 for(const path of ['public/brand/wimblo-gather-48.webp','public/brand/wimblo-gather-32.png'])assert.ok(existsSync(new URL(`../${path}`,import.meta.url)),path);
 assert.equal(files.includes('public/brand/wimblo-gather.png'),false,'the full-resolution runtime PNG must not be tracked after replacement');
 assert.equal(files.includes('design/dashboard-concept.png'),false,'the inspiration-only concept raster must not be tracked');
});
