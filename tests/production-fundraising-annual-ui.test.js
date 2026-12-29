import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createFundraisingApi,fundraisingAccess} from '../src/production/fundraisingApi.js';
import {createSyntheticEvaluationClient,SYNTHETIC_BASELINE} from '../src/production/syntheticEvaluationClient.js';

const root=new URL('../',import.meta.url);
const source=path=>readFileSync(new URL(path,root),'utf8');
const flush=()=>new Promise(resolve=>setTimeout(resolve,0));

// Loaders and tree helpers: the same house pattern as tests/production-fundraising-ui.test.js.
function bundle(path,react=React){
  const result=buildSync({entryPoints:[fileURLToPath(new URL(path,root))],bundle:true,write:false,format:'cjs',platform:'node',external:['react'],loader:{'.css':'empty'},logLevel:'silent'});
  const module={exports:{}};
  new Function('require','module','exports',result.outputFiles[0].text)(id=>{if(id==='react')return react;throw new Error(`Unexpected require ${id}`);},module,module.exports);
  return module.exports;
}
function hookHarness(path){
  let index=0,state=[],effects=[];
  const mock={...React,
    useContext:context=>context._currentValue,
    useState(initial){const i=index++;if(!(i in state))state[i]=typeof initial==='function'?initial():initial;return [state[i],value=>{state[i]=typeof value==='function'?value(state[i]):value;}];},
    useRef(initial){const i=index++;return state[i]??=({current:initial});},
    useEffect(fn,deps){index++;effects.push({fn,deps});},
    useMemo(fn){index++;return fn();},
    useCallback(fn){index++;return fn;}
  };
  const exports=bundle(path,mock);
  return {exports,render(props,name='default'){index=0;effects=[];return exports[name](props);},effects:()=>effects};
}
const find=(node,predicate)=>{
  if(!node||typeof node!=='object')return null;
  if(predicate(node))return node;
  for(const child of React.Children.toArray(node.props?.children)){const match=find(child,predicate);if(match)return match;}
  return null;
};
const textOf=node=>typeof node==='string'||typeof node==='number'?String(node):React.Children.toArray(node?.props?.children).map(textOf).join('');
const buttonLabelled=(tree,label)=>find(tree,node=>node.type==='button'&&textOf(node).trim()===label);
const html=(Component,props)=>renderToStaticMarkup(React.createElement(Component,props));
const runEffects=async h=>{for(const effect of h.effects())effect.fn();await flush();};
const change=(tree,name,value)=>find(tree,node=>node.props?.name===name).props.onChange({target:{name,value,type:'text',checked:false}});
const formOf=(tree,label)=>find(tree,node=>node.type==='form'&&node.props['aria-label']===label);
const submit=async(tree,label)=>{await formOf(tree,label).props.onSubmit({preventDefault(){}});await flush();};
const refusal=(status,message,code='REQUEST_REFUSED')=>Object.assign(new Error(message),{status,code,name:'ProductionApiError'});
const queryOf=path=>Object.fromEntries(new URLSearchParams(path.split('?')[1]||''));
function stubClient(routes){
  const calls=[];
  return {calls,request:async(path,options={})=>{
    calls.push({path,method:options.method||'GET',body:options.body});
    const key=`${options.method||'GET'} ${path.split('?')[0]}`,handler=routes[key];
    if(!handler)throw Object.assign(new Error(`Unexpected ${key}`),{status:404});
    const value=typeof handler==='function'?handler(path,options):handler;
    if(value instanceof Error)throw value;
    return value;
  }};
}

// Fixtures shaped like the contract in docs/superpowers/plans/2026-12-11-annual-employee-receipts.md.
const ID=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const employee={partyId:ID(1),displayName:'Jamie Employee (Synthetic)',partyType:'person'};
const profile={profileVersion:1,organizationName:'Northstar Foundation',address:'1 Main Street',taxIdentifier:'00-0000000',signatureLabel:'Treasurer',customFooter:'Thank you.'};
const giftRows=[{giftId:ID(31),giftDate:'2026-03-31',amountCents:20010,currency:'USD'},{giftId:ID(32),giftDate:'2026-09-30',amountCents:30005,currency:'USD'}];
const snapshot={kind:'annual_employee',profile,recipient:{partyId:employee.partyId,displayName:employee.displayName},calendarYear:2026,currency:'USD',giftCount:2,totalCents:50015,
  gifts:giftRows.map(({giftId,giftDate,amountCents})=>({giftId,giftDate,amountCents})),preparedAt:'2026-12-01T10:00:00.000Z'};
const annual={annualReceiptId:ID(70),partyId:employee.partyId,partyName:employee.displayName,calendarYear:2026,currency:'USD',status:'prepared',receiptNumber:null,profileVersion:1,snapshot,
  snapshotSha256:'b'.repeat(64),monetaryCents:50015,giftCount:2,issueDate:null,priorReceiptId:null,voidReason:null,version:1,createdAt:'2026-12-01T10:00:00.000Z'};
