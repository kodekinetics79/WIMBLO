import {SIGN_IN_AGAIN,SIGN_IN_AGAIN_MESSAGE} from '../shared/signInAgain.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createSyntheticEvaluationClient} from '../src/production/syntheticEvaluationClient.js';
import {DATASET_MODULE,REPORT_DATASETS as SERVER_DATASETS,csvFromRows} from '../server/production/crmReportingService.js';

const root=new URL('../',import.meta.url),flush=()=>new Promise(resolve=>setTimeout(resolve,0)),source=path=>readFileSync(new URL(path,root),'utf8');

// A one-component hook recorder (same shape as tests/production-fundraising-ui.test.js). Effects are collected, not run.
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
  return {exports,render(props){index=0;effects=[];return exports.default(props);},effects:()=>effects};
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
const named=(tree,name)=>find(tree,node=>node.props?.name===name);

const ID=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const core=(caps={read:true,write:true,export:true})=>({code:'core',name:'Core CRM',state:'enabled',capabilities:caps});
const sales=(caps={read:true,write:true,export:true},state='enabled')=>({code:'sales',name:'Sales',state,capabilities:caps});
const fund=(caps={read:true,write:true,export:true},state='enabled')=>({code:'fundraising',name:'Fundraising',state,capabilities:caps});
const grants=(caps={read:true,write:true,export:true},state='enabled')=>({code:'grants',name:'Grants',state,capabilities:caps});
const off={read:false,write:false,export:false};
const reports=bundle('src/production/ReportsWorkspace.jsx');
const {availableReportDatasets,reportAccessForDataset,reportAccessForModules,REPORT_DATASETS,operatorsForType,buildReportDefinition,formatReportCell,reportColumnLabel}=reports;

// ---------------------------------------------------------------------------------------------------------------
// The UI catalogue must be exactly what the server declares: columns, types and owning pack.
// ---------------------------------------------------------------------------------------------------------------

test('the dataset catalogue mirrors the server field names, types and owning pack exactly',()=>{
  const serverKeys=Object.keys(SERVER_DATASETS);
  assert.deepEqual(Object.keys(REPORT_DATASETS).sort(),serverKeys.sort());
  for(const dataset of serverKeys){
    const fields=Object.entries(SERVER_DATASETS[dataset].fields).map(([name,field])=>[name,field.type]);
    assert.ok(fields.length>2,dataset);
    assert.deepEqual(Object.entries(REPORT_DATASETS[dataset].fields).map(([name,field])=>[name,field.type]),fields,`${dataset} fields`);
    assert.equal(REPORT_DATASETS[dataset].pack,DATASET_MODULE[dataset]??'core',`${dataset} pack`);
    for(const column of REPORT_DATASETS[dataset].defaultColumns)assert.ok(column in REPORT_DATASETS[dataset].fields,`${dataset}.${column}`);
    for(const field of Object.values(REPORT_DATASETS[dataset].fields))assert.ok(field.label.length>1);
  }
  assert.deepEqual(Object.keys(REPORT_DATASETS),['parties','tasks','activities','leads','opportunities','gifts','pledges','grants','grant_milestones','events','event_registrations','volunteer_signups','volunteer_hours','payment_records','settlements','offline_payments','marketing_campaigns','memberships','membership_dues','service_cases']);
  assert.deepEqual(REPORT_DATASETS.opportunities.defaultColumns,['name','status','amountText','currency']);
});

const events=(state='enabled',caps={read:true,write:true,export:true})=>({code:'events',name:'Events',state,capabilities:caps});
const volunteer=(state='enabled',caps={read:true,write:true,export:true})=>({code:'volunteer',name:'Volunteers',state,capabilities:caps});
const readOnly={read:true,write:false,export:true};
const engaged=['events','event_registrations','volunteer_signups','volunteer_hours'];
const engagedOf=(modules,role)=>availableReportDatasets(modules,role).map(item=>item.dataset).filter(name=>engaged.includes(name));

test('events and volunteer datasets follow their module state and the roles of the module screens',()=>{
  assert.deepEqual(engagedOf([core(),events(),volunteer()],'owner'),engaged);
  assert.deepEqual(engagedOf([core(),events(),volunteer()],'staff'),engaged);
  assert.deepEqual(engagedOf([core(),events(),volunteer()],'viewer'),['events','event_registrations','volunteer_signups'],'hours are closed to viewers');
  assert.deepEqual(engagedOf([core(),events('disabled'),volunteer('disabled')],'owner'),[]);
  for(const state of ['suspended','retiring'])
    assert.deepEqual(engagedOf([core(),events(state,readOnly),volunteer(state,readOnly)],'owner'),['events','event_registrations','volunteer_signups'],`${state} packs still read, except hours`);
  assert.deepEqual(engagedOf([core(readOnly),events(),volunteer()],'owner'),['events','event_registrations','volunteer_signups'],'hours need a writable core');
});

test('none of the new datasets can be saved yet; export stays with owner and admin',()=>{
  const modules=[core(),events(),volunteer()];
  for(const dataset of engaged){
    assert.deepEqual(reportAccessForDataset(modules,'owner',dataset),{dataset,canImport:true,canSave:false,canExport:true});
    assert.equal(reportAccessForDataset(modules,'staff',dataset).canExport,false,`staff never exports ${dataset}`);
  }
});

test('a paused module says so on screen, in words, and the offline preview leaves these datasets out',()=>{
  const paused=/Events is paused\. These figures include only what was recorded before the pause\./;
  const screen=modules=>{const h=hookHarness('src/production/ReportsWorkspace.jsx'),p=props(clientFor(),{modules,initialDashboard:{total:3}});choose(h.render(p),'events');return h.render(p);};
  const tree=screen([core(),events('suspended',readOnly)]);
  assert.match(textOf(find(tree,node=>node.props?.role==='status'&&/paused/.test(textOf(node)))),paused);
  assert.doesNotMatch(textOf(screen([core(),events()])),/paused/);
  assert.match(textOf(tree),/cannot be saved yet/);
  const offline=hookHarness('src/production/ReportsWorkspace.jsx').render(props({synthetic:true},{modules:[core(),sales(),events(),volunteer()]}));
  assert.deepEqual(optionsOf(offline).filter(name=>engaged.includes(name)),[]);
});

test('volunteer hours are dated by when the service started, sign-ups by when the shift starts',()=>{
  const {volunteer_hours:hours,volunteer_signups:signups}=REPORT_DATASETS;
  assert.deepEqual([hours.fields.startsAt.label,hours.dateBasis],['Service starts','Service start date (UTC)']);
  assert.deepEqual([signups.fields.shiftStartsAt.label,signups.dateBasis],['Shift starts','Shift start date (UTC)']);
});

test('a paused Core is named on screen too, and a paused owning module is named first',()=>{
  const screen=modules=>{const h=hookHarness('src/production/ReportsWorkspace.jsx'),p=props(clientFor(),{modules,initialDashboard:{total:3}});choose(h.render(p),'events');return h.render(p);};
  const notice=modules=>{const node=find(screen(modules),item=>item.props?.role==='status'&&/paused/.test(textOf(item)));return node?textOf(node):'';};
  const pausedCore={...core(readOnly),state:'suspended'};
  assert.equal(notice([pausedCore,events()]),'Core CRM is paused. These figures include only what was recorded before the pause.');
  assert.match(notice([pausedCore,events('suspended',readOnly)]),/^Events is paused\./);
});

test('event and volunteer timestamps are shown in the workspace time zone and named, while their date filters stay UTC',()=>{
  const clock=new Intl.DateTimeFormat('en-US',{timeZone:'Pacific/Auckland',dateStyle:'medium',timeStyle:'short'});
  for(const dataset of engaged){
    assert.match(REPORT_DATASETS[dataset].dateBasis,/\(UTC\)$/);
    const cell=zone=>formatReportCell(REPORT_DATASETS[dataset],dataset==='events'||dataset==='volunteer_hours'?'startsAt':dataset==='volunteer_signups'?'shiftStartsAt':'createdAt',
      {startsAt:'2026-07-01T23:15:00.000Z',shiftStartsAt:'2026-07-01T23:15:00.000Z',createdAt:'2026-07-01T23:15:00.000Z'},{locale:'en-US',clock,zone});
    assert.match(cell('Pacific/Auckland'),/^Jul 2, 2026, 11:15\sAM Pacific\/Auckland$/,dataset);
    assert.match(cell(undefined),/^Jul 1, 2026, 11:15\sPM UTC$/,dataset);
  }
});

const payments=(state='enabled',caps={read:true,write:true,export:true})=>({code:'payments',name:'Payments',state,capabilities:caps});
const marketing=(state='enabled',caps={read:true,write:true,export:true})=>({code:'marketing',name:'Marketing',state,capabilities:caps});
const held=['payment_records','settlements','marketing_campaigns'];
const heldOf=(modules,role)=>availableReportDatasets(modules,role).map(item=>item.dataset).filter(name=>held.includes(name));

test('payment and campaign datasets follow their module state and the roles of the module screens',()=>{
  const on=[core(),payments(),marketing()];
  for(const role of ['owner','admin'])assert.deepEqual(heldOf(on,role),held,role);
  assert.deepEqual(heldOf(on,'staff'),['marketing_campaigns'],'payments are closed to staff');
  assert.deepEqual(heldOf(on,'viewer'),[]);
  assert.deepEqual(heldOf([core(),payments('disabled',off),marketing('disabled',off)],'owner'),[]);
  for(const state of ['suspended','retiring'])
    assert.deepEqual(heldOf([core(),payments(state,readOnly),marketing(state,readOnly)],'owner'),held,`${state} packs still read`);
  for(const dataset of held)assert.deepEqual(reportAccessForDataset(on,'owner',dataset),{dataset,canImport:true,canSave:false,canExport:true});
  assert.equal(reportAccessForDataset(on,'staff','marketing_campaigns').canExport,false);
});

test('payment and campaign reports never say paid or sent, and name test records as tests',()=>{
  assert.deepEqual(held.map(name=>REPORT_DATASETS[name].label),['Payment records','Settlements entered by staff','Marketing campaigns']);
  assert.equal(REPORT_DATASETS.marketing_campaigns.fields.testRunAt.label,'Test run, no email sent');
  for(const name of held){
    const {fields,label,pulse,noun,dateBasis}=REPORT_DATASETS[name];
    const words=[label,pulse,noun,dateBasis,...Object.values(fields).map(field=>field.label)].join(' | ');
    assert.doesNotMatch(words,/\bpaid\b/i,name);
    assert.doesNotMatch(words.replace('Test run, no email sent',''),/\bsent\b/i,name);
    assert.match(dateBasis,/\(UTC\)$/,name);
  }
});

const fixed={payment_records:'recordType',settlements:'recordType',marketing_campaigns:'emailDelivery'};

test('the column that says a payment or send was only a test is always selected and sent',()=>{
  for(const [dataset,column] of Object.entries(fixed)){
    assert.deepEqual(SERVER_DATASETS[dataset].fixedColumns,[column],dataset);
    assert.deepEqual(REPORT_DATASETS[dataset].fixedColumns,[column],dataset);
    assert.equal(REPORT_DATASETS[dataset].defaultColumns[0],column,dataset);
    assert.deepEqual(buildReportDefinition({dataset,columns:['status']}).definition.columns,[column,'status'],dataset);
    assert.deepEqual(buildReportDefinition({dataset,columns:['status',column]}).definition.columns,['status',column],dataset);
    const h=hookHarness('src/production/ReportsWorkspace.jsx'),p=props(clientFor(),{modules:[core(),payments(),marketing()],initialDashboard:{total:1}});
    let tree=h.render(p);choose(tree,dataset);tree=h.render(p);
    const box=()=>named(tree,`column-${column}`).props;
    assert.equal(box().checked,true,dataset);assert.equal(box().disabled,true,dataset);
    box().onChange({target:{checked:false}});tree=h.render(p);
    assert.equal(box().checked,true,dataset);
    assert.match(textOf(tree),/always included/i,dataset);
  }
});

test('payment amounts say they are the original amount and settlements offer numeric amounts',()=>{
  const labels=dataset=>Object.fromEntries(Object.entries(REPORT_DATASETS[dataset].fields).map(([name,field])=>[name,field.label]));
  for(const name of ['originalAmountText','originalAmountMinor'])assert.match(labels('payment_records')[name],/^Original amount/);
  assert.equal(labels('settlements').grossMinor,'Gross (smallest currency unit)');
  assert.equal(labels('settlements').netText,'Net as entered (text)');
  assert.equal(labels('settlements').netMinor,'Net as entered (smallest currency unit)');
  assert.deepEqual(SERVER_DATASETS.settlements.csvHeaders,{netText:labels('settlements').netText,netMinor:labels('settlements').netMinor});
  const {csv}=csvFromRows([{netText:'USD 1.00',netMinor:100,currency:'USD'}],['netText','netMinor','currency'],{headers:SERVER_DATASETS.settlements.csvHeaders});
  assert.equal(csv,'Net as entered (text),Net as entered (smallest currency unit),currency\r\nUSD 1.00,100,USD\r\n');
  const note='Amounts are as entered. Refunds, losses and disputes recorded after posting are not shown.';
  const h=hookHarness('src/production/ReportsWorkspace.jsx'),p=props(clientFor(),{modules:[core(),payments()],initialDashboard:{total:1}});
  let tree=h.render(p);choose(tree,'payment_records');tree=h.render(p);
  assert.ok(!textOf(tree).includes(note));
  choose(tree,'settlements');tree=h.render(p);
  assert.ok(textOf(tree).includes(note));
  assert.equal(labels('marketing_campaigns').changedAt,'Latest change');
  assert.equal(labels('marketing_campaigns').emailDelivery,'Email sending');
});

