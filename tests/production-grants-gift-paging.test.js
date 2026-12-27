import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';

const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const gift=(n,extra={})=>({giftId:id(n),version:3,giftDate:'2026-11-01',giftType:'grant',amountCents:2500,partyId:id(7),status:'posted',currency:'USD',externalRef:'November',...extra});
const settle=()=>new Promise(resolve=>setImmediate(resolve));
const code=buildSync({entryPoints:[fileURLToPath(new URL('../src/production/GrantsGiftDialogs.jsx',import.meta.url))],
 bundle:true,platform:'node',format:'cjs',external:['react'],write:false}).outputFiles[0].text;
function find(node,type){
 if(node?.type===type)return node;
 for(const child of React.Children.toArray(node?.props?.children)){
  const match=find(child,type);
  if(match)return match;
 }
}
const text=node=>typeof node==='string'?node:React.Children.toArray(node?.props?.children).map(text).join('');

// Render both the picker and the real form to exercise draft selection across
// rerenders. Keep the form's hook state separate from the picker's state.
function fixture(pages,{award=100000,grantVersion=6,conflict=false}={}){
 const calls=[],done=[],picker=[],form=[];
 let index,state,firstEffect;
 const react={...React,
  useContext:context=>context._currentValue,
  useState(initial){const i=index++;if(!(i in state))state[i]=typeof initial==='function'?initial():initial;
   const owner=state;return [owner[i],next=>{owner[i]=typeof next==='function'?next(owner[i]):next;}];},
  useEffect(fn){if(state===picker)firstEffect??=fn;},
  useMemo(fn){return fn();},
  useRef(value){return state[index++]??={current:value};}
 };
 const module={exports:{}};
 new Function('require','module','exports',code)(name=>{assert.equal(name,'react');return react;},module,module.exports);
 const client={async request(path,options){
  calls.push({path,options});
  if(options.method==='POST'){
   if(conflict)throw Object.assign(new Error('stale'),{status:409});
   return {giftLink:{}};
  }
  const page=pages.shift();
  if(page instanceof Error)throw page;
  return page;
 }};
 const props={grant:{grantId:id(9),funderPartyId:id(7),currency:'USD',awardedCents:award,version:grantVersion},client,today:'2026-12-20',
  giftLinks:[{giftId:id(10),amountCentsAtLink:2500}],locale:'en-US',onDone:message=>done.push(message),onReload:()=>done.push('reload')};
 function render(){
  index=0;state=picker;
  const dialog=module.exports.GiftLinkDialog(props);
  index=0;state=form;
  const tree=dialog.type(dialog.props);
  const field=dialog.props.fields[0];
  return {reload:find(tree,'button'),blocked:dialog.props.blocked,options:field.options,button:find(dialog.props.intro,'button'),
   select:find(tree,'select'),submit:find(tree,'form').props.onSubmit,copy:text(tree)};
 }
 render();
 const close=firstEffect();
 return {calls,done,render,close};
}

test('an empty eligible page can advance past 100 posted gifts, retaining filters and excluding linked gifts',async()=>{
 const first=Array.from({length:100},(_,i)=>gift(i+100,{giftType:'cash'}));
 const h=fixture([{gifts:first,nextCursor:'cursor-A'}, {gifts:[gift(10),gift(11,{currency:'CAD'}),gift(12)],nextCursor:null}]);
 await settle();
 const initial=h.render();
 assert.ok(initial.blocked);
 assert.doesNotMatch(initial.copy,/No eligible posted grant gifts/);
 assert.equal(text(initial.button),'Load more gifts');
 await initial.button.props.onClick();
 await settle();
 const next=h.render();
 assert.equal(next.blocked,null);
 assert.deepEqual(next.options.map(item=>item.value),[id(12)]);
 assert.equal(next.button,undefined);
 assert.equal(h.calls.length,2);
 const query=new URL(h.calls[1].path,'https://local.invalid').searchParams;
 assert.equal(query.get('cursor'),'cursor-A');
 assert.equal(query.get('partyId'),id(7));
 assert.equal(query.get('status'),'posted');
 assert.equal(query.get('limit'),'100');
});

test('retries keep the cursor and selected draft, avoid duplicate choices and disambiguate identical gifts',async()=>{
 const h=fixture([{gifts:[gift(11)],nextCursor:'next'},new Error('network'),{gifts:[gift(11),gift(12)],nextCursor:null}]);
 await settle();
 const first=h.render();
 first.select.props.onChange({target:{name:'giftId',value:id(11)}});
 await first.button.props.onClick();
 await settle();
 const failure=h.render();
 assert.equal(failure.select.props.value,id(11));
 assert.equal(text(failure.button),'Retry loading gifts');
 await failure.button.props.onClick();
 await settle();
 const next=h.render();
 assert.equal(h.calls[1].path,h.calls[2].path);
 assert.equal(next.select.props.value,id(11));
 assert.deepEqual(next.options.map(g=>g.value),[id(11),id(12)]);
 assert.notEqual(next.options[0].label,next.options[1].label);
 assert.match(next.options[0].label,/00000011/);
 await next.submit();
 assert.deepEqual(h.calls.at(-1).options.body,{giftId:id(11),expectedGiftVersion:3,expectedGrantVersion:6});
 assert.deepEqual(h.done,['Gift linked.']);
});