const issued={...annual,annualReceiptId:ID(71),status:'issued',receiptNumber:'R-00000009',issueDate:'2026-12-05',version:2};
const voided={...annual,annualReceiptId:ID(72),status:'voided',receiptNumber:'R-00000008',voidReason:'Wrong employee',version:3};
const detailOf=(receipt,events=[])=>({...receipt,gifts:giftRows,events});
const core={code:'core',state:'enabled',capabilities:{read:true,write:true,export:true}};
const pack=(state,capabilities)=>({code:'fundraising',state,capabilities});
const modules=pack('enabled',{read:true,write:true,export:true});
const access=role=>fundraisingAccess([core,modules],role);
const suspended=fundraisingAccess([core,pack('suspended',{read:true,write:true,export:true})],'owner');
const sectionProps=(extra={})=>({client:stubClient({}),access:access('staff'),currency:'USD',locale:'en-US',today:'2026-12-11',hasProfile:true,onOpen(){},seed:{annualReceipts:[annual,issued,voided]},...extra});
const Section=bundle('src/production/FundraisingAnnualReceipts.jsx');

// ---------------------------------------------------------------------------------------------------------------
// Client calls.
// ---------------------------------------------------------------------------------------------------------------

test('the annual receipt client unwraps each route, sends the contract bodies and drops empty query values',async()=>{
  const preview={partyId:employee.partyId,calendarYear:2026,eligible:[{currency:'USD',giftCount:2,totalCents:50015}],blockers:[]};
  const client=stubClient({
    'GET /fundraising/annual-receipts/preview':preview,
    'GET /fundraising/annual-receipts':{annualReceipts:[annual],nextCursor:'c2'},
    [`GET /fundraising/annual-receipts/${annual.annualReceiptId}`]:{annualReceipt:detailOf(annual)},
    'POST /fundraising/annual-receipts':{annualReceipt:annual},
    [`POST /fundraising/annual-receipts/${annual.annualReceiptId}/issue`]:{annualReceipt:issued},
    [`POST /fundraising/annual-receipts/${annual.annualReceiptId}/void`]:{annualReceipt:voided},
    [`POST /fundraising/annual-receipts/${annual.annualReceiptId}/reissue`]:{annualReceipt:annual}
  }),api=createFundraisingApi(client);
  assert.deepEqual(await api.previewAnnualReceipt({partyId:employee.partyId,calendarYear:2026,currency:''}),preview);
  assert.deepEqual(queryOf(client.calls[0].path),{partyId:employee.partyId,calendarYear:'2026'},'an empty currency is not sent');
  const page=await api.listAnnualReceipts({status:'prepared',partyId:'',limit:100});
  assert.deepEqual([page.annualReceipts.length,page.nextCursor],[1,'c2']);assert.deepEqual(queryOf(client.calls[1].path),{status:'prepared',limit:'100'});
  assert.equal((await api.getAnnualReceipt(annual.annualReceiptId)).gifts.length,2);
  assert.equal((await api.prepareAnnualReceipt({partyId:employee.partyId,calendarYear:2026,currency:'USD',profileVersion:1})).annualReceiptId,annual.annualReceiptId);
  assert.deepEqual(client.calls[3].body,{partyId:employee.partyId,calendarYear:2026,currency:'USD',profileVersion:1});
  assert.equal((await api.issueAnnualReceipt(annual.annualReceiptId,{expectedVersion:1})).status,'issued');
  assert.equal((await api.voidAnnualReceipt(annual.annualReceiptId,{expectedVersion:2,reason:'x'})).status,'voided');
  assert.equal((await api.reissueAnnualReceipt(annual.annualReceiptId,{expectedVersion:3,reason:'x',profileVersion:1})).status,'prepared');
  assert.deepEqual(client.calls.slice(4).map(call=>call.method),['POST','POST','POST']);
});

test('the client tolerates a wrapped preview body, a missing list and a missing partyName',async()=>{
  const wrapped=createFundraisingApi(stubClient({'GET /fundraising/annual-receipts/preview':{preview:{partyId:ID(1),calendarYear:2026,eligible:[],blockers:[]}},'GET /fundraising/annual-receipts':{}}));
  assert.deepEqual((await wrapped.previewAnnualReceipt({partyId:ID(1),calendarYear:2026})).eligible,[]);
  assert.deepEqual(await wrapped.listAnnualReceipts({}),{annualReceipts:[],nextCursor:null});
  const {partyName,...nameless}=annual;
  assert.match(html(Section.default,sectionProps({seed:{annualReceipts:[nameless]}})),/Employee/);
});

// ---------------------------------------------------------------------------------------------------------------
// Form validation and the section markup.
// ---------------------------------------------------------------------------------------------------------------

