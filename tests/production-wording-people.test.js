import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {readFileSync} from 'node:fs';
import {buildSync} from 'esbuild';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {resolveTerms} from '../shared/organizationWording.js';

const files={CrmWorkspace:'default as Crm,navigationForModules,DirectoryPreview,GuidedTips',
 ConstituentImport:'default as ConstituentImport',DirectoryWorkspace:'default as Directory',
 RelationshipCreate:'default as RelationshipCreate',RelationshipMerge:'default as RelationshipMerge',
 RelationshipProfile:'default as RelationshipProfile',MarketingDefinitions:'DefinitionDialog',
 IntelligenceWorkspace:'IntelligenceSession',EventSponsorDialog:'SponsorDialog,SponsorOrganization,GiftPicker',
 EventSponsorships:'EventSponsorships',EventsDialog:'PeopleSearch,default as EventsDialog',
 MembershipDialog:'MemberPicker',MembershipWorkspace:'MembershipSession',MembershipDues:'MembershipDues',MemberSelf:'MemberSelfAccess',
 ServiceDialog:'ServiceDialog,ContactPicker',ServiceOverview:'ServiceOverview',ServiceTask:'ServiceTask',ServiceWorkspace:'ServiceSession',
 VolunteerDialog:'VolunteerDialog',VolunteerHours:'HourCard',VolunteerReminders:'VolunteerReminders',
 VolunteerSelfDialog:'VolunteerSelfAccess,SelfDialog',VolunteerWorkspace:'default as VolunteerWorkspace,OpportunityDetail',
 PipelineBoard:'default as PipelineBoard',PipelineSetup:'default as PipelineSetup',QuoteDrafts:'default as QuoteDrafts',
 SalesForecast:'default as SalesForecast',SalesTargets:'default as SalesTargets',StageHistory:'default as StageHistory'};

// A screen called directly (to seed its state) reads this; everything React renders itself uses real hooks.
let manual=null;
const hooks={...React,
 useState:initial=>{if(!manual)return React.useState(initial);const i=manual.index++,{sets}=manual;return [i in manual.seed?manual.seed[i]:typeof initial==='function'?initial():initial,next=>sets?.push(next)];},
 useRef:initial=>{if(!manual)return React.useRef(initial);const i=manual.refIndex++;return {current:i in manual.refs?manual.refs[i]:initial};},
 useEffect:(fn,deps)=>manual?undefined:React.useEffect(fn,deps),
 useMemo:(fn,deps)=>manual?fn():React.useMemo(fn,deps),
 useCallback:(fn,deps)=>manual?fn:React.useCallback(fn,deps),
 useContext:context=>manual?manual.wording:React.useContext(context)};
const app=(()=>{
 const code=buildSync({stdin:{contents:`export * from './wording.jsx';\n`+Object.entries(files).map(([file,names])=>`export {${names}} from './${file}.jsx';`).join('\n'),
  resolveDir:fileURLToPath(new URL('../src/production/',import.meta.url)),loader:'jsx'},
  bundle:true,write:false,format:'cjs',platform:'node',external:['react','react-dom'],loader:{'.css':'empty'},logLevel:'silent'}).outputFiles[0].text;
 const module={exports:{}};
 new Function('require','module','exports',code)(id=>{if(id==='react')return hooks;if(id==='react-dom')return {createPortal:node=>node};throw new Error('Unexpected require '+id);},module,module.exports);
 return module.exports;
})();

const word=(singular,plural)=>({singular,plural});
const words={organizationType:'charity',version:2,wording:{person:word('Patron','Patrons'),organization:word('Ngo','Ngos'),donor:word('Backer','Backers'),
 gift:word('Boon','Boons'),member:word('Fellow','Fellows'),volunteer:word('Steward','Stewards'),case:word('Matter','Matters'),opportunity:word('Bid','Bids'),constituent:word('Ally','Allies')}};
const wordingValue=settings=>({organizationType:settings?.organizationType??'charity',terms:resolveTerms(settings?.organizationType,settings?.wording),apply(){}});