test('first-page failures are retryable and the final empty page is conclusive',async()=>{
 const h=fixture([new Error('network'),{gifts:[],nextCursor:null}]);
 await settle();
 const failed=h.render();
 assert.equal(text(failed.button),'Retry loading gifts');
 await failed.button.props.onClick();
 await settle();
 assert.match(h.render().blocked,/No eligible posted grant gifts/);
});

test('repeated requests cannot race, and closing the picker aborts a pending page',async()=>{
 let resolve;
 const pending=new Promise(done=>{resolve=done;});
 const h=fixture([{gifts:[gift(11)],nextCursor:'second'},pending]);
 await settle();
 const button=h.render().button;
 const loading=button.props.onClick();
 button.props.onClick();
 assert.equal(h.calls.length,2);
 h.close();
 assert.equal(h.calls[1].options.signal.aborted,true);
 resolve({gifts:[gift(13)],nextCursor:null});
 await loading;
 await settle();
 assert.deepEqual(h.render().options.map(item=>item.value),[id(11)]);
});

test('pledge payments cannot count again toward a grant, including on later pages',async()=>{
 const pledged=gift(11,{pledgeId:id(99)});
 const h=fixture([{gifts:[pledged],nextCursor:'second'},{gifts:[gift(12,{pledgeId:id(99)})],nextCursor:null}]);
 await settle();
 assert.deepEqual(h.render().options,[]);
 await h.render().button.props.onClick();
 await settle();
 assert.deepEqual(h.render().options,[]);
 assert.match(h.render().blocked,/pledge/i);
});

test('matching ID endings expand to full IDs, and revoked access removes prior choices',async()=>{
 const first=gift(11),second=gift(11,{giftId:'ff'+first.giftId.slice(2)});
 const h=fixture([{gifts:[first,second],nextCursor:'second'},Object.assign(new Error('denied'),{status:403})]);
 await settle();
 const loaded=h.render();
 assert.ok(loaded.options[0].label.endsWith(first.giftId));
 assert.ok(loaded.options[1].label.endsWith(second.giftId));
 loaded.select.props.onChange({target:{name:'giftId',value:first.giftId}});
 await loaded.button.props.onClick();
 await settle();
 const denied=h.render();
 assert.match(denied.blocked,/Fundraising must be readable/);
 assert.deepEqual(denied.options,[]);
 assert.equal(denied.button,undefined);
 await denied.submit();
 assert.equal(h.calls.length,2);
});

test('later pages cannot replace the reviewed amount or version before submission',async()=>{
 const reviewed=gift(11,{amountCents:1000,version:2}),changed=gift(11,{amountCents:1500,version:3});
 const h=fixture([{gifts:[reviewed],nextCursor:'more'},{gifts:[changed,gift(12)],nextCursor:null}]);
 await settle();
 const initial=h.render();
 initial.select.props.onChange({target:{name:'giftId',value:reviewed.giftId}});
 await initial.button.props.onClick();
 await settle();
 const ready=h.render();
 assert.equal(ready.options[0].label,initial.options[0].label);
 assert.equal(ready.select.props.value,reviewed.giftId);
 await ready.submit();
 assert.deepEqual(h.calls.at(-1).options.body,{giftId:id(11),expectedGiftVersion:2,expectedGrantVersion:6});
});

test('gifts exceeding the remaining award are explained and excluded while an exact fit remains selectable',async()=>{
 const h=fixture([{gifts:[gift(11,{amountCents:97501})],nextCursor:'more'},{gifts:[gift(12,{amountCents:97500})],nextCursor:null}]);
 await settle();
 const first=h.render();
 assert.deepEqual(first.options,[]);
 assert.match(first.copy,/exceed.*remaining award/i);
 assert.equal(text(first.button),'Load more gifts');
 await first.button.props.onClick();
 await settle();
 const ready=h.render();
 assert.equal(ready.blocked,null);
 assert.deepEqual(ready.options.map(item=>item.value),[id(12)]);
});

test('no remaining award prevents linking even if gifts exist, and a missing award is explained',async()=>{
 for(const amount of [2500,2000,null]){
  const h=fixture([{gifts:[gift(11)],nextCursor:'more'}],{award:amount});
  await settle();
  const view=h.render();
  assert.match(view.blocked,amount===null?/no award amount/i:/fully linked/i);
  assert.deepEqual(view.options,[]);
  assert.equal(view.button,undefined);
  await view.submit();
  assert.equal(h.calls.filter(item=>item.options.method==='POST').length,0);
 }
});

test('a rejected stale version offers a reload and prevents a second submit before review',async()=>{
 const h=fixture([{gifts:[gift(11)],nextCursor:null}],{conflict:true});
 await settle();
 h.render().select.props.onChange({target:{name:'giftId',value:id(11)}});
 await h.render().submit();
 const failed=h.render();
 assert.match(failed.blocked,/review/i);
 assert.equal(text(failed.reload),'Reload');
 await failed.submit();
 assert.equal(h.calls.filter(call=>call.options.method==='POST').length,1);
 failed.reload.props.onClick();
 assert.deepEqual(h.done,['reload']);
});

test('missing gift or grant versions cannot produce an unguarded write',async()=>{
 for(const unversioned of ['grant','gift']){
  const h=fixture([{gifts:[gift(11,{version:unversioned==='gift'?undefined:2})],nextCursor:null}],{grantVersion:unversioned==='grant'?null:6});
  await settle();
  const view=h.render();
  assert.ok(view.blocked);
  assert.deepEqual(view.options,[]);
  await view.submit();
  assert.equal(h.calls.filter(call=>call.options.method==='POST').length,0);
 }
});