test('the check form needs an employee, a real year that is not in the future, and a three letter currency when given',()=>{
  const {validateAnnualForm}=Section,ok={party:employee,calendarYear:'2026',currency:''};
  assert.deepEqual(validateAnnualForm(ok,2026),{ok:true,errors:{},values:{partyId:employee.partyId,calendarYear:2026,currency:''}});
  assert.equal(validateAnnualForm({...ok,currency:'usd'},2026).values.currency,'USD');
  assert.match(validateAnnualForm({...ok,party:null},2026).errors.party,/Choose the employee/);
  for(const year of ['','abc','1899','2027','20x6','12345','-2026'])assert.match(validateAnnualForm({...ok,calendarYear:year},2026).errors.calendarYear,/year/i,year);
  assert.equal(validateAnnualForm({...ok,calendarYear:'1900'},2026).ok,true);
  for(const currency of ['US','USDD','12$'])assert.match(validateAnnualForm({...ok,currency},2026).errors.currency,/three letters/i,currency);
});

test('staff see the check form, the register with text statuses and exact money; nothing is prepared until checked',()=>{
  const markup=html(Section.default,sectionProps());
  assert.match(markup,/<h2[^>]*>Annual employee receipts<\/h2>/);assert.match(markup,/Check eligible gifts/);assert.match(markup,/Employee/);assert.match(markup,/Calendar year/);assert.match(markup,/Currency/);
  assert.match(markup,/<button[^>]*disabled=""[^>]*>Prepare annual receipt</);
  assert.match(markup,/<caption>Annual employee receipt register<\/caption>/);assert.match(markup,/<th scope="col">Employee<\/th>/);assert.match(markup,/<th scope="col">Year<\/th>/);
  assert.match(markup,/Not issued/);assert.match(markup,/R-00000009/);assert.match(markup,/\$500\.15/);assert.match(markup,/Prepared<\/span>/);assert.match(markup,/Issued<\/span>/);assert.match(markup,/Voided<\/span>/);
  assert.match(markup,/Jamie Employee \(Synthetic\)/);assert.match(markup,/aria-label="View annual receipt for Jamie Employee \(Synthetic\), 2026"/);
  assert.match(markup,/value="2026"/,'the year defaults to the current year');
});

test('viewers and a suspended pack can read the register but get no form and no write control',()=>{
  for(const readOnly of [access('viewer'),suspended]){
    const markup=html(Section.default,sectionProps({access:readOnly}));
    assert.doesNotMatch(markup,/Check eligible gifts|Prepare annual receipt|Check annual receipt gifts/);assert.match(markup,/R-00000009/);assert.match(markup,/cannot be prepared/i);
  }
});

test('no approved profile disables preparing and says why; an empty register and a loading register are honest',()=>{
  const none=html(Section.default,sectionProps({hasProfile:false}));
  assert.match(none,/approved receipt profile/i);assert.match(none,/<button[^>]*disabled=""[^>]*>Prepare annual receipt</);
  assert.match(html(Section.default,sectionProps({seed:{annualReceipts:[]}})),/No annual receipts yet/);
  assert.match(html(Section.default,sectionProps({seed:undefined})),/Opening annual receipts/);
});

// ---------------------------------------------------------------------------------------------------------------
// Behaviour: check, blockers, prepare gating, stale previews, 409.
// ---------------------------------------------------------------------------------------------------------------

const previewRoute=body=>stubClient({'GET /fundraising/annual-receipts/preview':body});
const fill=(h,props,{party=employee,year='2026',currency=''}={})=>{
  let tree=h.render(props);
  find(tree,node=>node.props?.inputId==='fr-annual-party').props.onChange(party);tree=h.render(props);
  change(tree,'calendarYear',year);tree=h.render(props);change(tree,'currency',currency);return h.render(props);
};

test('checking eligible gifts sends the employee, year and currency, then lists the exact count and total',async()=>{
  const client=previewRoute({partyId:employee.partyId,calendarYear:2026,eligible:[{currency:'USD',giftCount:2,totalCents:50015}],blockers:[]}),h=hookHarness('src/production/FundraisingAnnualReceipts.jsx'),props=sectionProps({client});
  let tree=fill(h,props);await submit(tree,'Check annual receipt gifts');tree=h.render(props);
  assert.deepEqual(queryOf(client.calls[0].path),{partyId:employee.partyId,calendarYear:'2026'});
  const text=textOf(find(tree,node=>node.props?.id==='fr-annual-preview'));
  assert.match(text,/2/);assert.match(text,/\$500\.15/);assert.match(text,/USD/);
  assert.equal(find(tree,node=>node.props?.id==='fr-annual-preview').props.role,'status');
  assert.equal(buttonLabelled(tree,'Prepare annual receipt').props.disabled,false);
});