test('payments recorded by hand are offered like the other payment records and are never called a test',()=>{
  const offered=(modules,role)=>availableReportDatasets(modules,role).map(item=>item.dataset).includes('offline_payments');
  const on=[core(),payments()];
  for(const role of ['owner','admin'])assert.equal(offered(on,role),true,role);
  for(const role of ['staff','viewer'])assert.equal(offered(on,role),false,role);
  assert.equal(offered([core(),payments('disabled',off)],'owner'),false);
  assert.deepEqual(reportAccessForDataset(on,'owner','offline_payments'),{dataset:'offline_payments',canImport:true,canSave:false,canExport:true});
  const spec=REPORT_DATASETS.offline_payments;
  assert.equal(spec.label,'Payments recorded by hand');
  assert.deepEqual(spec.fixedColumns,['recordType']);
  assert.deepEqual(spec.defaultColumns,['recordType','status','method','receivedOn','netText']);
  assert.deepEqual([spec.fields.status.choices,spec.fields.method.choices],[['Received','Void'],['Cash','Cheque','Bank transfer']]);
  assert.equal(spec.fields.netText.label,'Net held (text)');
  assert.match(spec.dateBasis,/\(UTC\)$/);
  const words=[spec.label,spec.pulse,spec.noun,spec.dateBasis,spec.note,...Object.values(spec.fields).map(field=>field.label)].join(' | ');
  assert.doesNotMatch(words,/\btest\b|\bpaid\b|\bsent\b/i);
  assert.deepEqual(buildReportDefinition({dataset:'offline_payments',columns:['netText']}).definition.columns,['recordType','netText']);
  const h=hookHarness('src/production/ReportsWorkspace.jsx'),p=props(clientFor(),{modules:on,initialDashboard:{total:1}});
  let tree=h.render(p);choose(tree,'offline_payments');tree=h.render(p);
  assert.ok(textOf(tree).includes('Net is what is still held: money returned is taken off, and a void payment has a net of zero.'));
  assert.equal(named(tree,'column-recordType').props.disabled,true);
});

test('a status filter offers the wording the report shows',()=>{
  const expected={payment_records:['prepared','cancelled','Test only, no money moved'],
    settlements:['Unmatched','Matched','Posted'].map(word=>`${word}, test only, no money moved`),marketing_campaigns:['draft','approved']};
  for(const [dataset,choices] of Object.entries(expected)){
    const h=hookHarness('src/production/ReportsWorkspace.jsx'),p=props(clientFor(),{modules:[core(),payments(),marketing()],initialDashboard:{total:1}});
    let tree=h.render(p);choose(tree,dataset);tree=h.render(p);
    buttonLabelled(tree,'Add filter').props.onClick();tree=h.render(p);
    named(tree,'filterField-0').props.onChange({target:{value:'status'}});tree=h.render(p);
    const value=()=>named(tree,'filterValue-0');
    assert.equal(value().type,'select',dataset);
    assert.deepEqual(findAll(value(),node=>node.type==='option').map(node=>node.props.value),['',...choices],dataset);
    named(tree,'filterOperator-0').props.onChange({target:{value:'contains'}});tree=h.render(p);
    assert.equal(value().type,'input',dataset);
    const built=operator=>buildReportDefinition({dataset,columns:['status'],filters:[{field:'status',operator,value:'sent'}]});
    assert.equal(built('eq').ok,false,dataset);assert.match(built('eq').errors.filters[0],/choose/i);
    assert.equal(built('contains').ok,true,dataset);
  }
});

test('operators per field type follow the server rules',()=>{
  assert.deepEqual(operatorsForType('text'),['eq','neq','contains']);
  assert.deepEqual(operatorsForType('integer'),['eq','neq','gte','lte']);
  assert.deepEqual(operatorsForType('id'),['eq','neq']);
  assert.deepEqual(operatorsForType('date'),['eq','neq','gte','lte']);
  assert.deepEqual(operatorsForType('unknown'),[]);
});

// ---------------------------------------------------------------------------------------------------------------
// Which datasets a caller may choose, and what each allows.
// ---------------------------------------------------------------------------------------------------------------

test('datasets follow module capabilities: parties with core read, sales and fundraising only when their pack reads',()=>{
  const names=(modules,role='admin')=>availableReportDatasets(modules,role).map(item=>item.dataset);
  assert.deepEqual(names([core()]),['parties','tasks','activities']);
  assert.deepEqual(names([core(),sales()]),['parties','tasks','activities','leads','opportunities']);
  assert.deepEqual(names([core(),fund()]),['parties','tasks','activities','gifts','pledges']);
  assert.deepEqual(names([core(),sales(),fund()]),['parties','tasks','activities','leads','opportunities','gifts','pledges']);
  assert.deepEqual(names([core(),fund(off,'disabled')]),['parties','tasks','activities'],'a disabled pack hides gifts and pledges entirely');
  assert.deepEqual(names([core(),fund({read:true,write:true,export:true},'disabled')]),['parties','tasks','activities'],'state disabled wins over stale capabilities');
  assert.deepEqual(names([core(),sales({read:false,write:false,export:false},'disabled')]),['parties','tasks','activities']);
  assert.deepEqual(names([core({read:false,write:false,export:false}),sales(),fund()]),[],'nothing is offered without core read');
  assert.deepEqual(names([]),[]);
  assert.deepEqual(names([core(),fund({read:true,write:false,export:true},'suspended')],'viewer'),['parties','tasks','activities','gifts','pledges'],'suspended packs still read');
});

test('the grants datasets match the section 5 field contract and are offered only while the grants pack reads',()=>{
  assert.deepEqual(Object.entries(REPORT_DATASETS.grants.fields).map(([name,field])=>[name,field.type]),[['name','text'],['stage','text'],['currency','text'],['externalRef','text'],['requestedCents','integer'],
    ['awardedCents','integer'],['applicationDeadline','date'],['submittedOn','date'],['decisionDate','date'],['awardPeriodStart','date'],['awardPeriodEnd','date'],['funderPartyId','id'],['createdAt','date']]);
  assert.deepEqual(Object.entries(REPORT_DATASETS.grant_milestones.fields).map(([name,field])=>[name,field.type]),[['name','text'],['kind','text'],['status','text'],['dueDate','date'],['completedOn','date'],
    ['grantId','id'],['ownerIdentityId','id'],['createdAt','date']]);
  assert.equal(REPORT_DATASETS.grant_milestones.fields.completion_reference,undefined,'completion_reference and notes are deliberately not exposed');
  assert.deepEqual([REPORT_DATASETS.grants.pack,REPORT_DATASETS.grant_milestones.pack],['grants','grants']);
  const names=(modules,role='admin')=>availableReportDatasets(modules,role).map(item=>item.dataset);
  assert.deepEqual(names([core(),grants()]),['parties','tasks','activities','grants','grant_milestones']);
  assert.deepEqual(names([core(),sales(),fund(),grants()]),['parties','tasks','activities','leads','opportunities','gifts','pledges','grants','grant_milestones']);
  assert.deepEqual(names([core(),grants(off,'disabled')]),['parties','tasks','activities']);assert.deepEqual(names([core(),grants({read:true,write:true,export:true},'disabled')]),['parties','tasks','activities'],'state disabled wins over stale capabilities');
  assert.deepEqual(names([core(),grants({read:true,write:false,export:true},'suspended')],'viewer'),['parties','tasks','activities','grants','grant_milestones'],'a suspended pack still reads');
  assert.deepEqual(names([core({read:false,write:false,export:false}),grants()]),[]);
  const suspended=[core(),grants({read:true,write:false,export:true},'suspended')];
  assert.deepEqual(reportAccessForDataset(suspended,'owner','grants'),{dataset:'grants',canImport:true,canSave:false,canExport:true});
  assert.equal(reportAccessForDataset([core(),grants()],'staff','grant_milestones').canExport,false,'staff never exports');
  assert.equal(reportAccessForDataset([core(),grants({read:true,write:true,export:false})],'owner','grants').canExport,false,'grants export needs grants export');
});

test('each dataset reports its own save and export permission; export is owner/admin and needs the dataset pack export',()=>{
  const entry=(modules,role,dataset)=>availableReportDatasets(modules,role).find(item=>item.dataset===dataset);
  const modules=[core(),sales({read:true,write:true,export:false}),fund({read:true,write:false,export:true},'suspended')];
  assert.deepEqual(['dataset','label','canSave','canExport'].map(key=>key in entry(modules,'admin','gifts')),[true,true,true,true]);
  assert.deepEqual([entry(modules,'admin','parties').canExport,entry(modules,'admin','opportunities').canExport,entry(modules,'admin','gifts').canExport],[true,false,true]);
  assert.deepEqual([entry(modules,'admin','opportunities').canSave,entry(modules,'admin','gifts').canSave,entry(modules,'staff','opportunities').canSave,entry(modules,'viewer','opportunities').canSave],[true,false,true,false]);
  for(const dataset of ['parties','tasks','activities','leads','opportunities','gifts','pledges'])assert.equal(entry([core(),sales(),fund()],'staff',dataset).canExport,false,`staff never exports ${dataset}`);
  assert.equal(entry([core(),fund({read:true,write:true,export:false})],'owner','pledges').canExport,false,'pledges export needs fundraising export');
  assert.equal(entry([core({read:true,write:true,export:false}),fund()],'owner','gifts').canExport,false,'export also needs core export');
  assert.deepEqual(reportAccessForDataset([core(),fund()],'owner','gifts'),{dataset:'gifts',canImport:true,canSave:true,canExport:true});
  assert.deepEqual(reportAccessForDataset([core(),fund({read:true,write:false,export:false})],'owner','pledges'),{dataset:'pledges',canImport:true,canSave:false,canExport:false});
});

test('reportAccessForModules keeps choosing the same default dataset and permissions as before',()=>{
  assert.deepEqual(reportAccessForModules([core(),sales({read:true,write:false,export:true},'suspended')],'admin'),{dataset:'opportunities',canImport:true,canSave:false,canExport:true});
  assert.equal(reportAccessForModules([core(),sales(undefined,'disabled')],'owner').dataset,'parties');
  assert.deepEqual(reportAccessForModules([core(),fund()],'admin'),{dataset:'parties',canImport:true,canSave:true,canExport:true},'fundraising never changes the default');
  assert.deepEqual(reportAccessForModules([core({read:true,write:true,export:true})],'staff'),{dataset:'parties',canImport:false,canSave:true,canExport:false});
});

// ---------------------------------------------------------------------------------------------------------------
// Building the definition the server will accept.
// ---------------------------------------------------------------------------------------------------------------

const giftFilters=[
  {field:'amountCents',operator:'gte',value:'5000'},{field:'status',operator:'eq',value:'posted'},{field:'partyId',operator:'neq',value:ID(7)},{field:'giftDate',operator:'lte',value:'2026-12-31'},{field:'externalRef',operator:'contains',value:'CHK'}
];

test('a definition carries typed filter values and omits the filters key when there are none',()=>{
  const built=buildReportDefinition({dataset:'gifts',columns:['giftDate','amountCents','currency'],filters:giftFilters});
  assert.equal(built.ok,true);
  assert.deepEqual(built.definition,{dataset:'gifts',columns:['giftDate','amountCents','currency'],filters:[
    {field:'amountCents',operator:'gte',value:5000},{field:'status',operator:'eq',value:'posted'},{field:'partyId',operator:'neq',value:ID(7)},{field:'giftDate',operator:'lte',value:'2026-12-31'},{field:'externalRef',operator:'contains',value:'CHK'}]});
  assert.deepEqual(buildReportDefinition({dataset:'parties',columns:['displayName','status'],filters:[]}).definition,{dataset:'parties',columns:['displayName','status']});
});

