import {wordingModules} from './wording-test-support.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {buildSync,transformSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {
  MAX_MONEY_CENTS,allocationRemainder,centsToDecimal,formatMoney,parseMoneyToCents,sumCents
} from '../src/production/fundraisingMoney.js';

const root=new URL('../',import.meta.url);
const flush=()=>new Promise(resolve=>setTimeout(resolve,0));

// ---------------------------------------------------------------------------------------------------------------
// Money helpers: exact decimal text to integer cents, no floating point anywhere.
// ---------------------------------------------------------------------------------------------------------------

test('money parsing is exact decimal arithmetic where float multiplication would drift',()=>{
  // 1.15*100, 4.35*100 and 0.1+0.2 are all wrong in IEEE-754; the parser must never go through a float.
  for(const [text,cents] of [['0.1',10],['0.2',20],['0.3',30],['1.15',115],['4.35',435],['19.99',1999],['1.1',110],['0.07',7],['007.50',750],[' 12.50 ',1250],['12',1200]]){
    const result=parseMoneyToCents(text);
    assert.deepEqual([text,result.ok,result.cents],[text,true,cents]);
  }
  assert.equal(parseMoneyToCents('0.1').cents+parseMoneyToCents('0.2').cents,parseMoneyToCents('0.3').cents);
});

test('money parsing handles the largest allowed value exactly and refuses anything above it',()=>{
  assert.equal(MAX_MONEY_CENTS,1_000_000_000_000);
  assert.equal(parseMoneyToCents('10000000000.00').cents,MAX_MONEY_CENTS);
  assert.equal(parseMoneyToCents('9999999999.99').cents,999_999_999_999);
  for(const text of ['10000000000.01','90071992547409.93','99999999999999999999999.99']){
    const result=parseMoneyToCents(text);
    assert.equal(result.ok,false,text);assert.match(result.message,/too large/i);
  }
});

test('money parsing rejects three decimals, negatives, exponents, separators and every non-decimal form',()=>{
  const bad=['1.234','0.001','-1','-0.50','+5','1e3','1E3','0x10','1,000','1,00','.5','5.','1.2.3','abc','','   ','1 000','$5','5 USD','Infinity','NaN','٣'];
  for(const text of bad){const result=parseMoneyToCents(text);assert.equal(result.ok,false,`${JSON.stringify(text)} must be rejected`);assert.ok(result.message.length>5);}
  assert.match(parseMoneyToCents('1.234').message,/two decimal/i);
  assert.match(parseMoneyToCents('-1').message,/negative/i);
  assert.match(parseMoneyToCents('1e3').message,/digits/i);
  assert.equal(parseMoneyToCents('0').ok,false);
  assert.equal(parseMoneyToCents('0.00').ok,false);
  assert.deepEqual(parseMoneyToCents('0.00',{allowZero:true}),{ok:true,cents:0});
});

test('cents render as exact decimal text and format with the tenant currency',()=>{
  assert.equal(centsToDecimal(5),'0.05');assert.equal(centsToDecimal(100),'1.00');assert.equal(centsToDecimal(-5),'-0.05');
  assert.equal(centsToDecimal(MAX_MONEY_CENTS),'10000000000.00');assert.equal(centsToDecimal(Number.MAX_SAFE_INTEGER),'90071992547409.91');
  assert.throws(()=>centsToDecimal(1.5),RangeError);assert.throws(()=>centsToDecimal(Number.MAX_SAFE_INTEGER+2),RangeError);
  assert.equal(formatMoney(123456,'USD','en-US'),'$1,234.56');assert.equal(formatMoney(1,'USD','en-US'),'$0.01');
  assert.equal(formatMoney(999_999_999_999,'USD','en-US'),'$9,999,999,999.99');assert.equal(formatMoney(1050,'EUR','en-US'),'€10.50');
  assert.equal(formatMoney(0,'USD','en-US'),'$0.00');assert.equal(formatMoney(-500,'USD','en-US'),'-$5.00');
  for(const value of [null,undefined,'12',1.5,NaN])assert.equal(formatMoney(value,'USD','en-US'),'—');
  assert.equal(formatMoney(100,null,'en-US'),'1.00');
});

test('allocation sums and remainders are integer cents and flag overflow instead of rounding',()=>{
  assert.equal(sumCents([10,20,30]),60);assert.equal(sumCents([]),0);
  assert.throws(()=>sumCents([Number.MAX_SAFE_INTEGER,1]),RangeError);
  assert.deepEqual(allocationRemainder(1000,[300,700]),{allocatedCents:1000,remainingCents:0,balanced:true});
  assert.deepEqual(allocationRemainder(1000,[300]),{allocatedCents:300,remainingCents:700,balanced:false});
  assert.deepEqual(allocationRemainder(1000,[600,600]),{allocatedCents:1200,remainingCents:-200,balanced:false});
  assert.deepEqual(allocationRemainder(30,[10,20]),{allocatedCents:30,remainingCents:0,balanced:true});
  assert.deepEqual(allocationRemainder(null,[10]),{allocatedCents:10,remainingCents:null,balanced:false});
});

// ---------------------------------------------------------------------------------------------------------------
// Loaders. `transform` is the house pattern (other imports stubbed); `bundle` compiles a whole component graph so
// real React can render it (SSR, no effects) or a hook-recording mock can drive it.
// ---------------------------------------------------------------------------------------------------------------

const source=path=>readFileSync(new URL(path,root),'utf8');
function transform(path){
  const module={exports:{}},code=transformSync(source(path),{loader:'jsx',format:'cjs'}).code;
  const require=id=>id==='react'?React:id.endsWith('.css')?{}:wordingModules[id]??{__esModule:true,default:()=>null};
  new Function('require','module','exports',code)(require,module,module.exports);
  return module.exports;
}
function bundle(path,react=React){
  const result=buildSync({entryPoints:[fileURLToPath(new URL(path,root))],bundle:true,write:false,format:'cjs',platform:'node',external:['react'],loader:{'.css':'empty'},logLevel:'silent'});
  const module={exports:{}};
  new Function('require','module','exports',result.outputFiles[0].text)(id=>{if(id==='react')return react;throw new Error(`Unexpected require ${id}`);},module,module.exports);
  return module.exports;
}
// A one-component hook recorder in the style of tests/production-crm-workflows-ui.test.js. Effects are collected, not run.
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
const findAll=(node,predicate,found=[])=>{
  if(!node||typeof node!=='object')return found;
  if(predicate(node))found.push(node);
  for(const child of React.Children.toArray(node.props?.children))findAll(child,predicate,found);
  return found;
};
const textOf=node=>typeof node==='string'||typeof node==='number'?String(node):React.Children.toArray(node?.props?.children).map(textOf).join('');
const buttonLabelled=(tree,label)=>find(tree,node=>node.type==='button'&&textOf(node).trim()===label);
const html=(Component,props)=>renderToStaticMarkup(React.createElement(Component,props));

// ---------------------------------------------------------------------------------------------------------------
// Fixtures shaped exactly like the real route responses (see server/production/fundraisingRoutes.js).
// ---------------------------------------------------------------------------------------------------------------

const ID=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const donor={partyId:ID(1),displayName:'Avery Donor',partyType:'person'};
const settings={configured:true,baseCurrency:'USD',fiscalYearStartMonth:7,acknowledgementTaskEnabled:false,version:2};
const unconfigured={configured:false,baseCurrency:null,fiscalYearStartMonth:7,acknowledgementTaskEnabled:false,version:0};
const campaign={campaignId:ID(10),name:'Annual Fund',campaignType:'annual',goalCents:5000000,currency:'USD',startDate:'2026-07-01',endDate:null,status:'active',description:null,version:1};
const designations=[
  {designationId:ID(20),name:'General operations',department:null,parentDesignationId:null,accountCode:'4000',description:null,status:'active',version:1},
  {designationId:ID(21),name:'Scholarships',department:null,parentDesignationId:null,accountCode:null,description:null,status:'active',version:1},
  {designationId:ID(22),name:'Named scholarship',department:null,parentDesignationId:ID(21),accountCode:null,description:null,status:'active',version:1}
];
const gift={
  giftId:ID(30),partyId:donor.partyId,giftDate:'2026-11-02',amountCents:12500,currency:'USD',giftType:'cash',paymentMethod:'check',giftKind:'one_time',status:'posted',
  statusReason:null,refundDate:null,campaignId:campaign.campaignId,pledgeId:null,externalRef:null,notes:null,acknowledgement:null,
  allocations:[{designationId:ID(20),amountCents:12500,currency:'USD'}],activeReceipt:null,recordedByIdentityId:ID(2),version:3,createdAt:'2026-11-02T10:00:00.000Z',updatedAt:'2026-11-02T10:00:00.000Z'
};
const pledge={
  pledgeId:ID(40),partyId:donor.partyId,name:'Capital pledge',amountCents:120000,currency:'USD',startDate:'2026-01-01',installments:12,frequency:'monthly',designationId:null,campaignId:null,
  status:'active',notes:null,version:1,receivedCents:30000,balanceCents:90000,overdueCents:20000,
  schedule:[{dueDate:'2026-01-01',amountCents:10000,receivedCents:10000,balanceCents:0,status:'Received'},{dueDate:'2026-02-01',amountCents:10000,receivedCents:0,balanceCents:10000,status:'Overdue'}]
};
const summary={groupBy:'campaign',from:null,to:null,currency:'USD',rows:[{key:ID(10),label:'Annual Fund',giftCount:2,donorCount:1,cashCents:25000,noncashCents:0,totalCents:25000}],
  totals:{giftCount:2,donorCount:1,cashCents:25000,noncashCents:0,totalCents:25000},basis:'Posted gifts as of now in USD.'};
const donorSummary={partyId:donor.partyId,currency:'USD',lifetimeCents:250000,giftCount:4,firstGiftDate:'2024-03-01',lastGiftDate:'2026-11-02',largestGiftCents:125000,
  currentFiscalYear:{label:'2026–2027',totalCents:12500},previousFiscalYear:{label:'2025–2026',totalCents:100000},openPledgeBalanceCents:90000,overduePledgeCents:20000};
const receiptSnapshot={
  kind:'Individual',profile:{profileVersion:1,organizationName:'Northstar Foundation',address:'1 Main Street',taxIdentifier:'00-0000000',signatureLabel:'Treasurer',customFooter:'Thank you.',approvedByIdentityId:ID(2),approvedAt:'2026-11-01T00:00:00.000Z'},
  recipient:{partyId:donor.partyId,displayName:donor.displayName,partyType:'person'},
  gift:{giftId:gift.giftId,giftDate:gift.giftDate,giftType:'cash',paymentMethod:'check',externalRef:null,amountCents:12500,allocations:[{designationId:ID(20),amountCents:12500}]},
  monetaryCents:12500,currency:'USD',noncashDescription:null,benefits:{assessment:'None provided',reviewed:true,classification:'Contribution',description:'No goods or services were provided in exchange for this contribution.',valueCents:0},
  request:{},semantics:'cash',taxDeductibility:'Not determined'
};
const receipt={receiptId:ID(50),giftId:gift.giftId,partyId:donor.partyId,status:'prepared',receiptNumber:null,profileVersion:1,snapshot:receiptSnapshot,snapshotSha256:'a'.repeat(64),
  monetaryCents:12500,currency:'USD',issueDate:null,channel:null,priorReceiptId:null,voidReason:null,version:1,createdAt:'2026-11-03T10:00:00.000Z'};
const profile={profileVersion:1,organizationName:'Northstar Foundation',address:'1 Main Street',taxIdentifier:'00-0000000',signatureLabel:'Treasurer',customFooter:'Thank you.',approvedByIdentityId:ID(2),approvedAt:'2026-11-01T00:00:00.000Z'};

const pack=(state,capabilities)=>({code:'fundraising',name:'Fundraising',state,capabilities});
const core={code:'core',name:'Core CRM',state:'enabled',capabilities:{read:true,write:true,export:true}};
const packs={
  enabled:[core,pack('enabled',{read:true,write:true,export:true})],
  suspended:[core,pack('suspended',{read:true,write:false,export:true})],
  disabled:[core,pack('disabled',{read:false,write:false,export:false})],
  absent:[core]
};

// ---------------------------------------------------------------------------------------------------------------
// Navigation and capability access.
// ---------------------------------------------------------------------------------------------------------------

const workspace=transform('src/production/CrmWorkspace.jsx');

test('Fundraising navigation appears only when the pack allows read and carries read-only and writable flags',()=>{
  const item=(modules,role)=>workspace.navigationForModules(modules,role).find(entry=>entry.key==='fundraising');
  assert.deepEqual([item(packs.enabled,'staff').label,item(packs.enabled,'staff').writable,item(packs.enabled,'staff').readOnly],['Fundraising',true,false]);
  assert.deepEqual([item(packs.enabled,'viewer').writable,item(packs.enabled,'viewer').readOnly],[false,true]);
  assert.deepEqual([item(packs.suspended,'admin').writable,item(packs.suspended,'admin').readOnly,item(packs.suspended,'admin').state],[false,true,'suspended']);
  assert.equal(item(packs.disabled,'owner'),undefined);assert.equal(item(packs.absent,'owner'),undefined);
  const noCore=workspace.navigationForModules([pack('enabled',{read:true,write:true,export:true})],'owner');
  assert.equal(noCore.some(entry=>entry.key==='fundraising'),false,'the pack depends on core, so it is not offered without it');
});

