import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {wordingModules} from './wording-test-support.js';

const source=path=>readFileSync(new URL('../src/'+path,import.meta.url),'utf8');
const shared=()=>wordingModules['./ScreenBoundary.jsx'];

test('a screen that fails to load shows an announced message and a Reload button',()=>{
 const {default:ScreenSuspense,ScreenBoundary}=shared();
 const screen=React.createElement('p',null,'The screen');
 assert.match(renderToStaticMarkup(React.createElement(ScreenSuspense,{fallback:null},screen)),/The screen/);
 const boundary=new ScreenBoundary({children:screen});
 assert.equal(boundary.render(),screen);
 boundary.state=ScreenBoundary.getDerivedStateFromError(new TypeError('Failed to fetch dynamically imported module'));
 const html=renderToStaticMarkup(boundary.render());
 assert.match(html,/class="prod-state prod-error"/);
 assert.match(html,/role="alert"[^>]*>This screen could not be loaded\./);
 assert.match(html,/<button type="button">Reload<\/button>/);
 assert.doesNotMatch(html,/The screen<|dynamically imported/);
});

test('Reload reloads the page',()=>{
 const {LoadError}=shared(),original=global.window;let reloads=0;
 global.window={location:{reload:()=>reloads++}};
 try{
  React.Children.toArray(LoadError().props.children).find(node=>node.type==='button').props.onClick();
  assert.equal(reloads,1);
 }finally{global.window=original;}
});

test('every lazily loaded production screen sits inside the shared boundary',()=>{
 for(const name of readdirSync(new URL('../src/production/',import.meta.url)).filter(name=>name.endsWith('.jsx')&&name!=='ScreenBoundary.jsx')){
  assert.doesNotMatch(source('production/'+name),/<Suspense\b/,name+' uses Suspense without the boundary');
  if(/\blazy\(/.test(source('production/'+name)))assert.match(source('production/'+name),/<ScreenSuspense\b/,name);
 }
 // The route wrapper is keyed by screen, so moving elsewhere discards the failed boundary.
 assert.match(source('production/CrmWorkspace.jsx'),/key=\{`page-\$\{route\}`\}><ScreenSuspense\b/);
});

test('a failed application download shows the same message instead of a blank page',()=>{
 assert.match(source('main.jsx'),/loadEntry\(\)\.catch\(\(\)=><LoadError\/>\)\.then/);
});