const client={request:async()=>({})};
const id='11111111-1111-4111-8111-111111111111';
const core={code:'core',state:'enabled',capabilities:{read:true,write:true}};
const modules=[core,...['sales','volunteer','service','membership','fundraising'].map(code=>({...core,code}))];
const event={eventId:id,name:'Gala',status:'open'};
const sponsor={sponsorshipId:id,partyId:id,title:'Stage',displayName:'Harbor',organizationActive:false,amountCents:100,receivedCents:0,reservedCents:0,balanceCents:100,benefits:[],
 links:[{giftId:id,amountCents:100,giftDate:'2026-01-01',status:'posted',linked:true}]};
const admin={admin:true,write:true,writable:true,read:true,role:'owner',timeZone:'UTC'};
const party={partyId:id,partyType:'person',status:'active',version:1,displayName:'Ada'};
const opportunity={opportunityId:id,name:'Deal one',version:1,currency:'USD',currencyScale:2,status:'open',amountCents:100,location:'Hall',timeZone:'UTC',shiftCount:1,confirmedCount:0,waitlistedCount:0,description:''};
const stages=[{stageId:'s',name:'Open',kind:'open',probability:5,position:1}];
const noop=()=>{};
const loaded={fields:[],profile:{tags:[],lists:[],fieldValues:{}},draft:{tags:'',lists:''},fieldLabel:'',fieldType:'text',busy:'',locked:false,error:'',invalid:'',notice:''};

const html=(element,settings)=>renderToStaticMarkup(React.createElement(app.WordingProvider,{client,initialSettings:settings},element));
// Renders a component; `seed` sets the state at those positions, `inner` then renders one child element with its own seed.
function screen(name,props,settings,{seed,inner,refs={}}={}){
 if(!seed)return html(React.createElement(app[name],props),settings);
 const call=(type,given,state)=>{manual={seed:state,index:0,refs,refIndex:0,wording:wordingValue(settings)};try{return type(given);}finally{manual=null;}};
 let tree=call(app[name],props,seed);
 if(inner){
  const find=node=>!node||typeof node!=='object'?null:Array.isArray(node)?node.map(find).find(Boolean):typeof node.type==='function'&&node.type.name===inner.name?node:find(node.props?.children);
  const child=find(tree);
  tree=call(child.type,child.props,inner.seed);
 }
 return html(tree,settings);
}
const nav=(name,props,settings)=>app.navigationForModules(modules,'owner',resolveTerms(settings?.organizationType,settings?.wording)).map(item=>item.label).join('|');