test('an invalid year or no employee never calls the server and flags the first invalid control',async()=>{
  const client=previewRoute({}),h=hookHarness('src/production/FundraisingAnnualReceipts.jsx'),props=sectionProps({client});
  let tree=h.render(props);await submit(tree,'Check annual receipt gifts');tree=h.render(props);
  assert.equal(client.calls.length,0);assert.match(find(tree,node=>node.props?.inputId==='fr-annual-party').props.error,/Choose the employee/);
  tree=fill(h,props,{year:'2031'});await submit(tree,'Check annual receipt gifts');tree=h.render(props);
  assert.equal(client.calls.length,0);assert.equal(find(tree,node=>node.props?.name==='calendarYear').props['aria-invalid'],'true');
});

test('blockers are shown as text and keep Prepare disabled',async()=>{
  const client=previewRoute({partyId:employee.partyId,calendarYear:2026,eligible:[{currency:'USD',giftCount:2,totalCents:50015}],
      blockers:[{code:'ANNUAL_RECEIPT_ISSUED',message:'An annual receipt is already issued for this year; void it first.'}]}),h=hookHarness('src/production/FundraisingAnnualReceipts.jsx'),props=sectionProps({client});
  let tree=fill(h,props);await submit(tree,'Check annual receipt gifts');tree=h.render(props);
  assert.match(textOf(tree),/already issued for this year; void it first\./);assert.equal(buttonLabelled(tree,'Prepare annual receipt').props.disabled,true);
});

test('several currencies need one chosen before preparing; an empty answer says nothing is eligible',async()=>{
  const many={partyId:employee.partyId,calendarYear:2026,eligible:[{currency:'EUR',giftCount:1,totalCents:1000},{currency:'USD',giftCount:2,totalCents:50015}],blockers:[]};
  const client=previewRoute(many),h=hookHarness('src/production/FundraisingAnnualReceipts.jsx'),props=sectionProps({client});
  let tree=fill(h,props);await submit(tree,'Check annual receipt gifts');tree=h.render(props);
  assert.match(textOf(tree),/€10\.00/);assert.match(textOf(tree),/\$500\.15/);assert.match(textOf(tree),/Enter one currency/);assert.equal(buttonLabelled(tree,'Prepare annual receipt').props.disabled,true);
  const chosen=stubClient({'GET /fundraising/annual-receipts/preview':{...many,eligible:[many.eligible[1]]}}),h2=hookHarness('src/production/FundraisingAnnualReceipts.jsx'),props2=sectionProps({client:chosen});
  tree=fill(h2,props2,{currency:'usd'});await submit(tree,'Check annual receipt gifts');tree=h2.render(props2);
  assert.equal(queryOf(chosen.calls[0].path).currency,'USD');assert.equal(buttonLabelled(tree,'Prepare annual receipt').props.disabled,false);
  const empty=previewRoute({partyId:employee.partyId,calendarYear:2026,eligible:[],blockers:[]}),h3=hookHarness('src/production/FundraisingAnnualReceipts.jsx'),props3=sectionProps({client:empty});
  tree=fill(h3,props3);await submit(tree,'Check annual receipt gifts');tree=h3.render(props3);
  assert.match(textOf(tree),/No eligible gifts/);assert.equal(buttonLabelled(tree,'Prepare annual receipt').props.disabled,true);
});

test('changing the year after a check discards the stale answer so Prepare cannot use it',async()=>{
  const client=previewRoute({partyId:employee.partyId,calendarYear:2026,eligible:[{currency:'USD',giftCount:2,totalCents:50015}],blockers:[]}),h=hookHarness('src/production/FundraisingAnnualReceipts.jsx'),props=sectionProps({client});
  let tree=fill(h,props);await submit(tree,'Check annual receipt gifts');tree=h.render(props);assert.equal(buttonLabelled(tree,'Prepare annual receipt').props.disabled,false);
  change(tree,'calendarYear','2025');tree=h.render(props);
  assert.equal(buttonLabelled(tree,'Prepare annual receipt').props.disabled,true);assert.doesNotMatch(textOf(find(tree,node=>node.props?.id==='fr-annual-preview')),/\$500\.15/);
});

test('a conflict while checking says to reload and offers a reload that checks again; other refusals do not',async()=>{
  const h=hookHarness('src/production/FundraisingAnnualReceipts.jsx');
  let calls=0;const client=stubClient({'GET /fundraising/annual-receipts/preview':()=>(++calls===1?refusal(409,'Conflict','CONFLICT'):{partyId:employee.partyId,calendarYear:2026,eligible:[],blockers:[]})}),props=sectionProps({client});
  let tree=fill(h,props);await submit(tree,'Check annual receipt gifts');tree=h.render(props);
  const alert=find(tree,node=>node.props?.role==='alert');assert.match(textOf(alert),/This record changed or conflicts; reload/);
  await buttonLabelled(alert,'Reload').props.onClick();await flush();tree=h.render(props);
  assert.equal(calls,2);assert.equal(find(tree,node=>node.props?.role==='alert'),null);
  const denied=stubClient({'GET /fundraising/annual-receipts/preview':refusal(403,'An authorized fundraising read role is required.')}),h2=hookHarness('src/production/FundraisingAnnualReceipts.jsx'),props2=sectionProps({client:denied});
  tree=fill(h2,props2);await submit(tree,'Check annual receipt gifts');tree=h2.render(props2);
  const refused=find(tree,node=>node.props?.role==='alert');assert.match(textOf(refused),/You do not have access/);assert.equal(buttonLabelled(refused,'Reload'),null);
});

