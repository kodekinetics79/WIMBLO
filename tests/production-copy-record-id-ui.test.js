import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import esbuild from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

const require=createRequire(import.meta.url);
const source=new URL('../src/production/CopyRecordId.jsx',import.meta.url);
const code=esbuild.transformSync(fs.readFileSync(source,'utf8'),{loader:'jsx',format:'cjs'}).code;

// One state slot is enough to drive the control: render, press, render again.
function mount(clipboard){
 let value='';
 const react={...React,useState:()=>[value,next=>{value=next;}]};
 const module={exports:{}};
 new Function('require','module','exports','navigator',code)(id=>id==='react'?react:require(id),module,module.exports,{clipboard});
 const render=()=>module.exports.default({recordId:'3f9c1a2e-record'});
 const press=()=>[].concat(render().props.children).find(child=>child.type==='button').props.onClick();
 const html=()=>renderToStaticMarkup(render());
 return {press,html};
}

test('the record ID is copied without being shown on screen',async()=>{
 const copied=[],control=mount({writeText:async text=>{copied.push(text);}});
 assert.doesNotMatch(control.html(),/3f9c1a2e/);
 await control.press();
 assert.deepEqual(copied,['3f9c1a2e-record']);
 assert.match(control.html(),/Record ID copied\./);
 assert.doesNotMatch(control.html(),/3f9c1a2e/);
});

test('the record ID is shown for manual copying when the browser refuses the clipboard',async()=>{
 for(const clipboard of [undefined,{writeText:async()=>{throw new Error('denied');}}]){
  const control=mount(clipboard);
  await control.press();
  assert.match(control.html(),/<code>3f9c1a2e-record<\/code>/);
 }
});