test('definitions the server would refuse are refused before any request, with a message per problem',()=>{
  const bad=(dataset,columns,filters)=>buildReportDefinition({dataset,columns,filters});
  const filterError=(field,operator,value,dataset='gifts')=>bad(dataset,['status'],[{field,operator,value}]).errors.filters?.[0];
  assert.match(filterError('amountCents','eq','12.5'),/whole number/i);assert.match(filterError('amountCents','eq','abc'),/whole number/i);
  assert.match(filterError('amountCents','eq','9007199254740993'),/whole number/i);
  assert.match(filterError('amountCents','contains','5'),/operator/i);assert.match(filterError('partyId','gte',ID(1)),/operator/i);assert.match(filterError('status','gte','x'),/operator/i);
  assert.match(filterError('partyId','eq','not-a-uuid'),/identifier/i);assert.match(filterError('giftDate','eq','2026-02-30'),/date/i);assert.match(filterError('giftDate','eq','11/02/2026'),/date/i);
  assert.match(filterError('status','eq','   '),/value/i);assert.match(filterError('status','eq','x'.repeat(501)),/500/);
  assert.match(filterError('nope','eq','x'),/column/i);assert.match(filterError('amountCents','eq','5','parties'),/column/i);
  assert.match(bad('gifts',[],[]).errors.columns,/at least one/i);assert.match(bad('gifts',['nope'],[]).errors.columns,/unknown/i);
  assert.match(bad('nope',['status'],[]).errors.form,/dataset/i);
  assert.match(bad('gifts',['status'],Array.from({length:11},()=>({field:'status',operator:'eq',value:'a'}))).errors.form,/10 filters/);
  assert.equal(bad('gifts',['status'],[{field:'amountCents',operator:'eq',value:'-5'}]).ok,true,'negative whole numbers are valid integers for the server');
  assert.equal(bad('gifts',['status'],[{field:'amountCents',operator:'eq',value:'abc'}]).ok,false);
});

// ---------------------------------------------------------------------------------------------------------------
// Cells and money.
// ---------------------------------------------------------------------------------------------------------------

test('money columns format in the row currency when the currency column is selected, otherwise stay plain integers',()=>{
  const gifts=REPORT_DATASETS.gifts;
  assert.equal(formatReportCell(gifts,'amountCents',{amountCents:12500,currency:'USD'},{columns:['amountCents','currency'],locale:'en-US'}),'$125.00');
  assert.equal(formatReportCell(gifts,'amountCents',{amountCents:12500,currency:'EUR'},{columns:['amountCents','currency'],locale:'en-US'}),'€125.00');
  assert.equal(formatReportCell(gifts,'amountCents',{amountCents:12500,currency:'USD'},{columns:['amountCents'],locale:'en-US'}),'12500','no currency column means no guessing');
  assert.equal(formatReportCell(gifts,'amountCents',{amountCents:12500,currency:null},{columns:['amountCents','currency'],locale:'en-US'}),'12500');
  assert.equal(formatReportCell(gifts,'amountCents',{amountCents:null,currency:'USD'},{columns:['amountCents','currency'],locale:'en-US'}),'—');
  assert.equal(formatReportCell(gifts,'currency',{currency:'USD'},{columns:['currency'],locale:'en-US'}),'USD');
  assert.equal(formatReportCell(REPORT_DATASETS.pledges,'installments',{installments:12},{columns:['installments']}),'12','non-money integers are not money');
  assert.equal(formatReportCell(gifts,'giftDate',{giftDate:'2026-11-02'},{columns:['giftDate']}),'2026-11-02');
  assert.equal(formatReportCell(gifts,'externalRef',{externalRef:null},{columns:['externalRef']}),'—');
  assert.equal(reportColumnLabel(gifts,'amountCents',['amountCents','currency']),'Amount');
  assert.equal(reportColumnLabel(gifts,'amountCents',['amountCents']),'Amount (cents)');
  assert.equal(reportColumnLabel(gifts,'giftDate',['amountCents']),'Gift date');
});

// ---------------------------------------------------------------------------------------------------------------
// The workspace.
// ---------------------------------------------------------------------------------------------------------------

const clientFor=(routes={})=>{
  const calls=[];
  return {calls,request:async(path,options={})=>{
    calls.push({path,method:options.method||'GET',body:options.body,response:options.response,signal:options.signal});
    const key=`${options.method||'GET'} ${path.split('?')[0]}`,handler=routes[key]??routes[path.split('?')[0]];
    if(handler===undefined)return {};
    const value=typeof handler==='function'?handler(path,options):handler;
    if(value instanceof Error)throw value;
    return value;
  }};
}
const all=[core(),sales(),fund()],props=(client,extra={})=>({client,modules:all,role:'admin',locale:'en-US',...extra});
const query=path=>Object.fromEntries(new URLSearchParams(path.split('?')[1]||''));
const runEffects=async h=>{for(const effect of h.effects())effect.fn();await flush();};
const choose=(tree,dataset)=>named(tree,'dataset').props.onChange({target:{name:'dataset',value:dataset}});
const optionsOf=tree=>findAll(named(tree,'dataset'),node=>node.type==='option').map(node=>node.props.value);

test('the dataset chooser lists exactly the allowed datasets, defaulting to the existing choice',()=>{
  const h=hookHarness('src/production/ReportsWorkspace.jsx');
  let tree=h.render(props(clientFor(),{initialDashboard:{total:3}}));
  assert.deepEqual(optionsOf(tree),['parties','tasks','activities','leads','opportunities','gifts','pledges']);assert.equal(named(tree,'dataset').props.value,'opportunities');
  assert.match(textOf(tree),/Pipeline pulse/);
  tree=hookHarness('src/production/ReportsWorkspace.jsx').render(props(clientFor(),{modules:[core(),fund()],initialDashboard:{total:3}}));
  assert.equal(named(tree,'dataset').props.value,'parties');assert.deepEqual(optionsOf(tree),['parties','tasks','activities','gifts','pledges']);
  const pack=hookHarness('src/production/ReportsWorkspace.jsx').render(props(clientFor(),{modules:[core(),sales(),fund(off,'disabled')],initialDashboard:{total:3}}));
  assert.deepEqual(optionsOf(pack),['parties','tasks','activities','leads','opportunities']);assert.doesNotMatch(renderToStaticMarkup(pack),/Gifts|Pledges|fundraising/i);
  const coreOnly=hookHarness('src/production/ReportsWorkspace.jsx').render(props(clientFor(),{modules:[core()],initialDashboard:{total:3}}));
  assert.deepEqual(optionsOf(coreOnly),['parties','tasks','activities']);assert.match(textOf(coreOnly),/Relationship pulse/);
  assert.match(renderToStaticMarkup(React.createElement(hookHarness('src/production/ReportsWorkspace.jsx').exports.default,props(clientFor(),{initialDashboard:{total:3}}))),/<label[^>]*>Dataset/);
});

test('only live lead and opportunity reports explain that the Sales board selection does not limit report scope',()=>{
  const h=hookHarness('src/production/ReportsWorkspace.jsx'),p=props(clientFor(),{role:'viewer'});
  for(const dataset of ['opportunities','leads','tasks','activities','parties','gifts','pledges']){
    choose(h.render(p),dataset);
    const tree=h.render(p),hint=find(tree,node=>node.props?.id==='report-pipeline-scope');
    if(['leads','opportunities'].includes(dataset)){
      assert.ok(hint,dataset);
      assert.match(textOf(hint),/all pipelines you can access, regardless of your Sales board selection/);
      assert.equal(named(tree,'dataset').props['aria-describedby'],hint.props.id);
    }else{
      assert.equal(hint,null,dataset);
      assert.equal(named(tree,'dataset').props['aria-describedby'],undefined);
    }
  }
  const offline=hookHarness('src/production/ReportsWorkspace.jsx').render(props({synthetic:true}));
  assert.doesNotMatch(textOf(offline),/Sales board selection/);
  assert.equal(named(offline,'column-amountCents').props.checked,true);
  assert.equal(named(offline,'column-amountText'),null);
});

test('choosing gifts loads that dataset dashboard, resets columns and offers only gift columns and filters',async()=>{
  const client=clientFor({'GET /crm/dashboard':path=>({dashboard:{dataset:query(path).dataset,total:query(path).dataset==='gifts'?42:7}})}),h=hookHarness('src/production/ReportsWorkspace.jsx'),p=props(client,{initialDashboard:{total:7}});
  let tree=h.render(p);await runEffects(h);assert.equal(client.calls.filter(call=>call.path.startsWith('/crm/dashboard')).length,0,'a seeded dashboard is not requested again');
  choose(tree,'gifts');tree=h.render(p);await runEffects(h);tree=h.render(p);
  assert.equal(query(client.calls.at(-1).path).dataset,'gifts');assert.match(textOf(tree),/Giving pulse/);assert.match(textOf(tree),/42/);
  const columns=findAll(tree,node=>node.props?.name?.startsWith?.('column-')).map(node=>node.props.name.slice(7));
  assert.deepEqual(columns,Object.keys(REPORT_DATASETS.gifts.fields));
  assert.deepEqual(columns.filter(name=>named(tree,`column-${name}`).props.checked).sort(),[...REPORT_DATASETS.gifts.defaultColumns].sort());
  buttonLabelled(tree,'Add filter').props.onClick();tree=h.render(p);
  assert.deepEqual(findAll(named(tree,'filterField-0'),node=>node.type==='option').map(node=>node.props.value),Object.keys(REPORT_DATASETS.gifts.fields));
  choose(tree,'pledges');tree=h.render(p);assert.equal(named(tree,'filterField-0'),null,'switching dataset clears filters that no longer apply');
  assert.match(textOf(tree),/Pledge pulse/);
});

test('the dashboard of a switched dataset says it is loading, then unavailable on failure, never a stale or zero total',async()=>{
  const client=clientFor({'GET /crm/dashboard':()=>Object.assign(new Error('offline'),{status:500})}),h=hookHarness('src/production/ReportsWorkspace.jsx'),p=props(client,{initialDashboard:{total:7}});
  let tree=h.render(p);choose(tree,'gifts');tree=h.render(p);assert.match(textOf(tree),/Calculating the dashboard/);assert.doesNotMatch(textOf(tree),/\b7\b/);
  await runEffects(h);tree=h.render(p);assert.match(textOf(tree),/Dashboard unavailable/);assert.match(textOf(find(tree,node=>node.props?.role==='alert')),/offline/);
});

test('a column picker cannot be emptied and each filter row only offers the operators its field type allows',()=>{
  const h=hookHarness('src/production/ReportsWorkspace.jsx'),p=props(clientFor(),{initialDashboard:{total:1}});
  let tree=h.render(p);choose(tree,'gifts');tree=h.render(p);
  for(const name of REPORT_DATASETS.gifts.defaultColumns.slice(1))named(tree,`column-${name}`).props.onChange({target:{checked:false}}),tree=h.render(p);
  named(tree,`column-${REPORT_DATASETS.gifts.defaultColumns[0]}`).props.onChange({target:{checked:false}});tree=h.render(p);
  assert.equal(named(tree,`column-${REPORT_DATASETS.gifts.defaultColumns[0]}`).props.checked,true,'the last column stays selected');
  buttonLabelled(tree,'Add filter').props.onClick();tree=h.render(p);
  const ops=()=>findAll(named(tree,'filterOperator-0'),node=>node.type==='option').map(node=>node.props.value);
  assert.deepEqual(ops(),['eq','neq','contains']);
  named(tree,'filterField-0').props.onChange({target:{value:'amountCents'}});tree=h.render(p);assert.deepEqual(ops(),['eq','neq','gte','lte']);
  named(tree,'filterValue-0').props.onChange({target:{value:'5000'}});tree=h.render(p);
  named(tree,'filterField-0').props.onChange({target:{value:'partyId'}});tree=h.render(p);assert.deepEqual(ops(),['eq','neq']);assert.equal(named(tree,'filterValue-0').props.value,'','changing the field clears the typed value');
  named(tree,'filterField-0').props.onChange({target:{value:'giftDate'}});tree=h.render(p);assert.equal(named(tree,'filterValue-0').props.type,'date');
  for(let count=1;count<10;count++){buttonLabelled(tree,'Add filter')?.props.onClick();tree=h.render(p);}
  assert.equal(findAll(tree,node=>node.props?.name?.startsWith?.('filterField-')).length,10);assert.equal(buttonLabelled(tree,'Add filter').props.disabled,true,'the server allows 10 filters');
  buttonLabelled(tree,'Remove filter 1').props.onClick();tree=h.render(p);assert.equal(findAll(tree,node=>node.props?.name?.startsWith?.('filterField-')).length,9);
});