test('the register status filter sends status and the register offers more when the server has a cursor',async()=>{
  const client=stubClient({'GET /fundraising/annual-receipts':path=>queryOf(path).cursor?{annualReceipts:[voided]}:{annualReceipts:[annual],nextCursor:'c2'}}),h=hookHarness('src/production/FundraisingAnnualReceipts.jsx');
  const props=sectionProps({client,seed:undefined});
  h.render(props);await runEffects(h);let tree=h.render(props);
  assert.deepEqual(queryOf(client.calls[0].path),{limit:'100'});
  await buttonLabelled(tree,'Load more annual receipts').props.onClick();tree=h.render(props);
  assert.equal(queryOf(client.calls.at(-1).path).cursor,'c2');assert.match(textOf(tree),/Voided/);assert.equal(buttonLabelled(tree,'Load more annual receipts'),null);
  find(tree,node=>node.props?.name==='status').props.onChange({target:{name:'status',value:'issued'}});h.render(props);await runEffects(h);
  assert.equal(queryOf(client.calls.at(-1).path).status,'issued');
});

test('Prepare opens a confirmation dialog for exactly the checked employee, year and currency',async()=>{
  const client=previewRoute({partyId:employee.partyId,calendarYear:2026,eligible:[{currency:'USD',giftCount:2,totalCents:50015}],blockers:[]}),h=hookHarness('src/production/FundraisingAnnualReceipts.jsx'),props=sectionProps({client});
  let tree=fill(h,props);await submit(tree,'Check annual receipt gifts');tree=h.render(props);
  buttonLabelled(tree,'Prepare annual receipt').props.onClick();tree=h.render(props);
  const dialog=find(tree,node=>node.type?.name==='AnnualReceiptPrepareDialog');
  assert.ok(dialog);assert.deepEqual([dialog.props.request.partyId,dialog.props.request.calendarYear,dialog.props.request.currency,dialog.props.request.giftCount,dialog.props.request.totalCents],[employee.partyId,2026,'USD',2,50015]);
});

// ---------------------------------------------------------------------------------------------------------------
// Dialogs.
// ---------------------------------------------------------------------------------------------------------------

const dialogFile='src/production/FundraisingAnnualReceiptDialogs.jsx';

test('preparing sends the approved profile version with the checked request and returns the new receipt',async()=>{
  const client=stubClient({'GET /fundraising/receipt-profile':{profile},'POST /fundraising/annual-receipts':{annualReceipt:annual}}),done=[],h=hookHarness(dialogFile);
  const props={client,request:{partyId:employee.partyId,partyName:employee.displayName,calendarYear:2026,currency:'USD',giftCount:2,totalCents:50015},locale:'en-US',onDone:value=>done.push(value),onClose(){},onReload(){}};
  h.render(props,'AnnualReceiptPrepareDialog');await runEffects(h);
  const dialog=h.render(props,'AnnualReceiptPrepareDialog');
  assert.equal(dialog.props.title,'Prepare annual receipt');assert.match(dialog.props.description,/version 1/);assert.match(dialog.props.description,/\$500\.15/);assert.match(dialog.props.description,/2026/);
  await dialog.props.onSubmit({});
  assert.deepEqual(client.calls.at(-1).body,{partyId:employee.partyId,calendarYear:2026,currency:'USD',profileVersion:1});assert.equal(done[0].annualReceiptId,annual.annualReceiptId);
  const missing=hookHarness(dialogFile),noProfile=stubClient({'GET /fundraising/receipt-profile':{profile:null}}),p2={...props,client:noProfile};
  missing.render(p2,'AnnualReceiptPrepareDialog');await runEffects(missing);
  assert.match(textOf(missing.render(p2,'AnnualReceiptPrepareDialog')),/must approve a receipt profile/);
});

