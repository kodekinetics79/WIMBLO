import {SIGN_IN_AGAIN,SIGN_IN_AGAIN_MESSAGE} from '../shared/signInAgain.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {declined} from './declined-support.js';

function component(name,react=React){
 const entry=fileURLToPath(new URL('../src/production/'+name+'.jsx',import.meta.url));
 const built=buildSync({entryPoints:[entry],bundle:true,write:false,platform:'node',format:'cjs',loader:{'.css':'empty'},external:['react']});
 const module={exports:{}};
 new Function('require','module','exports',built.outputFiles[0].text)(id=>{assert.equal(id,'react');return react;},module,module.exports);
 return module.exports;
}
const grantId=randomUUID(),documentId=randomUUID(),grant={grantId,name:'Library project',stage:'prospect',currency:'USD',requestedCents:1000};
const contents='Local synthetic evidence\n';
const file=new File([contents],'sample.txt',{type:'text/plain'}),sha256=createHash('sha256').update(contents).digest('hex');
const paper={documentId,grantId,title:'Local report',category:'report',docStatus:'final',visibility:'staff',evidenceDate:'2026-01-02',
 fileName:file.name,contentType:'text/plain;charset=utf-8',sizeBytes:file.size,source:'object',integrityBasis:'object_catalog',uploaded:true,archived:null,sha256};