// [case, screen, props, renamed text, the default text it replaces, options]
const cases=[
 ['CrmWorkspace menu','nav',{},['Patrons & Ngos','Stewards?'],['People & organizations','Volunteer']],
 ['CrmWorkspace people page','Crm',{client,modules,session:{identity:{identityId:id,displayName:'Ada'},membership:{membershipId:id,tenantId:id,role:'owner'}},initialRoute:'people',initialParties:[]},
  ['Patrons &amp; Ngos','Search Patrons and Ngos','first Patron or Ngo'],['People &amp; organizations','Search people and organizations','first person or organization']],
 ['CrmWorkspace preview','DirectoryPreview',{parties:[],status:'ready',open:noop,onBrowse:noop},['Patrons and Ngos will appear','>Patrons<','>Ngos<'],['People and organizations will appear','>People<','>Organizations<']],
 ['CrmWorkspace guide','GuidedTips',{route:'fundraising',dismiss:noop},['Review Boons|Find the Backer'],['Find the donor']],
 ['ConstituentImport','ConstituentImport',{client,permitted:true},['Import Ally records','>Patrons<','>Ngos<','stable Patron identifiers'],['Import constituent records','>People<','stable person identifiers']],
 ['DirectoryWorkspace','Directory',{client,role:'owner',membership:{},writable:true},['>Patron</option>','>Ngo</option>'],['>Person</option>','>Organization</option>']],
 ['RelationshipCreate','RelationshipCreate',{client,writable:true},['>Patron</option>','>Ngo</option>'],['>Person</option>','>Organization</option>']],
 ['RelationshipMerge','RelationshipMerge',{client,party,writable:true,administrator:true},['same Patron or Ngo'],['same person or organization']],
 ['RelationshipProfile','RelationshipProfile',{client,party,writable:true,administrator:true},['all Patrons and Ngos'],['all people and organizations'],
  // The screen only shows state that belongs to the profile it is loading, held in its first ref.
  {seed:{0:loaded},refs:{0:{client,partyId:id,status:'active',writable:true,administrator:true,state:loaded}}}],
 ['MarketingDefinitions','DefinitionDialog',{client,access:admin,kind:'audiences',onClose:noop,onSaved:noop},['Patrons and Ngos','>Patrons<'],['People and organizations','>People<']],
 ['IntelligenceWorkspace','IntelligenceSession',{client,access:admin},['Patrons &amp; Ngos'],['People &amp; organizations'],
  {seed:{0:{list:{items:[{taskId:id,title:'Call',dueAt:'2026-01-01T00:00:00.000Z',priority:'overdue',basis:'x',taskVersion:1}],asOf:'2026-01-01T00:00:00.000Z',page:1,hasMore:false}}}}],
 ['EventSponsorDialog organization','SponsorOrganization',{client,org:null,select:noop},['Find Ngos','the Ngo name'],['Find an organization','Enter an organization name']],
 ['EventSponsorDialog gifts','GiftPicker',{client,event,sponsor,currency:'USD',select:noop,onRefused:noop},['sponsorship Boon','eligible Boons'],['sponsorship gift','eligible gifts']],
 ['EventSponsorships','EventSponsorships',{event,access:admin,client:{}},['Ngo ID','This Ngo is inactive','Boon links','Boon ID','Unlink Boon'],['Organization ID','This organization is inactive','Gift links','Gift ID','Unlink gift'],
  {seed:{0:{data:{currency:'USD',sponsorships:[sponsor]}}}}],
 ['EventsDialog','PeopleSearch',{client,person:null,choose:noop},['Find Patrons','active CRM Patrons'],['Find a person','active CRM people']],
 ['EventsDialog cancel','EventsDialog',{action:'cancel',client,detail:{event,ticketTypes:[]},registration:{partyId:id,registrationId:id,displayName:'Ada'},access:admin,onClose:noop},['eligible Patron on the waitlist'],['eligible person on the waitlist']],
 ['MembershipDialog','MemberPicker',{client,party:null,onChange:noop},['Find Fellows','Patron or Ngo'],['Find a member','Person or organization']],
 ['MembershipWorkspace','MembershipSession',{client,access:admin},['terms for Patrons and Ngos'],['terms for people and organizations']],
 ['MembershipDues','MembershipDues',{client,access:admin,enrollment:{}},['no Boon or receipt'],['no gift or receipt']],
 ['MemberSelf','MemberSelfAccess',{client,access:admin,enrollment:{enrollmentId:id}},['Fellow access'],['Member access']],
 ['ServiceDialog','ServiceDialog',{client,access:admin,action:'retireQueue',row:{queueId:id,name:'Desk',version:1},onClose:noop},['new Matters and moves'],['new cases and moves']],
 ['ServiceDialog contact','ContactPicker',{client,party:null,onChange:noop},['Patron or Ngo'],['Person or organization']],
 ['ServiceOverview','ServiceOverview',{data:{asOf:'2026-01-01T00:00:00.000Z',totals:{},queues:[]},onRefresh:noop,onFilter:noop},['matching Matters','One Matter can appear'],['matching cases','A case can appear']],
 ['ServiceTask','ServiceTask',{client,access:admin,row:{caseId:id,version:1,status:'open',partyActive:true}},['Each Matter can have','Refresh the Matter to check'],['Each case can have','Refresh the case to check'],
  {seed:{0:{task:null,roster:[]}}}],
 ['ServiceWorkspace','ServiceSession',{client,access:admin},['>Matters</button>','internal Matters','New Matter'],['>Cases</button>','internal cases','New case']],
 ['VolunteerDialog','VolunteerDialog',{action:'shift',client,detail:{opportunity},onClose:noop},['Additional Stewards join'],['Additional volunteers join']],
 ['VolunteerHours','HourCard',{signup:{signupId:id,displayName:'Ada',status:'confirmed',eligible:false},shift:{name:'AM',startsAt:'2026-01-01T00:00:00.000Z',endsAt:'2026-01-01T01:00:00.000Z'},identityId:id,access:{},locale:'en-US',timeZone:'UTC'},['for this Steward'],['for this volunteer']],
 ['VolunteerReminders','VolunteerReminders',{access:admin,client,opportunity},['Stewards choose whether'],['Volunteers choose whether']],
 ['VolunteerSelfDialog','VolunteerSelfAccess',{client,access:admin,opportunity},['Steward access','Manage Steward access'],['Volunteer access','Manage volunteer access']],
 ['VolunteerWorkspace','VolunteerWorkspace',{client:{},session:{membership:{membershipId:id,role:'owner',status:'active'},identity:{identityId:id}},readOnly:true},['aria-label="Steward"','>Steward</h1>'],['aria-label="Volunteer"','>Volunteer</h1>']],
 ['PipelineBoard','PipelineBoard',{client,initialData:{pipelines:[{pipelineId:id,name:'Main',stages}],pipeline:{pipelineId:id,name:'Main',stages},opportunities:[]}},['No Bids in this stage'],['No opportunities in this stage']],
 ['PipelineSetup','PipelineSetup',{client,pipeline:{pipelineId:id,name:'Main',version:1,stages}},['current Bid values'],['current opportunity values']],
 ['QuoteDrafts','QuoteDrafts',{client,opportunity},['change the Bid value'],['change the opportunity value'],{seed:{0:true}}],
 ['SalesForecast','SalesForecast',{opportunities:[]},['Open Bid forecast','No open Bids','each Bid’s amount'],['Open opportunity forecast','No open opportunities','each opportunity’s amount']],
 ['SalesTargets','SalesTargets',{client},['assigning Bids'],['assigning opportunities'],
  {seed:{0:true,3:{client,month:new Date().toISOString().slice(0,7),currency:'USD',teams:[],targets:[]},2:'USD'}}],
 ['StageHistory','StageHistory',{client,opportunity,stages},['This Bid changed'],['This opportunity changed'],{seed:{0:true},inner:{name:'Timeline',seed:{0:{stale:true}}}}]
];
for(const [title,name,props,renamed,original,options] of cases){
 test(title+' follows the workspace words and keeps the charity text',()=>{
  const draw=settings=>name==='nav'?nav(name,props,settings):screen(name,props,settings,options);
  const worded=draw(words);
  for(const text of renamed)assert.match(worded,new RegExp(text));
  for(const text of original)assert.ok(!worded.includes(text),title+' still shows '+text);
  const plain=draw(null);
  for(const text of original)assert.ok(plain.includes(text),title+' lost default '+text+' in '+plain);
 });
}