test('issuing needs print and hand-sign confirmations, caps the date at today, and sends the preparation digest',async()=>{
  const client=stubClient({[`POST /fundraising/annual-receipts/${annual.annualReceiptId}/issue`]:{annualReceipt:issued}}),done=[];
  const dialog=hookHarness(dialogFile).render({client,receipt:detailOf(annual),today:'2026-12-11',onDone:value=>done.push(value),onClose(){}},'AnnualReceiptIssueDialog');
  assert.equal(dialog.props.title,'Issue annual receipt');
  const fields=Object.fromEntries(dialog.props.fields.map(spec=>[spec.name,spec]));
  assert.deepEqual([fields.issueDate.min,fields.issueDate.max,fields.issueDate.required],['2026-09-30','2026-12-11',true]);
  assert.ok(fields.printed.mustBeTrue&&fields.handSigned.mustBeTrue);
  await dialog.props.onSubmit({issueDate:'2026-12-11',printed:true,handSigned:true});
  assert.deepEqual(client.calls[0].body,{expectedVersion:1,preparationDigest:'b'.repeat(64),channel:'print',printed:true,handSigned:true,issueDate:'2026-12-11'});
  assert.equal(done[0].receiptNumber,'R-00000009');
});

test('void and replace send the version and a required reason; replacing also pins the approved profile version',async()=>{
  const client=stubClient({[`POST /fundraising/annual-receipts/${issued.annualReceiptId}/void`]:{annualReceipt:voided},[`POST /fundraising/annual-receipts/${voided.annualReceiptId}/reissue`]:{annualReceipt:annual},
    'GET /fundraising/receipt-profile':{profile:{...profile,profileVersion:4}}}),done=[];
  const voidDialog=hookHarness(dialogFile).render({client,receipt:issued,onDone:value=>done.push(value),onClose(){}},'AnnualReceiptVoidDialog');
  assert.equal(voidDialog.props.title,'Void annual receipt');assert.equal(voidDialog.props.fields.find(spec=>spec.name==='reason').required,true);
  await voidDialog.props.onSubmit({reason:'Wrong employee'});
  assert.deepEqual(client.calls[0].body,{expectedVersion:2,reason:'Wrong employee'});
  const h=hookHarness(dialogFile),props={client,receipt:voided,onDone:value=>done.push(value),onClose(){},onReload(){}};
  h.render(props,'AnnualReceiptReplaceDialog');await runEffects(h);
  const replace=h.render(props,'AnnualReceiptReplaceDialog');
  assert.equal(replace.props.title,'Prepare replacement annual receipt');assert.equal(replace.props.fields.find(spec=>spec.name==='reason').required,true);
  await replace.props.onSubmit({reason:'Corrected employee'});
  assert.deepEqual(client.calls.at(-1).body,{expectedVersion:3,reason:'Corrected employee',profileVersion:4});assert.equal(done.length,2);
});

// ---------------------------------------------------------------------------------------------------------------
// Print view and detail.
// ---------------------------------------------------------------------------------------------------------------

test('the annual print view shows the recipient, year, every gift, an exact total and the digest, read-only',()=>{
  const {default:PrintView}=bundle('src/production/AnnualReceiptPrintView.jsx'),prepared=html(PrintView,{receipt:annual,locale:'en-US'});
  for(const expected of [/Northstar Foundation/,/Jamie Employee \(Synthetic\)/,/Calendar year/,/2026/,/Prepared, not yet issued/,/<caption>Gifts received in 2026<\/caption>/,/<th scope="col">Gift date<\/th>/,/<th scope="col">Amount<\/th>/,
    /2026-03-31/,/\$200\.10/,/2026-09-30/,/\$300\.05/,/<th scope="row">Total<\/th>/,/\$500\.15/,/Treasurer/,/Print receipt/,/Profile version 1/,new RegExp('b'.repeat(64))])assert.match(prepared,expected);
  assert.doesNotMatch(prepared,/<input|<textarea|<select|contenteditable/);
  assert.match(html(PrintView,{receipt:issued,locale:'en-US'}),/Receipt R-00000009 · issued 2026-12-05/);
  const gone=html(PrintView,{receipt:voided,locale:'en-US'});assert.match(gone,/Voided/);assert.match(gone,/must not be used/);assert.match(gone,/Wrong employee/);
  assert.match(html(PrintView,{receipt:{...annual,snapshot:null}}),/no stored snapshot/);
  assert.match(html(PrintView,{receipt:{...annual,snapshot:{...snapshot,currency:'EUR'}},locale:'en-US'}),/€500\.15/,'the currency comes from the frozen snapshot');
});

const Detail=bundle('src/production/FundraisingAnnualReceipts.jsx').AnnualReceiptDetail;
const event={eventId:ID(80),action:'receipt.prepared',actorIdentityId:ID(2),details:{receiptKind:'annual'},at:'2026-12-01T10:00:00.000Z'};
const detailProps=(receipt,extra={})=>({client:stubClient({}),access:access('staff'),locale:'en-US',today:'2026-12-11',annualReceiptId:receipt.annualReceiptId,seed:detailOf(receipt,[event]),onBack(){},onOpen(){},...extra});

