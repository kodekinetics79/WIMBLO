import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import * as workspaceTime from '../src/production/workspaceTime.js';

const load=()=>{
  const code=transformSync(readFileSync(new URL('../src/production/OperatorActions.jsx',import.meta.url),'utf8'),{loader:'jsx',format:'cjs'}).code;
  const module={exports:{}};
  new Function('require','module','exports',code)(id=>id==='react'?React:workspaceTime,module,module.exports);
  return module.exports;
};
const item={id:'7',at:'2026-01-10T19:23:14.000Z',action:'platform.member.deactivated',member:'Browser staff',reason:'Support ticket 12'};

test('an owner reads what a Wimblo operator did, to whom and why, in plain words',()=>{
  const {OperatorActionList}=load();
  const html=renderToStaticMarkup(React.createElement(OperatorActionList,{actions:[item,{...item,id:'8',action:'platform.members.viewed',member:null}],timeZone:'UTC',locale:'en-US'}));
  assert.match(html,/Actions by Wimblo operators/);
  assert.match(html,/Deactivated a user.*Browser staff.*Support ticket 12/);
  assert.match(html,/Viewed the list of users/);
  assert.doesNotMatch(html,/platform\.member/);
});

test('a workspace no operator has touched shows no such section',()=>{
  const {OperatorActionList}=load();
  assert.equal(renderToStaticMarkup(React.createElement(OperatorActionList,{actions:[]})),'');
});