// Messages that only appear after a refused request: submit the form and read what the screen stores.
async function refused(name,props,settings,status,seed={}){
 const sets=[];
 const type=app[name],given={...props,client:{request:async()=>{throw Object.assign(new Error('refused'),{status});}}};
 manual={seed,index:0,refs:{},refIndex:0,wording:wordingValue(settings),sets};
 let tree;try{tree=type(given);}finally{manual=null;}
 const find=node=>!node||typeof node!=='object'?null:Array.isArray(node)?node.map(find).find(Boolean):node.type==='form'?node:find(node.props?.children);
 const form=find(tree);
 await (form??{props:{onSubmit:null}}).props.onSubmit({preventDefault(){}});
 return JSON.stringify(sets);
}
test('a refused volunteer save names the workspace word for a person',async()=>{
 const props={action:'shift',detail:{opportunity},recovery:{command:{action:'shift',path:'/x',body:{}},fields:{},zone:'UTC'},onClose:noop,onSaved:noop};
 assert.match(await refused('VolunteerDialog',props,words,404),/shift or Patron is unavailable/);
 assert.match(await refused('VolunteerDialog',props,null,404),/shift or person is unavailable/);
});

test('a refused helper-access change names the workspace word for a person',async()=>{
 const props={access:admin,enrollment:{enrollmentId:id},onRecovery:noop,onRefused:noop};
 const pending={command:{path:'/x',body:{}},helper:{identityId:id}};
 assert.match(await refused('MemberSelfAccess',props,words,409,{1:{identityId:id,displayName:'Ben'},2:pending}),/access to another Patron before/);
 assert.match(await refused('MemberSelfAccess',props,null,409,{1:{identityId:id,displayName:'Ben'},2:pending}),/access to another person before/);
});

