import {SIGN_IN_AGAIN,SIGN_IN_AGAIN_MESSAGE} from '../shared/signInAgain.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

function component(name,react=React){
 const entry=fileURLToPath(new URL('../src/production/'+name+'.jsx',import.meta.url));
 const built=buildSync({entryPoints:[entry],bundle:true,write:false,platform:'node',format:'cjs',loader:{'.css':'empty'},external:['react']});
 const module={exports:{}};
 new Function('require','module','exports',built.outputFiles[0].text)(id=>{assert.equal(id,'react');return react;},module,module.exports);
 return module.exports.default;
}
const header='external_ref,party_id,gift_date,amount_cents,currency,receipt_number,issue_date,receipt_status';
const issued={externalRef:'Gift-1',partyId:randomUUID(),giftDate:'2025-01-01',amountCents:101,currency:'USD',receiptNumber:'R-1',issueDate:'2025-01-03',receiptStatus:'issued'};
const voided={...issued,externalRef:'Gift-2',receiptNumber:'R-2',amountCents:205,receiptStatus:'voided'};
const source='\uFEFF'+header+'\r\n'+[issued,voided].map(row=>Object.values(row).map(cell=>'"'+cell+'"').join(',')).join('\r\n')+'\r\n';
const result={count:2,totalCents:306,currency:'USD',matchedCount:1,matchedCents:101,rows:[{...issued,issues:[]},{...voided,issues:['receipt_missing']}]};
const refused=status=>{throw Object.assign(new Error('private server details'),{status});};
function find(node,predicate){
 if(!React.isValidElement(node))return;
 if(predicate(node))return node;
 for(const child of React.Children.toArray(node.props.children)){const hit=find(child,predicate);if(hit)return hit;}
}
function setup(reply){
 let i=0;
 const state=[],calls=[];
 const Check=component('FundraisingReceiptCheck',{...React,
  useContext:context=>context._currentValue,
  useState(v){const k=i++;if(!(k in state))state[k]=v;return [state[k],n=>state[k]=typeof n==='function'?n(state[k]):n];},
  useRef(v){return state[i++]??={current:v};},useEffect(){}});
 const client={request:async(path,options)=>{calls.push({path,...options});return reply(calls.length);}};
 const render=()=>{i=0;return Check({client,currency:'USD',access:{canAdmin:true}});};
 const change=(name,target)=>find(render(),node=>node.props.name===name).props.onChange({target});
 const file=value=>change('receiptFile',{files:[new File([value],'receipts.csv')]});
 const count=value=>change('receiptCount',{value}),total=value=>change('receiptTotal',{value});
 file(source);count('2');total('306');
 return {calls,file,count,total,submit:()=>find(render(),n=>n.type==='form').props.onSubmit({preventDefault(){}}),
  close:()=>find(render(),n=>n.type==='details').props.onToggle({currentTarget:{open:false}}),html:()=>renderToStaticMarkup(render())};
}

