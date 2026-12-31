import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,existsSync,mkdtempSync,rmSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {transformSync} from 'esbuild';
import viteConfig from '../vite.config.js';

const root=fileURLToPath(new URL('..',import.meta.url));
const read=path=>readFileSync(new URL('../'+path,import.meta.url),'utf8');
const scripts=JSON.parse(read('package.json')).scripts;

const withMode=(value,run)=>{
 const before=process.env.VITE_WIMBLO_APP_MODE;
 if(value===undefined)delete process.env.VITE_WIMBLO_APP_MODE;else process.env.VITE_WIMBLO_APP_MODE=value;
 try{return run();}finally{if(before===undefined)delete process.env.VITE_WIMBLO_APP_MODE;else process.env.VITE_WIMBLO_APP_MODE=before;}
};
const configFor=(command,extra={})=>viteConfig({command,mode:command==='build'?'production':'development',isPreview:false,...extra});

test('an unset or unknown app mode refuses to build or serve',()=>{
 for(const value of [undefined,'','prod','Production','legacy '])for(const command of ['build','serve'])
  assert.throws(()=>withMode(value,()=>configFor(command)),/VITE_WIMBLO_APP_MODE must be set to production, synthetic-evaluation or legacy/);
 for(const value of ['production','synthetic-evaluation','legacy'])assert.ok(withMode(value,()=>configFor('build')).plugins);
 // preview only serves an existing build.
 assert.ok(withMode(undefined,()=>configFor('serve',{isPreview:true})));
});

test('vite build without a mode fails and writes nothing',()=>{
 const out=mkdtempSync(join(tmpdir(),'wimblo-mode-')),dist=join(out,'dist');
 try{
  const env={...process.env};delete env.VITE_WIMBLO_APP_MODE;
  assert.throws(()=>execFileSync(process.execPath,[join(root,'node_modules/vite/bin/vite.js'),'build','--outDir',dist],{cwd:root,env,stdio:'pipe'}),error=>/VITE_WIMBLO_APP_MODE/.test(String(error.stderr)));
  assert.equal(existsSync(dist),false);
 }finally{rmSync(out,{recursive:true,force:true});}
});

test('the browser entry loads nothing when the mode is unset or unknown',()=>{
 for(const mode of [undefined,'prod']){
  const {code}=transformSync(read('src/main.jsx'),{loader:'jsx',format:'cjs',supported:{'dynamic-import':false},define:{'import.meta.env.VITE_WIMBLO_APP_MODE':mode===undefined?'undefined':JSON.stringify(mode)}});
  const required=[];
  const stub=name=>{required.push(name);return name==='react-dom/client'?{createRoot:()=>({render(){}})}:{};};
  assert.throws(()=>new Function('require','document',code)(stub,{getElementById(){return null;}}),/Unsupported Wimblo application mode/);
  assert.deepEqual(required.filter(name=>/App|styles|wimblo\.css|design-system/.test(name)),[]);
 }
});

test('every script names the app mode it wants and the old server only by a legacy name',()=>{
 assert.match(scripts.dev,/^VITE_WIMBLO_APP_MODE=production vite /);
 assert.match(scripts['dev:evaluation'],/^VITE_WIMBLO_APP_MODE=synthetic-evaluation vite /);
 assert.equal(scripts['build:legacy'],'VITE_WIMBLO_APP_MODE=legacy vite build');
 assert.match(scripts['dev:legacy'],/^VITE_WIMBLO_APP_MODE=legacy vite /);
 // `npm start` runs the product, the same process render.yaml starts for the web service.
 assert.equal(scripts.start,scripts['start:saas:web']);
 assert.match(scripts['start:saas:web'],/server\/production\/web\.js$/);
 assert.match(read('render.yaml'),/startCommand: npm run start:saas:web/);
 assert.equal(scripts['start:legacy'],'NODE_ENV=production node server/index.js');
 assert.equal(scripts['server:legacy'],'node server/index.js');
 assert.equal(scripts.server,undefined);
 assert.doesNotMatch(read('scripts/a11y-audit.mjs'),/\bvite\(\);/);
 assert.match(read('scripts/a11y-audit.mjs'),/vite\(\{VITE_WIMBLO_APP_MODE:'legacy'\}\)/);
});

test('the old server asks for the old app build',()=>{
 assert.match(read('server/index.js'),/Run npm run build:legacy before/);
});

test('the shipped page carries no internal design notes',()=>{
 assert.doesNotMatch(read('index.html'),/<!--/);
});
