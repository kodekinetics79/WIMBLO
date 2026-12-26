import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';

const at=path=>new URL('../'+path,import.meta.url);
const doc=readFileSync(at('RENDER-SETUP.md'),'utf8');
const code=['server','scripts'].flatMap(folder=>readdirSync(at(folder),{recursive:true}).filter(name=>/\.m?js$/.test(name)).map(name=>readFileSync(at(`${folder}/${name}`),'utf8'))).join('\n');
// Set by Render's own platform settings rather than read by the application.
const named=[...new Set([...doc.matchAll(/`([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*)(?:=[^`]*)?`/g)].map(match=>match[1]))];

test('every setting RENDER-SETUP.md names is read by the code',()=>{
 assert.ok(named.length>20,'the document names its settings in code spans');
 for(const name of named)assert.ok(new RegExp(`env\\.${name}\\b|'${name}'`).test(code),name);
});

test('every setting the Blueprint asks the owner to type in is explained',()=>{
 const blueprint=readFileSync(at('render.yaml'),'utf8');
 for(const [,name] of blueprint.matchAll(/key: ([A-Z0-9_]+)\n\s+sync: false/g))assert.ok(named.includes(name),name);
});

test('the document describes the production setup only and does not call the app ready',()=>{
 assert.doesNotMatch(doc,/SQLite|ALLOW_DEMO|\/api\/health|PERSISTENT_DATA_DIR/i);
 assert.match(doc,/check[^\n]*live service[^\n]*start command[^\n]*auto-deploy/i);
 assert.doesNotMatch(doc,/\b(is|are) (now )?(production.)?ready\b/i);
 for(const gap of [/file scanner/i,/scheduled backup/i,/email/i])assert.match(doc,gap);
});
