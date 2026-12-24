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

test('production roots share the approved Wimblo Gather palette instead of overriding brand tokens in the shell',()=>{
 for(const [role,brand] of Object.entries({ink:'ink',rail:'ink',river:'accent',mineral:'canvas',paper:'white',muted:'muted',line:'line',apricot:'apricot',alert:'danger','field-border':'field-border','rail-text':'rail-text','rail-muted':'rail-muted'}))assert.equal(token(role),palette[brand],role);
 const shell=css.match(/\.production-shell\s*\{([^}]+)\}/)[1];
 assert.doesNotMatch(shell,/--(?:ink|rail|river|mineral|paper|muted|line|apricot|alert):/);
 assert.match(css,/\.prod-rail nav button\.active\{[^}]*background:var\(--river\)[^}]*box-shadow:inset 3px 0 var\(--apricot\)/);
 assert.match(css,/\.brief-mix-person\{background:var\(--river\)\}/);
 assert.match(css,/\.brief-mix-organization\{background:var\(--data-organization\)\}/);
 assert.notEqual(token('river'),token('data-organization'));
});

test('approved production palette provides accessible contrast for common text, controls, and chart marks',()=>{
 const pairs=[['ink','paper',4.5],['ink','mineral',4.5],['muted','paper',4.5],['muted','surface-subtle',4.5],['paper','river',4.5],['rail-text','rail',4.5],['rail-muted','rail',4.5],['apricot','river',3],['ink','apricot',4.5],['alert','paper',4.5],['field-border','paper',3],['field-border','surface-subtle',3],['river','paper',3],['data-organization','paper',3]];
 for(const [a,b,min] of pairs){assert.match(token(a),/^#[0-9a-f]{6}$/i,a);assert.match(token(b),/^#[0-9a-f]{6}$/i,b);assert.ok(contrast(token(a),token(b))>=min,`${a} / ${b} must meet ${min}:1`);}
});