const writer={role:'staff',writable:true,admin:false},admin={...writer,role:'admin',admin:true};
const fail=status=>{throw Object.assign(new Error('sensitive error'),{status});};
const ok=(query,replayed=false)=>({grantId,documentId,requestId:query.requestId,sha256,replayed});
function find(node,fn){
 if(!React.isValidElement(node))return;
 if(fn(node))return node;
 for(const child of React.Children.toArray(node.props.children)){const hit=find(child,fn);if(hit)return hit;}
}
function setup(respond,{access=writer,download=false,initial=null,item=paper}={}){
 let index=0,pending=initial;
 const state=[],calls=[],done=[];
 const {EvidenceUploadDialog,EvidenceDownload}=component('GrantsEvidence',{...React,
  useContext:context=>context._currentValue,
  useState(v){const k=index++;if(!(k in state))state[k]=typeof v==='function'?v():v;return [state[k],n=>state[k]=typeof n==='function'?n(state[k]):n];},
  useRef(v){return state[index++]??={current:v};},useEffect(){},useMemo(fn){return fn();}});
 const request=async(path,options)=>{calls.push({path,...options});return respond(calls.length,options);};
 const client={upload:request,download:request};
 const render=()=>{
  index=0;
  if(download)return EvidenceDownload({client,grantId,access,item});
  return EvidenceUploadDialog({client,grant,access,today:'2026-01-03',pending,onPending:value=>{pending=value;},onClose(){},onDone:(...args)=>done.push(args)});
 };
 const change=(name,value)=>find(render(),n=>n.props.name===name).props.onChange({target:{name,value,files:[value]}});
 const submit=()=>find(render(),n=>n.type==='form').props.onSubmit({preventDefault(){}});
 const click=()=>find(render(),n=>n.type==='button').props.onClick();
 if(!download&&!initial){
  change('title',' Local report ');change('category','report');change('docStatus','final');change('evidenceDate','2026-01-02');change('file',file);
 }
 return {calls,done,change,submit,click,pending:()=>pending,html:()=>renderToStaticMarkup(render())};
}
test('eligible grants display upload and download, while legacy, hidden, archived and read-only documents cannot be downloaded',()=>{
 const Detail=component('GrantsDetail').default;
 for(const [access,synthetic,patch,upload,download] of [[writer,false,{},true,true],[admin,false,{visibility:'admin'},true,true],
  [writer,false,{visibility:'admin'},true,false],[writer,true,{},false,false],[writer,false,{archived:{at:'2026-01-02'}},true,false],
  [writer,false,{uploaded:false},true,false],[writer,false,{uploaded:undefined},true,false],[writer,false,{grantId:randomUUID()},true,false],
  [{role:'viewer',writable:false},false,{},false,false],[{...admin,writable:false},false,{},false,false]]){
  const detail={grant,events:[],giftLinks:[],milestones:[],documents:[{...paper,...patch}]};
  const html=renderToStaticMarkup(React.createElement(Detail,{grantId,client:{synthetic,upload(){},download(){}},seed:{detail,uploads:{uploadAvailable:true}},access}));
  assert.equal(html.includes('Upload evidence'),upload);assert.equal(html.includes('Download evidence Local report'),download);
 }
});
test('upload sends raw bytes with complete metadata and stays separate from manual registration',async()=>{
 const h=setup((n,{query})=>ok(query));await h.submit();assert.equal(h.done.length,1);
 const [call]=h.calls;
 assert.equal(call.path,'/grants/'+grantId+'/evidence');assert.equal(new TextDecoder().decode(call.bytes),contents);
 assert.match(call.query.requestId,/^[0-9a-f-]{36}$/);
 assert.deepEqual(call.query,{requestId:call.query.requestId,title:'Local report',category:'report',docStatus:'final',evidenceDate:'2026-01-02',
  visibility:'staff',fileName:file.name,contentType:'text/plain;charset=utf-8'});
});
test('staff cannot offer admin visibility, admins can submit to that scope',async()=>{
 assert.doesNotMatch(setup(()=>{}).html(),/Owner and admin only/);
 const h=setup((n,{query})=>ok(query),{access:admin});h.change('visibility','admin');await h.submit();assert.equal(h.calls[0].query.visibility,'admin');
});
test('invalid file type, name, size, empty title or future date are caught before transfer',async()=>{
 for(const [name,value] of [['title','  '],['evidenceDate','2026-01-04'],['file',new File(['x'],'bad.exe',{type:'application/octet-stream'})],
  ['file',new File(['x'],'../x.txt',{type:'text/plain'})],['file',new File([],'blank.txt',{type:'text/plain'})],['file',new File(['x'.repeat(1048577)],'large.txt',{type:'text/plain'})]]){
  const h=setup(()=>{});h.change(name,value);await h.submit();assert.equal(h.calls.length,0);assert.match(h.html(),/role="alert"/);
 }
});
test('network, malformed and wrong-digest replies retain exact bytes and request on retry even after closing',async()=>{
 for(const refuse of [()=>fail(0),()=>fail(500),q=>({...ok(q),grantId:randomUUID()}),q=>({...ok(q),sha256:'0'.repeat(64)}),q=>({...ok(q),requestId:randomUUID()})]){
  const h=setup((n,{query})=>refuse(query));await h.submit();assert.equal(h.done.length,0);assert.match(h.html(),/Retry upload/);
  const retry=setup((n,{query})=>ok(query,true),{initial:h.pending()});await retry.submit();
  assert.equal(retry.done.length,1);assert.equal(retry.pending(),null);assert.deepEqual(retry.calls[0].query,h.calls[0].query);assert.equal(retry.calls[0].bytes,h.calls[0].bytes);
 }
});
test('scan refusal or permission changes never surface a success or raw server error',async()=>{
 for(const status of [400,403,404,409,422,503]){
  const h=setup(()=>fail(status));await h.submit();assert.equal(h.done.length,0);assert.match(h.html(),/role="alert"/);assert.doesNotMatch(h.html(),/sensitive error/);
  if(status===422)assert.match(h.html(),/scan/i);
 }
});
test('verified attachment bytes use only the authorized grant and document, with the expected file name',async()=>{
 const original=globalThis.document,links=[];
 globalThis.document={createElement:()=>({click(){links.push(this.download);},remove(){}}),body:{append(){}}};
 try{
  const h=setup(()=>file,{download:true});await h.click();
  assert.equal(h.calls[0].path,'/grants/'+grantId+'/evidence/'+documentId);assert.deepEqual(links,['sample.txt']);
  const bad=setup(()=>new Blob([contents.replace('L','X')]),{download:true});await bad.click();assert.equal(links.length,1);assert.match(bad.html(),/role="alert"/);
  const denied=setup(()=>fail(404),{download:true});await denied.click();assert.equal(links.length,1);assert.doesNotMatch(denied.html(),/sensitive error/);
 }finally{globalThis.document=original;}
});