test('the detail offers issue and void for prepared, void for issued, replace for voided, and nothing to viewers',()=>{
  const prepared=html(Detail,detailProps(annual));
  assert.match(prepared,/>Issue annual receipt</);assert.match(prepared,/>Void annual receipt</);assert.match(prepared,/Back to annual receipts/);assert.match(prepared,/<caption>Receipt history<\/caption>/);assert.match(prepared,/Prepared/);
  const done=html(Detail,detailProps(issued));assert.doesNotMatch(done,/>Issue annual receipt</);assert.match(done,/>Void annual receipt</);
  const replace=html(Detail,detailProps(voided));assert.match(replace,/>Prepare replacement annual receipt</);assert.doesNotMatch(replace,/>Void annual receipt</);
  for(const readOnly of [access('viewer'),suspended]){
    const markup=html(Detail,detailProps(annual,{access:readOnly}));
    assert.doesNotMatch(markup,/>Issue annual receipt<|>Void annual receipt<|>Prepare replacement annual receipt</);assert.match(markup,/Print receipt/);
  }
  assert.match(html(Detail,detailProps(annual,{seed:undefined})),/Opening annual receipt/);
  assert.match(prepared,/<td>Dec 1, 2026, 10:00 AM UTC<\/td>/);
  assert.match(html(Detail,detailProps(annual,{access:{...access('staff'),timeZone:'Asia/Riyadh'}})),/<td>Dec 1, 2026, 1:00 PM Asia\/Riyadh<\/td>/);
});

test('a detail action opens its dialog; finishing a replace opens the new receipt and finishing an issue reloads',async()=>{
  const opened=[],h=hookHarness('src/production/FundraisingAnnualReceipts.jsx'),props=detailProps(voided,{onOpen:id=>opened.push(id),client:stubClient({'GET /fundraising/receipt-profile':{profile}})});
  let tree=h.render(props,'AnnualReceiptDetail');buttonLabelled(tree,'Prepare replacement annual receipt').props.onClick();tree=h.render(props,'AnnualReceiptDetail');
  const dialog=find(tree,node=>node.type?.name==='AnnualReceiptReplaceDialog');assert.ok(dialog);
  dialog.props.onDone({...annual,annualReceiptId:ID(99)});assert.deepEqual(opened,[ID(99)]);
  const issueProps=detailProps(annual),h2=hookHarness('src/production/FundraisingAnnualReceipts.jsx');tree=h2.render(issueProps,'AnnualReceiptDetail');
  buttonLabelled(tree,'Issue annual receipt').props.onClick();tree=h2.render(issueProps,'AnnualReceiptDetail');
  assert.ok(find(tree,node=>node.type?.name==='AnnualReceiptIssueDialog'));
});

test('the receipts tab mounts the annual section and the annual detail replaces the register',()=>{
  const {default:FundraisingWorkspace}=bundle('src/production/FundraisingWorkspace.jsx');
  const seed={settings:{configured:true,baseCurrency:'USD',fiscalYearStartMonth:7,version:1},reference:{campaigns:[],designations:[]},receipts:[],profile,annualReceipts:[annual]};
  const markup=html(FundraisingWorkspace,{client:stubClient({}),modules:[core,modules],role:'staff',seed,initialTab:'receipts',locale:'en-US'});
  assert.match(markup,/<h2[^>]*>Receipts<\/h2>/);assert.match(markup,/Annual employee receipts/);assert.match(markup,/Annual employee receipt register/);
  const viewer=html(FundraisingWorkspace,{client:stubClient({}),modules:[core,modules],role:'viewer',seed,initialTab:'receipts',locale:'en-US'});
  assert.doesNotMatch(viewer,/Check eligible gifts|Prepare annual receipt/);
});

// ---------------------------------------------------------------------------------------------------------------
// Synthetic evaluation: deterministic, "(Synthetic)" names, read-only.
// ---------------------------------------------------------------------------------------------------------------