test('CrmWorkspace routes to Fundraising only when the nav offers it and wires the lazy screen and donor panel flag',()=>{
  const text=source('src/production/CrmWorkspace.jsx');
  assert.match(text,/lazy\(\(\)=>import\('\.\/FundraisingWorkspace\.jsx'\)\)/);
  assert.match(text,/route==='fundraising'/);
  assert.match(text,/fundraising=\{/);
});

// ---------------------------------------------------------------------------------------------------------------
// API wrapper: the real routes wrap every body ({gift}, {gifts,nextCursor,asOf}, {summary}, ...).
// ---------------------------------------------------------------------------------------------------------------

import {createFundraisingApi,describeFundraisingError,fundraisingAccess} from '../src/production/fundraisingApi.js';
import {paymentStatusWords} from '../shared/paymentStatus.js';

function stubClient(routes){
  const calls=[];
  return {calls,request:async(path,options={})=>{
    calls.push({path,method:options.method||'GET',body:options.body,headers:options.headers,signal:options.signal});
    const key=`${options.method||'GET'} ${path.split('?')[0]}`,handler=routes[key];
    if(!handler)throw Object.assign(new Error(`Unexpected ${key}`),{status:404});
    const value=typeof handler==='function'?handler(path,options):handler;
    if(value instanceof Error)throw value;
    return value;
  }};
}
const refusal=(status,message,code='REQUEST_REFUSED')=>Object.assign(new Error(message),{status,code,name:'ProductionApiError'});
const queryOf=path=>Object.fromEntries(new URLSearchParams(path.split('?')[1]||''));

test('capability access separates read, staff write, admin-only actions and suspended read/export only',()=>{
  const staff=fundraisingAccess(packs.enabled,'staff'),viewer=fundraisingAccess(packs.enabled,'viewer'),admin=fundraisingAccess(packs.enabled,'owner');
  assert.deepEqual([staff.canRead,staff.canWrite,staff.canAdmin,staff.suspended],[true,true,false,false]);
  assert.deepEqual([viewer.canRead,viewer.canWrite,viewer.canAdmin],[true,false,false]);
  assert.deepEqual([admin.canRead,admin.canWrite,admin.canAdmin],[true,true,true]);
  const frozen=fundraisingAccess(packs.suspended,'admin');
  assert.deepEqual([frozen.canRead,frozen.canWrite,frozen.canAdmin,frozen.suspended,frozen.canExport],[true,false,false,true,true]);
  assert.equal(fundraisingAccess(packs.suspended,'admin').state,'suspended');
  assert.deepEqual([fundraisingAccess(packs.disabled,'owner').canRead,fundraisingAccess(packs.absent,'owner').canRead],[false,false]);
  assert.equal(fundraisingAccess([core,pack('retiring',{read:true,write:true,export:true})],'owner').canWrite,false,'a retiring pack never writes even if its capabilities say so');
  assert.equal(fundraisingAccess([core,pack('enabled',{read:true,write:true,export:true})],'support').canWrite,false,'unknown roles read only');
});

test('wrapped responses are unwrapped and gift creation sends the idempotency header and CSRF-free JSON body',async()=>{
  const client=stubClient({
    'GET /fundraising/settings':{settings},
    'PUT /fundraising/settings':{settings:{...settings,version:3}},
    'GET /fundraising/gifts':{gifts:[gift],nextCursor:'abc',asOf:'2026-11-03'},
    [`GET /fundraising/gifts/${gift.giftId}`]:{gift,events:[{eventId:ID(60),action:'gift.created'}],receipts:[receipt]},
    'POST /fundraising/gifts':{gift},
    [`POST /fundraising/gifts/${gift.giftId}/void`]:{gift:{...gift,status:'voided'}},
    'GET /fundraising/pledges':{pledges:[pledge]},
    'GET /fundraising/summary':{summary},
    [`GET /fundraising/parties/${donor.partyId}/summary`]:{summary:donorSummary},
    'GET /fundraising/receipts':{receipts:[receipt]},
    'GET /fundraising/receipt-profile':{profile},
    'POST /fundraising/receipt-profile':{profile:{...profile,profileVersion:2}},
    'GET /fundraising/campaigns':{campaigns:[campaign]},
    'POST /fundraising/campaigns':{campaign}
  }),api=createFundraisingApi(client);
  assert.deepEqual(await api.getSettings(),settings);
  assert.equal((await api.saveSettings({baseCurrency:'USD',fiscalYearStartMonth:7,acknowledgementTaskEnabled:false,expectedVersion:2})).version,3);
  const page=await api.listGifts({status:'posted',campaignId:campaign.campaignId,from:'2026-07-01',to:'',limit:25,cursor:'abc'});
  assert.deepEqual([page.gifts.length,page.nextCursor,page.asOf],[1,'abc','2026-11-03']);
  const sent=queryOf(client.calls.at(-1).path);
  assert.deepEqual(sent,{status:'posted',campaignId:campaign.campaignId,from:'2026-07-01',limit:'25',cursor:'abc'},'empty filters are omitted');
  const detail=await api.getGift(gift.giftId);
  assert.deepEqual([detail.gift.giftId,detail.events.length,detail.receipts.length],[gift.giftId,1,1]);
  const created=await api.createGift({partyId:donor.partyId,amountCents:12500},'key-1');
  assert.equal(created.giftId,gift.giftId);
  const post=client.calls.at(-1);
  assert.deepEqual([post.method,post.path,post.headers,post.body],['POST','/fundraising/gifts',{'Idempotency-Key':'key-1'},{partyId:donor.partyId,amountCents:12500}]);
  assert.equal((await api.voidGift(gift.giftId,{expectedVersion:3,reason:'Duplicate'})).status,'voided');
  assert.equal((await api.listPledges({})).length,1);
  assert.equal((await api.givingSummary({groupBy:'campaign',includeFees:true,from:'2026-07-01'})).totals.totalCents,25000);
  assert.deepEqual(queryOf(client.calls.at(-1).path),{groupBy:'campaign',includeFees:'true',from:'2026-07-01'});
  assert.equal((await api.donorSummary(donor.partyId)).lifetimeCents,250000);
  assert.equal((await api.listReceipts({status:'prepared'})).length,1);
  assert.equal((await api.getReceiptProfile()).profileVersion,1);
  assert.equal((await api.approveReceiptProfile({approved:true})).profileVersion,2);
  assert.equal((await api.createCampaign({name:'x'})).campaignId,campaign.campaignId);
});

test('paged lists (campaigns and designations) are drained in bounded pages until a short page',async()=>{
  let offsets=[];
  const full=Array.from({length:100},(_,i)=>({...designations[0],designationId:ID(1000+i)})),client=stubClient({
    'GET /fundraising/designations':path=>{const query=queryOf(path);offsets.push(query.offset);return {designations:query.offset==='0'?full:[designations[1]]};}
  }),api=createFundraisingApi(client);
  const all=await api.listAllDesignations({status:'active'});
  assert.equal(all.length,101);assert.deepEqual(offsets,['0','100']);
  assert.equal(queryOf(client.calls[0].path).limit,'100');assert.equal(queryOf(client.calls[0].path).status,'active');
});

test('errors classify into conflict, forbidden, re-authentication, network and validation outcomes',()=>{
  assert.equal(describeFundraisingError(refusal(409,'Gift changed.')).kind,'conflict');
  assert.match(describeFundraisingError(refusal(409,'Gift changed.')).message,/reload/i);
  const forbidden=describeFundraisingError(refusal(403,'An authorized fundraising write role is required.'));
  assert.deepEqual([forbidden.kind,forbidden.message],['forbidden','You do not have access.']);
  assert.equal(describeFundraisingError(refusal(403,'Recent authentication is required.','SIGN_IN_AGAIN')).kind,'reauth');
  assert.equal(describeFundraisingError(refusal(403,'Capability is unavailable.','MODULE_UNAVAILABLE')).kind,'unavailable');
  assert.equal(describeFundraisingError(Object.assign(new Error('The workspace could not be reached.'),{code:'NETWORK_ERROR',status:0})).kind,'network');
  assert.deepEqual([describeFundraisingError(refusal(400,'Amount is invalid.')).kind,describeFundraisingError(refusal(400,'Amount is invalid.')).message],['invalid','Amount is invalid.']);
  assert.equal(describeFundraisingError(refusal(404,'Gift not found.')).kind,'not-found');
  assert.equal(describeFundraisingError(new Error('boom')).kind,'error');
});

// ---------------------------------------------------------------------------------------------------------------
// Gift entry: allocation remainder, exact money, idempotency, conflicts, accessible errors.
// ---------------------------------------------------------------------------------------------------------------

import {blankDraft,validateGiftDraft,draftRemainder} from '../src/production/fundraisingGiftDraft.js';

const draftOf=extra=>({...blankDraft({today:'2026-11-03'}),donor,amount:'100.00',allocations:[{designationId:ID(20),amount:'100.00'}],...extra});

test('gift draft validation produces the exact server payload in integer cents with the tenant currency',()=>{
  const result=validateGiftDraft(draftOf({amount:'125.50',allocations:[{designationId:ID(20),amount:'100.25'},{designationId:ID(21),amount:'25.25'}],externalRef:'CHK-1',campaignId:campaign.campaignId}),{currency:'USD',locale:'en-US'});
  assert.equal(result.ok,true);
  assert.deepEqual(result.payload,{
    partyId:donor.partyId,giftDate:'2026-11-03',amountCents:12550,currency:'USD',giftType:'cash',paymentMethod:'check',giftKind:'one_time',campaignId:campaign.campaignId,externalRef:'CHK-1',
    allocations:[{designationId:ID(20),amountCents:10025},{designationId:ID(21),amountCents:2525}]
  });
  assert.equal(Object.hasOwn(result.payload,'notes'),false,'unset optionals are omitted because the route schema is strict');
});

test('gift draft validation reports the remainder, duplicates, money text and rule conflicts per field',()=>{
  const short=validateGiftDraft(draftOf({allocations:[{designationId:ID(20),amount:'60.00'}]}),{currency:'USD',locale:'en-US'});
  assert.equal(short.ok,false);assert.match(short.errors.allocations,/\$40\.00 remaining/);
  assert.deepEqual(draftRemainder(draftOf({allocations:[{designationId:ID(20),amount:'60.00'}]})).remainingCents,4000);
  assert.equal(draftRemainder(draftOf({allocations:[{designationId:ID(20),amount:'0.1'},{designationId:ID(21),amount:'0.2'}],amount:'0.30'})).balanced,true);
  const over=validateGiftDraft(draftOf({allocations:[{designationId:ID(20),amount:'70.00'},{designationId:ID(21),amount:'40.00'}]}),{currency:'USD',locale:'en-US'});
  assert.match(over.errors.allocations,/over-allocated by \$10\.00/i);
  const dup=validateGiftDraft(draftOf({allocations:[{designationId:ID(20),amount:'50.00'},{designationId:ID(20),amount:'50.00'}]}),{currency:'USD',locale:'en-US'});
  assert.match(dup.errors.a1d,/once/i);
  const three=validateGiftDraft(draftOf({amount:'1.005',allocations:[{designationId:ID(20),amount:'-2'}]}),{currency:'USD',locale:'en-US'});
  assert.match(three.errors.amount,/two decimal/i);assert.match(three.errors.a0a,/negative/i);
  const missing=validateGiftDraft(draftOf({donor:null,giftDate:'2026-02-30',allocations:[{designationId:'',amount:'100.00'}]}),{currency:'USD',locale:'en-US'});
  assert.deepEqual([missing.errors.donor,Boolean(missing.errors.giftDate),Boolean(missing.errors.a0d)],['Choose the donor.',true,true]);
  const inKind=validateGiftDraft(draftOf({giftType:'in_kind',paymentMethod:'check'}),{currency:'USD',locale:'en-US'});
  assert.match(inKind.errors.paymentMethod,/in-kind/i);
  const pledgeFee=validateGiftDraft(draftOf({giftType:'fee_payment',pledgeId:ID(40)}),{currency:'USD',locale:'en-US'});
  assert.ok(pledgeFee.errors.pledgeId);
  assert.ok(validateGiftDraft(draftOf({notes:'x'.repeat(8001)}),{currency:'USD',locale:'en-US'}).errors.notes);
  assert.ok(validateGiftDraft(draftOf({allocations:Array.from({length:101},(_,i)=>({designationId:ID(500+i),amount:'1.00'}))}),{currency:'USD',locale:'en-US'}).errors.allocations);
});

const formProps=(client,extra={})=>{
  let minted=0;
  const props={client,settings,designations,campaigns:[campaign],locale:'en-US',today:'2026-11-03',minted:()=>minted,newKey:()=>`key-${++minted}`,
    initialDraft:{donor,amount:'100.00',allocations:[{designationId:ID(20),amount:'60.00'}]},...extra};
  return props;
};
const change=(tree,name,value)=>find(tree,node=>node.props?.name===name).props.onChange({target:{name,value,type:'text',checked:false}});
const formOf=(tree,label='Record gift')=>find(tree,node=>node.type==='form'&&node.props['aria-label']===label);
const submitGift=async(h,props)=>{const tree=h.render(props);await formOf(tree).props.onSubmit({preventDefault(){}});await flush();return h.render(props);};

test('allocation remainder is announced live and blocks submit until it is exactly zero',async()=>{
  const client=stubClient({'POST /fundraising/gifts':{gift}}),h=hookHarness('src/production/GiftEntryForm.jsx'),props=formProps(client);
  let tree=h.render(props);
  const live=find(tree,node=>node.props?.['aria-live']==='polite');
  assert.match(textOf(live),/Remaining to allocate: \$40\.00/);
  const submit=find(tree,node=>node.type==='button'&&node.props.type==='submit');
  assert.equal(submit.props.disabled,true);
  await formOf(tree).props.onSubmit({preventDefault(){}});await flush();
  assert.equal(client.calls.length,0,'a form submitted programmatically while unbalanced still sends nothing');
  change(tree,'allocationAmount-0','100.01');tree=h.render(props);
  assert.match(textOf(find(tree,node=>node.props?.['aria-live']==='polite')),/Over-allocated by \$0\.01/);
  assert.equal(find(tree,node=>node.type==='button'&&node.props.type==='submit').props.disabled,true);
  change(tree,'allocationAmount-0','100.00');tree=h.render(props);
  assert.match(textOf(find(tree,node=>node.props?.['aria-live']==='polite')),/Fully allocated/);
  assert.equal(find(tree,node=>node.type==='button'&&node.props.type==='submit').props.disabled,false);
  tree=await submitGift(h,props);
  assert.equal(client.calls.length,1);
  const call=client.calls[0];
  assert.deepEqual([call.method,call.path,call.body.amountCents,call.body.currency,call.body.allocations],['POST','/fundraising/gifts',10000,'USD',[{designationId:ID(20),amountCents:10000}]]);
  assert.match(textOf(tree),/Gift recorded/);
});

test('the idempotency key is minted once per form instance and reused on retry of the same gift',async()=>{
  let attempts=0;
  const client=stubClient({'POST /fundraising/gifts':()=>{attempts++;return attempts===1?Object.assign(new Error('The workspace could not be reached.'),{code:'NETWORK_ERROR',status:0}):{gift};}});
  const h=hookHarness('src/production/GiftEntryForm.jsx'),props=formProps(client,{initialDraft:{donor,amount:'100.00',allocations:[{designationId:ID(20),amount:'100.00'}]}});
  let tree=await submitGift(h,props);
  assert.match(textOf(find(tree,node=>node.props?.role==='alert')),/could not be reached/);
  tree=await submitGift(h,props);
  assert.deepEqual(client.calls.map(call=>call.headers['Idempotency-Key']),['key-1','key-1']);
  assert.equal(props.minted(),1);
  assert.deepEqual(client.calls[0].body,client.calls[1].body);
  assert.match(textOf(tree),/Gift recorded/);
});

test('changing the gift after a failed attempt starts a new request key so the server does not see a different body under the old key',async()=>{
  let attempts=0;
  const client=stubClient({'POST /fundraising/gifts':()=>{attempts++;return attempts===1?refusal(400,'Amount is invalid.'):{gift};}});
  const h=hookHarness('src/production/GiftEntryForm.jsx'),props=formProps(client,{initialDraft:{donor,amount:'100.00',allocations:[{designationId:ID(20),amount:'100.00'}]}});
  await submitGift(h,props);
  let tree=h.render(props);change(tree,'amount','100.50');change(tree,'allocationAmount-0','100.50');
  await submitGift(h,props);
  assert.deepEqual(client.calls.map(call=>call.headers['Idempotency-Key']),['key-1','key-2']);
});

test('a 409 keeps the typed gift, asks the user to reload, and reload mints a fresh key',async()=>{
  const reloads=[],client=stubClient({'POST /fundraising/gifts':refusal(409,'Idempotency key was used with a different request.','CONFLICT')});
  const h=hookHarness('src/production/GiftEntryForm.jsx'),props=formProps(client,{initialDraft:{donor,amount:'100.00',allocations:[{designationId:ID(20),amount:'100.00'}]},onReload:()=>reloads.push(1)});
  let tree=await submitGift(h,props);
  assert.match(textOf(find(tree,node=>node.props?.role==='alert')),/Reload to see the current data/);
  assert.equal(find(tree,node=>node.props?.name==='amount').props.value,'100.00');
  const reload=buttonLabelled(tree,'Reload');assert.ok(reload);
  reload.props.onClick();tree=h.render(props);
  assert.deepEqual([reloads.length,find(tree,node=>node.props?.role==='alert')],[1,null]);
  client.calls.length=0;await submitGift(h,props);
  assert.equal(client.calls[0].headers['Idempotency-Key'],'key-2');
});

test('invalid fields get aria-invalid and aria-describedby that point at a real message, and focus moves to the first error',async()=>{
  const client=stubClient({}),h=hookHarness('src/production/GiftEntryForm.jsx'),props=formProps(client,{initialDraft:{donor,amount:'1.005',allocations:[{designationId:ID(20),amount:'1.00'}]}});
  const tree=await submitGift(h,props);
  const amount=find(tree,node=>node.props?.name==='amount');
  assert.equal(amount.props['aria-invalid'],'true');
  const message=find(tree,node=>node.props?.id===amount.props['aria-describedby'].split(' ')[0]);
  assert.match(textOf(message),/two decimal places/);
  const focused=[],form=formOf(tree);form.props.ref.current={querySelector:selector=>({focus:()=>focused.push(selector)})};
  for(const effect of h.effects())await effect.fn();
  assert.deepEqual(focused,['[aria-invalid="true"]']);
  assert.equal(client.calls.filter(call=>call.method==='POST').length,0,'nothing is written while fields are invalid');
});

test('the rendered gift form fixes the currency, labels every control and offers the live remainder region',()=>{
  const {default:GiftEntryForm}=bundle('src/production/GiftEntryForm.jsx');
  const markup=html(GiftEntryForm,{client:stubClient({}),settings,designations,campaigns:[campaign],locale:'en-US',today:'2026-11-03'});
  assert.match(markup,/aria-label="Record gift"/);
  assert.match(markup,/Currency/);assert.match(markup,/USD/);assert.doesNotMatch(markup,/name="currency"/);
  assert.match(markup,/aria-live="polite"/);
  for(const label of ['Gift date','Gift amount','Gift type','Payment method','Campaign','External reference','Notes','Designation','Allocated amount'])assert.match(markup,new RegExp(label));
  assert.match(markup,/<label[^>]*for="fr-gift-amount"/);
  assert.doesNotMatch(markup,/dangerouslySetInnerHTML|<script/);
});

test('correcting a gift sends only the changed fields with the saved version and a required reason',async()=>{
  const client=stubClient({[`POST /fundraising/gifts/${gift.giftId}/corrections`]:{gift:{...gift,version:4}}}),h=hookHarness('src/production/GiftEntryForm.jsx');
  const props=formProps(client,{mode:'correct',gift,donor,initialDraft:null});
  let tree=h.render(props);
  assert.match(textOf(tree),/Correct gift/);
  await formOf(tree,'Correct gift').props.onSubmit({preventDefault(){}});await flush();tree=h.render(props);
  assert.equal(client.calls.length,0,'no reason and no change');assert.ok(find(tree,node=>node.props?.name==='reason').props['aria-invalid']);
  change(tree,'reason','Entered the wrong date');change(tree,'giftDate','2026-11-01');
  await formOf(h.render(props),'Correct gift').props.onSubmit({preventDefault(){}});await flush();
  assert.deepEqual(client.calls[0].body,{expectedVersion:3,reason:'Entered the wrong date',giftDate:'2026-11-01'});
  assert.equal(client.calls[0].headers,undefined,'corrections are not idempotency-keyed');
});

// ---------------------------------------------------------------------------------------------------------------
// Screens. SSR with real React + seeded data covers markup per role and pack state; the hook recorder covers behaviour.
// ---------------------------------------------------------------------------------------------------------------

import {createDonorDirectory} from '../src/production/fundraisingDonors.js';

const seedAll={
  settings,reference:{campaigns:[campaign],designations},summary,gifts:{gifts:[gift],nextCursor:null,asOf:'2026-11-03'},pledges:[pledge],receipts:[receipt],profile,
  donors:{[donor.partyId]:donor.displayName}
};
const renderWorkspace=(extra={})=>{
  const {default:FundraisingWorkspace}=bundle('src/production/FundraisingWorkspace.jsx');
  return html(FundraisingWorkspace,{client:stubClient({}),modules:packs.enabled,role:'staff',seed:seedAll,initialTab:'gifts',locale:'en-US',...extra});
};
const WRITE_CONTROLS=/Record gift|Add campaign|Add designation|Record pledge|Void gift|Correct gift|Refund gift|Prepare receipt|Acknowledge gift|Save setup/;

test('fundraising shows an honest loading state before settings arrive',()=>{
  const markup=renderWorkspace({seed:undefined});
  assert.match(markup,/role="status"/);assert.match(markup,/Opening fundraising…/);assert.doesNotMatch(markup,WRITE_CONTROLS);
});

test('first run asks an owner or admin for currency and fiscal year start and nobody else',()=>{
  const owner=renderWorkspace({seed:{settings:unconfigured},role:'owner'});
  assert.match(owner,/Set up fundraising/);assert.match(owner,/Organization currency/);assert.match(owner,/Fiscal year starts in/);assert.match(owner,/Save setup/);
  assert.doesNotMatch(owner,/role="tablist"/,'no gift screens before settings exist, because every gift route would answer CONFLICT');
  for(const [modules,role] of [[packs.enabled,'staff'],[packs.enabled,'viewer'],[packs.suspended,'owner']]){
    const markup=renderWorkspace({seed:{settings:unconfigured},role,modules});
    assert.match(markup,/An owner or admin must finish fundraising setup/);assert.doesNotMatch(markup,/<form|Save setup|role="tablist"/);
  }
});

test('staff see the working screens but no settings tab or refund; owners see both',()=>{
  const staff=renderWorkspace({role:'staff'}),owner=renderWorkspace({role:'owner'});
  for(const label of ['Overview','Gifts','Pledges','Campaigns','Designations','Receipts'])assert.match(staff,new RegExp(`role="tab"[^>]*>${label}<`));
  assert.doesNotMatch(staff,/role="tab"[^>]*>Settings</);assert.match(owner,/role="tab"[^>]*>Settings</);
  assert.match(staff,/Record gift/);assert.doesNotMatch(staff,/Refund gift/);
  assert.match(renderWorkspace({role:'owner',initialTab:'settings'}),/Receipt profile/);
  assert.doesNotMatch(renderWorkspace({role:'staff',initialTab:'settings'}),/Receipt profile/,'a staff member cannot reach the settings tab even by asking for it');
});

test('viewers read everything and are offered no write control anywhere',()=>{
  for(const tab of ['overview','gifts','pledges','campaigns','designations','receipts']){
    const markup=renderWorkspace({role:'viewer',initialTab:tab});
    assert.doesNotMatch(markup,WRITE_CONTROLS,tab);assert.match(markup,/Read-only/,tab);
  }
});

test('a suspended pack shows its banner and no write controls but keeps reading',()=>{
  for(const tab of ['gifts','pledges','campaigns','designations','receipts','settings']){
    const markup=renderWorkspace({modules:packs.suspended,role:'owner',initialTab:tab});
    assert.match(markup,/Fundraising is suspended: read and export only/,tab);assert.doesNotMatch(markup,WRITE_CONTROLS,tab);
  }
  assert.match(renderWorkspace({modules:packs.suspended,role:'owner'}),/Avery Donor/);
  assert.doesNotMatch(renderWorkspace({modules:packs.enabled,role:'owner'}),/Fundraising is suspended/);
});

test('a disabled pack renders an explicit unavailable state with no data and no controls',()=>{
  const markup=renderWorkspace({modules:packs.disabled,role:'owner'});
  assert.match(markup,/not available for this organization/i);assert.doesNotMatch(markup,WRITE_CONTROLS);assert.doesNotMatch(markup,/Avery Donor/);
});

test('the gifts register labels every column, never relies on colour for status and formats money in the tenant currency',()=>{
  const markup=renderWorkspace();
  assert.match(markup,/<th scope="col">Date<\/th>/);assert.match(markup,/<th scope="col">Amount<\/th>/);
  assert.match(markup,/\$125\.00/);assert.match(markup,/Avery Donor/);assert.match(markup,/Posted/);assert.match(markup,/Annual Fund/);
  assert.match(markup,/aria-label="View gift of \$125\.00 from Avery Donor"/);
});

test('empty gifts register says so instead of showing an empty table',()=>{
  const markup=renderWorkspace({seed:{...seedAll,gifts:{gifts:[],nextCursor:null,asOf:'2026-11-03'}}});
  assert.match(markup,/No gifts match/);assert.doesNotMatch(markup,/<table/);
});

const detailProps=(extra={})=>({client:stubClient({}),access:fundraisingAccess(packs.enabled,'staff'),giftId:gift.giftId,reference:seedAll.reference,locale:'en-US',
  donors:createDonorDirectory(stubClient({}),seedAll.donors),seed:{detail:{gift,events:[{eventId:ID(60),action:'gift.created',actorIdentityId:ID(2),details:{},at:'2026-11-02T10:00:00.000Z'},
  {eventId:ID(61),action:'gift.corrected',actorIdentityId:ID(2),details:{reason:'Fixed the date',changedFields:['giftDate']},at:'2026-11-03T10:00:00.000Z'}],receipts:[]}},...extra});
const renderDetail=extra=>html(bundle('src/production/GiftDetail.jsx').default,detailProps(extra));

test('gift history times are shown in the workspace zone, named',()=>{
 assert.match(renderDetail(),/Nov 2, 2026, 10:00 AM UTC/);
 assert.match(renderDetail({timeZone:'Asia/Riyadh'}),/Nov 2, 2026, 1:00 PM Asia\/Riyadh/);
});

test('gift detail explains the historical source and shows admins the batch reference for reconciliation',()=>{
 const batchId=ID(99),seed={detail:{gift,receipts:[],events:[{eventId:ID(60),action:'gift.imported',details:{batchId},at:'2026-11-02T10:00:00.000Z'}]}};
 const admin=renderDetail({seed,access:fundraisingAccess(packs.enabled,'admin')});
 assert.match(admin,/Historical gift imported/);
 assert.ok(admin.includes(batchId));
 assert.ok(!renderDetail({seed}).includes(batchId));
 assert.match(renderDetail({seed}),/Historical gift imported/);
});

test('gift detail shows allocations and history with reasons, and offers staff actions but refund only to owners',()=>{
  const staff=renderDetail();
  assert.match(staff,/General operations/);assert.match(staff,/Fixed the date/);assert.match(staff,/Gift recorded/);assert.match(staff,/Gift corrected/);
  for(const label of ['Correct gift','Void gift','Acknowledge gift','Prepare receipt'])assert.match(staff,new RegExp(label));
  assert.doesNotMatch(staff,/Refund gift/);
  assert.match(renderDetail({access:fundraisingAccess(packs.enabled,'owner')}),/Refund gift/);
  assert.doesNotMatch(renderDetail({access:fundraisingAccess(packs.enabled,'viewer')}),WRITE_CONTROLS);
  assert.doesNotMatch(renderDetail({access:fundraisingAccess(packs.suspended,'owner')}),WRITE_CONTROLS);
});

test('a gift with an issued receipt cannot be corrected, voided or refunded and says why; voided gifts offer no actions',()=>{
  const seed={detail:{gift:{...gift,activeReceipt:{receiptId:receipt.receiptId,receiptNumber:'R-00000001'}},events:[],receipts:[receipt]}};
  const owner=renderDetail({access:fundraisingAccess(packs.enabled,'owner'),seed});
  assert.match(owner,/<p[^>]*id="fr-receipt-block"[^>]*>A receipt has been issued for this gift\. Void the receipt before correcting, voiding or refunding it\./);
  // aria-disabled, not disabled: the button keeps keyboard focus, so the reason is announced with it.
  for(const label of ['Correct gift','Void gift','Refund gift']){
    const tag=owner.match(new RegExp('<button[^>]*>'+label+'<'))?.[0]??'';
    assert.match(tag,/aria-disabled="true"/,label);assert.match(tag,/aria-describedby="fr-receipt-block"/,label);assert.doesNotMatch(tag,/ disabled=/,label);
  }
  const tree=hookHarness('src/production/GiftDetail.jsx').render(detailProps({access:fundraisingAccess(packs.enabled,'owner'),seed}));
  for(const label of ['Correct gift','Void gift','Refund gift'])assert.doesNotThrow(()=>buttonLabelled(tree,label).props.onClick?.(),label);
  assert.doesNotMatch(renderDetail({access:fundraisingAccess(packs.enabled,'owner')}),/disabled=""[^>]*>(Void|Refund) gift<|aria-describedby="fr-receipt-block"/);
  assert.doesNotMatch(renderDetail({seed:{detail:{gift:{...gift,status:'voided',statusReason:'Duplicate'},events:[],receipts:[]}},access:fundraisingAccess(packs.enabled,'owner')}),/Void gift|Refund gift|Correct gift|Acknowledge gift/);
});

test('gift detail shows original and current facts plus the linked adjustment ledger',()=>{
 const adjustments=[{adjustmentId:ID(90),giftId:gift.giftId,kind:'correction',effectiveDate:'2026-11-03',amountCents:15000,currency:'USD',beforeFacts:{giftDate:'2026-11-02',amountCents:12500},afterFacts:{giftDate:'2026-11-03',amountCents:15000},reason:'Board-approved amount correction',actorIdentityId:ID(2),createdAt:'2026-11-03T10:00:00.000Z'}];
 const markup=renderDetail({seed:{detail:{gift:{...gift,amountCents:15000},events:[],receipts:[],adjustments}}});
 assert.match(markup,/Original posted fact/i);assert.match(markup,/\$125\.00/);assert.match(markup,/Current effective fact/i);assert.match(markup,/\$150\.00/);assert.match(markup,/Board-approved amount correction/);assert.match(markup,/Correction/);
});

test('void asks for a reason in a labelled native dialog and sends the saved version',async()=>{
  const client=stubClient({[`POST /fundraising/gifts/${gift.giftId}/void`]:{gift:{...gift,status:'voided',version:4}}}),changes=[],h=hookHarness('src/production/GiftDetail.jsx'),props=detailProps({client,onChanged:value=>changes.push(value)});
  let tree=h.render(props);buttonLabelled(tree,'Void gift').props.onClick();tree=h.render(props);
  const dialog=find(tree,node=>node.type?.name==='FundraisingActionDialog');
  assert.ok(dialog);assert.equal(dialog.props.title,'Void gift');
  assert.deepEqual(dialog.props.fields.map(spec=>[spec.name,spec.required]),[['reason',true]]);
  await dialog.props.onSubmit({reason:'Duplicate entry'});
  assert.deepEqual(client.calls[0].body,{expectedVersion:3,reason:'Duplicate entry'});
  assert.equal(changes[0].status,'voided');
});

test('refund collects a reason and a refund date bounded by the gift date and today, for owners only',()=>{
  const h=hookHarness('src/production/GiftDetail.jsx'),props=detailProps({access:fundraisingAccess(packs.enabled,'owner'),today:'2026-12-01'});
  let tree=h.render(props);buttonLabelled(tree,'Refund gift').props.onClick();tree=h.render(props);
  const dialog=find(tree,node=>node.type?.name==='FundraisingActionDialog'),date=dialog.props.fields.find(spec=>spec.name==='refundDate');
  assert.equal(dialog.props.title,'Refund gift');assert.deepEqual([date.type,date.required,date.min,date.max],['date',true,gift.giftDate,'2026-12-01']);
});

test('an owner can reassign the reporting fiscal year with a reason while the transaction date stays visible',async()=>{
  const response={gift:{...gift,fiscalAssignment:{assignmentId:ID(80),giftId:gift.giftId,assignmentVersion:1,fiscalStartYear:2027,fiscalStartMonth:7,fiscalYearLabel:'2027–2028',reason:'Board-approved reporting reassignment',assignedByIdentityId:ID(2),assignedAt:'2026-11-03T10:00:00.000Z'},version:4},assignment:{fiscalYearLabel:'2027–2028'}};
  const client=stubClient({[`POST /fundraising/gifts/${gift.giftId}/fiscal-assignment`]:response}),h=hookHarness('src/production/GiftDetail.jsx');
  const props=detailProps({client,access:fundraisingAccess(packs.enabled,'owner')});
  let tree=h.render(props);buttonLabelled(tree,'Reassign fiscal year').props.onClick();tree=h.render(props);
  const dialog=find(tree,node=>node.type?.name==='FundraisingActionDialog');
  assert.equal(dialog.props.title,'Reassign reporting fiscal year');
  assert.deepEqual(dialog.props.fields.map(spec=>[spec.name,spec.type,spec.required]),[['fiscalStartYear','number',true],['reason','textarea',true]]);
  await dialog.props.onSubmit({fiscalStartYear:2027,reason:'Board-approved reporting reassignment'});
  assert.deepEqual(client.calls[0].body,{expectedVersion:3,fiscalStartYear:2027,reason:'Board-approved reporting reassignment'});
  const staffH=hookHarness('src/production/GiftDetail.jsx');
  assert.equal(buttonLabelled(staffH.render(detailProps({access:fundraisingAccess(packs.enabled,'staff')})),'Reassign fiscal year'),null,'staff do not receive the admin control');
  const fiscalView=renderToStaticMarkup(React.createElement(bundle('src/production/GiftDetail.jsx').default,detailProps({access:fundraisingAccess(packs.enabled,'owner'),seed:{detail:{gift:{...gift,fiscalAssignment:response.gift.fiscalAssignment},events:[],receipts:[]}}})));
  assert.match(fiscalView,/Transaction date[\s\S]*2026-11-02[\s\S]*Reporting fiscal year[\s\S]*2027–2028/);
});

test('the action dialog blocks empty reasons, focuses the first error, and turns a 409 into a Reload prompt',async()=>{
  const reloads=[],seen=[],h=hookHarness('src/production/FundraisingActionDialog.jsx');
  const props={title:'Void gift',fields:[{name:'reason',label:'Reason',type:'textarea',required:true,maxLength:2000}],submitLabel:'Void gift',onClose:()=>{},onReload:()=>reloads.push(1),
    onSubmit:async values=>{seen.push(values);throw refusal(409,'Gift changed.','CONFLICT');}};
  let tree=h.render(props);const form=()=>find(tree,node=>node.type==='form');
  await form().props.onSubmit({preventDefault(){}});tree=h.render(props);
  assert.equal(seen.length,0);assert.equal(find(tree,node=>node.props?.name==='reason').props['aria-invalid'],'true');
  find(tree,node=>node.props?.name==='reason').props.onChange({target:{name:'reason',value:'  Duplicate  ',type:'textarea'}});tree=h.render(props);
  await form().props.onSubmit({preventDefault(){}});tree=h.render(props);
  assert.deepEqual(seen,[{reason:'Duplicate'}]);
  assert.match(textOf(find(tree,node=>node.props?.role==='alert')),/Reload to see the current data/);
  buttonLabelled(tree,'Reload').props.onClick();assert.equal(reloads.length,1);
});

test('dialogs are native modal dialogs closed by Escape, with no window.confirm or alert in any fundraising source',()=>{
  const dialog=source('src/production/FundraisingDialog.jsx');
  assert.match(dialog,/<dialog/);assert.match(dialog,/showModal/);assert.match(dialog,/onCancel=/);assert.match(dialog,/aria-labelledby/);
  assert.match(html(bundle('src/production/FundraisingDialog.jsx').default,{title:'Void gift',description:'Why?',onClose(){},children:React.createElement('p',null,'Body')}),/<dialog[^>]*aria-labelledby="fr-dialog-dialog-title"[^>]*aria-describedby="fr-dialog-dialog-description"/);
});

test('a dialog never shares an id with a Title or Description field inside it',()=>{
  const markup=html(bundle('src/production/GrantsFormDialog.jsx').default,{title:'Add',description:'Why?',submitLabel:'Save',onSubmit(){},onClose(){},
    fields:[{name:'title',label:'Title',type:'text'},{name:'description',label:'Description',type:'textarea'}]});
  const ids=[...markup.matchAll(/ id="([^"]+)"/g)].map(match=>match[1]);
  assert.ok(ids.length>=4);assert.deepEqual(ids.filter((id,index)=>ids.indexOf(id)!==index),[]);
});

// ---------------------------------------------------------------------------------------------------------------
// Behaviour with a stub client: wrapped bodies, paging, 409 and 403.
// ---------------------------------------------------------------------------------------------------------------

const giftsProps=client=>({client,access:fundraisingAccess(packs.enabled,'staff'),currency:'USD',settings,reference:seedAll.reference,donors:createDonorDirectory(client,seedAll.donors),locale:'en-US'});
const runEffects=async h=>{for(const effect of h.effects())effect.fn();await flush();};

test('the gifts register unwraps {gifts,nextCursor,asOf}, pages with the opaque cursor and never repeats a gift',async()=>{
  const client=stubClient({'GET /fundraising/gifts':path=>queryOf(path).cursor
    ?{gifts:[gift,{...gift,giftId:ID(31),amountCents:500,allocations:[{designationId:ID(20),amountCents:500,currency:'USD'}]}],nextCursor:null,asOf:'2026-11-03'}
    :{gifts:[gift],nextCursor:'c1',asOf:'2026-11-03'}});
  const h=hookHarness('src/production/FundraisingGifts.jsx'),props=giftsProps(client);
  let tree=h.render(props);assert.match(textOf(tree),/Opening gifts/);
  await runEffects(h);tree=h.render(props);
  assert.match(textOf(tree),/\$125\.00/);assert.deepEqual(queryOf(client.calls[0].path),{limit:'25'});
  await buttonLabelled(tree,'Load more gifts').props.onClick();tree=h.render(props);
  assert.equal(queryOf(client.calls.find(call=>call.path.includes('cursor')).path).cursor,'c1');
  assert.match(textOf(tree),/\$5\.00/);assert.equal(findAll(tree,node=>node.type==='tr').length,3,'header row plus two distinct gifts');
  assert.equal(buttonLabelled(tree,'Load more gifts'),null);
});

test('a 409 on a list asks for Reload and a 403 says there is no access, without a retry button',async()=>{
  for(const [error,expected,button] of [[refusal(409,'Conflict','CONFLICT'),/Reload to see the current data/,'Reload'],[refusal(403,'An authorized fundraising read role is required.'),/You do not have access\./,null]]){
    const client=stubClient({'GET /fundraising/gifts':error}),h=hookHarness('src/production/FundraisingGifts.jsx'),props=giftsProps(client);
    h.render(props);await runEffects(h);const tree=h.render(props);
    assert.match(textOf(find(tree,node=>node.props?.role==='alert')),expected);
    assert.equal(Boolean(buttonLabelled(tree,'Reload')||buttonLabelled(tree,'Try again')),Boolean(button));
  }
});

test('a failed list keeps its retry honest: Try again re-requests instead of showing stale success',async()=>{
  let calls=0;
  const client=stubClient({'GET /fundraising/gifts':()=>++calls===1?refusal(500,'The server failed.'):{gifts:[gift],nextCursor:null,asOf:'2026-11-03'}});
  const h=hookHarness('src/production/FundraisingGifts.jsx'),props=giftsProps(client);
  h.render(props);await runEffects(h);let tree=h.render(props);
  assert.match(textOf(find(tree,node=>node.props?.role==='alert')),/The server failed\./);
  await buttonLabelled(tree,'Try again').props.onClick();tree=h.render(props);
  assert.match(textOf(tree),/\$125\.00/);assert.equal(find(tree,node=>node.props?.role==='alert'),null);
});

test('the overview asks the server for the chosen grouping and range and renders cash, in-kind and total apart',async()=>{
  const client=stubClient({'GET /fundraising/summary':{summary}}),h=hookHarness('src/production/FundraisingOverview.jsx'),props={client,currency:'USD',locale:'en-US'};
  h.render(props);await runEffects(h);let tree=h.render(props);
  assert.deepEqual(queryOf(client.calls[0].path),{groupBy:'campaign',includeFees:'false'});
  assert.match(textOf(tree),/Annual Fund/);assert.match(textOf(tree),/\$250\.00/);assert.match(textOf(tree),/Posted gifts as of now/);
  change(tree,'groupBy','fiscal_year');change(tree,'from','2026-07-01');tree=h.render(props);await runEffects(h);
  assert.deepEqual(queryOf(client.calls.at(-1).path),{groupBy:'fiscal_year',from:'2026-07-01',includeFees:'false'});
  change(tree,'to','2026-01-01');tree=h.render(props);
  assert.match(textOf(find(tree,node=>node.props?.id==='fr-sum-to-error')),/start date must be on or before/);
});

test('pledges show balance and overdue as text with a per-pledge installment schedule',()=>{
  const markup=renderWorkspace({initialTab:'pledges'});
  assert.match(markup,/Capital pledge/);assert.match(markup,/\$900\.00/);assert.match(markup,/\$200\.00<\/strong> <span class="fr-flag"><span aria-hidden="true">!<\/span> Overdue/);
  assert.match(markup,/<details><summary>Installments \(2\)/);assert.match(markup,/<th scope="col">Due<\/th>/);assert.match(markup,/Received/);
  assert.match(markup,/aria-label="Edit pledge Capital pledge"/);
  assert.doesNotMatch(renderWorkspace({initialTab:'pledges',role:'viewer'}),/Edit pledge|Record pledge/);
});

test('recording a pledge sends integer cents and only the fields that were filled in',async()=>{
  const client=stubClient({'POST /fundraising/pledges':{pledge}}),h=hookHarness('src/production/FundraisingPledges.jsx'),props={...giftsProps(client),seed:seedAll};
  let tree=h.render(props);buttonLabelled(tree,'Record pledge').props.onClick();tree=h.render(props);
  const dialog=find(tree,node=>node.type?.name==='FundraisingActionDialog');
  assert.equal(dialog.props.title,'Record pledge');assert.equal(dialog.props.fields.find(spec=>spec.name==='donor').type,'donor');
  await dialog.props.onSubmit({donor,name:'Capital pledge',amount:120000,startDate:'2026-01-01',installments:12,frequency:'monthly',designationId:'',campaignId:'',notes:''});
  assert.deepEqual(client.calls[0].body,{partyId:donor.partyId,name:'Capital pledge',amountCents:120000,startDate:'2026-01-01',installments:12,frequency:'monthly'});
});

test('historical pledge import is admin-only and posts exact original terms with immutable source provenance',async()=>{
  const created={...pledge,name:'Archived capital pledge',startDate:'2025-01-31',installments:4,frequency:'quarterly',campaignId:campaign.campaignId,
    designationId:ID(21),externalRef:'LEGACY-1',importSourceSha256:'b'.repeat(64)};
  const client=stubClient({'POST /fundraising/pledge-imports':{pledge:created}});
  const h=hookHarness('src/production/FundraisingPledges.jsx');
  const props={...giftsProps(client),access:fundraisingAccess(packs.enabled,'owner'),seed:seedAll};
  let tree=h.render(props);
  assert.ok(buttonLabelled(tree,'Import historical pledge'));
  await buttonLabelled(tree,'Import historical pledge').props.onClick();tree=h.render(props);
  const dialog=find(tree,node=>node.type?.name==='FundraisingDialog');
  assert.equal(dialog.props.title,'Import historical pledge');
  const form=find(dialog,node=>node.type==='form'&&node.props['aria-label']==='Historical pledge import');
  assert.ok(form);
  const change=(name,value)=>find(form,node=>node.props?.name===name).props.onChange({target:{name,value}});
  change('partyId',donor.partyId);change('name','Archived capital pledge');change('amount','120000');change('startDate','2025-01-31');
  change('installments','4');change('frequency','quarterly');change('designationId',ID(21));change('campaignId',campaign.campaignId);
  change('externalRef','LEGACY-1');change('importSourceSha256','B'.repeat(64));
  tree=h.render(props);
  await find(tree,node=>node.type==='form'&&node.props['aria-label']==='Historical pledge import').props.onSubmit({preventDefault(){}});
  assert.deepEqual(client.calls[0],{path:'/fundraising/pledge-imports',method:'POST',body:{partyId:donor.partyId,name:'Archived capital pledge',amountCents:120000,startDate:'2025-01-31',
    installments:4,frequency:'quarterly',status:'active',designationId:ID(21),campaignId:campaign.campaignId,externalRef:'LEGACY-1',importSourceSha256:'b'.repeat(64)},headers:undefined,signal:undefined});
  const staff=hookHarness('src/production/FundraisingPledges.jsx').render({...giftsProps(stubClient({}))});
  assert.equal(buttonLabelled(staff,'Import historical pledge'),null);
});

test('editing a pledge sends the saved version and only what changed',async()=>{
  const client=stubClient({[`PATCH /fundraising/pledges/${pledge.pledgeId}`]:{pledge}}),h=hookHarness('src/production/FundraisingPledges.jsx'),props={...giftsProps(client),seed:seedAll};
  let tree=h.render(props);find(tree,node=>node.props?.['aria-label']==='Edit pledge Capital pledge').props.onClick();tree=h.render(props);
  const dialog=find(tree,node=>node.type?.name==='FundraisingActionDialog'),values={name:'Capital pledge',amount:120000,startDate:'2026-01-01',installments:12,frequency:'monthly',designationId:'',campaignId:'',status:'paused',notes:''};
  await assert.rejects(()=>dialog.props.onSubmit({...values,status:'active'}),/Change at least one field/);
  await dialog.props.onSubmit({...values,reason:'Donor asked to pause'});
  assert.deepEqual(client.calls[0].body,{expectedVersion:1,status:'paused',reason:'Donor asked to pause'});
});

test('a change to pledge terms or status shows a labelled, required Reason field with an associated error',async()=>{
  const client=stubClient({}),h=hookHarness('src/production/FundraisingPledges.jsx'),props={...giftsProps(client),seed:seedAll};
  let tree=h.render(props);find(tree,node=>node.props?.['aria-label']==='Edit pledge Capital pledge').props.onClick();tree=h.render(props);
  const {fields}=find(tree,node=>node.type?.name==='FundraisingActionDialog').props;
  const dialog=hookHarness('src/production/FundraisingActionDialog.jsx'),dialogProps={title:'Edit pledge',idPrefix:'fr-pledge-edit',fields,submitLabel:'Save pledge',onSubmit:async()=>{throw new Error('must not save');},onClose(){}};
  const reasonLabel=view=>find(view,node=>node.type==='label'&&node.props.htmlFor==='fr-pledge-edit-reason');
  const control=name=>find(view,node=>node.props?.name===name&&node.props.onChange);
  let view=dialog.render(dialogProps);
  assert.equal(reasonLabel(view),null);
  control('name').props.onChange({target:{name:'name',value:'Renamed'}});view=dialog.render(dialogProps);
  assert.equal(reasonLabel(view),null,'renaming needs no reason');
  for(const [name,value] of [['amount','1300.00'],['startDate','2026-02-01'],['installments','6'],['frequency','quarterly'],['status','cancelled']]){
    const original=control(name).props.value;
    control(name).props.onChange({target:{name,value}});view=dialog.render(dialogProps);
    assert.ok(reasonLabel(view),name);
    control(name).props.onChange({target:{name,value:original}});view=dialog.render(dialogProps);
    assert.equal(reasonLabel(view),null,name+' restored');
  }
  control('status').props.onChange({target:{name:'status',value:'cancelled'}});view=dialog.render(dialogProps);
  await find(view,node=>node.type==='form').props.onSubmit({preventDefault(){}});view=dialog.render(dialogProps);
  const box=control('reason');
  assert.equal(box.props['aria-invalid'],'true');assert.equal(box.props['aria-required'],'true');assert.equal(box.props['aria-describedby'],'fr-pledge-edit-reason-error');
  assert.equal(textOf(find(view,node=>node.props?.id==='fr-pledge-edit-reason-error')),'Say why the pledge terms are changing.');
});

test('campaigns and designations render from shared reference data with a real tree and role-gated editing',()=>{
  const campaigns=renderWorkspace({initialTab:'campaigns'});
  assert.match(campaigns,/Annual Fund/);assert.match(campaigns,/\$50,000\.00/);assert.match(campaigns,/Add campaign/);assert.match(campaigns,/aria-label="Edit campaign Annual Fund"/);
  assert.doesNotMatch(renderWorkspace({initialTab:'campaigns',role:'viewer'}),/Add campaign|Edit campaign/);
  const tree=renderWorkspace({initialTab:'designations'});
  assert.match(tree,/Scholarships[\s\S]*<ul><li><span class="fr-tree-row"><strong>Named scholarship/);assert.match(tree,/aria-label="Designation tree"/);
  assert.doesNotMatch(renderWorkspace({initialTab:'designations',role:'viewer'}),/Add designation|Edit designation/);
});

test('campaign and designation writes send saved versions and exclude a designation tree cycle',async()=>{
  const {descendantsOf,designationFields}=bundle('src/production/FundraisingDesignations.jsx');
  assert.deepEqual([...descendantsOf(ID(21),designations)].sort(),[ID(21),ID(22)]);
  const parentOptions=designationFields(designations,designations[1]).find(spec=>spec.name==='parentDesignationId').options.map(option=>option.value);
  assert.deepEqual(parentOptions,[ID(20)],'a designation cannot become its own parent or sit under its own child');
  const client=stubClient({[`PATCH /fundraising/campaigns/${campaign.campaignId}`]:{campaign},'POST /fundraising/campaigns':{campaign}}),h=hookHarness('src/production/FundraisingCampaigns.jsx');
  const props={client,access:fundraisingAccess(packs.enabled,'staff'),currency:'USD',reference:seedAll.reference,locale:'en-US',onChanged(){}};
  let tree=h.render(props);buttonLabelled(tree,'Add campaign').props.onClick();tree=h.render(props);
  await find(tree,node=>node.type?.name==='FundraisingActionDialog').props.onSubmit({name:'Spring',campaignType:'annual',status:'planned',goal:null,startDate:'',endDate:'',description:''});
  assert.deepEqual(client.calls[0].body,{name:'Spring',campaignType:'annual',status:'planned'});
  tree=h.render(props);
});

// ---------------------------------------------------------------------------------------------------------------
// Settings, first run, receipt profile.
// ---------------------------------------------------------------------------------------------------------------

const setupForm=tree=>find(tree,node=>node.type==='form'&&node.props['aria-label']==='Fundraising setup');

test('first-run setup uppercases and validates the currency, then PUTs settings with expectedVersion 0',async()=>{
  const saved=[],client=stubClient({'PUT /fundraising/settings':{settings:{...settings,version:1}}}),h=hookHarness('src/production/FundraisingSettings.jsx');
  const props={client,settings:unconfigured,firstRun:true,canWrite:true,onSaved:value=>saved.push(value)};
  let tree=h.render(props);
  change(tree,'baseCurrency','us1');tree=h.render(props);await setupForm(tree).props.onSubmit({preventDefault(){}});tree=h.render(props);
  assert.equal(client.calls.length,0);assert.equal(find(tree,node=>node.props?.name==='baseCurrency').props['aria-invalid'],'true');
  change(tree,'baseCurrency','zzz');tree=h.render(props);await setupForm(tree).props.onSubmit({preventDefault(){}});tree=h.render(props);
  assert.match(textOf(find(tree,node=>node.props?.id==='fr-settings-baseCurrency-error')),/known currency/);
  change(tree,'baseCurrency','usd');change(tree,'fiscalYearStartMonth','1');tree=h.render(props);
  assert.equal(find(tree,node=>node.props?.name==='baseCurrency').props.value,'USD');
  await setupForm(tree).props.onSubmit({preventDefault(){}});await flush();
  assert.deepEqual([client.calls[0].method,client.calls[0].path,client.calls[0].body],['PUT','/fundraising/settings',{baseCurrency:'USD',fiscalYearStartMonth:1,acknowledgementTaskEnabled:false,expectedVersion:0}]);
  assert.equal(saved[0].version,1);
});

test('setup does not accept a currency without two decimals; a saved one still loads and saves',async()=>{
  const client=stubClient({'PUT /fundraising/settings':{settings:{...settings,baseCurrency:'JPY'}}}),h=hookHarness('src/production/FundraisingSettings.jsx');
  let props={client,settings:unconfigured,firstRun:true,canWrite:true},tree=h.render(props);
  for(const code of ['jpy','krw','kwd','bhd','tnd']){
    change(tree,'baseCurrency',code);tree=h.render(props);await setupForm(tree).props.onSubmit({preventDefault(){}});tree=h.render(props);
    assert.match(textOf(find(tree,node=>node.props?.id==='fr-settings-baseCurrency-error')),/two decimal places/,code);
  }
  assert.equal(client.calls.length,0);
  const later=hookHarness('src/production/FundraisingSettings.jsx');
  props={client,settings:{...settings,baseCurrency:'JPY'},canWrite:true,seed:{profile}};tree=later.render(props);
  const form=find(tree,node=>node.type==='form'&&node.props['aria-labelledby']!=='fr-profile-title');
  await form.props.onSubmit({preventDefault(){}});await flush();
  assert.equal(client.calls.length,1);
});

test('setup accepts two-decimal currencies that formatting data shows without decimals',async()=>{
  for(const code of ['HUF','PKR','IDR','COP']){
    const client=stubClient({'PUT /fundraising/settings':{settings:{...settings,baseCurrency:code}}}),h=hookHarness('src/production/FundraisingSettings.jsx');
    const props={client,settings:unconfigured,firstRun:true,canWrite:true};let tree=h.render(props);
    change(tree,'baseCurrency',code.toLowerCase());tree=h.render(props);await setupForm(tree).props.onSubmit({preventDefault(){}});await flush();
    assert.equal(client.calls.length,1,code);
  }
});

test('a 409 while saving setup becomes a Reload prompt that re-reads settings',async()=>{
  const reloads=[],client=stubClient({'PUT /fundraising/settings':refusal(409,'Settings changed.','CONFLICT')}),h=hookHarness('src/production/FundraisingSettings.jsx');
  const props={client,settings:unconfigured,firstRun:true,canWrite:true,onReload:()=>reloads.push(1)};
  let tree=h.render(props);change(tree,'baseCurrency','USD');tree=h.render(props);await setupForm(tree).props.onSubmit({preventDefault(){}});await flush();tree=h.render(props);
  buttonLabelled(tree,'Reload').props.onClick();assert.equal(reloads.length,1);
});

test('the receipt profile needs explicit approval and posts the expected profile version',async()=>{
  const client=stubClient({'POST /fundraising/receipt-profile':{profile:{...profile,profileVersion:2}}}),h=hookHarness('src/production/FundraisingSettings.jsx');
  const props={client,settings,canWrite:true,seed:{profile}},profileForm=tree=>find(tree,node=>node.type==='form'&&node.props['aria-labelledby']==='fr-profile-title');
  let tree=h.render(props);
  assert.equal(find(tree,node=>node.props?.name==='organizationName').props.value,'Northstar Foundation');
  await profileForm(tree).props.onSubmit({preventDefault(){}});tree=h.render(props);
  assert.equal(client.calls.length,0,'unapproved');assert.equal(find(tree,node=>node.props?.name==='approved').props['aria-invalid'],'true');
  change(tree,'organizationName','Northstar Foundation Inc.');change(tree,'customFooter','');
  find(tree,node=>node.props?.name==='approved').props.onChange({target:{name:'approved',type:'checkbox',checked:true}});tree=h.render(props);
  await profileForm(tree).props.onSubmit({preventDefault(){}});await flush();
  assert.deepEqual(client.calls[0].body,{organizationName:'Northstar Foundation Inc.',address:'1 Main Street',taxIdentifier:'00-0000000',signatureLabel:'Treasurer',customFooter:'',approved:true,expectedProfileVersion:1});
  assert.match(textOf(h.render(props)),/Receipt profile version 2 approved/);
});

test('a suspended admin sees settings and the profile read-only with no save control',()=>{
  const {default:Settings}=bundle('src/production/FundraisingSettings.jsx');
  const markup=html(Settings,{client:stubClient({}),settings,canWrite:false,seed:{profile}});
  assert.match(markup,/Read-only while fundraising is suspended/);assert.doesNotMatch(markup,/Save settings|Approve receipt profile/);
});

// ---------------------------------------------------------------------------------------------------------------
// Receipts: extras by gift type, issue body, immutable print view.
// ---------------------------------------------------------------------------------------------------------------

const unsignedReceipt={...receipt};

test('receipt extras follow the gift type and send explicit zero benefit values',()=>{
  const {receiptExtraFields,receiptExtras}=bundle('src/production/FundraisingReceiptDialogs.jsx');
  assert.deepEqual(receiptExtraFields('grant'),[]);
  assert.deepEqual(receiptExtraFields('in_kind').map(spec=>spec.name),['noncashDescription']);
  assert.deepEqual(receiptExtraFields('sponsorship').map(spec=>[spec.name,spec.allowZero]),[['benefitsDescription',undefined],['benefitValue',true]]);
  assert.deepEqual(receiptExtraFields('cash').map(spec=>spec.name),['benefitsAssessment','revenueClassification','benefitsDescription','benefitValue']);
  assert.deepEqual(receiptExtras('grant',{}),{});
  assert.deepEqual(receiptExtras('in_kind',{noncashDescription:'Laptop'}),{noncashDescription:'Laptop'});
  assert.deepEqual(receiptExtras('sponsorship',{benefitsDescription:'Logo on banner',benefitValue:0}),{benefitsDescription:'Logo on banner',benefitValueCents:0});
  assert.deepEqual(receiptExtras('cash',{benefitsAssessment:'None provided',revenueClassification:'Contribution',benefitsDescription:'ignored',benefitValue:500}),{benefitsAssessment:'None provided',revenueClassification:'Contribution'});
  assert.deepEqual(receiptExtras('cash',{benefitsAssessment:'Provided',revenueClassification:'Contribution',benefitsDescription:'Dinner',benefitValue:7500}),
    {benefitsAssessment:'Provided',revenueClassification:'Contribution',benefitsDescription:'Dinner',benefitValueCents:7500});
  const cashValue=receiptExtraFields('cash').find(spec=>spec.name==='benefitValue');
  assert.match(cashValue.validate(null,{benefitsAssessment:'Provided',benefitsDescription:''}),/Describe the goods or services/);
  assert.equal(cashValue.validate(null,{benefitsAssessment:'None provided',benefitsDescription:''}),null);
});

test('issuing a receipt requires printed and hand-signed confirmations and sends the exact snapshot digest',async()=>{
  const client=stubClient({[`POST /fundraising/receipts/${receipt.receiptId}/issue`]:{receipt:{...receipt,status:'issued',receiptNumber:'R-00000001',version:2}}}),done=[];
  const h=hookHarness('src/production/FundraisingReceiptDialogs.jsx'),tree=h.render({client,receipt,today:'2026-11-05',onDone:value=>done.push(value),onClose(){}},'ReceiptIssueDialog');
  const dialog=tree;assert.equal(dialog.props.title,'Issue receipt');
  const fields=Object.fromEntries(dialog.props.fields.map(spec=>[spec.name,spec]));
  assert.deepEqual([fields.printed.mustBeTrue,fields.handSigned.mustBeTrue,fields.issueDate.min,fields.issueDate.max],[fields.printed.mustBeTrue,fields.handSigned.mustBeTrue,gift.giftDate,'2026-11-05']);
  assert.ok(fields.printed.mustBeTrue&&fields.handSigned.mustBeTrue);
  await dialog.props.onSubmit({issueDate:'2026-11-05',printed:true,handSigned:true});
  assert.deepEqual(client.calls[0].body,{expectedVersion:1,snapshotSha256:'a'.repeat(64),issueDate:'2026-11-05',channel:'print',printed:true,handSigned:true});
  assert.equal(done[0].receiptNumber,'R-00000001');
});

test('the receipt register lists status as text and the print view is read-only, complete and hash-stamped',()=>{
  const register=renderWorkspace({initialTab:'receipts'});
  assert.match(register,/<th scope="col">Receipt<\/th>/);assert.match(register,/Not issued/);assert.match(register,/Prepared/);assert.match(register,/View receipt/);
  const {default:ReceiptPrintView}=bundle('src/production/ReceiptPrintView.jsx');
  const prepared=html(ReceiptPrintView,{receipt,locale:'en-US'});
  assert.match(prepared,/Northstar Foundation/);assert.match(prepared,/Prepared, not yet issued/);assert.match(prepared,/\$125\.00/);assert.match(prepared,new RegExp('a'.repeat(64)));
  assert.match(prepared,/Tax treatment: Not determined/);assert.match(prepared,/Treasurer/);assert.match(prepared,/Print receipt/);
  assert.doesNotMatch(prepared,/<input|<textarea|<select|contenteditable/);
  const {taxDeductibility,...withoutLine}=receiptSnapshot;
  const current=html(ReceiptPrintView,{receipt:{...receipt,snapshot:withoutLine},locale:'en-US'});
  assert.doesNotMatch(current,/Tax treatment|undefined/);
  assert.match(html(ReceiptPrintView,{receipt:{...receipt,status:'issued',receiptNumber:'R-00000001',issueDate:'2026-11-05'},locale:'en-US'}),/Receipt R-00000001 · issued 2026-11-05/);
  const voided=html(ReceiptPrintView,{receipt:{...receipt,status:'voided',receiptNumber:'R-00000001',voidReason:'Wrong donor'},locale:'en-US'});
  assert.match(voided,/Voided/);assert.match(voided,/must not be used/);assert.match(voided,/Wrong donor/);
  const inKind=html(ReceiptPrintView,{receipt:{...receipt,monetaryCents:0,snapshot:{...receiptSnapshot,monetaryCents:0,noncashDescription:'Laptop computer',benefits:null}},locale:'en-US'});
  assert.match(inKind,/Laptop computer/);assert.match(inKind,/No value is assigned/);
  assert.match(html(ReceiptPrintView,{receipt:{...receipt,snapshot:null}}),/no stored snapshot/);
});

test('staff can prepare a receipt but cannot issue one without a profile: the register says an owner must approve it',()=>{
  const markup=renderWorkspace({initialTab:'receipts',seed:{...seedAll,profile:null},role:'staff'});
  assert.match(markup,/No receipt profile has been approved/);assert.match(markup,/Ask an owner or admin to approve one/);
  assert.match(renderWorkspace({initialTab:'receipts',seed:{...seedAll,profile:null},role:'owner'}),/Approve one in Settings/);
});

// ---------------------------------------------------------------------------------------------------------------
// Donor panel on the relationship record.
// ---------------------------------------------------------------------------------------------------------------

test('the donor giving panel shows lifetime, counts, fiscal years and open pledge balance, and honest alternatives',()=>{
  const {default:DonorGivingPanel}=bundle('src/production/DonorGivingPanel.jsx'),render=seed=>html(DonorGivingPanel,{client:stubClient({}),partyId:donor.partyId,locale:'en-US',seed});
  const markup=render(donorSummary);
  for(const expected of [/\$2,500\.00/,/>4</,/2024-03-01/,/2026-11-02/,/Fiscal year 2026–2027/,/\$125\.00/,/Fiscal year 2025–2026/,/\$1,000\.00/,/Open pledge balance/,/\$900\.00/,/\$1,250\.00/,/\$200\.00 overdue/])assert.match(markup,expected);
  assert.match(render({...donorSummary,currency:null}),/setup is not finished/);
  assert.match(render({...donorSummary,giftCount:0,openPledgeBalanceCents:0,lifetimeCents:0}),/No gifts recorded for this donor/);
  assert.match(html(DonorGivingPanel,{client:stubClient({}),partyId:donor.partyId}),/Opening giving history/);
});

test('the donor panel handles its own 403 and 409 without crashing the record',async()=>{
  for(const [error,expected] of [[refusal(403,'An authorized fundraising read role is required.'),/You do not have access\./],[refusal(409,'Conflict','CONFLICT'),/Reload to see the current data/]]){
    const client=stubClient({[`GET /fundraising/parties/${donor.partyId}/summary`]:error}),h=hookHarness('src/production/DonorGivingPanel.jsx'),props={client,partyId:donor.partyId};
    h.render(props);await runEffects(h);
    assert.match(textOf(find(h.render(props),node=>node.props?.role==='alert')),expected);
  }
});

test('the relationship record shows the donor panel only when fundraising allows read',()=>{
  const party={partyId:ID(1),partyType:'person',displayName:'Avery Donor',status:'active',version:3};
  const members=[{identityId:ID(2),displayName:'Avery Staff',role:'staff'}],subject={subjectId:party.partyId,subjectType:'party',ownerIdentityId:ID(2),version:4};
  const h=hookHarness('src/production/RelationshipWorkspace.jsx');
  const props={client:stubClient({}),party,writable:true,initialRecord:party,initialContacts:[],initialSubject:subject,initialMembers:members,signedInIdentityId:ID(2)};
  const panel=tree=>find(tree,node=>node.type?.name==='DonorGivingPanel');
  assert.equal(panel(h.render({...props,fundraising:null})),null);assert.equal(panel(h.render(props)),null);
  // Figures wait for the section list, which says whether fundraising is paused.
  const waiting=h.render({...props,fundraising:{readable:true}});assert.equal(panel(waiting),null);
  find(waiting,node=>typeof node.props?.onSections==='function').props.onSections([{key:'giving',state:'available'}]);
  const shown=panel(h.render({...props,fundraising:{readable:true}}));
  assert.ok(shown);assert.equal(shown.props.partyId,party.partyId);
});

// ---------------------------------------------------------------------------------------------------------------
// Synthetic evaluation, CSS and source hygiene.
// ---------------------------------------------------------------------------------------------------------------

import {createSyntheticEvaluationClient,SYNTHETIC_BASELINE} from '../src/production/syntheticEvaluationClient.js';

test('synthetic evaluation ships read-only deterministic Fundraising data and never touches the network',async()=>{
  const original=global.fetch;let fetched=0;global.fetch=()=>{fetched++;throw new Error('network is off');};
  try{
    const client=createSyntheticEvaluationClient(),again=createSyntheticEvaluationClient(),{modules}=await client.request('/modules');
    const synthetic=modules.find(item=>item.code==='fundraising');
    assert.deepEqual(synthetic.capabilities,{read:true,write:false,export:false});
    const nav=workspace.navigationForModules(modules,'owner').find(item=>item.key==='fundraising');
    assert.deepEqual([nav.readOnly,nav.writable],[true,false]);
    const api=createFundraisingApi(client),config=await api.getSettings();
    assert.deepEqual([config.configured,config.baseCurrency],[true,'USD']);
    const page=await api.listGifts({limit:25});
    assert.ok(page.gifts.length>=3);
    for(const item of page.gifts){
      assert.equal(item.allocations.reduce((sum,row)=>sum+row.amountCents,0),item.amountCents,'allocations reconcile to the gift');
      assert.ok(SYNTHETIC_BASELINE.parties.some(party=>party.partyId===item.partyId));
    }
    assert.deepEqual(await createFundraisingApi(again).listGifts({limit:25}),page,'two clients return identical data');
    const detail=await api.getGift(page.gifts[0].giftId);
    assert.ok(detail.events.length>=1);
    const posted=page.gifts.filter(item=>item.status==='posted').reduce((sum,item)=>sum+item.amountCents,0);
    assert.equal((await api.givingSummary({groupBy:'campaign'})).totals.totalCents,posted,'the summary agrees with the gifts');
    assert.equal((await api.donorSummary(SYNTHETIC_BASELINE.parties[0].partyId)).currency,'USD');
    assert.ok((await api.listPledges({})).length>=1);assert.ok((await api.listAllDesignations()).length>=2);assert.ok((await api.listAllCampaigns()).length>=1);
    assert.equal((await api.getReceiptProfile()).organizationName.includes('Synthetic'),true);
    await assert.rejects(()=>api.createGift({},'key'),error=>error.status===403&&/read-only/i.test(error.message));
    assert.equal(fetched,0);
  }finally{global.fetch=original;}
});

const cssText=source('src/production/production.css'),marker='/* fundraising pack */',mine=cssText.slice(cssText.indexOf(marker));

test('fundraising styles are flat, tokenized and use only the product breakpoints',()=>{
  assert.ok(cssText.includes(marker),'the fundraising rules live under one marker comment');
  assert.doesNotMatch(mine,/gradient|backdrop-filter|box-shadow:\s*(?!none)|text-shadow/);
  assert.doesNotMatch(mine,/#[0-9a-fA-F]{3,8}\b|rgba?\(/,'colours come from the existing custom properties');
  for(const match of mine.matchAll(/@media[^{]*max-width:\s*(\d+)px/g))assert.ok([700,900].includes(Number(match[1])),`breakpoint ${match[1]}px is not a product breakpoint`);
  assert.match(mine,/@media print/);assert.match(mine,/\.fr-dialog::backdrop/);assert.match(mine,/\.fr-no-print/);assert.match(mine,/min-height:\s*44px/);
  assert.match(mine,/:focus-visible/);assert.match(mine,/prefers-reduced-motion/);
});

test('fundraising source has no float money maths, raw HTML, browser storage, direct fetch or blocking dialogs',()=>{
  const files=['fundraisingMoney.js','fundraisingApi.js','fundraisingForms.js','fundraisingGiftDraft.js','fundraisingDonors.js','fundraisingLabels.js','FundraisingWorkspace.jsx','FundraisingSettings.jsx','FundraisingOverview.jsx',
    'FundraisingGifts.jsx','GiftDetail.jsx','GiftEntryForm.jsx','FundraisingPledges.jsx','FundraisingCampaigns.jsx','FundraisingDesignations.jsx','FundraisingReceipts.jsx','FundraisingReceiptDialogs.jsx',
    'ReceiptPrintView.jsx','DonorGivingPanel.jsx','FundraisingDialog.jsx','FundraisingActionDialog.jsx','FundraisingDonorPicker.jsx','FundraisingFields.jsx','FundraisingStates.jsx',
    'FundraisingPdfDownload.jsx','FundraisingEmailReceipt.jsx','FundraisingRefund.jsx','FundraisingStatements.jsx','FundraisingReconciliation.jsx','ReceiptPolicySettings.jsx','FundraisingRetention.jsx'];
  for(const file of files){
    const text=source(`src/production/${file}`);
    assert.doesNotMatch(text,/dangerouslySetInnerHTML|\.innerHTML\s*=|localStorage|sessionStorage/,file);
    assert.doesNotMatch(text,/window\.(confirm|alert|prompt)|\b(?<![.\w])(confirm|alert|prompt)\(/,file);
    assert.doesNotMatch(text,/parseFloat|toFixed|Math\.round|\*\s*100\b|\/\s*100\b/,`${file} must not do float money maths`);
    assert.doesNotMatch(text,/\bfetch\(|XMLHttpRequest|sendBeacon|EventSource|WebSocket/,`${file} must use the injected client only`);
    assert.ok(text.split('\n').every(line=>line.length<=240),`${file} has an overlong line`);
  }
});

test('the gift form says so when no active designation exists instead of offering an unusable allocation',()=>{
  const {default:GiftEntryForm}=bundle('src/production/GiftEntryForm.jsx');
  const none=html(GiftEntryForm,{client:stubClient({}),settings,designations:[],campaigns:[],locale:'en-US',today:'2026-11-03'});
  assert.match(none,/No active designations exist yet/);
  assert.doesNotMatch(html(GiftEntryForm,{client:stubClient({}),settings,designations,campaigns:[],locale:'en-US',today:'2026-11-03'}),/No active designations exist yet/);
});

test('the synthetic evaluation labels its Fundraising data as read-only sample data',()=>{
  assert.match(renderWorkspace({synthetic:true,modules:[core,pack('enabled',{read:true,write:false,export:false})],role:'owner'}),/Sample fundraising data is read-only in this evaluation/);
  assert.doesNotMatch(renderWorkspace({role:'owner'}),/Sample fundraising data/);
});

// ---------------------------------------------------------------------------------------------------------------
// Gift correction can reassign the donor; the gifts register can filter by donor.
// ---------------------------------------------------------------------------------------------------------------

const otherDonor={partyId:ID(2),displayName:'Blake Donor',partyType:'person'};
const pickerOf=tree=>find(tree,node=>node.props?.inputId==='fr-gift-donor');

test('correcting a gift shows the current donor and the picker, and a donor-only change needs a reason',async()=>{
  const client=stubClient({[`POST /fundraising/gifts/${gift.giftId}/corrections`]:{gift:{...gift,partyId:otherDonor.partyId,version:4}}}),h=hookHarness('src/production/GiftEntryForm.jsx');
  const props=formProps(client,{mode:'correct',gift,donor,initialDraft:null});
  let tree=h.render(props);
  assert.equal(pickerOf(tree).props.value.displayName,'Avery Donor');assert.equal(pickerOf(tree).props.disabled,false);
  pickerOf(tree).props.onChange(null);tree=h.render(props);assert.equal(pickerOf(tree).props.value,null);
  await formOf(tree,'Correct gift').props.onSubmit({preventDefault(){}});await flush();tree=h.render(props);
  assert.equal(client.calls.length,0,'a cleared donor is refused');assert.equal(pickerOf(tree).props.error,'Choose the donor.');
  pickerOf(tree).props.onChange(otherDonor);tree=h.render(props);
  await formOf(tree,'Correct gift').props.onSubmit({preventDefault(){}});await flush();tree=h.render(props);
  assert.equal(client.calls.length,0,'a donor change without a reason is refused');assert.ok(find(tree,node=>node.props?.name==='reason').props['aria-invalid']);
  change(tree,'reason','Posted to the wrong household');
  await formOf(h.render(props),'Correct gift').props.onSubmit({preventDefault(){}});await flush();
  assert.deepEqual(client.calls[0].body,{expectedVersion:3,reason:'Posted to the wrong household',partyId:otherDonor.partyId});
});

test('picking the same donor again is not a change and never sends partyId',async()=>{
  const client=stubClient({[`POST /fundraising/gifts/${gift.giftId}/corrections`]:{gift:{...gift,version:4}}}),h=hookHarness('src/production/GiftEntryForm.jsx');
  const props=formProps(client,{mode:'correct',gift,donor,initialDraft:null});
  let tree=h.render(props);pickerOf(tree).props.onChange(null);tree=h.render(props);pickerOf(tree).props.onChange(donor);tree=h.render(props);
  change(tree,'reason','Fixed the date');change(tree,'giftDate','2026-11-01');
  await formOf(h.render(props),'Correct gift').props.onSubmit({preventDefault(){}});await flush();
  assert.deepEqual(client.calls[0].body,{expectedVersion:3,reason:'Fixed the date',giftDate:'2026-11-01'});
});

test('an acknowledged gift keeps its donor fixed and says so',()=>{
  const h=hookHarness('src/production/GiftEntryForm.jsx'),acknowledged={...gift,acknowledgement:{acknowledgedOn:'2026-11-03',channel:'email'}};
  const tree=h.render(formProps(stubClient({}),{mode:'correct',gift:acknowledged,donor,initialDraft:null}));
  assert.equal(pickerOf(tree).props.disabled,true);assert.match(textOf(tree),/donor cannot change after acknowledgement/i);
  const open=h.render(formProps(stubClient({}),{mode:'correct',gift,donor,initialDraft:null}));
  assert.doesNotMatch(textOf(open),/donor cannot change after acknowledgement/i);
});

const donorFilterOf=tree=>find(tree,node=>node.props?.inputId==='fr-gifts-donor');

test('the gifts register filters by donor, sends partyId and resets paging, and clearing removes the param',async()=>{
  const client=stubClient({'GET /fundraising/gifts':path=>queryOf(path).cursor?{gifts:[],nextCursor:null,asOf:'2026-11-03'}:{gifts:[gift],nextCursor:'c1',asOf:'2026-11-03'}});
  const h=hookHarness('src/production/FundraisingGifts.jsx'),props=giftsProps(client);
  h.render(props);await runEffects(h);let tree=h.render(props);
  assert.equal(client.calls.some(call=>'partyId' in queryOf(call.path)),false);
  await buttonLabelled(tree,'Load more gifts').props.onClick();tree=h.render(props);
  assert.equal(donorFilterOf(tree).props.value,null);donorFilterOf(tree).props.onChange(otherDonor);tree=h.render(props);
  assert.equal(client.calls.filter(call=>call.path.includes('partyId')).length,0,'nothing is requested until the filters are applied');
  await find(tree,node=>node.type==='form'&&node.props['aria-label']==='Gift filters').props.onSubmit({preventDefault(){}});tree=h.render(props);
  await runEffects(h);tree=h.render(props);
  const filtered=client.calls.at(-1);assert.deepEqual(queryOf(filtered.path),{partyId:otherDonor.partyId,limit:'25'});
  assert.ok(buttonLabelled(tree,'Clear filters'),'a donor filter counts as an active filter');
  buttonLabelled(tree,'Clear filters').props.onClick();tree=h.render(props);await runEffects(h);
  assert.deepEqual(queryOf(client.calls.at(-1).path),{limit:'25'});assert.equal(donorFilterOf(h.render(props)).props.value,null);
});

test('removing only the donor filter and applying drops partyId',async()=>{
  const client=stubClient({'GET /fundraising/gifts':{gifts:[gift],nextCursor:null,asOf:'2026-11-03'}}),h=hookHarness('src/production/FundraisingGifts.jsx'),props=giftsProps(client);
  h.render(props);await runEffects(h);let tree=h.render(props);
  donorFilterOf(tree).props.onChange(otherDonor);tree=h.render(props);
  await find(tree,node=>node.type==='form'&&node.props['aria-label']==='Gift filters').props.onSubmit({preventDefault(){}});h.render(props);await runEffects(h);
  assert.equal(queryOf(client.calls.at(-1).path).partyId,otherDonor.partyId);
  tree=h.render(props);donorFilterOf(tree).props.onChange(null);tree=h.render(props);
  await find(tree,node=>node.type==='form'&&node.props['aria-label']==='Gift filters').props.onSubmit({preventDefault(){}});h.render(props);await runEffects(h);
  assert.equal('partyId' in queryOf(client.calls.at(-1).path),false);
});

test('the donor filter is optional: the picker drops its required marker and the gift form keeps it',()=>{
  const {default:Picker}=bundle('src/production/FundraisingDonorPicker.jsx');
  const optional=html(Picker,{client:stubClient({}),value:null,onChange(){},required:false,label:'Donor',inputId:'fr-gifts-donor'}),required=html(Picker,{client:stubClient({}),value:null,onChange(){},inputId:'x'});
  assert.doesNotMatch(optional,/\(required\)|aria-required/);assert.match(required,/\(required\)/);assert.match(required,/aria-required="true"/);
});

test('a marked business refusal shows the server reason with no Reload prompt',async()=>{
  const reason='This gift is part of an issued annual receipt. Void the annual receipt first.',h=hookHarness('src/production/FundraisingActionDialog.jsx');
  const props={title:'Void gift',fields:[],submitLabel:'Void gift',onClose(){},onReload(){},onSubmit:async()=>{throw refusal(409,reason,'CONFLICT_REFUSED');}};
  let tree=h.render(props);
  await find(tree,node=>node.type==='form').props.onSubmit({preventDefault(){}});tree=h.render(props);
  assert.equal(textOf(find(tree,node=>node.props?.role==='alert')),reason);
  assert.equal(buttonLabelled(tree,'Reload'),null);
});

test('retyping the same pledge total does not ask for a reason; a different total does',async()=>{
  const {pledgeFields}=bundle('src/production/FundraisingPledges.jsx');
  const stored={amountCents:100000,startDate:'2026-01-31',installments:4,frequency:'monthly',status:'active',name:'Annual'};
  const reason=pledgeFields(null,stored).find(spec=>spec.name==='reason'),values={startDate:'2026-01-31',installments:'4',frequency:'monthly',status:'active'};
  for(const amount of ['1000',' 1000 ','1000.0','1000.00'])assert.equal(reason.when({...values,amount}),false,amount);
  assert.equal(reason.when({...values,amount:'1000.01'}),true);assert.equal(reason.when({...values,amount:'1000',status:'paused'}),true);
});

test('a draft receipt prepared under no policy or an earlier one is labelled superseded and offers no issue button',()=>{
  const {default:Receipts}=bundle('src/production/FundraisingReceipts.jsx');
  const current={policy:{policyVersion:2},history:[]};
  const drawn=(policyVersion,{policy=current,selectedId=receipt.receiptId,status='prepared'}={})=>{
    const item={...receipt,status,snapshot:{...receipt.snapshot,policy:policyVersion?{version:policyVersion,wording:'Synthetic words.'}:undefined}};
    return html(Receipts,{client:stubClient({}),access:fundraisingAccess(packs.enabled,'staff'),currency:'USD',locale:'en-US',seed:{receipts:[item],profile,policy,selectedId,annualReceipts:[]}});
  };
  for(const stale of [drawn(1),drawn(null),drawn(1,{policy:{policy:null,history:[]}})]){
    assert.doesNotMatch(stale,/>Issue receipt</);assert.match(stale,/Superseded\./);assert.match(stale,/Prepare a new receipt/);
  }
  assert.match(drawn(2),/>Issue receipt</);assert.doesNotMatch(drawn(2),/Superseded/);
  assert.match(drawn(1,{selectedId:null}),/Superseded/);assert.doesNotMatch(drawn(2,{selectedId:null}),/Superseded/);
  assert.doesNotMatch(drawn(1,{status:'issued'}),/Superseded/);
});

test('approval warnings about text a PDF cannot draw are shown in words as a status',async()=>{
  const warning='Receipt footer cannot be drawn in a PDF.';
  const statusTexts=tree=>findAll(tree,node=>node.props?.role==='status').map(textOf).join(' ');
  const profileClient=stubClient({'POST /fundraising/receipt-profile':{profile:{...profile,profileVersion:2,warnings:[warning]}}});
  const settingsHarness=hookHarness('src/production/FundraisingSettings.jsx'),props={client:profileClient,settings,canWrite:true,seed:{profile}};
  let tree=settingsHarness.render(props);
  find(tree,node=>node.props?.name==='approved').props.onChange({target:{name:'approved',type:'checkbox',checked:true}});tree=settingsHarness.render(props);
  await find(tree,node=>node.type==='form'&&node.props['aria-labelledby']==='fr-profile-title').props.onSubmit({preventDefault(){}});await flush();
  assert.ok(statusTexts(settingsHarness.render(props)).includes(warning),'profile warning');

  const stored={policyVersion:1,jurisdictionCode:'US',receiptWording:'Words.',statementWording:'Words.',statementTitle:'Giving statement',includeReceiptedGifts:true,effectiveFrom:'2026-01-01',approvalReference:'REF'};
  const policyWarning='Statement wording cannot be drawn in a PDF.';
  const policyClient=stubClient({'POST /fundraising/receipt-policy':{policy:{...stored,policyVersion:2,warnings:[policyWarning]}},'GET /fundraising/receipt-policy':{policy:stored,history:[stored]}});
  const policyHarness=hookHarness('src/production/ReceiptPolicySettings.jsx'),policyProps={client:policyClient,canApprove:true,seed:{policy:stored,history:[stored]}};
  tree=policyHarness.render(policyProps);
  find(tree,node=>node.props?.name==='approved').props.onChange({target:{name:'approved',type:'checkbox',checked:true}});tree=policyHarness.render(policyProps);
  change(tree,'effectiveFrom','2026-02-01');change(tree,'approvalReference','REF-2');tree=policyHarness.render(policyProps);
  await find(tree,node=>node.type==='form').props.onSubmit({preventDefault(){}});await flush();
  assert.ok(statusTexts(policyHarness.render(policyProps)).includes(policyWarning),'policy warning');
});

test('HUF and PKR amounts are shown with two decimals, as they are stored',()=>{
  for(const code of ['HUF','PKR'])assert.match(formatMoney(123456,code,'en-US'),/1,234\.56$/,code);
});

test('settings on a saved currency without two decimals carry a standing notice and stay usable',()=>{
  const {default:Settings}=bundle('src/production/FundraisingSettings.jsx');
  const show=(baseCurrency,canWrite=true)=>html(Settings,{client:stubClient({}),settings:{...settings,baseCurrency},canWrite,seed:{profile}});
  for(const canWrite of [true,false])assert.match(show('JPY',canWrite),/Amounts in JPY are kept and shown to two decimal places\./);
  assert.match(show('JPY'),/Save settings/);
  for(const code of ['USD','HUF'])assert.doesNotMatch(show(code),/to two decimal places/,code);
});

test('the receipt policy wording field says Wimblo adds no tax sentence of its own',()=>{
  const {default:Policy}=bundle('src/production/ReceiptPolicySettings.jsx');
  assert.match(html(Policy,{client:stubClient({}),canApprove:true,seed:{policy:null,history:[]}}),/Wimblo adds no tax sentence of its own, so include one here if your organization needs it\./);
});

// A row recorded on an earlier, merged record: partyId is that record, personPartyId is who the donor is now.
const merged={recordedName:'Old Name',personPartyId:ID(70)};
const mergedProps=(extra={})=>{
  const client=stubClient({[`GET /crm/parties/${donor.partyId}`]:{party:{displayName:'Old Name'}},[`GET /crm/parties/${ID(70)}`]:{party:{displayName:'Current Name'}}});
  return {client,access:fundraisingAccess(packs.enabled,'staff'),currency:'USD',settings,reference:seedAll.reference,locale:'en-US',donors:createDonorDirectory(client),...extra};
};
const settled=async(path,props)=>{
  const h=hookHarness(path);
  h.render(props);await runEffects(h);await flush();
  return h.render(props);
};

test('the gift and pledge registers name the donor as they are now and say which earlier record holds the row',async()=>{
  const gifts=await settled('src/production/FundraisingGifts.jsx',mergedProps({seed:{gifts:{gifts:[{...gift,...merged}],nextCursor:null,asOf:'2026-11-03'}}}));
  assert.match(textOf(find(gifts,node=>node.type==='tbody')),/Current NameRecorded under Old Name/);
  assert.ok(find(gifts,node=>node.props?.['aria-label']==='View gift of $125.00 from Current Name, recorded under Old Name'));
  const pledges=await settled('src/production/FundraisingPledges.jsx',mergedProps({seed:{pledges:[{...pledge,...merged}]}}));
  assert.match(textOf(find(pledges,node=>node.type==='tbody')),/Current NameRecorded under Old Name/);
});

test('gift detail looks up the current donor of a merged gift, for the summary and the correction form',async()=>{
  const props=mergedProps({giftId:gift.giftId,seed:{detail:{gift:{...gift,...merged},events:[],receipts:[]}}});
  const h=hookHarness('src/production/GiftDetail.jsx');
  let tree=h.render(props);await runEffects(h);await flush();tree=h.render(props);
  assert.match(textOf(tree),/Current Name/);
  buttonLabelled(tree,'Correct gift').props.onClick();tree=h.render(props);
  assert.equal(find(tree,node=>node.props?.donor?.partyId).props.donor.displayName,'Current Name');
});

test('the donor picker asks the server to leave merged records out before it takes its first matches',async()=>{
  const client=stubClient({'GET /crm/parties':{parties:[]}}),h=hookHarness('src/production/FundraisingDonorPicker.jsx'),props={client,value:null,onChange(){},delay:0};
  let tree=h.render(props);find(tree,node=>node.type==='input').props.onChange({target:{value:'ann'}});h.render(props);
  h.effects().at(-1).fn();await flush();
  assert.equal(queryOf(client.calls[0].path).excludeMerged,'true');
});

// ---------------------------------------------------------------------------------------------------------------
// Part refunds.
// ---------------------------------------------------------------------------------------------------------------

const {validateFields,initialValuesOf,shownFields}=await import('../src/production/fundraisingForms.js');
const splitGift={...gift,allocations:[{designationId:ID(20),amountCents:10000,currency:'USD'},{designationId:ID(21),amountCents:2500,currency:'USD'}]};
function refundDialog(of=splitGift,routes={},extra={}){
  const client=stubClient(routes),h=hookHarness('src/production/GiftDetail.jsx'),
    props=detailProps({client,access:fundraisingAccess(packs.enabled,'owner'),today:'2026-12-01',seed:{detail:{gift:of,events:[],receipts:[]}},...extra});
  let tree=h.render(props);buttonLabelled(tree,'Refund gift').props.onClick();tree=h.render(props);
  const dialog=find(tree,node=>node.type?.name==='FundraisingActionDialog');
  return {client,dialog:dialog.props,open:()=>find(h.render(props),node=>node.type?.name==='FundraisingActionDialog')};
}
const fill=(dialog,over)=>({...initialValuesOf(dialog.fields),reason:'Part back',refundDate:'2026-11-05',...over});
const shown=(dialog,values)=>shownFields(dialog.fields,values).map(spec=>spec.name);
const footerText=(dialog,values)=>renderToStaticMarkup(dialog.footer(values));
const part={refundKind:'part'};

test('the refund form offers a full refund or part of the gift and says that nothing is paid out',()=>{
  const {dialog}=refundDialog(),kind=dialog.fields.find(spec=>spec.name==='refundKind');
  assert.deepEqual(kind.options.map(option=>option.label),['Full refund','Part of the gift']);
  assert.match(dialog.description,/does not send money/i);
  assert.deepEqual(shown(dialog,fill(dialog,{})),['reason','refundDate','refundKind']);
  assert.deepEqual(shown(dialog,fill(dialog,part)),['reason','refundDate','refundKind','amount',`remaining_${ID(20)}`,`remaining_${ID(21)}`]);
  assert.deepEqual(shown(refundDialog(gift).dialog,fill(dialog,part)),['reason','refundDate','refundKind','amount'],'one designation is filled in');
  assert.ok(!refundDialog({...gift,giftType:'in_kind'}).dialog.fields.some(spec=>spec.name==='refundKind'),'in-kind is full only');
});

test('a part refund validates exact cents, shows the running difference and sends the remaining allocations',async()=>{
  const {dialog,client}=refundDialog(splitGift,{[`POST /fundraising/gifts/${gift.giftId}/refund`]:{gift}});
  const values=(amount,first,second)=>fill(dialog,{...part,amount,[`remaining_${ID(20)}`]:first,[`remaining_${ID(21)}`]:second});
  assert.ok(validateFields(dialog.fields,values('125.00','0','0')).errors.amount,'the whole amount is a full refund');
  assert.ok(validateFields(dialog.fields,values('25.001','100','0')).errors.amount);
  assert.ok(validateFields(dialog.fields,values('25.00','80','10')).errors[`remaining_${ID(20)}`],'must add up to what remains');
  assert.ok(validateFields(dialog.fields,values('25.00','70','30')).errors[`remaining_${ID(21)}`],'a designation cannot grow');
  assert.match(footerText(dialog,values('25.00','80','')),/Refunding \$25\.00\. \$100\.00 stays on the gift\..*\$20\.00 still to assign/);
  assert.match(footerText(dialog,values('25.00','100','25')),/\$25\.00 too much/);
  assert.match(footerText(dialog,values('25.00','100','0')),/Every cent that stays is assigned/);
  const ok=validateFields(dialog.fields,values('25.00','100','0'));
  assert.deepEqual(ok.errors,{});
  await dialog.onSubmit(ok.values);
  const {requestId,...body}=client.calls[0].body;
  assert.match(requestId,/^[0-9a-f-]{36}$/);
  assert.deepEqual(body,{expectedVersion:3,reason:'Part back',refundDate:'2026-11-05',amountCents:2500,allocations:[{designationId:ID(20),amountCents:10000}]});
});

test('one designation is filled in automatically and a full refund sends no amount',async()=>{
  const {dialog,client}=refundDialog(gift,{[`POST /fundraising/gifts/${gift.giftId}/refund`]:{gift}});
  assert.match(footerText(dialog,fill(dialog,{...part,amount:'25'})),/\$100\.00 stays on the gift\. It stays in General operations\./);
  await dialog.onSubmit(validateFields(dialog.fields,fill(dialog,{...part,amount:'25'})).values);
  const posted=()=>client.calls.filter(call=>call.method==='POST');
  assert.deepEqual(posted()[0].body.allocations,[{designationId:ID(20),amountCents:10000}]);
  await dialog.onSubmit(validateFields(dialog.fields,fill(dialog,{})).values);
  assert.deepEqual(Object.keys(posted()[1].body).sort(),['expectedVersion','reason','refundDate','requestId']);
});

test('an unconfirmed refund says so and submitting the same details again reuses the request id',async()=>{
  let lost=true;
  const {dialog,client}=refundDialog(gift,{[`POST /fundraising/gifts/${gift.giftId}/refund`]:()=>{if(lost){lost=false;throw refusal(0,'offline','NETWORK_ERROR');}return {gift};}});
  const values=validateFields(dialog.fields,fill(dialog,{...part,amount:'25'})).values;
  await assert.rejects(dialog.onSubmit(values),error=>{assert.match(error.message,/not confirmed/i);return error.code==='NETWORK_ERROR';});
  await dialog.onSubmit(values);
  assert.equal(client.calls[0].body.requestId,client.calls[1].body.requestId);
});

test('gift history shows how much was refunded and what remains',()=>{
  const facts=amountCents=>({giftDate:'2026-11-02',amountCents});
  const adjustments=[{adjustmentId:ID(91),giftId:gift.giftId,kind:'refund',effectiveDate:'2026-11-05',amountCents:2500,currency:'USD',beforeFacts:facts(12500),afterFacts:{...facts(10000),status:'posted'},reason:'Part back',createdAt:'2026-11-05T10:00:00.000Z'},
    {adjustmentId:ID(92),giftId:gift.giftId,kind:'refund',effectiveDate:'2026-11-06',amountCents:10000,currency:'USD',beforeFacts:facts(10000),afterFacts:{...facts(10000),status:'refunded'},reason:'The rest',createdAt:'2026-11-06T10:00:00.000Z'}];
  const events=[{eventId:ID(62),action:'gift.refunded',details:{reason:'Part back',refundedCents:2500,remainingCents:10000},at:'2026-11-05T10:00:00.000Z'}];
  const markup=renderDetail({seed:{detail:{gift,events,receipts:[],adjustments}}});
  assert.match(markup,/\$25\.00 refunded · \$100\.00 remains/);
  assert.match(markup,/\$100\.00 refunded · \$0\.00 remains/);
  assert.match(markup,/Refunded \$25\.00\. \$100\.00 remained\./);
});

// Los Angeles at 18:00 is already the next day in UTC; Karachi at 02:00 is still the day before.
const zoneDays=[['America/Los_Angeles','2026-06-16T01:00:00.000Z','2026-06-15'],['Asia/Karachi','2026-06-15T21:00:00.000Z','2026-06-16']];
const at=(t,instant)=>{t.mock.timers.reset();t.mock.timers.enable({apis:['Date'],now:new Date(instant)});};

test('refund and acknowledgement date limits and defaults use the workspace day, not UTC',t=>{
  for(const [timeZone,instant,day] of zoneDays){
    at(t,instant);
    const dialogOf=name=>{const h=hookHarness('src/production/GiftDetail.jsx'),props=detailProps({access:fundraisingAccess(packs.enabled,'owner'),timeZone});
      buttonLabelled(h.render(props),name).props.onClick();return find(h.render(props),node=>node.type?.name==='FundraisingActionDialog');};
    assert.equal(dialogOf('Refund gift').props.fields.find(spec=>spec.name==='refundDate').max,day,timeZone);
    const thanked=dialogOf('Acknowledge gift').props.fields.find(spec=>spec.name==='acknowledgedOn');
    assert.deepEqual([thanked.max,thanked.value],[day,day],timeZone);
  }
});

test('a new gift and an opened gift are dated by the workspace zone',t=>{
  for(const [timeZone,instant,day] of zoneDays){
    at(t,instant);
    const h=hookHarness('src/production/FundraisingGifts.jsx'),props={...giftsProps(stubClient({})),timeZone,seed:seedAll};
    buttonLabelled(h.render(props),'Record gift').props.onClick();
    assert.equal(find(h.render(props),node=>node.type?.name==='GiftEntryForm').props.today,day,timeZone);
  }
  assert.match(source('src/production/CrmWorkspace.jsx'),/<FundraisingWorkspace [^>]*timeZone=\{config\?\.displayTimezone\}/);
  assert.match(source('src/production/FundraisingWorkspace.jsx'),/const shared=\{.*timeZone/);
});

test('choosing a full refund says the whole amount goes and nothing stays',()=>{
  const {dialog}=refundDialog();
  assert.match(footerText(dialog,fill(dialog,{})),/Refunding all \$125\.00\. Nothing stays on the gift\./);
});

test('correcting a refunded gift says on the amount how far it can go back up, and shows the server refusal',async()=>{
  const adjustments=[{adjustmentId:ID(91),kind:'refund',amountCents:2500,effectiveDate:'2026-11-05',beforeFacts:{},afterFacts:{amountCents:12500,status:'posted'},reason:'Part back',createdAt:'2026-11-05T10:00:00.000Z'}];
  const detail=hookHarness('src/production/GiftDetail.jsx'),detailOf=detailProps({seed:{detail:{gift,events:[],receipts:[],adjustments}}});
  buttonLabelled(detail.render(detailOf),'Correct gift').props.onClick();
  assert.equal(find(detail.render(detailOf),node=>node.type?.name==='GiftEntryForm').props.refundCap,12500);

  const refused='Part of this gift was refunded, so its amount cannot be more than USD 125.00. Record a new gift instead.';
  const client=stubClient({[`POST /fundraising/gifts/${gift.giftId}/corrections`]:refusal(409,refused,'CONFLICT_REFUSED')});
  const open=(refundCap,current=gift)=>{const h=hookHarness('src/production/GiftEntryForm.jsx'),props=formProps(client,{gift:current,donor,initialDraft:null,refundCap});return {h,props};};
  const raise=async({h,props})=>{let tree=h.render(props);change(tree,'amount','130.00');change(h.render(props),'reason','Keyed wrong');
    tree=h.render(props);find(tree,node=>node.type==='button'&&textOf(node).startsWith('Fill remainder')).props.onClick();
    await formOf(h.render(props),'Correct gift').props.onSubmit({preventDefault(){}});await flush();return h.render(props);};
  const stopped=await raise(open(12500));
  assert.equal(client.calls.length,0);
  assert.match(renderToStaticMarkup(stopped),/refunded, so its amount cannot be more than \$125\.00\. Record a new gift instead\./);
  const answered=renderToStaticMarkup(await raise(open(null)));
  assert.match(answered,/role="alert"[^>]*>Part of this gift was refunded/);assert.doesNotMatch(answered,/>Reload</);
  // A gift wrongly corrected below what the refund left can be put back to it.
  const lowered={...gift,amountCents:10000,allocations:[{...gift.allocations[0],amountCents:10000}]},before=client.calls.length;
  const back=open(12500,lowered);change(back.h.render(back.props),'amount','125.00');change(back.h.render(back.props),'reason','Keyed wrong');
  find(back.h.render(back.props),node=>node.type==='button'&&textOf(node).startsWith('Fill remainder')).props.onClick();
  await formOf(back.h.render(back.props),'Correct gift').props.onSubmit({preventDefault(){}});await flush();
  assert.equal(client.calls.length,before+1);
});

// ---------------------------------------------------------------------------------------------------------------
// Payment status on one gift.
// ---------------------------------------------------------------------------------------------------------------

const STATUS_ROUTE='GET /payment-status';
const statusOf=code=>[{id:gift.giftId,part:null,status:code}];
const lineOf=tree=>find(tree,node=>node.type==='p'&&node.props.role==='status');
async function payment(code,extra={}){
  const client=stubClient({[STATUS_ROUTE]:typeof code==='string'?statusOf(code):code}),h=hookHarness('src/production/GiftDetail.jsx'),
    props={client,gift,admin:false,onConfirm:null,arrive:{current:false},...extra};
  h.render(props,'GiftPayment');await runEffects(h);await flush();
  return {client,h,props,tree:()=>h.render(props,'GiftPayment')};
}

test('a gift shows its payment status in words, asked for that gift alone',async()=>{
  for(const [code,words] of [['paid','Payment linked'],['unpaid','No payment linked'],['disputed','Payment disputed'],['nothing_due','Nothing owed'],
    ['settled_zero','Settled, nothing held'],['review','Payments holds less than the gift amount: needs review'],
    ['refund_due','Payments holds more than the gift amount']]){
    const {client,tree}=await payment(code);
    assert.equal(textOf(lineOf(tree())),words,code);
    assert.equal(client.calls[0].path,`/payment-status?kind=gift&ids=${gift.giftId}`);
    assert.equal(buttonLabelled(tree(),'Retry payment status'),null,code);
  }
  const admin=await payment('refund_due',{admin:true});
  assert.equal(textOf(lineOf(admin.tree())),'Payments holds more than the gift amount. Check the gift, then record any refund due in Payments.');
});

test('payment status that cannot be read says so and can be retried without losing focus',async()=>{
  for(const reply of [refusal(503,'down'),'unavailable',[{id:ID(999),part:null,status:'paid'}],statusOf('secret'),{}]){
    const {client,h,tree}=await payment(reply),shown=tree();
    assert.equal(textOf(lineOf(shown)),'Payment status unavailable');
    let focused=0;lineOf(shown).props.ref.current={focus:()=>focused++};
    await buttonLabelled(shown,'Retry payment status').props.onClick();await flush();
    assert.equal(client.calls.length,2);assert.equal(focused,1);
  }
  const stale=await payment(refusal(403,'private','SIGN_IN_AGAIN'));
  assert.match(textOf(lineOf(stale.tree())),/^Payment status unavailable\. Your sign-in is more than 15 minutes old\./);
});

test('only an owner or admin is offered the gift refund for a payment that needs review',async()=>{
  let asked=0;
  const offered=await payment('review',{admin:true,onConfirm:()=>asked++});
  buttonLabelled(offered.tree(),'Confirm gift refund').props.onClick();assert.equal(asked,1);
  assert.equal(buttonLabelled((await payment('review')).tree(),'Confirm gift refund'),null);
  for(const code of ['paid','refund_due','disputed','unpaid'])
    assert.equal(buttonLabelled((await payment(code,{admin:true,onConfirm:()=>asked++})).tree(),'Confirm gift refund'),null,code);
  // A receipted gift cannot be refunded: the button keeps focus, says why and does nothing.
  const blocked=buttonLabelled((await payment('review',{admin:true,onConfirm:()=>asked++,blocked:{'aria-disabled':true,'aria-describedby':'fr-receipt-block'}})).tree(),'Confirm gift refund');
  blocked.props.onClick();assert.equal(asked,1);assert.equal(blocked.props['aria-describedby'],'fr-receipt-block');
});

test('after a confirmed gift refund focus moves to the new payment status',async()=>{
  const {h,props,tree}=await payment('paid',{arrive:{current:true}});
  let focused=0;lineOf(tree()).props.ref.current={focus:()=>focused++};
  await runEffects({effects:()=>h.effects().slice(-1)});
  assert.equal(focused,1);assert.equal(props.arrive.current,false);
});

const paymentOf=tree=>find(tree,node=>node.type?.name==='GiftPayment');

test('the gift never waits for its payment status, and evaluation data asks for none',()=>{
  const markup=renderDetail();
  assert.match(markup,/\$125\.00/);assert.match(markup,/role="status"[^>]*>Checking payment status…/);
  const h=hookHarness('src/production/GiftDetail.jsx');
  assert.equal(paymentOf(h.render(detailProps({client:{...stubClient({}),synthetic:true}}))),null);
});

test('who is offered the gift refund follows the role, the gift and the module',()=>{
  const offered=(role,over={},modules=packs.enabled)=>Boolean(paymentOf(hookHarness('src/production/GiftDetail.jsx')
    .render(detailProps({access:fundraisingAccess(modules,role),seed:{detail:{gift:{...gift,...over},events:[],receipts:[]}}}))).props.onConfirm);
  assert.equal(offered('owner'),true);assert.equal(offered('admin'),true);
  assert.equal(offered('staff'),false);assert.equal(offered('viewer'),false);
  assert.equal(offered('owner',{status:'refunded'}),false);assert.equal(offered('owner',{giftType:'in_kind'}),false);
  assert.equal(offered('owner',{},packs.suspended),false);
});

test('confirming opens the part refund form with no invented amount and saves through the refund route',async()=>{
  const client=stubClient({[`POST /fundraising/gifts/${gift.giftId}/refund`]:{gift},[`GET /fundraising/gifts/${gift.giftId}`]:{gift}}),h=hookHarness('src/production/GiftDetail.jsx'),
    props=detailProps({client,access:fundraisingAccess(packs.enabled,'owner'),today:'2026-12-01'});
  const first=paymentOf(h.render(props));first.props.onConfirm();
  const dialog=find(h.render(props),node=>node.type?.name==='FundraisingActionDialog').props;
  assert.equal(dialog.title,'Confirm gift refund');assert.equal(dialog.submitLabel,'Refund gift');
  const values=initialValuesOf(dialog.fields);
  assert.equal(values.refundKind,'part');assert.equal(values.amount,'');
  await dialog.onSubmit(validateFields(dialog.fields,fill(dialog,{amount:'25'})).values);
  const {requestId,...body}=client.calls[0].body;
  assert.match(requestId,/^[0-9a-f-]{36}$/);assert.equal(body.amountCents,2500);
  assert.equal(first.props.arrive.current,true);
  // A reload after a changed record asks for the status again on the same line, and moves focus to it.
  first.props.arrive.current=false;first.props.onConfirm();
  find(h.render(props),node=>node.type?.name==='FundraisingActionDialog').props.onReload();
  const after=paymentOf(h.render(props));
  assert.equal(after.key,first.key);assert.notEqual(after.props.checked,first.props.checked);assert.equal(first.props.arrive.current,true);
});

const confirmDialog=(client,extra={})=>{
  const h=hookHarness('src/production/GiftDetail.jsx'),props=detailProps({client,access:fundraisingAccess(packs.enabled,'owner'),today:'2026-12-01',...extra});
  const payment=paymentOf(h.render(props));payment.props.onConfirm();
  const dialog=()=>find(h.render(props),node=>node.type?.name==='FundraisingActionDialog');
  return {h,props,payment,dialog};
};

test('a linked gift corrected upward is not called refunded, and the form says to correct the gift instead',()=>{
  const {dialog}=confirmDialog(stubClient({}),{seed:{detail:{gift:{...gift,amountCents:15000},events:[],receipts:[]}}});
  assert.equal(paymentStatusWords('gift','review'),'Payments holds less than the gift amount: needs review');
  assert.equal(paymentStatusWords('gift','review','donation'),'Payments holds less than the donation amount: needs review');
  assert.equal(paymentStatusWords('dues','review'),'Payment needs review');
  assert.match(dialog().props.description,/If the gift amount was corrected by mistake, correct the gift and do not record a refund\./);
});

test('an over-entered refund is warned against, and the excess it leaves does not ask for a refund as if one were owed',async()=>{
  const {dialog}=confirmDialog(stubClient({}));
  assert.match(dialog().props.description,/Check Payments first\. Enter only what has not yet been taken off this gift\./);
  assert.match(dialog().props.description,/does not send money/);
  for(const admin of [false,true]){
    const words=textOf(lineOf((await payment('refund_due',{admin})).tree()));
    assert.match(words,/^Payments holds more than the gift amount/);assert.doesNotMatch(words,/^Refund due|Record the refund/);
  }
});

test('the status line stays through a changed gift or a reload, never showing the older answer',async()=>{
  const {client,h,props,tree}=await payment('review',{admin:true,onConfirm(){},checked:0});
  for(const change of [{gift:{...gift,version:4}},{checked:1}]){
    Object.assign(props,change);
    const before=tree();
    assert.equal(textOf(lineOf(before)),'Checking payment status…');
    assert.equal(buttonLabelled(before,'Confirm gift refund'),null);
    await h.effects()[0].fn();await flush();
    assert.equal(textOf(lineOf(tree())),'Payments holds less than the gift amount: needs review');
  }
  assert.equal(client.calls.length,3);
});

test('focus waits for the status read after a reload, then moves to the line',async()=>{
  const {h,props,tree}=await payment('paid',{checked:0});
  let focused=0;lineOf(tree()).props.ref.current={focus:()=>focused++};
  props.arrive.current=true;props.checked=1;tree();
  await runEffects({effects:()=>h.effects().slice(-1)});
  assert.equal(focused,0,'not on the older answer');
  await h.effects()[0].fn();await flush();tree();
  await runEffects({effects:()=>h.effects().slice(-1)});
  assert.equal(focused,1);assert.equal(props.arrive.current,false);
});

test('a retry while Payments is paused says the status is being read',async()=>{
  const {tree}=await payment('unavailable');
  lineOf(tree()).props.ref.current={focus(){}};
  const pending=buttonLabelled(tree(),'Retry payment status').props.onClick();
  assert.equal(textOf(lineOf(tree())),'Checking payment status…');
  await pending;await flush();
  assert.equal(textOf(lineOf(tree())),'Payment status unavailable');
});

test('a gift that cannot be read again after a refund says so, retries and offers no refund on old data',async()=>{
  let down=true;
  const client=stubClient({[`POST /fundraising/gifts/${gift.giftId}/refund`]:{gift},[`GET /fundraising/gifts/${gift.giftId}`]:()=>{if(down)throw refusal(503,'down');return {gift:{...gift,version:4},events:[],receipts:[]};}});
  const {h,props,payment:first,dialog}=confirmDialog(client),open=dialog().props;
  await open.onSubmit(validateFields(open.fields,fill(open,{amount:'25'})).values);await flush();
  const stale=h.render(props),failure=find(stale,node=>node.props?.tabIndex===-1&&node.type==='div');
  const markup=renderToStaticMarkup(failure);
  assert.match(markup,/role="alert"/);assert.match(markup,/This gift could not be reloaded/);assert.match(markup,/may be out of date/);
  assert.equal(paymentOf(stale).props.onConfirm,null);
  for(const label of ['Refund gift','Correct gift','Void gift'])assert.equal(buttonLabelled(stale,label),null,label);
  let focused=0;failure.props.ref.current={focus:()=>focused++};
  await runEffects({effects:()=>h.effects().slice(-1)});
  assert.equal(focused,1);assert.equal(first.props.arrive.current,false);
  down=false;
  find(failure,node=>node.type==='section').props.children.find(child=>child?.type==='button').props.onClick();
  assert.equal(buttonLabelled(h.render(props),'Refund gift'),null,'still old while it is read again');
  await flush();
  const again=h.render(props);
  assert.ok(paymentOf(again).props.onConfirm);assert.ok(buttonLabelled(again,'Refund gift'));
  assert.equal(first.props.arrive.current,true);
});

test('an unconfirmed refund stays unconfirmed when the sign-in turns out to be old',async()=>{
  let lost=true;
  const {dialog}=refundDialog(gift,{[`POST /fundraising/gifts/${gift.giftId}/refund`]:()=>{if(lost){lost=false;throw refusal(0,'offline','NETWORK_ERROR');}throw refusal(403,'private','SIGN_IN_AGAIN');}});
  const values=validateFields(dialog.fields,fill(dialog,{...part,amount:'25'})).values;
  await assert.rejects(dialog.onSubmit(values),/not confirmed/);
  await assert.rejects(dialog.onSubmit(values),error=>{
    const described=describeFundraisingError(error);
    assert.match(described.message,/^The refund is still unconfirmed\. Your sign-in is more than 15 minutes old\..*check whether it was recorded/);return true;
  });
  const fresh=refundDialog(gift,{[`POST /fundraising/gifts/${gift.giftId}/refund`]:refusal(403,'private','SIGN_IN_AGAIN')}).dialog;
  await assert.rejects(fresh.onSubmit(values),error=>describeFundraisingError(error).kind==='reauth');
});

test('after an earlier confirmed refund the form asks only for what has not been taken off yet',()=>{
  const adjustments=[{adjustmentId:ID(91),kind:'refund',amountCents:1000,effectiveDate:'2026-11-05',beforeFacts:{},afterFacts:{amountCents:9000,status:'posted'},reason:'Part back',createdAt:'2026-11-05T10:00:00.000Z'}];
  const {dialog}=confirmDialog(stubClient({}),{seed:{detail:{gift:{...gift,amountCents:9000},events:[],receipts:[],adjustments}}});
  assert.ok(dialog().props.description.startsWith('Check Payments first. Enter only what has not yet been taken off this gift. '
    +'What stays on the gift must equal what Payments still holds. Too large an amount cannot be put back. '
    +'If the gift amount was corrected by mistake, correct the gift and do not record a refund. '),dialog().props.description);
  assert.doesNotMatch(dialog().props.description,/refunded or lost there/);
});

test('money still held for a voided or fully refunded gift is not compared with the amount in the heading',async()=>{
  for(const status of ['voided','refunded']){
    const staff=await payment('refund_due',{gift:{...gift,status}}),admin=await payment('refund_due',{gift:{...gift,status},admin:true});
    assert.equal(textOf(lineOf(staff.tree())),'Payments still holds money for this gift.',status);
    assert.equal(textOf(lineOf(admin.tree())),'Payments still holds money for this gift. Record any refund due in Payments.',status);
    const other=await payment('paid',{gift:{...gift,status}});
    assert.equal(textOf(lineOf(other.tree())),'Payment linked',status);
  }
});

test('a warning raised behind the correction dialog takes focus once it is closed',async()=>{
  const client=stubClient({[`GET /fundraising/gifts/${gift.giftId}`]:()=>{throw refusal(503,'down');}}),h=hookHarness('src/production/GiftDetail.jsx'),
    props=detailProps({client,access:fundraisingAccess(packs.enabled,'owner')}),formOf=tree=>find(tree,node=>node.type?.name==='GiftEntryForm').props;
  buttonLabelled(h.render(props),'Correct gift').props.onClick();
  formOf(h.render(props)).onSaved({...gift,version:4});await flush();
  const open=h.render(props),warning=find(open,node=>node.type==='div'&&node.props.tabIndex===-1),behind=h.effects().at(-1);
  assert.ok(warning);
  formOf(open).onCancel();
  const closed=h.render(props),after=h.effects().at(-1);
  assert.ok(!find(closed,node=>node.type?.name==='GiftEntryForm'));assert.equal(buttonLabelled(closed,'Correct gift'),null);
  assert.ok(after.deps.some((value,index)=>!Object.is(value,behind.deps[index])),'closing the dialog runs the focus step again');
  let focused=0;warning.props.ref.current={focus:()=>focused++};
  await runEffects({effects:()=>[after]});
  assert.equal(focused,1);
});

test('emailing a receipt confirms the address on file before sending, and says when there is none',async()=>{
  const path=`/fundraising/receipts/${receipt.receiptId}/email`,contactId=ID(77);
  const client=stubClient({[`GET ${path}`]:{contactId,contactVersion:3,email:'donor@example.org'},[`POST ${path}`]:{email:'donor@example.org'}});
  const h=hookHarness('src/production/FundraisingEmailReceipt.jsx'),props={client,access:fundraisingAccess(packs.enabled,'staff'),collection:'receipts',documentId:receipt.receiptId};
  const button=(tree,label)=>find(tree,node=>node.type==='button'&&textOf(node)===label);
  assert.equal(h.render(props),null,'nothing until the address is known');
  h.effects()[0].fn();await flush();
  button(h.render(props),'Email to donor').props.onClick();
  let tree=h.render(props);
  assert.match(textOf(tree),/donor@example\.org/);assert.equal(client.calls.length,1,'confirming has sent nothing');
  assert.equal(button(tree,'Cancel').props.autoFocus,true,'focus moves to the confirmation');
  button(tree,'Cancel').props.onClick();tree=h.render(props);
  assert.equal(button(tree,'Email to donor').props.autoFocus,true,'and comes back after cancelling');
  button(tree,'Email to donor').props.onClick();tree=h.render(props);
  await button(tree,'Send').props.onClick();await flush();
  tree=h.render(props);
  assert.equal(client.calls[1].method,'POST');assert.deepEqual(client.calls[1].body,{contactId,contactVersion:3});
  assert.match(textOf(tree),/Sent to donor@example\.org/);

  const {default:EmailReceipt}=bundle('src/production/FundraisingEmailReceipt.jsx');
  assert.match(html(EmailReceipt,{...props,seed:{contactId:null,email:null}}),/no email address on file/i);
  for(const [reason,pattern] of [['held',/do not contact/i],['deceased',/deceased/i]])assert.match(html(EmailReceipt,{...props,seed:{contactId:null,email:null,reason}}),pattern);
  for(const extra of [{access:fundraisingAccess(packs.enabled,'viewer')},{client:{...client,synthetic:true}}])assert.equal(html(EmailReceipt,{...props,seed:{contactId,email:'donor@example.org'},...extra}),'');
  // Where email is not set up the route does not exist, so nothing is shown at all.
  const off=hookHarness('src/production/FundraisingEmailReceipt.jsx'),offProps={...props,client:stubClient({})};
  off.render(offProps);off.effects()[0].fn();await flush();
  assert.equal(off.render(offProps),null);
  // A send can fail because there is no longer an address. What happened stays on screen and takes focus.
  let gone=false;
  const lost=hookHarness('src/production/FundraisingEmailReceipt.jsx'),lostProps={...props,client:stubClient({
    [`GET ${path}`]:()=>gone?{contactId:null,contactVersion:null,email:null,reason:'none'}:{contactId,contactVersion:3,email:'donor@example.org'},
    [`POST ${path}`]:()=>{gone=true;throw refusal(409,'It was not sent.','CONFLICT_REFUSED');}})};
  lost.render(lostProps);lost.effects()[0].fn();await flush();
  button(lost.render(lostProps),'Email to donor').props.onClick();
  await button(lost.render(lostProps),'Send').props.onClick();await flush();
  const after=lost.render(lostProps);
  assert.match(textOf(after),/no email address on file/i);
  const alert=find(after,node=>node.props?.role==='alert');
  assert.equal(textOf(alert),'It was not sent.');assert.equal(typeof find(after,node=>typeof node.props?.ref==='function')?.props.ref,'function','focus moves to the explanation');
});

// The control that was used disappears when a donor is chosen or changed, so focus would otherwise fall to <body>.
test('choosing or changing a donor moves keyboard focus to the control that replaced the one used',async()=>{
  const h=hookHarness('src/production/FundraisingDonorPicker.jsx'),focused=[];
  const props={client:stubClient({'GET /crm/parties':{parties:[donor]}}),value:null,onChange(){},delay:0};
  const target=name=>({focus:()=>focused.push(name)});
  let tree=h.render(props);find(tree,node=>node.type==='input').props.onChange({target:{value:'ave'}});h.render(props);
  h.effects().at(-1).fn();await flush();tree=h.render(props);
  find(tree,node=>node.type==='button').props.onClick();
  tree=h.render({...props,value:donor});find(tree,node=>node.type==='button').props.ref.current=target('change');h.effects()[0].fn();
  buttonLabelled(tree,'Change donor').props.onClick();
  tree=h.render(props);find(tree,node=>node.type==='input').props.ref.current=target('search');h.effects()[0].fn();
  assert.deepEqual(focused,['change','search']);
});