test('receipt comparison is restricted to live admins and has its own downloadable template',()=>{
 const Import=component('FundraisingImport');
 for(const [canAdmin,synthetic,shown] of [[true,false,true],[false,false,false],[true,true,false]]){
  const html=renderToStaticMarkup(React.createElement(Import,{client:{synthetic},access:{canAdmin},currency:'USD'}));
  assert.equal(html.includes('Compare prior receipts'),shown);
  if(shown){
   assert.ok(html.includes(encodeURIComponent(header+'\r\n')));
   assert.match(html,/Expected receipt total \(cents\)/);
  }
 }
});
test('compares the exact UTF-8 source with independent totals and shows matched and exception cents',async()=>{
 const h=setup(()=>result);
 assert.equal(h.calls.length,0);await h.submit();assert.equal(h.calls.length,1);
 assert.equal(h.calls[0].path,'/fundraising/gift-imports/receipt-check');
 assert.equal(h.calls[0].method,'POST');assert.deepEqual(h.calls[0].body,{source,expectedCount:2,expectedCents:306});
 const html=h.html();
 for(const label of ['Source total including voided receipts · 2 · USD 3.06','Matched 1 · USD 1.01','Exceptions 1 · USD 2.05','No matching individual receipt',issued.partyId,'R-1','R-2','voided','issued','Gift-2'])assert.ok(html.includes(label),label);
 assert.doesNotMatch(html,/Post gifts|Issue receipt/);
 h.total('305');assert.doesNotMatch(h.html(),/Receipt comparison results|Gift-1/);
});
test('all reasons are actionable and multiple issues count once per exception',async()=>{
 const h=setup(()=>({...result,matchedCount:0,matchedCents:0,rows:[
  {...issued,issues:['missing_gift','number_conflict']},{...voided,issues:['donor_mismatch','gift_mismatch','receipt_mismatch']}]}));
 await h.submit();
 for(const label of ['Exceptions 2 · USD 3.06','No gift','another record','Donor ID','Gift details','Receipt details','policy'])assert.ok(h.html().includes(label),label);
});
test('refused files show local header, row count and cents diagnostics after a server refusal',async()=>{
 const h=setup(()=>refused(400));
 h.total('305');await h.submit();assert.match(h.html(),/Expected 305 cents, but the file totals 306 cents/);
 h.count('3');await h.submit();assert.match(h.html(),/Expected 3 receipts, but the file contains 2/);
 h.file(source.replace('party_id','other_id'));await h.submit();assert.match(h.html(),/header/);
 assert.equal(h.calls.length,3);assert.doesNotMatch(h.html(),/private server/);
});
test('out-of-range inputs, oversized files and invalid UTF-8 never reach the server',async()=>{
 const h=setup(()=>result);
 h.count('101');await h.submit();h.count('2');h.total('3.06');await h.submit();h.total('306');
 h.file('x'.repeat(65537));await h.submit();h.file(new Uint8Array([255]));await h.submit();
 assert.equal(h.calls.length,0);assert.match(h.html(),/role="alert"/);
});
test('wrong rows, unsupported reasons and inconsistent totals never show a match',async()=>{
 for(const patch of [{currency:'EUR'},{totalCents:307},{matchedCount:2},{matchedCents:205},
  {rows:result.rows.toReversed()},...['receiptNumber','externalRef','partyId','giftDate','amountCents','issueDate','receiptStatus','currency'].map(field=>({rows:[{...result.rows[0],[field]:'wrong'},result.rows[1]]})),
  {rows:[result.rows[0],{...voided,issues:['unknown']}]},{rows:[result.rows[0],{...voided,issues:['receipt_missing','receipt_missing']}]}]){
  const h=setup(()=>({...result,...patch}));await h.submit();assert.match(h.html(),/role="alert"/);assert.doesNotMatch(h.html(),/Receipt comparison results/);
 }
});
test('changing input or collapsing the disclosure cancels a delayed comparison',async()=>{
 for(const clear of [h=>h.count('1'),h=>h.close()]){
  let resolve;const delayed=new Promise(done=>{resolve=done;});
  const h=setup(()=>delayed);const pending=h.submit();await new Promise(done=>setImmediate(done));
  clear(h);resolve(result);await pending;assert.ok(h.calls[0].signal.aborted);assert.doesNotMatch(h.html(),/Receipt comparison results|role="alert"/);
 }
});
test('reauthentication failure clears previously visible results and hides server details',async()=>{
 const h=setup(n=>n===1?result:refused(403));await h.submit();assert.match(h.html(),/Receipt comparison results/);
 await h.submit();assert.match(h.html(),/Sign in again/);assert.doesNotMatch(h.html(),/private server|Gift-1|Receipt comparison results/);
});

const staleSignIn=()=>Object.assign(new Error(SIGN_IN_AGAIN_MESSAGE),{status:403,code:SIGN_IN_AGAIN});
test('a stale sign-in on the receipt comparison shows the shared sentence',async()=>{
 const h=setup(()=>{throw staleSignIn();});await h.submit();
 assert.ok(h.html().includes(SIGN_IN_AGAIN_MESSAGE));assert.doesNotMatch(h.html(),/owner or administrator/);
});
test('a stale sign-in on the gift import review shows the shared sentence',async()=>{
 let i=0;const state=[];
 const Import=component('FundraisingImport',{...React,
  useContext:context=>context._currentValue,
  useState(v){const k=i++;if(!(k in state))state[k]=v;return [state[k],n=>state[k]=typeof n==='function'?n(state[k]):n];},
  useRef(v){return state[i++]??={current:v};},useEffect(){},useMemo(fn){return fn();}});
 const client={request:async()=>{throw staleSignIn();}};
 const render=()=>{i=0;return Import({client,currency:'USD',access:{canAdmin:true}});};
 const change=(name,target)=>find(render(),node=>node.props.name===name).props.onChange({target});
 change('giftFile',{files:[new File(['external_ref\nA'],'gifts.csv')]});change('giftCount',{value:'1'});change('giftTotal',{value:'100'});
 await find(render(),n=>n.type==='form'&&n.props['aria-label']==='Gift import').props.onSubmit({preventDefault(){}});
 const html=renderToStaticMarkup(render());
 assert.ok(html.includes(SIGN_IN_AGAIN_MESSAGE),html);assert.doesNotMatch(html,/owner or administrator/);
});