test('synthetic evaluation answers annual receipts offline with one prepared and one issued receipt that agree with the gifts',async()=>{
  const original=global.fetch;let fetched=0;global.fetch=()=>{fetched++;throw new Error('network is off');};
  try{
    const client=createSyntheticEvaluationClient(),api=createFundraisingApi(client),{annualReceipts}=await api.listAnnualReceipts({limit:100});
    assert.deepEqual(annualReceipts.map(item=>item.status).sort(),['issued','prepared']);
    assert.deepEqual(await createFundraisingApi(createSyntheticEvaluationClient()).listAnnualReceipts({limit:100}),{annualReceipts,nextCursor:null},'two clients return identical data');
    assert.deepEqual((await api.listAnnualReceipts({status:'issued'})).annualReceipts.map(item=>item.status),['issued']);
    const register=(await api.listGifts({limit:100})).gifts;
    for(const item of annualReceipts){
      assert.match(item.partyName,/\(Synthetic\)/);assert.equal(SYNTHETIC_BASELINE.parties.find(party=>party.partyId===item.partyId).partyType,'person');
      const detail=await api.getAnnualReceipt(item.annualReceiptId);
      assert.equal(detail.gifts.length,detail.giftCount);assert.equal(detail.gifts.reduce((sum,row)=>sum+row.amountCents,0),detail.monetaryCents);assert.equal(detail.snapshot.totalCents,detail.monetaryCents);
      assert.match(detail.snapshotSha256,/^[0-9a-f]{64}$/);assert.match(detail.snapshot.profile.organizationName,/Synthetic/);assert.ok(detail.events.length>=1);
      for(const row of detail.gifts){
        const match=register.find(entry=>entry.giftId===row.giftId);
        assert.ok(match,'every annual gift is in the synthetic gift register');
        assert.deepEqual([match.partyId,match.giftType,match.paymentMethod,match.giftDate.slice(0,4),match.amountCents],[item.partyId,'employee_giving','payroll',String(item.calendarYear),row.amountCents]);
      }
    }
    assert.match(annualReceipts.find(item=>item.status==='issued').receiptNumber,/^SYN-/);assert.equal(annualReceipts.find(item=>item.status==='prepared').receiptNumber,null);
    const issuedOne=annualReceipts.find(item=>item.status==='issued'),blocked=await api.previewAnnualReceipt({partyId:issuedOne.partyId,calendarYear:issuedOne.calendarYear,currency:'USD'});
    assert.deepEqual(blocked.eligible.map(row=>[row.currency,row.giftCount,row.totalCents]),[['USD',issuedOne.giftCount,issuedOne.monetaryCents]]);assert.ok(blocked.blockers.length>=1);
    const none=await api.previewAnnualReceipt({partyId:SYNTHETIC_BASELINE.parties[0].partyId,calendarYear:2026});assert.deepEqual(none.eligible,[]);assert.ok(none.blockers.length>=1);
    await assert.rejects(()=>api.getAnnualReceipt(ID(404)),error=>error.status===404);
    assert.equal(fetched,0);
  }finally{global.fetch=original;}
});

test('every synthetic annual receipt write is refused with 403 MODULE_READ_ONLY',async()=>{
  const client=createSyntheticEvaluationClient(),api=createFundraisingApi(client),read=error=>error.status===403&&error.code==='MODULE_READ_ONLY';
  const id=(await api.listAnnualReceipts({})).annualReceipts[0].annualReceiptId;
  await assert.rejects(()=>api.prepareAnnualReceipt({partyId:ID(1),calendarYear:2026,profileVersion:1}),read);
  await assert.rejects(()=>api.issueAnnualReceipt(id,{expectedVersion:1}),read);
  await assert.rejects(()=>api.voidAnnualReceipt(id,{expectedVersion:1,reason:'x'}),read);
  await assert.rejects(()=>api.reissueAnnualReceipt(id,{expectedVersion:1,reason:'x',profileVersion:1}),read);
});

// ---------------------------------------------------------------------------------------------------------------
// Source hygiene.
// ---------------------------------------------------------------------------------------------------------------

test('the annual receipt sources keep money exact, use the injected client only and stay dense but readable',()=>{
  for(const file of ['FundraisingAnnualReceipts.jsx','FundraisingAnnualReceiptDialogs.jsx','AnnualReceiptPrintView.jsx']){
    const text=source(`src/production/${file}`);
    assert.doesNotMatch(text,/dangerouslySetInnerHTML|\.innerHTML\s*=|localStorage|sessionStorage/,file);
    assert.doesNotMatch(text,/window\.(confirm|alert|prompt)|\b(?<![.\w])(confirm|alert|prompt)\(/,file);
    assert.doesNotMatch(text,/parseFloat|toFixed|Math\.round|\*\s*100\b|\/\s*100\b/,`${file} must not do float money maths`);
    assert.doesNotMatch(text,/\bfetch\(|XMLHttpRequest|sendBeacon|EventSource|WebSocket/,`${file} must use the injected client only`);
    assert.ok(text.split('\n').every(line=>line.length<=240),`${file} has an overlong line`);
  }
  const css=source('src/production/production.css');
  assert.match(css,/\.fr-annual/);
});

test('a superseded annual draft offers void but not issue',()=>{
  const under=version=>({...annual,snapshot:{...snapshot,policy:{version,wording:'Synthetic words.'}}}),policy={policy:{policyVersion:2},history:[]};
  const stale=html(Detail,detailProps(under(1),{policy}));
  assert.doesNotMatch(stale,/>Issue annual receipt</);assert.match(stale,/>Void annual receipt</);assert.match(stale,/Superseded\./);assert.match(stale,/Void this draft, then prepare its replacement/);
  const current=html(Detail,detailProps(under(2),{policy}));
  assert.match(current,/>Issue annual receipt</);assert.doesNotMatch(current,/Superseded/);
});
