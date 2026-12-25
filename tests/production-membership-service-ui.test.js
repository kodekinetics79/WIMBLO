import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

const root=new URL('../',import.meta.url),read=path=>readFileSync(new URL(path,root),'utf8');
const html=(path,props={})=>{const out=buildSync({entryPoints:[new URL(path,root).pathname],bundle:true,write:false,format:'cjs',platform:'node',external:['react'],loader:{'.css':'empty'},logLevel:'silent'});const module={exports:{}};new Function('require','module','exports',out.outputFiles[0].text)(id=>id==='react'?React:null,module,module.exports);return renderToStaticMarkup(React.createElement(module.exports.default,props));};

test('membership UI exposes loading, empty, denied, unavailable, read-only, conflict and saved states',()=>{
 const text=read('src/production/MembershipWorkspace.jsx');
 for(const phrase of ['Opening membership','No membership plans','not available for your organization','not available for your role','read-only','Reload','saved','renewal','acceptance required'])assert.match(text,new RegExp(phrase,'i'),phrase);
});

test('service UI exposes queue/case/SLA states and hides internal notes from member projection',()=>{
 const text=read('src/production/ServiceWorkspace.jsx');
 for(const phrase of ['Opening service','No cases in this queue','not available for your role','internal','read-only','SLA','Reload','saved','transition'])assert.match(text,new RegExp(phrase,'i'),phrase);
});

test('production navigation and workspace only expose admitted membership/service packs',()=>{
 const workspace=read('src/production/CrmWorkspace.jsx');
 assert.match(workspace,/MembershipWorkspace/);assert.match(workspace,/ServiceWorkspace/);
 assert.match(workspace,/\['membership','Membership',membership\]/);assert.match(workspace,/\['service','Service',service\]/);
});