// ---- Words produced by the request helpers ----
const terms=resolveTerms('charity',words.wording);
const other='22222222-2222-4222-8222-222222222222';
const access={role:'owner',writable:true,write:true,admin:true};
const service=await import('../src/production/ServiceApi.js');
const serviceTask=await import('../src/production/ServiceTaskApi.js');
const membership=await import('../src/production/MembershipApi.js');
const volunteer=await import('../src/production/VolunteerApi.js');
const volunteerSelf=await import('../src/production/VolunteerSelfApi.js');
const sponsorApi=await import('../src/production/EventSponsorApi.js');
const eventsApi=await import('../src/production/EventsApi.js');
const payments=await import('../src/production/PaymentsApi.js');
const thrown=run=>{try{run();}catch(err){return err.message;}return 'nothing thrown';};
const savedCase={command:{action:'close',row:{partyId:id,subject:'s'},body:{reason:'r'}},result:{version:1,action:'close'}};
const caseData=version=>({case:{version,partyId:id,subject:'s'},events:[{version:1,action:'close',reason:'r'}]});
const volunteerDetail={opportunity:{opportunityId:id,status:'open'},shifts:[{shiftId:id}],signups:[]};
const promoted={opportunity:{opportunityId:id},shifts:[{shiftId:id}],signups:[{signupId:id,shiftId:id,status:'cancelled'},{signupId:other,shiftId:id,status:'confirmed',displayName:'Ada'}]};
const sponsorProps={event:{eventId:id,status:'open'},access,currency:'USD',sponsor:{...sponsor,version:1,organizationActive:false}};
const registerDetail={event:{eventId:id,status:'open'},ticketTypes:[{ticketTypeId:id}],registrations:[{partyId:id,status:'confirmed'}]};

