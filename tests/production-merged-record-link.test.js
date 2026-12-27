import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

// A save refused because its person was merged away: the open dialog offers the surviving record.
const survivor='20000000-0000-4000-8000-000000000002';

function load(){
 const code=buildSync({stdin:{contents:`export {default as Dialog} from './FundraisingDialog.jsx';export {productionRequest} from './productionApi.js';`,
  resolveDir:fileURLToPath(new URL('../src/production/',import.meta.url)),loader:'js'},bundle:true,write:false,format:'cjs',platform:'node',external:['react'],jsx:'transform',logLevel:'silent'}).outputFiles[0].text;
 const slots=[],cleanups=[];let index=0,effects=[];
 const mock={...React,useRef:initial=>slots[index++]??={current:initial},useState(initial){const i=index++;if(!(i in slots))slots[i]=initial;return [slots[i],value=>{slots[i]=value;}];},useEffect(fn){const i=index++;if(!(i in slots)){slots[i]=true;effects.push(()=>{cleanups.push(fn());});}}};
 const module={exports:{}};new Function('require','module','exports',code)(id=>{assert.equal(id,'react');return mock;},module,module.exports);
 let tree;const render=()=>{index=0;effects=[];tree=module.exports.Dialog({title:'Save',onClose(){},children:React.createElement('input',{defaultValue:'typed'})});effects.forEach(fn=>fn());return renderToStaticMarkup(tree);};
 return {render,submit:()=>tree.props.onSubmitCapture?.(),unmount:()=>cleanups.forEach(fn=>fn?.()),request:module.exports.productionRequest};
}
async function refused(request,body){
 const original=globalThis.fetch;
 globalThis.fetch=async()=>new Response(JSON.stringify(body),{status:409,headers:{'content-type':'application/json'}});
 try{await assert.rejects(()=>request('/membership',{method:'POST',body:{}}),error=>error.status===409&&error.message===body.error);}
 finally{globalThis.fetch=original;}
}

test('an open dialog offers the surviving record in a new tab, keeping what was typed',async()=>{
 const h=load();assert.doesNotMatch(h.render(),/current record/);
 await refused(h.request,{error:'This record was merged into another one. Use the current record.',code:'PARTY_MERGED',survivorPartyId:survivor});
 const html=h.render();
 assert.ok(html.includes(`href="/?view=people&amp;id=${survivor}" target="_blank" rel="noopener"`),html);
 assert.match(html,/Open the current record \(opens in a new tab\)/);assert.match(html,/<input value="typed"\/>/);
});

test('saving again clears the earlier offer, so a different choice never opens the wrong person',async()=>{
 const h=load();h.render();
 await refused(h.request,{error:'Merged.',code:'PARTY_MERGED',survivorPartyId:survivor});
 assert.match(h.render(),/current record/);h.submit();assert.doesNotMatch(h.render(),/current record/);
});

test('no link without a survivor the server chose to reveal, or for any other refusal, or after the dialog closed',async()=>{
 for(const body of [{error:'Merged.',code:'PARTY_MERGED'},{error:'Refused.',code:'CONFLICT_REFUSED',survivorPartyId:survivor},{error:'Merged.',code:'PARTY_MERGED',survivorPartyId:'https://example.invalid'}]){
  const h=load();h.render();await refused(h.request,body);assert.doesNotMatch(h.render(),/<a /,JSON.stringify(body));
 }
 const h=load();h.render();h.unmount();
 await refused(h.request,{error:'Merged.',code:'PARTY_MERGED',survivorPartyId:survivor});assert.doesNotMatch(h.render(),/<a /);
});

test('the refused request carries the survivor, so a form outside a dialog can offer it too',async()=>{
 const h=load(),original=globalThis.fetch;
 globalThis.fetch=async()=>new Response(JSON.stringify({error:'Merged.',code:'PARTY_MERGED',survivorPartyId:survivor}),{status:409,headers:{'content-type':'application/json'}});
 try{await assert.rejects(()=>h.request('/crm/parties/x',{method:'PATCH',body:{}}),error=>error.code==='PARTY_MERGED'&&error.survivorPartyId===survivor);}
 finally{globalThis.fetch=original;}
});