test('the preview posts the typed definition, formats money in the row currency and labels columns',async()=>{
  const rows=[{giftDate:'2026-11-02',amountCents:12500,currency:'USD',status:'posted'},{giftDate:'2026-11-01',amountCents:5,currency:'EUR',status:'posted'}];
  const client=clientFor({'POST /crm/reports/execute':{dataset:'gifts',rows,truncated:false}}),h=hookHarness('src/production/ReportsWorkspace.jsx'),p=props(client,{initialDashboard:{total:1}});
  let tree=h.render(p);choose(tree,'gifts');tree=h.render(p);
  buttonLabelled(tree,'Add filter').props.onClick();tree=h.render(p);
  named(tree,'filterField-0').props.onChange({target:{value:'amountCents'}});tree=h.render(p);named(tree,'filterOperator-0').props.onChange({target:{value:'gte'}});tree=h.render(p);
  named(tree,'filterValue-0').props.onChange({target:{value:'1'}});tree=h.render(p);
  const columns=['giftDate','amountCents','currency','status'];
  for(const name of Object.keys(REPORT_DATASETS.gifts.fields))if(named(tree,`column-${name}`).props.checked!==columns.includes(name)){named(tree,`column-${name}`).props.onChange({target:{checked:columns.includes(name)}});tree=h.render(p);}
  assert.equal(find(tree,node=>node.type==='table'),null,'no table before a preview is run');
  await find(tree,node=>node.type==='form'&&node.props['aria-label']==='Report definition').props.onSubmit({preventDefault(){}});await flush();tree=h.render(p);
  const call=client.calls.find(item=>item.path==='/crm/reports/execute');
  assert.equal(call.method,'POST');assert.deepEqual(call.body,{definition:{dataset:'gifts',columns,filters:[{field:'amountCents',operator:'gte',value:1}]}});
  const text=textOf(find(tree,node=>node.type==='table'));
  assert.match(text,/\$125\.00/);assert.match(text,/€0\.05/);assert.match(text,/Amount/);assert.doesNotMatch(text,/12500/);
  assert.deepEqual(findAll(tree,node=>node.type==='th'&&node.props.scope==='col').map(textOf),['Gift date','Amount','Currency','Status']);
  assert.ok(find(tree,node=>node.type==='caption'));assert.doesNotMatch(textOf(tree),/more rows exist/i);
});

test('without the currency column, money stays a plain integer and the header says cents; truncation is stated',async()=>{
  const client=clientFor({'POST /crm/reports/execute':{dataset:'pledges',rows:[{name:'Capital pledge',amountCents:120000}],truncated:true}}),h=hookHarness('src/production/ReportsWorkspace.jsx'),p=props(client,{initialDashboard:{total:1}});
  let tree=h.render(p);choose(tree,'pledges');tree=h.render(p);
  for(const name of Object.keys(REPORT_DATASETS.pledges.fields)){const wanted=['name','amountCents'].includes(name);if(named(tree,`column-${name}`).props.checked!==wanted){named(tree,`column-${name}`).props.onChange({target:{checked:wanted}});tree=h.render(p);}}
  await find(tree,node=>node.type==='form'&&node.props['aria-label']==='Report definition').props.onSubmit({preventDefault(){}});await flush();tree=h.render(p);
  const text=textOf(find(tree,node=>node.type==='table'));assert.match(text,/120000/);assert.match(text,/Amount \(cents\)/);assert.doesNotMatch(text,/\$/);
  assert.match(textOf(tree),/more rows exist/i);
});

test('an invalid filter is refused with a field-level message and nothing is sent; a failed preview is announced and retryable',async()=>{
  let attempts=0;
  const client=clientFor({'POST /crm/reports/execute':()=>++attempts===1?Object.assign(new Error('Report filter is invalid.'),{status:400}):{dataset:'gifts',rows:[],truncated:false}}),h=hookHarness('src/production/ReportsWorkspace.jsx'),p=props(client,{initialDashboard:{total:1}});
  let tree=h.render(p);choose(tree,'gifts');tree=h.render(p);buttonLabelled(tree,'Add filter').props.onClick();tree=h.render(p);
  named(tree,'filterField-0').props.onChange({target:{value:'amountCents'}});tree=h.render(p);named(tree,'filterValue-0').props.onChange({target:{value:'12.5'}});tree=h.render(p);
  const submit=()=>find(tree,node=>node.type==='form'&&node.props['aria-label']==='Report definition').props.onSubmit({preventDefault(){}});
  await submit();await flush();tree=h.render(p);
  assert.equal(client.calls.some(call=>call.path==='/crm/reports/execute'),false);
  assert.match(textOf(find(tree,node=>node.props?.id==='report-filter-0-error')),/whole number/i);assert.equal(named(tree,'filterValue-0').props['aria-invalid'],'true');
  named(tree,'filterValue-0').props.onChange({target:{value:'1250'}});tree=h.render(p);
  await submit();await flush();tree=h.render(p);assert.match(textOf(find(tree,node=>node.props?.role==='alert')),/Report filter is invalid\./);
  await submit();await flush();tree=h.render(p);assert.equal(find(tree,node=>node.props?.role==='alert'),null);assert.match(textOf(tree),/No rows match/i);
});

test('a preview becomes stale the moment the definition changes and asks to be run again',async()=>{
  const client=clientFor({'POST /crm/reports/execute':{dataset:'gifts',rows:[{status:'posted'}],truncated:false}}),h=hookHarness('src/production/ReportsWorkspace.jsx'),p=props(client,{initialDashboard:{total:1}});
  let tree=h.render(p);choose(tree,'gifts');tree=h.render(p);
  await find(tree,node=>node.type==='form'&&node.props['aria-label']==='Report definition').props.onSubmit({preventDefault(){}});await flush();tree=h.render(p);
  assert.ok(find(tree,node=>node.type==='table'));
  named(tree,'column-giftType').props.onChange({target:{checked:true}});tree=h.render(p);
  assert.equal(find(tree,node=>node.type==='table'),null);assert.match(textOf(tree),/Run the preview again/i);
  choose(tree,'parties');tree=h.render(p);assert.doesNotMatch(textOf(tree),/Run the preview again/i);
});

test('export and save use the selected dataset, its columns and its filters, and follow that dataset permissions',async()=>{
  const client=clientFor({'POST /crm/exports':'giftDate\r\n2026-11-02\r\n','POST /crm/reports':{report:{reportId:ID(9)}}}),h=hookHarness('src/production/ReportsWorkspace.jsx');
  globalThis.URL.createObjectURL??=()=>'blob:x';globalThis.URL.revokeObjectURL??=()=>{};
  const p=props(client,{modules:[core(),sales({read:true,write:true,export:false}),fund({read:true,write:false,export:true},'suspended')],initialDashboard:{total:1}});
  let tree=h.render(p);
  assert.equal(buttonLabelled(tree,'Export complete CSV').props.disabled,true,'opportunities: sales export is off');assert.equal(buttonLabelled(tree,'Save report').props.disabled,false);
  choose(tree,'gifts');tree=h.render(p);
  assert.equal(buttonLabelled(tree,'Export complete CSV').props.disabled,false,'gifts: fundraising export is on, even while suspended');assert.equal(buttonLabelled(tree,'Save report').props.disabled,true,'a suspended pack cannot write');
  buttonLabelled(tree,'Add filter').props.onClick();tree=h.render(p);named(tree,'filterField-0').props.onChange({target:{value:'status'}});tree=h.render(p);named(tree,'filterValue-0').props.onChange({target:{value:'posted'}});tree=h.render(p);
  globalThis.document??={createElement:()=>({click(){}})};
  await buttonLabelled(tree,'Export complete CSV').props.onClick();await flush();
  const exported=client.calls.find(call=>call.path==='/crm/exports');
  assert.deepEqual(exported.body,{definition:{dataset:'gifts',columns:REPORT_DATASETS.gifts.defaultColumns,filters:[{field:'status',operator:'eq',value:'posted'}]}});assert.equal(exported.response,'text');
  const staff=hookHarness('src/production/ReportsWorkspace.jsx'),sp=props(client,{role:'staff',modules:[core(),fund()],initialDashboard:{total:1}});
  let staffTree=staff.render(sp);choose(staffTree,'gifts');staffTree=staff.render(sp);
  assert.equal(buttonLabelled(staffTree,'Export complete CSV').props.disabled,true,'staff never export');
  named(staffTree,'reportName').props.onChange({target:{value:'Large gifts'}});staffTree=staff.render(sp);
  await find(staffTree,node=>node.type==='form'&&node.props['aria-label']==='Save report definition').props.onSubmit({preventDefault(){}});await flush();
  assert.deepEqual(client.calls.find(call=>call.path==='/crm/reports').body,{name:'Large gifts',definition:{dataset:'gifts',columns:REPORT_DATASETS.gifts.defaultColumns}});
});

