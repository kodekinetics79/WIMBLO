import {wordingModules} from './wording-test-support.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

// Guards the animated left menu: motion is transform/opacity only, never plays
// for reduced-motion users, and the collapse control stays accessible.
const css=readFileSync(new URL('../src/production/production.css',import.meta.url),'utf8').replace(/\/\*[\s\S]*?\*\//g,'');
const jsx=readFileSync(new URL('../src/production/CrmWorkspace.jsx',import.meta.url),'utf8');

function blocks(source,header){
  const found=[];
  let from=0;
  for(;;){
    const start=source.indexOf(header,from);
    if(start<0)return found;
    let depth=0,i=source.indexOf('{',start);
    const open=i;
    for(;i<source.length;i++){if(source[i]==='{')depth++;else if(source[i]==='}'&&--depth===0)break;}
    found.push(source.slice(open+1,i));
    from=i;
  }
}
const withoutNoPreference=blocks(css,'@media(prefers-reduced-motion:no-preference)').reduce((rest,block)=>rest.replace(block,''),css);

test('rail never animates layout properties',()=>{
  assert.doesNotMatch(css,/transition\s*:[^;}]*\b(left|right|top|width|height|margin|padding|grid-template-columns|all)\b/,'transitions must name transform/opacity/colour only');
  assert.doesNotMatch(css,/transition-property\s*:[^;}]*\b(left|width|height|margin|all)\b/);
});

test('mobile drawer slides with transform, not left',()=>{
  const mobile=blocks(css,'@media (max-width:700px)').join('\n');
  assert.match(mobile,/\.prod-rail\{[^}]*transform:translateX\(-100%\)/);
  assert.doesNotMatch(mobile,/\.prod-rail\{[^}]*left:-100%/);
  assert.match(mobile,/\.prod-rail\.is-open\{[^}]*transform:none/);
});

test('rail transitions and animations only run for users who allow motion',()=>{
  const railSelectors=/(\.prod-rail|\.prod-nav-indicator|\.prod-rail-toggle)[^{]*\{[^}]*\b(transition|animation)\s*:/;
  assert.doesNotMatch(withoutNoPreference.replace(/@media\s*\(prefers-reduced-motion:reduce\)\{[\s\S]*?\}\}/,''),railSelectors);
  const allowed=blocks(css,'@media(prefers-reduced-motion:no-preference)').join('\n');
  assert.match(allowed,/\.prod-nav-indicator[^{]*\{[^}]*transition:transform/);
  assert.match(allowed,/\.prod-rail[^{]*\{[^}]*(transition|animation)\s*:[^;}]*(opacity|wimblo-rail)/);
});

test('collapsed rail keeps labels readable by assistive technology',()=>{
  assert.doesNotMatch(css,/\.prod-nav-collapsed[^{]*\{[^}]*display:none/,'collapsed labels must be visually hidden, not display:none');
  assert.match(css,/\.prod-nav-collapsed[^{]*>span:first-child[^{]*\{[^}]*(clip|clip-path)/);
  assert.match(css,/\.prod-nav-collapsed[^{]*\{[^}]*grid-template-columns:\s*72px/);
});

test('active indicator sits inside the nav, driven by custom properties',()=>{
  assert.match(css,/\.prod-nav-indicator\{[^}]*transform:translateY\(var\(--indicator-y/);
  assert.doesNotMatch(css,/\.prod-rail nav button\.active\{[^}]*inset 3px 0/,'static inset bar is replaced by the sliding indicator');
  assert.match(css,/forced-colors:active[\s\S]*prod-nav-indicator[^}]*Highlight/);
});

test('collapse toggle is a real button with state and target',()=>{
  const component=transformSync(jsx,{loader:'jsx',format:'cjs'}).code;
  const module={exports:{}};
  new Function('require','module','exports',component)(id=>id==='react'?React:wordingModules[id]??{__esModule:true,default:()=>null},module,module.exports);
  const Workspace=module.exports.default;
  const session={membership:{role:'owner',membershipId:'one'},identity:{displayName:'Owner User'}};
  const core={code:'core',state:'enabled',capabilities:['read','write']};
  const props={client:{},session,modules:[core],initialRoute:'home',initialParties:[]};
  const expanded=renderToStaticMarkup(React.createElement(Workspace,{...props,initialMobile:false}));
  assert.match(expanded,/<button[^>]*class="prod-rail-toggle"[^>]*aria-expanded="true"[^>]*aria-controls="prod-rail-nav"/);
  assert.doesNotMatch(expanded,/prod-rail-toggle"[^>]*aria-label=/,'name comes from the visible text so Label in Name (WCAG 2.5.3) holds');
  assert.match(expanded,/title="Collapse navigation"[^>]*>.*<span>Sidebar<\/span>/);
  assert.match(expanded,/<nav aria-label="Workspace sections" id="prod-rail-nav"/);
  assert.match(jsx,/className="prod-nav-indicator" aria-hidden="true"/,'indicator mounts after measurement, so it is not in the server render');
  assert.doesNotMatch(expanded,/prod-nav-collapsed/);
  const collapsed=renderToStaticMarkup(React.createElement(Workspace,{...props,initialMobile:false,initialRailCollapsed:true}));
  assert.match(collapsed,/class="production-shell prod-nav-collapsed"/);
  assert.match(collapsed,/aria-expanded="false"/);
  assert.match(collapsed,/title="Expand navigation"/);
  const mobile=renderToStaticMarkup(React.createElement(Workspace,{...props,initialMobile:true}));
  assert.doesNotMatch(mobile,/prod-rail-toggle/,'the drawer has its own menu button; no collapse toggle on mobile');
});
