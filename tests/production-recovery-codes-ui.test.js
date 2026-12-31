import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {transformSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

// The one component both screens use to show recovery codes once.
function setup(globals){
 let note='';
 const mock={...React,useState:()=>[note,value=>{note=value;}]},module={exports:{}};
 const code=transformSync(readFileSync(new URL('../src/production/RecoveryCodes.jsx',import.meta.url),'utf8'),{loader:'jsx',format:'cjs'}).code;
 new Function('require','module','exports',...Object.keys(globals),code)(()=>mock,module,module.exports,...Object.values(globals));
 const render=()=>module.exports.default({codes:['AAAA-1111','BBBB-2222']});
 const press=label=>{const find=node=>node&&typeof node==='object'?(node.type==='button'&&node.props.children===label?node:React.Children.toArray(node.props?.children).map(find).find(Boolean)):null;return find(render()).props.onClick();};
 return {press,html:()=>renderToStaticMarkup(render())};
}

test('the codes are listed and can be copied, with the result announced',async()=>{
 const copied=[];
 const h=setup({navigator:{clipboard:{writeText:async text=>copied.push(text)}}});
 assert.match(h.html(),/<li><code>AAAA-1111<\/code><\/li>/);
 await h.press('Copy codes');
 assert.deepEqual(copied,['AAAA-1111\nBBBB-2222\n']);
 assert.match(h.html(),/role="status">Codes copied\./);
});

test('a refused clipboard says so instead of claiming success',async()=>{
 const h=setup({navigator:{clipboard:{writeText:async()=>{throw new Error('denied');}}}});
 await h.press('Copy codes');
 assert.match(h.html(),/Copy failed\. Select the codes and copy them\./);
});

test('download saves the codes as a text file made in the page',async()=>{
 const made=[],clicked=[],revoked=[];
 const anchor={click:()=>clicked.push([anchor.href,anchor.download])};
 const h=setup({Blob,document:{createElement:()=>anchor},URL:{createObjectURL:blob=>{made.push(blob);return 'blob:codes';},revokeObjectURL:url=>revoked.push(url)}});
 h.press('Download codes');
 assert.deepEqual(clicked,[['blob:codes','wimblo-recovery-codes.txt']]);
 assert.equal(await made[0].text(),'AAAA-1111\nBBBB-2222\n');
 await new Promise(resolve=>setTimeout(resolve,5));
 assert.deepEqual(revoked,['blob:codes']);
});
