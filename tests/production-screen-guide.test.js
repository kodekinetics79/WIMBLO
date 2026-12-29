import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {screenGuide,guideTasks} from '../src/production/screenGuide.js';
import {resolveTerms,TERMS} from '../shared/organizationWording.js';

const source=name=>readFileSync(new URL(`../src/production/${name}`,import.meta.url),'utf8');
const terms=resolveTerms();
const screens=Object.keys(screenGuide(terms));
const everything=screens.map(key=>({key,writable:true}));

test('every screen the menu can open has a short hint and a plain description',()=>{
 const menu=[...source('CrmWorkspace.jsx').matchAll(/key:'([a-z-]+)',label:/g)].map(match=>match[1]);
 assert.ok(menu.length>=14,`expected the full menu, found ${menu.length}`);
 const guide=screenGuide(terms);
 for(const key of new Set(menu)){
  assert.ok(guide[key],`no help for the ${key} screen`);
  assert.ok(guide[key].short.length<=34,`${key} hint is too long for the menu: ${guide[key].short}`);
  assert.ok(guide[key].about.endsWith('.'),`${key} description is not a sentence`);
 }
});

test('a person who cannot make changes is offered no task that makes one',()=>{
 const readers=screens.map(key=>({key,writable:false}));
 const offered=guideTasks(readers,terms,{canImport:true});
 assert.ok(offered.length,'looking things up is still offered');
 assert.deepEqual(offered.filter(task=>task.writes),[]);
});

test('tasks come only from screens in the menu',()=>{
 const offered=guideTasks([{key:'events',writable:true}],terms,{});
 assert.ok(offered.length);
 assert.deepEqual([...new Set(offered.map(task=>task.screen))],['events']);
});

test('bringing in a spreadsheet is offered only to someone who may import',()=>{
 const imports=options=>guideTasks(everything,terms,options).some(task=>task.id==='import-people');
 assert.equal(imports({canImport:false}),false);
 assert.equal(imports({canImport:true}),true);
});

test('every button a step names is really on that screen',()=>{
 for(const task of guideTasks(everything,terms,{canImport:true}))for(const step of task.steps){
  if(!step.press)continue;
  assert.ok(step.file,`${task.id} does not say where "${step.press}" is`);
  assert.ok(source(step.file).includes(step.code??step.press),`${task.id}: "${step.press}" is not in ${step.file}`);
  assert.ok(step.text.includes(step.press),`${task.id} points at a button its words do not name`);
 }
});

test('the words follow what the organization calls things',()=>{
 const own={...TERMS,gift:{singular:'Contribution',plural:'Contributions'}};
 const task=guideTasks(everything,{...terms,gift:own.gift},{}).find(item=>item.id==='record-gift');
 assert.equal(task.label,'Record a contribution');
 assert.equal(task.steps.at(-1).press,'Record contribution');
});

test('task ids are unique so the right help opens',()=>{
 const ids=guideTasks(everything,terms,{canImport:true}).map(task=>task.id);
 assert.equal(new Set(ids).size,ids.length);
});