test('the report builder form is labelled, its fields have visible labels and nothing is injected as raw html',()=>{
  const {default:Workspace}=bundle('src/production/ReportsWorkspace.jsx'),markup=renderToStaticMarkup(React.createElement(Workspace,props(clientFor(),{initialDashboard:{total:2}})));
  assert.match(markup,/Year to date/);assert.match(markup,/opportunities in range/);
  assert.match(markup,/aria-label="Report definition"/);assert.match(markup,/<legend>Columns<\/legend>/);assert.match(markup,/<label[^>]*for="report-dataset"[^>]*>Dataset/);
  assert.match(markup,/<select[^>]*id="report-dataset"/);assert.doesNotMatch(markup,/dangerouslySetInnerHTML/);
  const css=source('src/production/production.css');assert.match(css,/Report builder datasets/);
  assert.doesNotMatch(source('src/production/ReportsWorkspace.jsx'),/fetch\(|localStorage|sessionStorage|dangerouslySetInnerHTML/);
});

// ---------------------------------------------------------------------------------------------------------------
// Synthetic evaluation answers the same questions offline and truthfully.
// ---------------------------------------------------------------------------------------------------------------

test('synthetic dashboards and previews answer gifts and pledges from the synthetic fundraising data, not opportunities',async()=>{
  const client=createSyntheticEvaluationClient(),year='2000-01-01',far='2099-12-31';
  const total=async dataset=>(await client.request(`/crm/dashboard?dataset=${dataset}&from=${year}&to=${far}`)).dashboard.total;
  const gifts=(await client.request('/fundraising/gifts?limit=100')).gifts,pledges=(await client.request('/fundraising/pledges?limit=100')).pledges,opportunities=(await client.request('/crm/opportunities?limit=100')).opportunities;
  assert.equal(await total('gifts'),gifts.length);assert.equal(await total('pledges'),pledges.length);assert.equal(await total('opportunities'),opportunities.length);
  assert.ok(gifts.length>0&&pledges.length>0&&gifts.length!==opportunities.length,'the totals must not just echo opportunities');
  assert.equal(await client.request(`/crm/dashboard?dataset=gifts&from=2000-01-01&to=2000-01-02`).then(result=>result.dashboard.total),0,'the dashboard honours its date range');
  const full=await client.request('/crm/reports/execute',{method:'POST',body:{definition:{dataset:'gifts',columns:['giftDate','amountCents','currency']}}});
  assert.equal(full.dataset,'gifts');assert.equal(full.rows.length,gifts.length);assert.deepEqual(Object.keys(full.rows[0]),['giftDate','amountCents','currency']);
  assert.deepEqual(full.rows.map(row=>row.amountCents).sort(),gifts.map(item=>item.amountCents).sort());
  const biggest=Math.max(...gifts.map(item=>item.amountCents)),filtered=await client.request('/crm/reports/execute',{method:'POST',body:{definition:{dataset:'gifts',columns:['amountCents'],filters:[{field:'amountCents',operator:'gte',value:biggest}]}}});
  assert.ok(filtered.rows.length>=1&&filtered.rows.every(row=>row.amountCents>=biggest));
  const donor=gifts[0].partyId,byDonor=await client.request('/crm/reports/execute',{method:'POST',body:{definition:{dataset:'gifts',columns:['partyId'],filters:[{field:'partyId',operator:'eq',value:donor}]}}});
  assert.deepEqual([...new Set(byDonor.rows.map(row=>row.partyId))],[donor]);
  const people=await client.request('/crm/reports/execute',{method:'POST',body:{definition:{dataset:'parties',columns:['displayName'],filters:[{field:'displayName',operator:'contains',value:'atlas'}]}}});
  assert.deepEqual(people.rows.map(row=>row.displayName),['Atlas Workshop (Synthetic)']);
});

test('saved reports load from the API, reopen their exact definition and distinguish failed reads',async()=>{
  const definition={dataset:'parties',columns:['displayName'],filters:[{field:'status',operator:'eq',value:'active'}]};
  let unavailable=true;
  const client=clientFor({'GET /crm/reports':()=>unavailable?new Error('Saved reports unavailable'):({reports:[{reportId:ID(99),name:'Saved relationships',definition}],hasMore:false})});
  const h=hookHarness('src/production/ReportsWorkspace.jsx'),p=props(client,{modules:[core()],initialDashboard:{total:1}});
  h.render(p);await runEffects(h);let tree=h.render(p);
  assert.match(textOf(tree),/Saved reports unavailable/);
  assert.doesNotMatch(textOf(tree),/No saved reports yet/);
  unavailable=false;await buttonLabelled(tree,'Retry saved reports').props.onClick();tree=h.render(p);
  const open=buttonLabelled(tree,'Saved relationships');assert.ok(open,'Saved report must be reopenable');open.props.onClick();tree=h.render(p);
  assert.equal(named(tree,'column-status').props.checked,false);
  assert.equal(named(tree,'filterField-0').props.value,'status');assert.equal(named(tree,'filterValue-0').props.value,'active');
  assert.equal(named(tree,'reportName').props.value,'Saved relationships');
});

test('invalid import preview exposes row errors, retains the source and cannot commit',async()=>{
  const csv='external_key,display_name,first_name,last_name\r\nkey,,Ada,Example\r\n';
  const client=clientFor({'POST /crm/imports/preview':{batch:{batchId:ID(90),version:1,invalidCount:1,validCount:0,errors:[{rowNumber:2,field:'display_name',code:'REQUIRED'}]}}});
  const h=hookHarness('src/production/ReportsWorkspace.jsx'),p=props(client,{modules:[core()],initialDashboard:{total:1}});
  let tree=h.render(p);await find(tree,node=>node.type==='input'&&node.props.type==='file').props.onChange({target:{files:[{name:'invalid.csv',text:async()=>csv}]}});tree=h.render(p);
  await buttonLabelled(tree,'Preview file').props.onClick();tree=h.render(p);
  assert.equal(buttonLabelled(tree,'Commit import').props.disabled,true);
  assert.match(textOf(tree),/Row 2: display_name — REQUIRED/);assert.match(textOf(tree),/invalid.csv/);
  await buttonLabelled(tree,'Commit import').props.onClick();
  assert.equal(client.calls.some(call=>call.path.endsWith('/commit')),false);
  await buttonLabelled(tree,'Preview file').props.onClick();assert.equal(client.calls.at(-1).body,csv);
});

test('import commit announces confirmed counts, clears the source and refreshes dashboard only after success',async()=>{
  const csv='external_key,display_name,first_name,last_name\r\nkey,Ada Example,Ada,Example\r\n';
  let refused=true;
  const proposal={batchId:ID(90),version:1,status:'previewed',sourceSha256:'b'.repeat(64),rowCount:1,validCount:1,invalidCount:0,insertedCount:1,updatedCount:0,unchangedCount:0};
  const client=clientFor({'POST /crm/imports/preview':{batch:proposal},
    [`POST /crm/imports/${ID(90)}/commit`]:()=>refused?new Error('Commit unavailable'):({batch:{...proposal,status:'committed',version:2}}),
    'GET /crm/dashboard':{dashboard:{dataset:'parties',total:2}}});
  const h=hookHarness('src/production/ReportsWorkspace.jsx'),p=props(client,{modules:[core()],initialDashboard:{total:1}});
  let tree=h.render(p);await find(tree,node=>node.type==='input'&&node.props.type==='file').props.onChange({target:{files:[{name:'people.csv',text:async()=>csv}]}});tree=h.render(p);
  await buttonLabelled(tree,'Preview file').props.onClick();tree=h.render(p);await buttonLabelled(tree,'Commit import').props.onClick();tree=h.render(p);
  assert.match(textOf(tree),/Commit unavailable/);assert.match(textOf(tree),/people.csv/);assert.doesNotMatch(textOf(tree),/Import committed/);
  refused=false;await buttonLabelled(tree,'Commit import').props.onClick();await flush();tree=h.render(p);
  assert.match(textOf(tree),/Import committed: 1 new, 0 updated, 0 unchanged/);assert.doesNotMatch(textOf(tree),/Commit unavailable|people.csv/);
  assert.equal(buttonLabelled(tree,'Commit import').props.disabled,true);assert.equal(buttonLabelled(tree,'Preview file').props.disabled,true);
  assert.ok(client.calls.some(call=>call.path.startsWith('/crm/dashboard')));
});

test('reopening a persisted custom-sort report preserves sort on execution, export and save',async()=>{
  const definition={dataset:'parties',columns:['displayName','status'],filters:[],sort:{field:'displayName',direction:'desc'}};
  const client=clientFor({'GET /crm/reports':{reports:[{reportId:ID(98),name:'Descending relationships',definition}]},'POST /crm/reports/execute':{rows:[]},'POST /crm/exports':'displayName,status\r\n','POST /crm/reports':{report:{reportId:ID(97)}}});
  const h=hookHarness('src/production/ReportsWorkspace.jsx'),p=props(client,{modules:[core()],initialDashboard:{total:1}});
  h.render(p);await runEffects(h);let tree=h.render(p);buttonLabelled(tree,'Descending relationships').props.onClick();tree=h.render(p);
  await find(tree,node=>node.type==='form'&&node.props['aria-label']==='Report definition').props.onSubmit({preventDefault(){}});
  assert.deepEqual(client.calls.find(call=>call.path==='/crm/reports/execute').body.definition.sort,definition.sort);
  await buttonLabelled(tree,'Export complete CSV').props.onClick();
  assert.deepEqual(client.calls.find(call=>call.path==='/crm/exports').body.definition.sort,definition.sort);
  await find(tree,node=>node.type==='form'&&node.props['aria-label']==='Save report definition').props.onSubmit({preventDefault(){}});
  assert.deepEqual(client.calls.find(call=>call.path==='/crm/reports'&&call.method==='POST').body.definition.sort,definition.sort);
});

const reportForm=(tree,label='Report definition')=>find(tree,node=>node.type==='form'&&node.props['aria-label']===label);
const submitReport=(tree,label)=>reportForm(tree,label).props.onSubmit({preventDefault(){}});
const editReport=(tree,name,value)=>named(tree,name).props.onChange({target:{value}});

test('report range and sort match calendar boundaries and allow sorting by an unselected field',()=>{
  const base={dataset:'parties',columns:['displayName']},sort={field:'createdAt',direction:'desc'};
  for(const dateRange of [{from:'2024-02-29',to:'2024-02-29'},{from:'2024-01-01',to:'2025-01-01'}]){
    const input={...base,dateRange,sort};
    assert.deepEqual(buildReportDefinition(input).definition,input);
  }
  for(const dateRange of [{from:'2024-01-01'},{to:'2024-01-01'},{from:'2023-02-29',to:'2023-03-01'},
    {from:'0000-01-01',to:'0000-01-02'},{from:'2024-02-02',to:'2024-02-01'},{from:'2024-01-01',to:'2025-01-02'}]){
    assert.ok(buildReportDefinition({...base,dateRange}).errors.dateRange,JSON.stringify(dateRange));
  }
  for(const sort of [{field:'giftDate',direction:'asc'},{field:'status',direction:'sideways'}]){
    assert.ok(buildReportDefinition({...base,sort}).errors.sort);
  }
});

test('range and ordering controls label each date basis and reset on dataset change',()=>{
  const h=hookHarness('src/production/ReportsWorkspace.jsx'),p=props(clientFor(),{modules:[...all,grants()]});
  let tree=h.render(p);
  for(const [dataset,basis] of Object.entries({parties:'Created date (UTC)',tasks:'Created date (UTC)',activities:'Activity date (UTC)',leads:'Created date (UTC)',opportunities:'Created date (UTC)',gifts:'Gift date',pledges:'Start date',grants:'Application deadline',grant_milestones:'Due date'})){
    choose(tree,dataset);tree=h.render(p);
    assert.ok(textOf(find(tree,node=>node.props?.id==='report-date-hint')).includes(basis),dataset);
    for(const [name,label] of Object.entries({fromDate:'From date',throughDate:'Through date',sortField:'Sort by',sortDirection:'Sort direction'})){
      const control=named(tree,name);assert.equal(textOf(find(tree,node=>node.type==='label'&&node.props.htmlFor===control.props.id)),label);
    }
    assert.equal(named(tree,'fromDate').props.value,'');assert.equal(named(tree,'sortDirection').props.disabled,true);
    assert.deepEqual(findAll(named(tree,'sortField'),node=>node.type==='option').map(node=>node.props.value),['',...Object.keys(REPORT_DATASETS[dataset].fields)]);
    editReport(tree,'fromDate','2024-02-29');tree=h.render(p);
    editReport(tree,'sortField','createdAt');tree=h.render(p);assert.equal(named(tree,'sortDirection').props.value,'asc');
  }
});

test('saved ranges and sorts reopen intact and share one definition across preview, export and save',async()=>{
  const definition={dataset:'gifts',columns:['status'],filters:[{field:'amountCents',operator:'gte',value:100}],
    dateRange:{from:'2024-02-29',to:'2024-03-31'},sort:{field:'giftDate',direction:'desc'}};
  const client=clientFor({'GET /crm/reports':{reports:[{reportId:ID(70),name:'Spring gifts',definition},
    {reportId:ID(71),name:'All gifts',definition:{dataset:'gifts',columns:['status']}}]},'POST /crm/exports':'status'});
  const h=hookHarness('src/production/ReportsWorkspace.jsx'),p=props(client,{initialDashboard:{total:1}});
  h.render(p);await runEffects(h);buttonLabelled(h.render(p),'Spring gifts').props.onClick();let tree=h.render(p);
  for(const [name,value] of Object.entries({fromDate:'2024-02-29',throughDate:'2024-03-31',sortField:'giftDate',sortDirection:'desc'}))assert.equal(named(tree,name).props.value,value);
  await submitReport(tree);await buttonLabelled(tree,'Export complete CSV').props.onClick();await submitReport(tree,'Save report definition');
  assert.deepEqual(client.calls.filter(call=>call.method==='POST').map(call=>call.body.definition),[definition,definition,definition]);
  buttonLabelled(tree,'Clear dates').props.onClick();tree=h.render(p);editReport(tree,'sortField','');tree=h.render(p);
  await submitReport(tree);
  assert.deepEqual(client.calls.at(-1).body.definition,{dataset:'gifts',columns:['status'],filters:definition.filters});
  buttonLabelled(h.render(p),'Spring gifts').props.onClick();buttonLabelled(h.render(p),'All gifts').props.onClick();tree=h.render(p);
  for(const name of ['fromDate','throughDate','sortField'])assert.equal(named(tree,name).props.value,'');
  assert.equal(named(tree,'sortDirection').props.disabled,true);assert.match(textOf(tree),/Loaded All gifts\./);
  assert.equal(find(tree,node=>node.type==='h2'&&textOf(node)==='Build a report').props.tabIndex,-1);
});

test('partial report ranges stop every action and edits invalidate late and completed previews even after reverting',async()=>{
  let finish;
  const client=clientFor({'POST /crm/reports/execute':()=>new Promise(resolve=>{finish=resolve;})});
  const h=hookHarness('src/production/ReportsWorkspace.jsx'),p=props(client),render=()=>h.render(p);
  const edit=(name,value)=>editReport(render(),name,value);
  edit('fromDate','2024-02-29');
  await submitReport(render());await submitReport(render(),'Save report definition');await buttonLabelled(render(),'Export complete CSV').props.onClick();
  assert.equal(client.calls.length,0);assert.equal(named(render(),'throughDate').props['aria-invalid'],'true');
  assert.match(textOf(find(render(),node=>node.props?.role==='alert')),/both dates/i);
  edit('throughDate','2024-03-01');edit('sortField','createdAt');edit('sortDirection','desc');
  const pending=submitReport(render());
  assert.deepEqual(client.calls.at(-1).body.definition.dateRange,{from:'2024-02-29',to:'2024-03-01'});
  assert.deepEqual(client.calls.at(-1).body.definition.sort,{field:'createdAt',direction:'desc'});
  edit('sortDirection','asc');edit('sortDirection','desc');finish({rows:[{name:'Late result'}]});await pending;
  assert.equal(find(render(),node=>node.type==='table'),null);assert.ok(buttonLabelled(render(),'Run preview'));
  const fresh=submitReport(render());finish({rows:[{name:'Current result'}]});await fresh;assert.ok(find(render(),node=>node.type==='table'));
  edit('throughDate','2024-03-02');edit('throughDate','2024-03-01');
  assert.equal(find(render(),node=>node.type==='table'),null);assert.match(textOf(render()),/Run the preview again/i);
});

// One-time preparation runs on the server. The browser only schedules, reads and cancels.
const scheduledReport={reportId:ID(71),version:3,name:'Saved relationships',dataset:'parties',definition:{dataset:'parties',columns:['displayName']}};
const schedule={scheduleId:ID(72),reportId:scheduledReport.reportId,reportVersion:3,dueAt:'2099-03-07T12:34:00.000Z',status:'pending',version:1};
const prepared={...schedule,status:'ready',version:2};
const schedulesPath='/crm/report-schedules';
const fixtureList=(...schedules)=>({schedules,hasMore:false});
const schedulePanel=(client,extra={})=>{
  const h=hookHarness('src/production/ReportsWorkspace.jsx');
  const tree=h.render(props(client,{initialDashboard:{total:1},...extra}));
  return find(tree,node=>node.props?.savedReports);
};
async function scheduleHarness(client,extra={},reports=[scheduledReport]){
  const panel=schedulePanel(client,extra);assert.ok(panel,'Owner or admin should see the schedule panel');
  const h=hookHarness('src/production/ReportSchedules.jsx'),p={...panel.props,savedReports:{status:'ready',reports}};
  const render=()=>h.render(p);
  render();const cleanups=h.effects().map(effect=>effect.fn());await flush();
  return {render,p,change:(name,value)=>editReport(render(),name,value),click:label=>buttonLabelled(render(),label).props.onClick({currentTarget:{focus(){}}}),
    submit:()=>find(render(),node=>node.type==='form').props.onSubmit({preventDefault(){}}),unmount:()=>cleanups.forEach(fn=>fn?.())};
}

test('saved report pages stay bounded and supply the visible report to the builder and scheduler',async()=>{
  const recent=Array.from({length:100},(_,i)=>({...scheduledReport,reportId:ID(i+201),name:'Recent '+i}));
  const middle={...scheduledReport,name:'September activity'},oldest={...scheduledReport,reportId:ID(98),name:'July activity'};
  const client=clientFor({'GET /crm/reports':path=>{
    const {before}=query(path);
    if(before===middle.reportId)return {reports:[oldest],hasMore:false};
    if(before===recent.at(-1).reportId)return {reports:[middle],hasMore:true};
    return {reports:recent,hasMore:true};
  }});
  const h=hookHarness('src/production/ReportsWorkspace.jsx'),p=props(client,{initialDashboard:{total:1}});
  const render=()=>h.render(p),click=label=>buttonLabelled(render(),label).props.onClick();
  const list=()=>find(render(),node=>node.props?.['aria-label']==='Saved reports');
  const shown=()=>find(render(),node=>node.props?.savedReports).props.savedReports.reports;
  render();await runEffects(h);
  assert.equal(client.calls[0].path,'/crm/reports?limit=100');
  assert.equal(findAll(list(),node=>node.type==='li').length,100);
  assert.equal(buttonLabelled(list(),'Newer reports'),null);
  assert.ok(buttonLabelled(list(),'Older reports'));
  await click('Older reports');
  assert.equal(client.calls.at(-1).path,'/crm/reports?limit=100&before='+recent.at(-1).reportId);
  assert.equal(findAll(list(),node=>node.type==='li').length,1);
  assert.deepEqual(shown(),[middle]);
  await click('Older reports');assert.deepEqual(shown(),[oldest]);
  assert.equal(find(list(),node=>node.type==='h2').props.tabIndex,-1);
  const panel=find(render(),node=>node.props?.savedReports);
  const scheduler=hookHarness('src/production/ReportSchedules.jsx');
  const choices=named(scheduler.render(panel.props),'scheduledReport');
  assert.deepEqual(findAll(choices,node=>node.type==='option').map(node=>node.props.value),['',oldest.reportId]);
  assert.equal(buttonLabelled(list(),'Older reports'),null);
  await click(oldest.name);assert.equal(named(render(),'reportName').props.value,oldest.name);
  await click('Newer reports');assert.deepEqual(shown(),[middle]);
  await click('Newer reports');assert.deepEqual(shown(),recent);
  assert.equal(client.calls.at(-1).path,'/crm/reports?limit=100');
});

test('broken cursors or oversized pages are refused and access loss clears the old list',async()=>{
  let response;
  const client=clientFor({'GET /crm/reports':path=>query(path).before?response:{reports:[scheduledReport],hasMore:true}});
  const h=hookHarness('src/production/ReportsWorkspace.jsx'),p=props(client,{initialDashboard:{total:1}}),render=()=>h.render(p);
  render();await runEffects(h);
  for(const reports of [[{...scheduledReport,reportId:'invalid'}],[scheduledReport],[],
    Array.from({length:101},(_,i)=>({...scheduledReport,reportId:ID(i+300)}))]){
    response={reports,hasMore:true};
    await buttonLabelled(render(),'Older reports').props.onClick();
    assert.ok(find(render(),node=>node.props?.role==='alert'));
    assert.ok(buttonLabelled(render(),scheduledReport.name));
    assert.equal(buttonLabelled(render(),'Newer reports'),null);
  }
  response=Object.assign(new Error('Denied'),{status:403});
  await buttonLabelled(render(),'Older reports').props.onClick();
  assert.equal(buttonLabelled(render(),scheduledReport.name),null);
  assert.ok(buttonLabelled(render(),'Retry saved reports'));
});

test('saving during a page request aborts the old request and keeps the first page after a late response',async()=>{
  const recent={...scheduledReport,name:'Recent result'},saved={...scheduledReport,name:'Just saved',reportId:ID(123)};
  let finish,savedNow=false;
  const client=clientFor({
    'GET /crm/reports':path=>query(path).before?new Promise(resolve=>{finish=resolve;}):{reports:[savedNow?saved:recent],hasMore:true},
    'POST /crm/reports':()=>{savedNow=true;return {report:saved};}
  });
  const h=hookHarness('src/production/ReportsWorkspace.jsx'),p=props(client,{initialDashboard:{total:1}}),render=()=>h.render(p);
  render();await runEffects(h);
  const pending=buttonLabelled(render(),'Older reports').props.onClick(),signal=client.calls.at(-1).signal;
  named(render(),'reportName').props.onChange({target:{value:saved.name}});
  await find(render(),node=>node.props?.['aria-label']==='Save report definition').props.onSubmit({preventDefault(){}});
  assert.equal(signal.aborted,true);assert.equal(client.calls.at(-1).path,'/crm/reports?limit=100');
  finish({reports:[{...recent,name:'Late report'}],hasMore:false});await pending;
  assert.ok(buttonLabelled(render(),saved.name));assert.equal(buttonLabelled(render(),'Late report'),null);
  assert.equal(buttonLabelled(render(),'Newer reports'),null);
});

test('failed page reads preserve a retry, and changing client hides old rows immediately and cancels stale reads',async()=>{
  let fail=true,finish;
  const client=clientFor({'GET /crm/reports':path=>{
    if(!query(path).before)return {reports:[scheduledReport],hasMore:true};
    if(fail)throw Error('private backend details');
    return new Promise(resolve=>{finish=resolve;});
  }});
  const h=hookHarness('src/production/ReportsWorkspace.jsx'),p=props(client,{initialDashboard:{total:1}}),render=()=>h.render(p);
  render();const cleanups=h.effects().map(effect=>effect.fn());await flush();
  await buttonLabelled(render(),'Older reports').props.onClick();
  assert.ok(buttonLabelled(render(),scheduledReport.name));assert.doesNotMatch(textOf(render()),/private backend details/);
  assert.ok(find(render(),node=>node.props?.role==='alert'));
  fail=false;const pending=buttonLabelled(render(),'Older reports').props.onClick();
  const signal=client.calls.at(-1).signal;
  p.client=clientFor({'GET /crm/reports':{reports:[],hasMore:false}});
  assert.equal(buttonLabelled(render(),scheduledReport.name),null);
  cleanups.forEach(cleanup=>cleanup?.());await runEffects(h);assert.equal(signal.aborted,true);
  finish({reports:[scheduledReport],hasMore:false});await pending;
  assert.equal(buttonLabelled(render(),scheduledReport.name),null);assert.match(textOf(render()),/No saved reports yet/);
  assert.equal(p.client.calls[0].path,'/crm/reports?limit=100');
});

test('scheduled reports require owner/admin read, with write permission for scheduling and cancelling',async()=>{
  const client=clientFor({[schedulesPath]:fixtureList(schedule)});
  for(const role of ['viewer','staff'])assert.equal(schedulePanel(client,{role}),null);
  assert.equal(schedulePanel(client,{role:'admin',modules:[core(off)]}),null);
  assert.equal(client.calls.length,0);
  const read=await scheduleHarness(client,{role:'owner',modules:[core({read:true,write:false})]});
  assert.ok(textOf(read.render()).includes('Pending'));assert.equal(buttonLabelled(read.render(),'Cancel preparation'),null);
  assert.equal(buttonLabelled(read.render(),'Schedule report'),null);read.unmount();
  const restricted=await scheduleHarness(client,{modules:[core(),fund({read:true,write:false})]},
    [scheduledReport,{...scheduledReport,reportId:ID(73),dataset:'gifts',definition:{dataset:'gifts',columns:['giftDate']}}]);
  const values=findAll(named(restricted.render(),'scheduledReport'),node=>node.type==='option').map(node=>node.props.value);
  assert.deepEqual(values,['',scheduledReport.reportId]);restricted.unmount();
});

test('scheduled reports submit only the saved version and a real future UTC minute, blocking doubles and cancelling once',async()=>{
  let finish;
  const client=clientFor({['GET '+schedulesPath]:fixtureList(),['POST '+schedulesPath]:()=>new Promise(resolve=>{finish=resolve;}),
    ['POST '+schedulesPath+'/'+schedule.scheduleId+'/cancel']:{schedule:{...schedule,status:'cancelled',version:2}}});
  const h=await scheduleHarness(client);
  assert.match(textOf(h.render()),/Preparation time \(UTC\)/);
  h.change('scheduledReport',scheduledReport.reportId);
  for(const invalid of ['','2000-01-01T00:00','2099-02-29T12:34','2099-01-01T24:10','2099-03-07T12:34Z']){
    h.change('prepareAt',invalid);await h.submit();assert.ok(find(h.render(),node=>node.props?.role==='alert'));
  }
  assert.equal(client.calls.length,1);
  h.change('prepareAt','2099-03-07T12:34');
  const submit=find(h.render(),node=>node.type==='form').props.onSubmit,first=submit({preventDefault(){}});await submit({preventDefault(){}});
  assert.equal(client.calls.length,2);assert.deepEqual(client.calls.at(-1).body,{reportId:scheduledReport.reportId,reportVersion:3,dueAt:schedule.dueAt});
  finish({schedule});await first;assert.match(textOf(h.render()),/Pending/);assert.match(textOf(h.render()),/2099-03-07 12:34 UTC/);
  await h.click('Cancel preparation');assert.match(textOf(h.render()),/Cancelled/);assert.equal(buttonLabelled(h.render(),'Cancel preparation'),null);
  assert.equal(client.calls.at(-1).path,schedulesPath+'/'+schedule.scheduleId+'/cancel');assert.deepEqual(client.calls.at(-1).body,{});h.unmount();
});

test('scheduled reports refresh pending status and display only the requested prepared columns, with an honest truncation notice',async()=>{
  let list=fixtureList(schedule);
  const client=clientFor({[schedulesPath]:()=>list,[schedulesPath+'/'+schedule.scheduleId+'/result']:{schedule:prepared,
    result:{dataset:'parties',columns:['displayName'],rows:[{displayName:'Avery',secret:'Private details'}],truncated:true}}});
  const h=await scheduleHarness(client);assert.equal(buttonLabelled(h.render(),'View prepared report'),null);
  list=fixtureList(prepared,{...schedule,scheduleId:ID(74),status:'failed'});await h.click('Refresh schedules');
  assert.match(textOf(h.render()),/Ready/);assert.match(textOf(h.render()),/Failed/);
  await h.click('View prepared report');
  const tree=h.render();assert.equal(textOf(find(tree,node=>node.type==='caption')),'Prepared report');
  assert.match(textOf(tree),/Avery/);assert.doesNotMatch(textOf(tree),/Private details/);assert.match(textOf(tree),/more rows/i);
  await h.click('Close prepared report');assert.equal(find(h.render(),node=>node.type==='table'),null);
  assert.ok(client.calls.every(call=>call.method==='GET'));h.unmount();
});

test('a schedule mutation denied after sign-in expiry explains how to regain access without assuming a role change',async()=>{
  const denied=Object.assign(new Error('Request was refused.'),{status:403});
  for(const create of [true,false]){
    const client=clientFor({['GET '+schedulesPath]:fixtureList(schedule),['POST '+schedulesPath]:denied,
      ['POST '+schedulesPath+'/'+schedule.scheduleId+'/cancel']:denied});
    const h=await scheduleHarness(client);
    if(create){
      h.change('scheduledReport',scheduledReport.reportId);h.change('prepareAt','2099-03-07T12:34');await h.submit();
    }else await h.click('Cancel preparation');
    assert.match(textOf(find(h.render(),node=>node.props?.role==='alert')),/sign in again.*access/i);
    assert.equal(buttonLabelled(h.render(),'Cancel preparation'),null);
    await h.click('Refresh schedules');
    assert.ok(buttonLabelled(h.render(),'Cancel preparation'));h.unmount();
  }
});

test('cancelling the sign-in confirmation keeps the chosen report, the time and the schedules on screen',async()=>{
  const declined=Object.assign(new Error(SIGN_IN_AGAIN_MESSAGE),{status:440,code:SIGN_IN_AGAIN});
  const client=clientFor({['GET '+schedulesPath]:fixtureList(schedule),['POST '+schedulesPath]:declined,
    ['POST '+schedulesPath+'/'+schedule.scheduleId+'/cancel']:declined});
  const h=await scheduleHarness(client);
  h.change('scheduledReport',scheduledReport.reportId);h.change('prepareAt','2099-03-07T12:34');await h.submit();
  assert.equal(textOf(find(h.render(),node=>node.props?.role==='alert')),SIGN_IN_AGAIN_MESSAGE);
  assert.equal(named(h.render(),'scheduledReport').props.value,scheduledReport.reportId);
  assert.equal(named(h.render(),'prepareAt').props.value,'2099-03-07T12:34');
  assert.ok(buttonLabelled(h.render(),'Cancel preparation'));
  await h.click('Cancel preparation');
  assert.ok(buttonLabelled(h.render(),'Cancel preparation'));h.unmount();
});

test('prepared work identifies the original scope instead of inferring it from current Sales access',async()=>{
  for(const [workScope,label] of [['party','People and organizations only'],['sales','People, organizations, leads and opportunities'],['unknown','Original work scope unavailable']]){
    const client=clientFor({[schedulesPath]:fixtureList(prepared),
      [schedulesPath+'/'+prepared.scheduleId+'/result']:{schedule:prepared,result:{dataset:'tasks',workScope,columns:['title'],rows:[],truncated:false}}});
    const report={...scheduledReport,dataset:'tasks',definition:{dataset:'tasks',columns:['title']}};
    const h=await scheduleHarness(client,{},[report]);
    await h.click('View prepared report');
    assert.ok(textOf(h.render()).includes(label),label);
    h.unmount();
  }
});

test('tasks, activities and leads have usable default columns and readable private results gated by their module',async()=>{
  for(const [dataset,field,value] of [['tasks','title','File receipt'],['activities','summary','Discuss proposal'],['leads','source','Referral']]){
    const client=clientFor({[schedulesPath]:fixtureList(prepared),
      [schedulesPath+'/'+prepared.scheduleId+'/result']:{schedule:prepared,result:{dataset,columns:[field],rows:[{[field]:value}],truncated:false}},
      'POST /crm/reports/execute':{rows:[],truncated:false}});
    const report={...scheduledReport,dataset,definition:{dataset,columns:[field]}};
    const h=await scheduleHarness(client,{},[report]);
    assert.equal(named(h.render(),'scheduledReport').props.disabled,false);
    await h.click('View prepared report');assert.ok(textOf(h.render()).includes(value));h.unmount();
    const restricted=await scheduleHarness(client,{modules:[core(),sales(undefined,'disabled')]},[report]);
    assert.equal(named(restricted.render(),'scheduledReport').props.disabled,dataset==='leads');restricted.unmount();
    const panel=hookHarness('src/production/ReportsWorkspace.jsx'),p=props(client);
    choose(panel.render(p),dataset);await submitReport(panel.render(p));
    const posted=client.calls.at(-1).body.definition;
    assert.equal(posted.dataset,dataset);assert.ok(posted.columns.includes(field));
    assert.deepEqual(posted.columns,REPORT_DATASETS[dataset].defaultColumns);
  }
  const offline=hookHarness('src/production/ReportsWorkspace.jsx').render(props({synthetic:true}));
  assert.deepEqual(optionsOf(offline),['parties','opportunities','gifts','pledges']);
  const instant='2026-01-31T14:59:00.000Z',clock={format:date=>'Local '+date.toISOString()};
  for(const [dataset,key] of [['tasks','dueAt'],['tasks','completedAt'],['activities','occurredAt']]){
    assert.equal(formatReportCell(REPORT_DATASETS[dataset],key,{[key]:instant},{clock}),'Local '+instant);
  }
});

test('Sales access changes invalidate mixed work previews and manager CSV hints do not promise the full preview',async()=>{
  const client=clientFor({'POST /crm/reports/execute':{rows:[{title:'Sales follow-up'}],truncated:true}});
  const h=hookHarness('src/production/ReportsWorkspace.jsx'),p=props(client,{role:'staff',membership:{role:'staff',status:'active',coreProfile:'manager',coreExport:true}});
  choose(h.render(p),'tasks');await submitReport(h.render(p));
  const preview=textOf(h.render(p));assert.match(preview,/Sales follow-up/);assert.doesNotMatch(preview,/Export the complete file/);
  p.modules=[core()];assert.doesNotMatch(textOf(h.render(p)),/Sales follow-up/);
});

test('older private schedules can be opened or cancelled, with retry and navigation to newer runs',async()=>{
  const newer={...schedule,scheduleId:ID(100),status:'cancelled'},older={...schedule,scheduleId:ID(101)};
  const first={schedules:[newer],hasMore:true,nextCursor:newer.scheduleId};
  let offline=true;
  const client=clientFor({
    [schedulesPath]:path=>query(path).cursor?offline?new Error('Outage'):fixtureList(prepared,older):first,
    [schedulesPath+'/'+prepared.scheduleId+'/result']:{schedule:prepared,
      result:{dataset:'parties',columns:['displayName'],rows:[{displayName:'Older result'}],truncated:false}},
    ['POST '+schedulesPath+'/'+older.scheduleId+'/cancel']:{schedule:{...older,status:'cancelled'}}
  });
  const h=await scheduleHarness(client);
  assert.ok(buttonLabelled(h.render(),'Older schedules'));
  await h.click('Older schedules');assert.match(textOf(h.render()),/Cancelled/);
  assert.ok(find(h.render(),node=>node.props?.role==='alert'));
  offline=false;await h.click('Older schedules');
  assert.deepEqual(query(client.calls.at(-1).path),{limit:'100',cursor:newer.scheduleId});
  assert.equal(buttonLabelled(h.render(),'Older schedules'),null);
  assert.doesNotMatch(textOf(h.render()),/Cancelled/);
  await h.click('Refresh schedules');assert.equal(query(client.calls.at(-1).path).cursor,newer.scheduleId);
  await h.click('View prepared report');assert.match(textOf(h.render()),/Older result/);
  await h.click('Cancel preparation');assert.equal(client.calls.at(-1).path,schedulesPath+'/'+older.scheduleId+'/cancel');
  assert.match(textOf(h.render()),/Cancelled/);
  await h.click('Newer schedules');assert.equal(client.calls.at(-1).path,schedulesPath+'?limit=100');
  assert.equal(buttonLabelled(h.render(),'Newer schedules'),null);
  assert.equal(buttonLabelled(h.render(),'View prepared report'),null);h.unmount();
});

test('scheduled reports distinguish unavailable reads, mismatched results and late requests from success',async()=>{
  let list=new Error('raw database information'),finish;
  const client=clientFor({[schedulesPath]:()=>list,[schedulesPath+'/'+schedule.scheduleId+'/result']:()=>new Promise(resolve=>{finish=resolve;})});
  const h=await scheduleHarness(client);assert.ok(find(h.render(),node=>node.props?.role==='alert'));
  assert.doesNotMatch(textOf(h.render()),/raw database|No scheduled reports/);
  list=fixtureList(prepared);await h.click('Refresh schedules');
  const result={dataset:'parties',columns:['displayName'],rows:[{displayName:'Secret row'}],truncated:false};
  const wrong=h.click('View prepared report');finish({schedule:{...prepared,scheduleId:ID(75)},result});await wrong;
  assert.doesNotMatch(textOf(h.render()),/Secret row/);assert.ok(find(h.render(),node=>node.props?.role==='alert'));
  const pending=h.click('View prepared report');h.unmount();assert.equal(client.calls.at(-1).signal.aborted,true);
  finish({schedule:prepared,result});await pending;assert.doesNotMatch(textOf(h.render()),/Secret row/);
});

test('scheduled reports require a fresh saved version selection after edits or uncertain writes',async()=>{
  let records=fixtureList();
  const client=clientFor({['GET '+schedulesPath]:()=>records,['POST '+schedulesPath]:new Error('private network details')});
  const h=await scheduleHarness(client);
  h.change('scheduledReport',scheduledReport.reportId);h.change('prepareAt','2099-03-07T12:34');
  h.p.savedReports={status:'ready',reports:[{...scheduledReport,version:4}]};
  assert.equal(named(h.render(),'scheduledReport').props.value,'');await h.submit();assert.equal(client.calls.length,1);
  h.change('scheduledReport',scheduledReport.reportId);await h.submit();
  assert.equal(client.calls.at(-1).body.reportVersion,4);assert.match(textOf(h.render()),/could not be confirmed/);
  assert.doesNotMatch(textOf(h.render()),/private network details|Report scheduled for/);
  assert.equal(buttonLabelled(h.render(),'Schedule report').props.disabled,true);
  records=fixtureList({...schedule,reportVersion:4});await h.click('Refresh schedules');
  assert.match(textOf(h.render()),/Pending/);assert.equal(named(h.render(),'scheduledReport').props.value,'');
  assert.equal(client.calls.filter(call=>call.method==='POST').length,1);h.unmount();
});

test('scheduled reports reject a mismatched result dataset or columns for the same saved version',async()=>{
  for(const result of [{dataset:'opportunities',columns:['name'],rows:[{name:'Wrong result'}],truncated:false},
    {dataset:'parties',columns:['status'],rows:[{status:'Wrong result'}],truncated:false}]){
    const client=clientFor({[schedulesPath]:fixtureList(prepared),[schedulesPath+'/'+schedule.scheduleId+'/result']:{schedule:prepared,result}});
    const h=await scheduleHarness(client);await h.click('View prepared report');
    assert.ok(find(h.render(),node=>node.props?.role==='alert'));assert.doesNotMatch(textOf(h.render()),/Wrong result/);h.unmount();
  }
});

test('scheduled reports ignore stale permissions from suspended packs',async()=>{
  const client=clientFor({[schedulesPath]:fixtureList()});
  assert.equal(schedulePanel(client,{modules:[{...core(),state:'suspended'}]}),null);
  const h=await scheduleHarness(client,{modules:[core(),fund(undefined,'suspended')]},
    [{...scheduledReport,dataset:'gifts',definition:{dataset:'gifts',columns:['giftDate']}}]);
  assert.equal(named(h.render(),'scheduledReport').props.disabled,true);
  assert.equal(findAll(named(h.render(),'scheduledReport'),node=>node.type==='option').length,1);h.unmount();
});

test('report settings localize timestamps and exact amounts without changing calendar dates, ranges or currencies',async()=>{
  const settings={locale:'fr-CA',displayTimezone:'America/Vancouver',defaultCurrency:'CAD'};
  const instant='2024-03-01T01:30:00.000Z',expected=new Intl.DateTimeFormat('fr-CA',{timeZone:settings.displayTimezone,dateStyle:'medium',timeStyle:'short'}).format(new Date(instant));
  const client=clientFor({['GET '+schedulesPath]:fixtureList({...schedule,dueAt:instant}),
    'POST /crm/reports/execute':{rows:[{giftDate:'2024-03-01',createdAt:instant,amountCents:120015,currency:'EUR'},{amountCents:120015,currency:null}]}});
  const h=hookHarness('src/production/ReportsWorkspace.jsx'),p=props(client,{locale:undefined,modules:[{...core(),config:settings},fund()]});
  const render=()=>h.render(p);choose(render(),'gifts');named(render(),'column-createdAt').props.onChange();
  editReport(render(),'fromDate','2024-03-01');editReport(render(),'throughDate','2024-03-01');await submitReport(render());
  assert.deepEqual(client.calls.at(-1).body.definition.dateRange,{from:'2024-03-01',to:'2024-03-01'});
  const tree=render(),cells=findAll(tree,node=>node.type==='td').map(textOf);
  assert.ok(cells.includes('2024-03-01'));assert.ok(cells.includes(expected));
  assert.ok(cells.includes(new Intl.NumberFormat('fr-CA',{style:'currency',currency:'EUR'}).format(1200.15)));
  assert.ok(cells.includes('120015'));assert.match(textOf(tree),/Default currency CAD/);
  const panel=await scheduleHarness(client,settings);
  assert.ok(textOf(panel.render()).includes(expected));assert.match(textOf(panel.render()),/America\/Vancouver/);assert.doesNotMatch(textOf(panel.render()),/01:30 UTC/);panel.unmount();
});

test('report display falls back on malformed settings and keeps valid settings independent',()=>{
  const h=hookHarness('src/production/ReportsWorkspace.jsx'),p=props(clientFor());
  const hint=changes=>textOf(find(h.render({...p,...changes}),node=>node.props?.id==='report-display'));
  assert.equal(hint({locale:'?!',displayTimezone:'+11:00',defaultCurrency:'bad currency'}),'Locale en-US · Time zone UTC · Default currency USD');
  assert.equal(hint({locale:'de-de',displayTimezone:'Bogus/Zone',defaultCurrency:'eur'}),'Locale de-DE · Time zone UTC · Default currency EUR');
});

test('scheduled reports keep one row on replay and never describe a cancelled preparation as requeued',async()=>{
  for(const status of ['pending','cancelled','ready','failed']){
    const existing={...schedule,status};
    const client=clientFor({['GET '+schedulesPath]:fixtureList(existing),['POST '+schedulesPath]:{schedule:existing}});
    const h=await scheduleHarness(client);
    h.change('scheduledReport',scheduledReport.reportId);h.change('prepareAt','2099-03-07T12:34');await h.submit();
    assert.equal(findAll(h.render(),node=>node.type==='li').length,1);
    assert.equal(find(h.render(),node=>node.props?.role==='alert'),null);
    if(status!=='pending'){
      assert.doesNotMatch(textOf(h.render()),/Report scheduled for/);
      assert.match(textOf(find(h.render(),node=>node.props?.role==='status')),new RegExp(status,'i'));
    }
    h.unmount();
  }
});

test('manager CSV exports require explicit permission and never extend to imports, schedules or optional packs',async()=>{
  const enabled={role:'staff',status:'active',coreProfile:'manager',coreExport:true,coreBulk:false};
  const modules=[...all,grants()];
  const permissions=(member,role='staff',list=modules)=>reportAccessForDataset(list,role,'parties',member);
  assert.deepEqual(permissions(enabled),{dataset:'parties',canImport:false,canSave:true,canExport:true});
  for(const change of [{role:'viewer'},{status:'suspended'},{coreProfile:'member'},{coreExport:1},{coreExport:false,coreBulk:true}]){
    assert.equal(permissions({...enabled,...change}).canExport,false);
  }
  assert.equal(permissions(enabled,'viewer').canExport,false);
  assert.equal(permissions(enabled,'staff',[core({read:true,write:true,export:false})]).canExport,false);
  assert.equal(permissions(enabled,'staff',[{...core(),state:'disabled'}]).canExport,false);
  const client=clientFor({'POST /crm/exports':'displayName'}),p=props(client,{modules,role:'staff',membership:enabled});
  const h=hookHarness('src/production/ReportsWorkspace.jsx'),render=()=>h.render(p);
  for(const dataset of Object.keys(REPORT_DATASETS)){
    choose(render(),dataset);const tree=render();
    assert.equal(named(tree,'reportName').props.disabled,false);
    const work=['tasks','activities'].includes(dataset);
    const download=buttonLabelled(tree,work?'Export Core CSV':'Export complete CSV');
    assert.equal(download.props.disabled,!(work||dataset==='parties'));
    if(work){
      const description=find(tree,node=>node.props?.id===download.props['aria-describedby']);
      assert.match(textOf(description),/only work linked to people and organizations/i);
      assert.match(textOf(description),/preview.*Sales/i);
    }
    assert.equal(buttonLabelled(tree,'Preview file').props.disabled,true);
    assert.equal(find(tree,node=>node.props?.savedReports),null);
    await download.props.onClick();
  }
  assert.deepEqual(client.calls.filter(call=>call.path==='/crm/exports').map(call=>call.body.definition.dataset),['parties','tasks','activities']);
  choose(render(),'parties');const exportClick=buttonLabelled(render(),'Export complete CSV').props.onClick;
  p.membership={...enabled,coreExport:false};render();await exportClick();
  assert.equal(client.calls.filter(call=>call.path==='/crm/exports').length,3);
});

test('manager CSV response is discarded when the grant changes before download',async t=>{
  let finish;
  const client=clientFor({'POST /crm/exports':()=>new Promise(resolve=>{finish=resolve;})});
  const p=props(client,{modules:[core()],role:'staff',membership:{role:'staff',status:'active',coreProfile:'manager',coreExport:true}});
  const h=hookHarness('src/production/ReportsWorkspace.jsx');
  const created=t.mock.method(URL,'createObjectURL',()=> 'blob:unused');
  const pending=buttonLabelled(h.render(p),'Export complete CSV').props.onClick();
  p.membership={...p.membership,coreExport:false};h.render(p);
  finish('displayName');await pending;
  assert.equal(created.mock.callCount(),0);
});

const seriesRows=['2096-01-31','2096-02-29','2096-03-31'].map((day,index)=>({
  ...schedule,scheduleId:ID(80+index),seriesId:ID(79),frequency:'monthly',seriesIndex:index+1,seriesCount:3,dueAt:day+'T14:05:00.000Z'
}));
function chooseSeries(h){
  h.change('scheduledReport',scheduledReport.reportId);
  h.change('prepareAt','2096-01-31T14:05');
  h.change('frequency','monthly');
}
const reviewedTimes=h=>findAll(find(h.render(),node=>node.props?.['aria-label']==='Run dates (UTC)'),node=>node.type==='time').map(node=>node.props.dateTime);

test('review a bounded series in UTC, preserving the original day after a short month, then confirm once',async()=>{
  let finish;
  const client=clientFor({['GET '+schedulesPath]:fixtureList(seriesRows[0]),['POST '+schedulesPath]:()=>new Promise(resolve=>{finish=resolve;})});
  const h=await scheduleHarness(client);
  const repeat=named(h.render(),'frequency');
  assert.equal(repeat.props.value,'once');assert.equal(named(h.render(),'runCount'),null);
  assert.deepEqual(findAll(repeat,n=>n.type==='option').map(n=>n.props.value),['once','daily','weekly','monthly']);
  chooseSeries(h);
  assert.match(textOf(h.render()),/Final run.*2096-03-31 14:05 UTC/);
  await h.submit();
  assert.equal(client.calls.length,1);
  assert.deepEqual(reviewedTimes(h),seriesRows.map(row=>row.dueAt));
  const confirm=buttonLabelled(h.render(),'Confirm schedule').props.onClick;
  const pending=confirm();await confirm();assert.equal(client.calls.length,2);
  assert.deepEqual(client.calls.at(-1).body,{reportId:scheduledReport.reportId,reportVersion:3,dueAt:seriesRows[0].dueAt,recurrence:{frequency:'monthly',count:3}});
  finish({schedule:seriesRows[0],schedules:seriesRows});await pending;
  assert.match(textOf(h.render()),/Report series saved\./);
  assert.equal(findAll(h.render(),node=>node.type==='li').length,3);assert.equal(named(h.render(),'frequency').props.value,'once');
  assert.match(textOf(h.render()),/Monthly · run 3 of 3/);h.unmount();
});

test('daily and weekly dates use UTC and changing any inputs invalidates confirmation',async()=>{
  const client=clientFor({[schedulesPath]:fixtureList()});
  const h=await scheduleHarness(client);chooseSeries(h);h.change('frequency','weekly');h.change('prepareAt','2099-12-31T23:59');
  h.change('runCount','2');await h.submit();
  assert.deepEqual(reviewedTimes(h),['2099-12-31T23:59:00.000Z','2100-01-07T23:59:00.000Z']);
  const stale=buttonLabelled(h.render(),'Confirm schedule').props.onClick;
  h.change('frequency','daily');assert.equal(buttonLabelled(h.render(),'Confirm schedule'),null);await stale();
  await h.submit();assert.deepEqual(reviewedTimes(h),['2099-12-31T23:59:00.000Z','2100-01-01T23:59:00.000Z']);
  h.change('runCount','12');assert.equal(buttonLabelled(h.render(),'Confirm schedule'),null);
  await h.submit();assert.equal(reviewedTimes(h).length,12);
  h.change('prepareAt','2100-01-01T10:00');assert.equal(buttonLabelled(h.render(),'Confirm schedule'),null);
  await h.submit();h.p.savedReports={status:'ready',reports:[{...scheduledReport,version:4}]};
  assert.equal(buttonLabelled(h.render(),'Confirm schedule'),null);
  assert.equal(client.calls.length,1);h.unmount();
});

test('invalid run counts and dates beyond UTC year 9999 cannot be confirmed, switching back to once omits recurrence',async()=>{
  const client=clientFor({['GET '+schedulesPath]:fixtureList(),['POST '+schedulesPath]:{schedule}});
  const h=await scheduleHarness(client);chooseSeries(h);
  for(const count of ['','0','1','2.1','13','1e1']){
    h.change('runCount',count);await h.submit();
    assert.ok(find(h.render(),n=>n.props?.role==='alert'));assert.equal(buttonLabelled(h.render(),'Confirm schedule'),null);
  }
  h.change('runCount','2');h.change('prepareAt','9999-12-31T10:00');
  for(const frequency of ['daily','weekly','monthly']){
    h.change('frequency',frequency);await h.submit();assert.match(textOf(h.render()),/9999/);
    assert.equal(buttonLabelled(h.render(),'Confirm schedule'),null);
  }
  assert.equal(client.calls.length,1);
  h.change('prepareAt','2099-03-07T12:34');h.change('frequency','once');await h.submit();
  assert.deepEqual(client.calls.at(-1).body,{reportId:scheduledReport.reportId,reportVersion:3,dueAt:schedule.dueAt});h.unmount();
});

test('a missing, duplicated or mismatched run requires refresh before another attempt',async()=>{
  for(const mismatch of [seriesRows.slice(1),[seriesRows[0],seriesRows[0],seriesRows[2]],
    seriesRows.map((row,i)=>i===1?{...row,seriesId:ID(93)}:row),seriesRows.map((row,i)=>i===1?{...row,dueAt:schedule.dueAt}:row)]){
    const client=clientFor({['GET '+schedulesPath]:fixtureList(),['POST '+schedulesPath]:{schedule:seriesRows[0],schedules:mismatch}});
    const h=await scheduleHarness(client);chooseSeries(h);await h.submit();await h.click('Confirm schedule');
    assert.match(textOf(h.render()),/could not be confirmed/);assert.doesNotMatch(textOf(h.render()),/Report series saved/);
    assert.equal(buttonLabelled(h.render(),'Confirm schedule'),null);h.unmount();
  }
});

test('series cancellation requires write access, pending status and confirmation, then refreshes prepared results',async()=>{
  const path=schedulesPath+'/'+seriesRows[0].scheduleId+'/cancel-series';
  let list=fixtureList(seriesRows[0],{...seriesRows[1],status:'ready'},{...seriesRows[2],status:'cancelled'});
  const client=clientFor({['GET '+schedulesPath]:()=>list,['POST '+path]:()=>{
    list=fixtureList({...seriesRows[0],status:'cancelled'},...list.schedules.slice(1));return {cancelledCount:1};
  }});
  const read=await scheduleHarness(client,{modules:[core({read:true,write:false})]});
  assert.equal(buttonLabelled(read.render(),'Cancel series'),null);read.unmount();
  const h=await scheduleHarness(client);
  assert.equal(findAll(h.render(),n=>n.type==='button'&&textOf(n)==='Cancel series').length,1);
  await h.click('Cancel series');await h.click('Keep series');assert.equal(buttonLabelled(h.render(),'Confirm cancellation'),null);
  assert.equal(client.calls.length,2);await h.click('Cancel series');await h.click('Confirm cancellation');
  assert.equal(client.calls.length,4);assert.equal(client.calls[2].path,path);assert.equal(client.calls[2].method,'POST');assert.deepEqual(client.calls[2].body,{});
  assert.equal(client.calls[3].method,'GET');assert.match(textOf(h.render()),/Cancelled 1 pending run\./);
  assert.equal(buttonLabelled(h.render(),'Cancel series'),null);assert.ok(buttonLabelled(h.render(),'View prepared report'));h.unmount();
});

test('Sales offers currency text with explicit units without converting old JPY to cents',()=>{
 for(const [dataset,raw,exact] of [['leads','expectedValueCents','expectedValueText'],['opportunities','amountCents','amountText']]){
  const spec=REPORT_DATASETS[dataset];
  assert.equal(spec.fields[exact].type,'text');
  assert.match(reportColumnLabel(spec,exact,[exact]),/currency/i);
  assert.equal(formatReportCell(spec,exact,{[exact]:'KWD 1.230'}),'KWD 1.230');
  assert.equal(formatReportCell(spec,raw,{[raw]:120,currency:'JPY'},{columns:[raw,'currency']}),'—');
  assert.equal(formatReportCell(spec,raw,{[raw]:120},{columns:[raw]}),'120');
 }
});

test('membership and service datasets are offered only to the roles of those screens, and never while the module is off',()=>{
  const pack=(code,state='enabled')=>({code,name:code,state,capabilities:state==='disabled'?off:{read:true,write:state==='enabled',export:true}});
  const offered=(role,state)=>availableReportDatasets([core(),pack('membership',state),pack('service',state)],role).map(item=>item.dataset)
    .filter(dataset=>['memberships','membership_dues','service_cases'].includes(dataset));
  for(const state of ['enabled','suspended','retiring']){
    assert.deepEqual(offered('owner',state),['memberships','membership_dues','service_cases'],state);
    assert.deepEqual(offered('admin',state),['memberships','membership_dues','service_cases'],state);
    assert.deepEqual(offered('staff',state),['memberships','service_cases'],state);
    assert.deepEqual(offered('viewer',state),[],state);
  }
  assert.deepEqual(offered('owner','disabled'),[]);
  for(const dataset of ['memberships','membership_dues','service_cases'])assert.equal(REPORT_DATASETS[dataset].savable,false,dataset);
});

const staleSignIn=()=>Object.assign(new Error(SIGN_IN_AGAIN_MESSAGE),{status:403,code:SIGN_IN_AGAIN});
test('a stale sign-in on a schedule change is not reported as an access problem',async()=>{
 const client=clientFor({['GET '+schedulesPath]:fixtureList(schedule),['POST '+schedulesPath+'/'+schedule.scheduleId+'/cancel']:staleSignIn()});
 const h=await scheduleHarness(client);await h.click('Cancel preparation');
 const text=textOf(find(h.render(),node=>node.props?.role==='alert'));
 assert.ok(text.includes(SIGN_IN_AGAIN_MESSAGE),text);assert.doesNotMatch(text,/access/i);h.unmount();
});
