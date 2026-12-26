import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {CAPABILITY_CATALOG} from '../server/production/moduleService.js';

// Values the workspace screen repeats or passes on, read from its source.
const source=readFileSync(new URL('../src/production/CrmWorkspace.jsx',import.meta.url),'utf8');

test('the address check knows every module the server has',()=>{
 const listed=/const ALL_ON=\[([^\]]*)\]/.exec(source)[1].match(/[a-z]+/g);
 assert.deepEqual([...listed].sort(),CAPABILITY_CATALOG.map(item=>item.code).sort());
});

test('screens opened from the workspace get its time zone and language',()=>{
 assert.match(source,/const access=\{[^}]*timeZone:config\?\.displayTimezone,locale:config\?\.locale\}/);
});
