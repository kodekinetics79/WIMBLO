import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const css=readFileSync(new URL('../src/production/production.css',import.meta.url),'utf8');
const design=readFileSync(new URL('../DESIGN.md',import.meta.url),'utf8');
const palette=Object.fromEntries([...design.matchAll(/^  ([a-z-]+): "(#[a-f0-9]{6})"$/gm)].map(([,key,value])=>[key,value]));
const root=css.match(/:root\s*\{([^}]+)\}/)[1];
const tokens=Object.fromEntries([...root.matchAll(/--([a-z-]+):([^;}]+)/g)].map(([,key,value])=>[key,value.trim()]));
const token=key=>tokens[key]?.startsWith('var(--')?token(tokens[key].slice(6,-1)):tokens[key];
const luminance=hex=>hex.slice(1).match(/../g).map(value=>parseInt(value,16)/255).map(value=>value<=.04045?value/12.92:((value+.055)/1.055)**2.4).reduce((result,value,index)=>result+value*[.2126,.7152,.0722][index],0);
const contrast=(a,b)=>(Math.max(luminance(a),luminance(b))+.05)/(Math.min(luminance(a),luminance(b))+.05);

test('production and documented indigo palette share intentional color roles and scope',()=>{
 const approved={
  ink:['ink','#1d1b39'],rail:['rail','#1c1842'],river:['accent','#4b3fc7'],'accent-hover':['accent-hover','#3a30a3'],
  mineral:['canvas','#f5f4fb'],paper:['white','#ffffff'],muted:['muted','#5d5b7c'],line:['line','#e7e5f3'],
  'highlight':['highlight','#f2a35e'],'selected-context':['selected-context','#eeecfd'],'selected-ink':['selected-ink','#2f2795'],
  'field-border':['field-border','#7f7ca1'],'rail-text':['rail-text','#e4e2fa'],'rail-muted':['rail-muted','#aca8d6'],'rail-active':['rail-active','#37307a'],
  alert:['danger','#b03343'],'danger-surface':['danger-surface','#fff1f1'],success:['success','#14663c'],'success-surface':['success-surface','#e2f4ea'],
  warning:['warning','#8f4e00'],'warning-surface':['warning-surface','#fff0d9'],info:['info','#20579b'],'info-surface':['info-surface','#e6f0fc'],
  'surface-subtle':['table-header','#f1eff9'],'secondary-ink':['secondary-ink','#3b3960'],
  chrome:['chrome','#ffffff'],'chrome-line':['chrome-line','#e7e5f3'],
  'data-organization':['chart-secondary','#a85d17']
 };
 for(const [role,[brand,hex]] of Object.entries(approved)){
  assert.equal(palette[brand],hex,`documented ${brand}`); assert.equal(token(role),hex,`runtime ${role}`);
 }
 const shell=css.match(/\.production-shell\s*\{([^}]+)\}/)[1];
 assert.doesNotMatch(shell,/--(?:ink|rail|river|mineral|paper|muted|line|highlight|alert):/);
 assert.match(css,/\.prod-rail\{[^}]*background:var\(--rail\);color:var\(--rail-text\)/);
 assert.match(css,/\.prod-rail nav button\.active\{[^}]*background:var\(--rail-active\)/);assert.match(css,/\.prod-nav-indicator\{[^}]*background:var\(--highlight\)/);
 assert.match(css,/\.brief-actions \.brief-primary\{background:var\(--river\)[^}]*color:var\(--paper\)/);
 assert.match(css,/\.prod-topbar\{[^}]*background:var\(--chrome\)[^}]*border-bottom:1px solid var\(--chrome-line\)/);
 assert.doesNotMatch(css,/background:(?:linear|radial)-gradient/i);
 assert.notEqual(token('river'),token('data-organization'));
 assert.match(css,/\.prod-notice\{background:var\(--info-surface\);color:var\(--info\)/);
 assert.match(css,/\.prod-readonly-banner\{background:var\(--warning-surface\);color:var\(--warning\)/);
 assert.match(css,/\.prod-inline-error,\.prod-error\{background:var\(--danger-surface\);color:var\(--alert\)/);
});

test('common text, selected states, controls, semantic pairs and charts meet contrast targets',()=>{
 const pairs=[
  ['ink','paper',4.5],['ink','mineral',4.5],['muted','paper',4.5],['muted','surface-subtle',4.5],['muted','mineral',4.5],['secondary-ink','surface-subtle',4.5],
  ['ink','chrome',4.5],['muted','chrome',4.5],['river','chrome',4.5],['selected-ink','mineral',4.5],
  ['paper','river',4.5],['paper','accent-hover',4.5],['rail-text','rail',4.5],['rail-muted','rail',4.5],['rail-text','rail-active',4.5],
  ['rail-muted','rail-active',4.5],['highlight','rail-active',3],['ink','highlight',4.5],['selected-ink','selected-context',4.5],
  ['field-border','paper',3],['field-border','surface-subtle',3],['field-border','selected-context',3],['field-border','rail',3],
  ['river','paper',3],['river','mineral',3],['river','selected-context',3],['data-organization','paper',3],
  ['alert','paper',4.5],['alert','danger-surface',4.5],['success','success-surface',4.5],['warning','warning-surface',4.5],['info','info-surface',4.5]
 ];
 for(const [a,b,min] of pairs){assert.match(token(a),/^#[0-9a-f]{6}$/i,a);assert.match(token(b),/^#[0-9a-f]{6}$/i,b);assert.ok(contrast(token(a),token(b))>=min,`${a} / ${b} must meet ${min}:1`);}
});
