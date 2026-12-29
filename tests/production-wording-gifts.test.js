import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {resolveTerms} from '../shared/organizationWording.js';
import {validateFields} from '../src/production/fundraisingForms.js';
import {blankDraft,validateGiftDraft} from '../src/production/fundraisingGiftDraft.js';
import {DRIFT_REASONS,driftLabel,eventLabel} from '../src/production/grantsLabels.js';

// The fundraising, grants and payments screens follow the workspace's words. Each screen is called with a hook
// recorder whose useContext returns those words, so seeded and clicked-into states can be read as text.
const directory=fileURLToPath(new URL('../src/production/',import.meta.url));
const modules=new Map();
function load(file,react){
 if(!modules.has(file))modules.set(file,buildSync({entryPoints:[directory+file+'.jsx'],bundle:true,write:false,format:'cjs',platform:'node',
  external:['react'],loader:{'.css':'empty'},logLevel:'silent'}).outputFiles[0].text);
 const module={exports:{}};
 new Function('require','module','exports',modules.get(file))(id=>{assert.equal(id,'react');return react;},module,module.exports);
 return module.exports;
}
function screen(file,props,wording,name='default'){
 const value={organizationType:'charity',terms:resolveTerms('charity',wording),apply(){}};
 let index=0,live=true;
 const state=[],effects=[];
 const react={...React,useContext:()=>value,
  useState(initial){const make=()=>typeof initial==='function'?initial():initial;if(!live)return [make(),()=>{}];
   const i=index++;if(!(i in state))state[i]=make();return [state[i],next=>{state[i]=typeof next==='function'?next(state[i]):next;}];},
  useRef(initial){return live?state[index++]??={current:initial}:{current:initial};},
  useEffect(fn){if(live)effects.push(fn);},useMemo:fn=>fn(),useCallback:fn=>fn};
 const Component=load(file,react)[name];
 const tree=()=>{live=true;index=0;effects.length=0;return Component(props);};
 const element=check=>{const hit=find(tree(),check);assert.ok(hit,file);return hit;};
 return {tree,effects,element,
  click:label=>element(node=>{if(node.type!=='button')return false;const text=React.Children.toArray(node.props.children).filter(child=>typeof child==='string').join('');
   return label.test?label.test(text):text===label;}).props.onClick({currentTarget:null}),
  async settle(){tree();for(const effect of [...effects])effect();await tick();},
  change:(key,target)=>element(node=>node.props?.name===key).props.onChange({target}),
  submit:()=>element(node=>node.type==='form').props.onSubmit({preventDefault(){}}),
  html(){const next=tree();live=false;return renderToStaticMarkup(next);}};
}
function find(node,check){
 if(!React.isValidElement(node))return null;
 if(check(node))return node;
 for(const child of React.Children.toArray(node.props.children)){const hit=find(child,check);if(hit)return hit;}
 return null;
}
// What a person reads or hears: text and naming attributes, never class names or ids.
const visible=markup=>[...markup.matchAll(/(?:aria-label|placeholder|title)="([^"]*)"|>([^<]+)</g)].map(match=>match[1]??match[2]).join(' ')
 .replaceAll('<!-- -->','').replace(/&#x27;/g,"'").replace(/&amp;/g,'&').replace(/\s+/g,' ');
const tick=()=>new Promise(resolve=>setImmediate(resolve));

const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const client=(reply=()=>({}))=>({request:async(path,options={})=>reply(path,options)});
const access={canRead:true,canWrite:true,canAdmin:true,canExport:true,isAdminRole:true,role:'owner'};
const donor={partyId:id(1),displayName:'Avery Lane',partyType:'person'};
const designation={designationId:id(20),name:'General operations',department:null,parentDesignationId:null,accountCode:null,description:null,status:'active',version:1};
const reference={campaigns:[],designations:[designation]};
const donors={nameOf:()=>'Avery Lane',subscribe:()=>()=>{},lookup:async()=>{}};
const gift={giftId:id(30),partyId:donor.partyId,giftDate:'2026-11-02',amountCents:12500,currency:'USD',giftType:'cash',paymentMethod:'check',giftKind:'one_time',status:'voided',
 statusReason:null,refundDate:null,campaignId:null,pledgeId:null,externalRef:null,notes:null,acknowledgement:null,allocations:[{designationId:id(20),amountCents:12500}],
 activeReceipt:null,version:3};
const posted={...gift,status:'posted',activeReceipt:{receiptNumber:'R-1'}};
const pledge={pledgeId:id(40),partyId:donor.partyId,name:'Capital pledge',amountCents:120000,currency:'USD',startDate:'2026-01-01',installments:12,frequency:'monthly',
 designationId:null,campaignId:null,status:'active',notes:null,version:1,receivedCents:0,balanceCents:120000,overdueCents:0,schedule:[]};
const grant={grantId:id(100),funderPartyId:id(2),funderName:'Riverbend Fund',name:'Literacy',currency:'USD',requestedCents:2000000,stage:'awarded',applicationDeadline:'2026-09-30',
 submittedOn:'2026-09-20',decisionDate:'2026-11-05',awardedCents:2000000,awardPeriodStart:'2027-01-01',awardPeriodEnd:'2027-12-31',externalRef:null,notes:null,openMilestoneCount:0,version:4};
const link={linkId:id(400),grantId:id(100),giftId:id(500),amountCentsAtLink:750000,currency:'USD',giftDateAtLink:'2026-11-20',linkedAt:'2026-11-21T10:00:00.000Z',unlinked:null,version:1};
const reconciliation={available:true,asOf:'2026-12-11',currency:'USD',requestedCents:2000000,awardedCents:2000000,awardUnknown:false,linkedCents:750000,receivedCents:750000,balanceCents:1250000,drift:[]};
const grantAccess={writable:true,admin:true,role:'owner'};
const nothing=()=>{};

const header='external_ref,party_id,gift_date,amount_cents,currency,payment_method,designation_id,pledge_id,receipt_status';
const csv=header+'\r\nREF-1,'+donor.partyId+',2026-01-01,1234,USD,check,'+id(20)+',,none\r\n';
const preview={reviewToken:'a'.repeat(64),committed:false,count:1,totalCents:1234,currency:'USD',receiptCount:0,pledges:[],
 rows:[{externalRef:'REF-1',partyId:donor.partyId,donorName:'Avery Lane',giftDate:'2026-01-01',amountCents:1234,paymentMethod:'check',designationId:id(20),designationName:'Housing',pledgeId:null}],
 designations:[{designationId:id(20),name:'Housing',amountCents:1234}],duplicates:{total:1,matches:1,items:[{row:2,externalRef:'REF-1',existingGiftId:id(30)}]}};

const row={settlementId:id(70),postingId:id(71),status:'posted',currencyScale:2,currency:'USD',amountMinor:100,grossMinor:100,refundMinor:0,lossMinor:0};
const money={amountMinor:100,currency:'USD',currencyScale:2};
const intent={intentId:id(80),...money,partyId:donor.partyId,partyName:'Avery Lane',partyActive:true,partyVersionCurrent:true,version:2,status:'simulated',
 createdAt:'2026-12-04T11:00:00.000Z',updatedAt:'2026-12-04T11:00:00.000Z'};

// A word the workspace typed gets a sentence with no article: "a" or "an" cannot be chosen for it.
const words={gift:{singular:'Offering',plural:'Offerings'},donor:{singular:'Ally',plural:'Allies'},
 person:{singular:'Individual',plural:'Individuals'},organization:{singular:'Agency',plural:'Agencies'}};
const oldWords=/\b(gifts?|donors?|persons?|people|organi[sz]ations?)\b/i;
// The signed-in workspace keeps its own name, and "People & organizations" is the sidebar's page name (not this lane).
const workspace=/this organization|organization’s currency|organization currency|People & organizations/gi;

async function render(spec,wording){
 const h=screen(spec.file,spec.props,wording,spec.name);
 if(spec.act)await spec.act(h);
 return visible(h.html());
}
const cases=[
 {file:'DonorGivingPanel',props:{client:client(),partyId:donor.partyId,locale:'en-US',seed:{currency:'USD',giftCount:2,lifetimeCents:5,largestGiftCents:5}},
  expect:['Offerings','First offering','Last offering','Largest offering']},
 {file:'DonorGivingPanel',props:{client:client(),partyId:donor.partyId,seed:{currency:'USD',giftCount:0,openPledgeBalanceCents:0}},expect:['No offerings recorded for this ally.']},
 {file:'FundraisingCampaigns',props:{client:client(),access,reference:{campaigns:[]}},expect:['Campaigns group offerings for reporting. Offerings can also be recorded without one.']},
 {file:'FundraisingDesignations',props:{client:client(),access,reference:{designations:[]}},expect:['Every offering is allocated','before recording offerings.']},
 {file:'FundraisingDonorPicker',props:{client:client(),value:null,onChange:nothing},expect:['Ally (required)']},
 {file:'FundraisingDonorPicker',props:{client:client(),value:{partyId:id(1)},onChange:nothing},expect:['Selected ally','Change ally']},
 {file:'FundraisingGifts',props:{client:client(),access,currency:'USD',reference,donors,seed:{gifts:{gifts:[gift],nextCursor:'n',asOf:null}}},
  expect:['Offerings','Record offering','Offering filters','Ally','Offerings, newest first','View offering of $125.00 from Avery Lane','Showing 1 offering.','Load more offerings']},
 {file:'FundraisingGifts',props:{client:client(),access,currency:'USD',reference,donors,seed:{gifts:{gifts:[],nextCursor:null}}},
  expect:['No offerings match','Record the first offering to start the register.']},
 {file:'FundraisingGifts',props:{client:client(),access,currency:'USD',reference,donors,seed:{gifts:{gifts:[],nextCursor:null}}},
  act:h=>h.click(/^Record /),expect:['New offering','Back to offerings']},
 {file:'FundraisingImport',props:{client:client(),currency:'USD',access,reference},
  expect:['Import historical offerings','Record up to 100 offerings in USD.','split allocation template for offerings that','equal the offering amount','Only offerings without prior receipts','one active ally per row','Offering CSV file','Expected offering count','Offering import']},
 {file:'FundraisingImport',props:{client:client(()=>preview),currency:'USD',access,reference},
  act:async h=>{h.change('giftFile',{files:[new File([csv],'history.csv')]});h.change('giftCount',{value:'1'});h.change('giftTotal',{value:'1234'});await h.submit();},
  expect:['Review offerings','Offering count','Offering total','Offering details','Ally ID','may duplicate another offering','same ally, date and amount as posted offering','I approve posting these offerings','Post offerings','Offering reconciliation']},
 {file:'FundraisingImportHistory',props:{client:client(()=>({batches:[{batchId:id(90),createdAt:'2026-12-20T09:00:00.000Z',count:2,currency:'USD',totalCents:5}],hasMore:false})),currency:'USD',access},
  act:h=>h.click('Review earlier batches'),expect:['2 offerings ·']},
 {file:'FundraisingOverview',props:{client:client(),currency:'USD',seed:{summary:{rows:[]}}},expect:['No posted offerings in this range','record new offerings.']},
 {file:'FundraisingOverview',props:{client:client(),currency:'USD',seed:{summary:{rows:[{key:'a',label:'Annual',giftCount:1,donorCount:1}],totals:{}}}},expect:['Offerings','Allies']},
 {file:'FundraisingPledges',props:{client:client(),access,currency:'USD',reference,donors,seed:{pledges:[pledge]}},
  act:h=>h.click('Import historical pledge'),expect:['Ally','Ally search','Enter the ally name or known record ID','Ally record ID']},
 {file:'FundraisingRecognition',name:'RecognitionDirectory',props:{client:client(),access},expect:['open the original offering in Offerings.']},
 {file:'FundraisingRecognition',name:'GiftRecognition',props:{client:client(()=>({giftId:id(30),giftVersion:3,revision:0,entries:[]})),access,gift:posted,onReload:nothing},
  act:async h=>{h.click('Manage recognition');await tick();},expect:['Offering recognition','Recognize from individuals or agencies','honor or remember the ally.']},
 {file:'FundraisingSettings',props:{client:client(),firstRun:true,canWrite:true},
  expect:['Every offering is recorded','task for each new offering','currency offerings are recorded in']},
 {file:'FundraisingWorkspace',props:{client:client(),role:'owner',modules:['core','fundraising'].map(code=>({code,state:'enabled',capabilities:{read:true,write:true,export:true}})),
   seed:{settings:{configured:true,baseCurrency:'USD'},reference}},expect:['Offerings','Import offerings']},
 {file:'GiftDetail',props:{client:client(),access,giftId:id(30),reference,donors,onClose:nothing,seed:{detail:{gift:posted,receipts:[],
   events:['imported','created','corrected','voided','refunded','acknowledged'].map((action,i)=>({eventId:id(60+i),action:'gift.'+action,at:'2026-11-02T10:00:00.000Z',details:action==='imported'?{batchId:id(90)}:{}}))}}},
  expect:['Back to offerings','Offering of $125.00','Ally','Offering actions','Correct offering','Acknowledge offering','Void offering','Refund offering','issued for this offering.','The posted offering remains',
   'Historical offering imported','Offering recorded','Offering corrected','Offering voided','Offering refunded','Offering acknowledged','under Import offerings','No receipts for this offering.']},
 {file:'GiftDetail',props:{client:client(),access,giftId:id(30),reference,donors,seed:{detail:{gift,receipts:[],events:[]}}},expect:['This offering is voided.']},
 {file:'GiftEntryForm',props:{client:client(),settings:{baseCurrency:'USD'},designations:[],today:'2026-12-11'},
  expect:['Record offering','Offering date','Offering amount','Offering type','Offering kind','Enter the offering amount','before recording new offerings.']},
 {file:'GiftEntryForm',props:{client:client(),designations:[designation],gift:{...posted,acknowledgement:{acknowledgedOn:'2026-11-03'}}},
  expect:['Correct offering','Ally','The ally cannot change after acknowledgement.','Recorded in the offering history.']},
 {file:'GrantsDetail',props:{client:client(),access:grantAccess,grantId:id(100),today:'2026-12-11',onClose:nothing,
   seed:{detail:{grant,milestones:[],documents:[],giftLinks:[link],events:[],baseCurrency:'USD'},reconciliation}},
  expect:['Offerings and reconciliation','Link offering','Linked to offerings','every linked offering still matches','Received counts posted grant offerings','Linked offerings for Literacy','Offering date',
   'Offering '+id(500),'Unlink offering of $7,500.00 dated 2026-11-20']},
 {file:'GrantsDetail',props:{client:client(),access:grantAccess,grantId:id(100),today:'2026-12-11',onClose:nothing,
   seed:{detail:{grant:{...grant,stage:'submitted'},milestones:[],documents:[],giftLinks:[],events:[]}}},expect:['Offerings can be linked once the grant is awarded.']},
 {file:'GrantsEditDialog',props:{client:client(),today:'2026-12-11',onClose:nothing},expect:['Offerings can only be linked to a grant']},
 {file:'GrantsGiftDialogs',name:'GiftLinkDialog',props:{client:client(),grant,today:'2026-12-11',locale:'en-US',seedGifts:[],onClose:nothing},
  expect:['Link offerings','Link offering','Offerings count toward','Choose from offerings','No eligible posted grant offerings','Offerings applied to a pledge']},
 {file:'GrantsGiftDialogs',name:'GiftUnlinkDialog',props:{client:client(),link,onClose:nothing},expect:['Unlink offering','The offering stops counting']},
 {file:'GrantsStageDialog',props:{client:client(),grant,access:grantAccess,mode:'award',onClose:nothing},expect:['offerings already linked to this grant.']},
 {file:'PaymentsSources',props:{client:client(),access:grantAccess,provider:'test',sources:{gift:true},row,onGuard:nothing},expect:['or change offerings.']},
 {file:'PaymentsSources',props:{client:client(),access:grantAccess,provider:'test',sources:{gift:true},row:{...row,currencyScale:3},onGuard:nothing},
  expect:['Offering comparison requires a two-decimal currency.']},
 {file:'PaymentsSources',props:{client:client(path=>path.includes('candidates')?{candidates:[],page:1,hasMore:false}
    :{settlementId:row.settlementId,eligible:true,version:0,link:null}),access:grantAccess,provider:'test',sources:{gift:true},row,onGuard:nothing},
  act:async h=>{await h.settle();await h.click(/^Find /);},expect:['0 eligible offerings']},
 {file:'PaymentsSources',props:{client:client(()=>({settlementId:row.settlementId,eligible:true,version:0,link:null})),access:grantAccess,provider:'test',sources:{gift:true},row,onGuard:nothing},
  act:h=>h.settle(),expect:['Find offerings']},
 {file:'PaymentsSources',props:{client:client(()=>({settlementId:row.settlementId,eligible:true,version:1,
    link:{kind:'gift',sourceId:id(30),termVersion:null,sourceVersion:3,version:1,current:true}})),access:grantAccess,provider:'test',sources:{gift:true},row,onGuard:nothing},
  act:h=>h.settle(),expect:['Offering ID','Offering version 3']},
 {file:'PaymentsDialog',name:'PaymentsContactPicker',props:{client:client(),onChange:nothing},expect:['Individual or agency']},
 {file:'PaymentsDialog',name:'PaymentsDialog',props:{client:client(),access:grantAccess,provider:'test',action:'refund',row:intent,balances:{availableMinor:100},onClose:nothing},expect:['no offering or receipt changes.']},
 {file:'PaymentsWorkspace',name:'PaymentsSession',props:{client:client(path=>path.includes(intent.intentId)
    ?{provider:'test',intent,settlement:null,page:1,hasMore:false,balances:{capturedMinor:100,refundedMinor:0,disputedMinor:0,lostMinor:0,availableMinor:100},events:[{eventId:id(81),type:'capture',...money,at:intent.createdAt}]}
    :{provider:'test',intents:[intent],page:1,hasMore:false}),access:grantAccess},
  act:async h=>{await h.settle();await h.click('Open planned payment');await tick();},expect:['Practice payments do not change offerings or receipts.']}
];
cases.push(
 {file:'FundraisingPledges',props:{client:client(),access,currency:'USD',reference,donors,seed:{pledges:[pledge]}},
  act:async h=>{h.click('Import historical pledge');await h.element(node=>node.props?.['aria-label']==='Historical pledge import').props.onSubmit({preventDefault(){}});},expect:['Choose from allies and enter the original pledge terms']},
 {file:'GiftDetail',props:{client:client(),access,giftId:id(30),reference,donors,seed:{detail:{gift:posted,receipts:[],events:[]}}},
  act:h=>h.click(/^Acknowledge offering$/i),expect:['Offerings are acknowledged once each.']}
);
const unnamed={...donors,nameOf:()=>null};
const drift=DRIFT_REASONS.map(item=>({linkId:link.linkId,reason:item.value}));
cases.push(
 {file:'FundraisingGifts',props:{client:client(),access,currency:'USD',reference,donors:unnamed,seed:{gifts:{gifts:[gift],nextCursor:null}}},expect:['View offering of $125.00 from Ally']},
 {file:'FundraisingPledges',props:{client:client(),access,currency:'USD',reference,donors:unnamed,seed:{pledges:[pledge]}},expect:['Ally']},
 {file:'GiftDetail',props:{client:client(),access,giftId:id(30),reference,donors:unnamed,seed:{detail:{gift,receipts:[],events:[]}}},expect:['Ally Ally']},
 {file:'GiftEntryForm',props:{client:client(),designations:[designation],today:'2026-12-11'},act:h=>h.submit(),expect:['Choose the ally.']},
 {file:'FundraisingActionDialog',props:{title:'Record pledge',submitLabel:'Record pledge',terms:resolveTerms('charity',words),onSubmit:nothing,
   fields:[{name:'donor',label:'Ally',type:'donor',required:true}]},act:h=>h.submit(),expect:['Choose the ally.']},
 {file:'GrantsDetail',props:{client:client(),access:grantAccess,grantId:id(100),today:'2026-12-11',onClose:nothing,seed:{reconciliation:{...reconciliation,drift},
   detail:{grant,milestones:[],documents:[],giftLinks:[link],baseCurrency:'USD',events:['created','unlinked'].map((action,i)=>({eventId:id(70+i),action:'gift_link.'+action,at:'2026-11-21T10:00:00.000Z'}))}}},
  expect:['The offering can no longer be found','The offering was voided or refunded','The offering amount changed after it was linked','The offering now belongs to a different ally',
   'The offering currency changed','The offering is no longer a grant offering','Offering linked','Offering unlinked']}
);

test('the pledge form hands the workspace words to its dialog',()=>{
 const h=screen('FundraisingPledges',{client:client(),access,currency:'USD',reference,donors,seed:{pledges:[pledge]}},words);
 h.click('Record pledge');
 assert.equal(h.element(node=>node.props?.idPrefix==='fr-pledge').props.terms?.donor.singular,'Ally');
});

// Messages built outside the screens: the workspace's words when given, the charity sentences exactly as before when not.
const draft={...blankDraft({today:'2026-12-11'}),amount:'1',allocations:[],giftType:'in_kind',pledgeId:'x'};
const draftErrors=(extra,terms)=>validateGiftDraft({...draft,...extra},{currency:'USD',gift:{...posted},...(terms&&{terms})}).errors;
const donorField=[{name:'donor',label:'Donor',type:'donor',required:true}];
for(const [name,read,charity,renamed] of [
 ['required donor field',t=>validateFields(donorField,{},t).errors.donor,'Choose the donor.','Choose the ally.'],
 ['draft donor',t=>draftErrors({},t).donor,'Choose the donor.','Choose the ally.'],
 ['draft allocations',t=>draftErrors({},t).allocations,'A gift needs between 1 and 100 allocations.','Enter between 1 and 100 allocations for this offering.'],
 ['draft in-kind method',t=>draftErrors({},t).paymentMethod,'An in-kind gift must use the in-kind method, and only in-kind gifts can.','An in-kind offering must use the in-kind method, and only in-kind offerings can.'],
 ['draft in-kind pledge',t=>draftErrors({},t).pledgeId,'In-kind gifts and fee payments cannot be applied to a pledge.','In-kind offerings and fee payments cannot be applied to a pledge.'],
 ['draft pledge choice',t=>draftErrors({giftType:'cash',giftKind:'pledge_payment',pledgeId:''},t).pledgeId,'Choose the pledge this gift pays.','Choose the pledge this offering pays.'],
 ['draft correction reason',t=>draftErrors({},t).reason,'Say why this gift is being corrected.','Say why this offering is being corrected.'],
 ['drift reasons',t=>DRIFT_REASONS.map(item=>driftLabel(item.value,t)).join('|'),
  'The gift can no longer be found|The gift was voided or refunded|The gift amount changed after it was linked|The gift now belongs to a different donor|The gift currency changed|The gift is no longer a grant gift',
  'The offering can no longer be found|The offering was voided or refunded|The offering amount changed after it was linked|The offering now belongs to a different ally|The offering currency changed|The offering is no longer a grant offering'],
 ['history labels',t=>['gift_link.created','gift_link.unlinked','grant.created'].map(action=>eventLabel(action,t)).join('|'),'Gift linked|Gift unlinked|Grant created','Offering linked|Offering unlinked|Grant created']
])test(`${name}: workspace words, charity words by default`,()=>{
 assert.equal(read(undefined),charity);
 // A word the workspace typed keeps its case.
 assert.equal(read(resolveTerms('charity',words)),renamed.replace(/offering/g,'Offering').replace(/\bally\b/g,'Ally'));
});

for(const file of new Set(cases.map(spec=>spec.file)))test(`${file} uses the workspace words`,async()=>{
 for(const spec of cases.filter(item=>item.file===file)){
  const out=await render(spec,words);
  for(const text of spec.expect)assert.ok(out.toLowerCase().includes(text.toLowerCase()),`${file}: missing "${text}" in: ${out}`);
  assert.doesNotMatch(out,/\b(a|an) (offering|ally|individual|agency)\b/i,file);
  // The grant funder is chosen elsewhere; overview panels owned by other screens are not read here.
  if(file!=='FundraisingWorkspace'){// The prior-receipt comparison is a receipt screen and keeps its words.
    const rest=out.split('Compare prior receipts')[0].replace(workspace,''),hit=rest.match(oldWords);
    assert.equal(hit,null,`${file}: still says "${hit?.[0]}" near: ${rest.slice(Math.max(0,hit?.index-80),hit?.index+40)}`);}
 }
});
test('the fundraising tabs use the workspace words',async()=>{
 const out=await render(cases.find(spec=>spec.file==='FundraisingWorkspace'),words);
 assert.doesNotMatch(out,/\bGifts\b|Import gifts/);
});

const source=(link,extra={})=>({file:'PaymentsSources',props:{client:client(()=>({settlementId:row.settlementId,eligible:true,version:1,link})),
 access:grantAccess,provider:'test',sources:{gift:true},row,onGuard:nothing},...extra});
const linked={kind:'gift',sourceId:id(30),termVersion:null,sourceVersion:3,version:1,current:true};

test('a built-in word keeps its article',async()=>{
 const wording={gift:{singular:'Contribution',plural:'Contributions'}};
 const button=cases.find(spec=>spec.file==='FundraisingGifts'&&spec.act);
 assert.match(await render({...button,props:{...button.props}},wording),/Record a contribution/);
 assert.match(await render(source(linked),wording),/or change a contribution\./);
});

// The small business preset calls a gift a "Payment", which already means something else on the payments screens.
test('payments screens do not say "payment" twice when a gift is called a payment',async()=>{
 const wording={gift:{singular:'Payment',plural:'Payments'}};
 const screens=file=>cases.find(spec=>spec.file===file&&(file!=='PaymentsDialog'||spec.name==='PaymentsDialog'));
 for(const [spec,expect] of [
  [source(linked),'This practice record does not confirm payment or settle a debt. Compare'],
  [source(linked,{act:async h=>{await h.settle();await h.click('Remove comparison');}}),'Practice only. This does not confirm payment or settle a debt.'],
  [screens('PaymentsWorkspace'),'Practice payments do not change receipts.'],
  [screens('PaymentsDialog'),'No money moves and no receipt changes.']
 ]){
  const out=await render(spec,wording);
  assert.ok(out.includes(expect),`${spec.file}: missing "${expect}" in: ${out}`);
 }
});