// [what, produce(terms), renamed words, the charity text]
const messages=[
 ['case dialog titles',t=>['create','move','resume','close','reopen','escalate'].map(a=>service.actionTitle(a,{},t)).join(', '),
  'New Matter, Move Matter, Resume Matter, Close Matter, Reopen Matter, Escalate Matter','New case, Move case, Resume case, Close case, Reopen case, Escalate case'],
 ['new case without a contact',t=>thrown(()=>service.serviceCommand(access,'create',null,{reason:'abc',party:null},t)),'Choose an active CRM Patron or Ngo.','Choose an active CRM person or organization.'],
 ['case saved',t=>service.verifySaved(caseData(1),savedCase,t),'Matter saved.','Case saved.'],
 ['newer case decision',t=>service.verifySaved(caseData(2),savedCase,t),'Change saved. A newer Matter decision is shown.','Change saved. A newer case decision is shown.'],
 ['follow-up refused',t=>thrown(()=>serviceTask.taskCommand({},{},[],{},t)),'Refresh this Matter and check access before creating a follow-up.','Refresh this case and check access before creating a follow-up.'],
 ['enrol title',t=>membership.actionTitles(t).enroll,'Enroll Fellow','Enroll member'],
 ['enrol without a contact',t=>thrown(()=>membership.memberCommand(access,'enroll',null,{reason:'abc',party:null},t)),'Choose an active CRM Patron or Ngo.','Choose an active CRM person or organization.'],
 ['read-only scheduling',t=>thrown(()=>volunteer.volunteerCommand({action:'create',access:{write:false}},{},t)),'Steward scheduling is read-only.','Volunteer scheduling is read-only.'],
 ['signup without a person',t=>thrown(()=>volunteer.volunteerCommand({action:'signup',access,detail:volunteerDetail,shift:{shiftId:id}},{person:null},t)),'Choose an active Patron from the results.','Choose an active person from the results.'],
 ['promoted from the waitlist',t=>volunteer.verifyVolunteerSave(promoted,{action:'cancel',body:{}},{opportunityId:id,shiftId:id,signupId:id,promotedSignupId:other},t),
  'Signup cancelled. Ada was promoted from the waitlist. Check the roster for all confirmed Stewards.','Signup cancelled. Ada was promoted from the waitlist. Check the roster for all confirmed volunteers.'],
 ['helper access without a person',t=>thrown(()=>volunteerSelf.grantCommand({opportunityId:id,status:'open'},{identityId:id,assigned:false,version:0},null,'abc',t)),'Choose the matching Patron from the results.','Choose the matching person from the results.'],
 ['sponsorship without an organization',t=>thrown(()=>sponsorApi.sponsorCommand({...sponsorProps,action:'create'},{org:null},t)),'Choose an active Ngo from the results.','Choose an active organization from the results.'],
 ['inactive sponsor',t=>thrown(()=>sponsorApi.sponsorCommand({...sponsorProps,action:'link'},{},t)),'This Ngo is inactive. Only existing Boon links can be removed.','This organization is inactive. Only existing gift links can be removed.'],
 ['no eligible gift',t=>thrown(()=>sponsorApi.sponsorCommand({...sponsorProps,action:'link',sponsor:{...sponsorProps.sponsor,organizationActive:true}},{gift:null},t)),'Choose an eligible Boon.','Choose an eligible gift.'],
 ...[['link','Boon linked.','Gift linked.',true],['unlink','Boon unlinked.','Gift unlinked.',false]].map(([action,renamed,plain,linked])=>['gift '+action+'ed',
  t=>sponsorApi.verifySponsorSave({sponsorships:[{sponsorshipId:id,version:1,links:[{giftId:id,linked}]}]},{action,body:{giftId:id}},{sponsorshipId:id,version:1},t),renamed,plain]),
 ['registration without a person',t=>thrown(()=>eventsApi.eventCommand('register',registerDetail,null,{person:null},t)),'Select one of the Patrons from the results.','Select a person from the results.'],
 ['registered twice',t=>thrown(()=>eventsApi.eventCommand('register',registerDetail,null,{person:{partyId:id},ticketTypeId:id},t)),'This Patron is already registered or waitlisted.','This person is already registered or waitlisted.'],
 ['payment intent without a contact',t=>thrown(()=>payments.paymentCommand({admin:true,role:'owner',writable:true},'test','prepare',null,{party:null},undefined,t)),'Choose an active CRM Patron or Ngo.','Choose an active CRM person or organization.']
];
for(const [what,produce,renamed,plain] of messages){
 test(what+' uses the workspace words and keeps the charity text',()=>{
  assert.equal(produce(terms),renamed);
  assert.equal(produce(undefined),plain);
 });
}

// Each screen has to hand its words to the helper; without this the defaults would show.
const wiring=[
 ['ServiceDialog',/serviceCommand\([^;]*,terms\);/,/actionTitle\(action,row,terms\)/],
 ['ServiceWorkspace',/verifySaved\(detail,saved,terms\)/,/actionTitle\(action,row,terms\)/],
 ['ServiceTask',/taskCommand\([^;]*,terms\);/],
 ['MembershipDialog',/memberCommand\(access,action,row,fields,terms\)/,/actionTitles\(terms\)/],
 ['VolunteerDialog',/volunteerCommand\([^;]*,terms\)\};/],
 ['VolunteerWorkspace',/verifyVolunteerSave\(proof,saved\.command,saved\.result,terms\)/],
 ['VolunteerSelfDialog',/grantCommand\(opportunity,helper,person,reason,terms\)/],
 ['EventSponsorDialog',/sponsorCommand\(props,fields,terms\)/],
 ['EventSponsorships',/verifySponsorSave\(data,saved\.command,saved\.result,terms\)/],
 ['EventsDialog',/eventCommand\(action,detail,registration,[^;]*,terms\);/],
 ['PaymentsDialog',/paymentCommand\(access,provider,action,row,fields,balances,terms\)/]
];
for(const [name,...calls] of wiring){
 test(name+' passes the workspace words to its helper',()=>{
  const source=readFileSync(new URL('../src/production/'+name+'.jsx',import.meta.url),'utf8');
  for(const call of calls)assert.match(source,call);
 });
}