test('evidence entries retain exact row headers and label every field in the responsive layout',()=>{
 const Detail=component('GrantsDetail').default;
 const name='A'.repeat(175)+'.txt',detail={grant,events:[],giftLinks:[],milestones:[],documents:[{...paper,fileName:name}]};
 const html=renderToStaticMarkup(React.createElement(Detail,{grantId,client:{download(){}},seed:{detail},access:writer}));
 assert.match(html,/<caption>Documents for Library project<\/caption>/);
 assert.match(html,/<th scope="row" role="rowheader">Local report<\/th>/);
 for(const label of ['Category','Status','Evidence date','Source','Integrity','Checksum','Visible to']){
  assert.ok(html.includes('<span class="gr-evidence-label" aria-hidden="true">'+label+'</span>'),label);
 }
 assert.ok(html.includes(name));assert.ok(html.includes('>'+sha256+'</code>'));
 assert.ok(html.includes('Download evidence Local report'));
});

test('a definitive refusal after a lost response or unavailable scan unlocks file selection and issues a fresh request',async()=>{
 for(const status of [400,404,409,422]){
  const h=setup((n,{query})=>n===1?fail(status===422?503:0):n===2?fail(status):ok(query));
  await h.submit();assert.ok(h.pending());await h.submit();
  assert.equal(h.calls[0].bytes,h.calls[1].bytes);assert.deepEqual(h.calls[0].query,h.calls[1].query);
  assert.equal(h.pending(),null);assert.match(h.html(),/Evidence file/);assert.doesNotMatch(h.html(),/Retry upload/);
  h.change('file',new File([contents],'new.txt',{type:'text/plain'}));await h.submit();
  assert.notEqual(h.calls[2].query.requestId,h.calls[0].query.requestId);assert.equal(h.calls[2].query.fileName,'new.txt');assert.equal(h.done.length,1);
  assert.deepEqual(Object.keys(h.calls[2].query).sort(),Object.keys(h.calls[0].query).sort());
 }
});
test('repeated uncertainty preserves the original request across retries',async()=>{
 const h=setup((n,{query})=>n===1?fail(0):n===2?fail(503):ok(query,true));
 await h.submit();await h.submit();assert.ok(h.pending());await h.submit();assert.equal(h.done.length,1);
 for(const call of h.calls){assert.equal(call.bytes,h.calls[0].bytes);assert.deepEqual(call.query,h.calls[0].query);}
});
test('staff visibility distinguishes readable metadata from file access before upload',()=>{
 for(const access of [writer,admin]){
  const html=setup(()=>{},{access}).html();
  assert.match(html,/Viewers can see[^<]*file name/);assert.match(html,/staff[^<]*download/i);
  if(access.admin)assert.match(html,/restrict[^<]*details/i);
 }
});

test('milestones and linked gifts use labeled fields and full IDs distinguish same-date, same-amount gifts',()=>{
 const Detail=component('GrantsDetail').default;
 const giftIds=['90000000-0000-4000-8000-000000000001','90000000-0000-4000-8000-000000000002'];
 const giftLinks=giftIds.map(giftId=>({giftId,linkId:randomUUID(),giftDateAtLink:'2026-01-02',linkedAt:'2026-01-03T12:00:00Z',amountCentsAtLink:500}));
 const milestones=[{milestoneId:randomUUID(),name:'Grant report',kind:'report',dueDate:'2026-01-04',status:'open'}];
 const detail={grant:{...grant,stage:'awarded'},events:[],giftLinks,milestones,documents:[]};
 const reconciliation={available:true,asOf:'2026-01-03',drift:[{...giftLinks[1],reason:'amount_changed'}]};
 const html=renderToStaticMarkup(React.createElement(Detail,{grantId,client:{},seed:{detail,reconciliation},access:writer}));
 assert.equal((html.match(/class="fr-table gr-detail-table"/g)||[]).length,2);
 for(const label of ['Kind','Due','Owner','Evidence','Amount when linked','Gift date','Linked on','Drift']){
  assert.ok(html.includes('<span class="gr-evidence-label" aria-hidden="true">'+label+'</span>'),label);
 }
 for(const link of giftLinks){
  assert.ok(html.includes('Gift '+link.giftId+'</th>'));
  assert.ok(html.includes('aria-describedby="gr-gift-'+link.linkId+'"'));
 }
 assert.ok(html.includes('Gift '+giftIds[1]+'</li>'));
 assert.match(html,/<th scope="row">Grant report<\/th>/);
});

const staleSignIn=()=>Object.assign(new Error(SIGN_IN_AGAIN_MESSAGE),{status:403,code:SIGN_IN_AGAIN});
test('a stale sign-in while uploading evidence shows the shared sentence, not a permission claim',async()=>{
 const h=setup(()=>{throw staleSignIn();});await h.submit();
 assert.ok(h.html().includes(SIGN_IN_AGAIN_MESSAGE));assert.doesNotMatch(h.html(),/with permission/);
});

test('uploads are offered only while the server says so; downloads stay',()=>{
 const Detail=component('GrantsDetail').default;
 const detail={grant,events:[],giftLinks:[],milestones:[],documents:[paper]};
 const render=uploads=>renderToStaticMarkup(React.createElement(Detail,{grantId,client:{upload(){},download(){}},seed:{detail,uploads},access:writer}));
 const off=render({uploadAvailable:false});
 assert.doesNotMatch(off,/Upload evidence/);
 assert.match(off,/<p[^>]*role="status"[^>]*>File uploads are not available yet\./);
 assert.match(off,/File uploads are not available yet\.[^<]*<button type="button"[^>]*>Retry<\/button>/);
 assert.ok(off.includes('Download evidence Local report'));assert.ok(off.includes('Register document'));
 assert.doesNotMatch(render(null),/Upload evidence|not available yet/);
});

test('a stale sign-in on download or on an upload retry shows the shared sentence and keeps the request',async()=>{
 const download=setup(()=>{throw staleSignIn();},{download:true});await download.click();
 assert.ok(download.html().includes(SIGN_IN_AGAIN_MESSAGE),download.html());assert.doesNotMatch(download.html(),/with permission/);
 const h=setup(n=>{if(n===1)fail(503);throw staleSignIn();});await h.submit();const held=h.pending();await h.submit();
 assert.match(h.html(),/The upload is still unconfirmed\./);assert.ok(h.html().includes(SIGN_IN_AGAIN_MESSAGE),h.html());
 assert.match(h.html(),/After confirming, check whether it was saved before trying again\./);assert.doesNotMatch(h.html(),/with permission/);
 assert.ok(h.pending());assert.equal(h.pending().requestId??h.pending().query.requestId,held.requestId??held.query.requestId);
 assert.equal(h.calls[1].query.requestId,h.calls[0].query.requestId);
});
test('a cancelled confirmation uploads nothing and keeps no request to recover',async()=>{
 const h=setup(declined);await h.submit();
 assert.equal(h.pending(),null);assert.ok(h.html().includes(SIGN_IN_AGAIN_MESSAGE),h.html());
 assert.doesNotMatch(h.html(),/unconfirmed|Retry upload/);
});
