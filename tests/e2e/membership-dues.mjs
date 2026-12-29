import assert from 'node:assert/strict';
import {noOverflow,responseFor} from './core-journey.mjs';
import {button,checkPanel,createParty,navigate,runWorkspace} from './core-workspace-browser.mjs';

const plans='/api/membership/plans',enrollments='/api/membership/enrollments';
const planName='Workshop supporters',partyName='Riley Morgan';
const region=(page,name)=>page.getByRole('region',{name,exact:true});
const dialog=(page,name)=>page.getByRole('dialog',{name,exact:true});
const enter=(scope,label)=>button(scope,label).and(scope.locator('button:enabled')).press('Enter');
const show=(scope,text)=>scope.getByText(text,{exact:true}).waitFor();
const addDays=(date,days)=>new Date(Date.parse(date+'T00:00:00Z')+days*86400000).toISOString().slice(0,10);
const dues=page=>region(page,'Membership dues');
const row=(page,version)=>dues(page).getByRole('list',{name:'Dues by term'}).getByRole('listitem')
 .filter({has:page.getByRole('heading',{name:'Term '+version,exact:true})});
const first={currency:'KWD',currencyScale:3,amountMinor:12345,text:'12.345',reason:'Internal assessment 821'};
const voided={...first,reason:'Correct the amount on record 821'};
const corrected={...first,amountMinor:12346,text:'12.346',reason:'Replacement assessment 822'};
const next={currency:'JPY',currencyScale:0,amountMinor:901,text:'901',reason:'Renewed term assessment 823'};

async function read(pending){
 const response=await pending;
 assert.equal(response.status(),200,new URL(response.url()).pathname);
 return response.json();
}

async function post(page,path,body,status){
 const result=await page.evaluate(async({path,body})=>{
  const me=await (await fetch('/api/auth/me')).json();
  if(!me.csrfToken)throw new Error('Missing CSRF token');
  const headers={'Content-Type':'application/json','X-CSRF-Token':me.csrfToken};
  const response=await fetch(path,{method:'POST',headers,body:JSON.stringify({requestId:crypto.randomUUID(),...body})});
  return {status:response.status,data:response.ok?await response.json():null};
 },{path,body});
 assert.equal(result.status,status,path);
 return result.data;
}

async function enroll(page,mobile){
 await navigate(page,mobile,'People & organizations');
 const person=await createParty(page,'person',partyName);
 const {planId}=await post(page,plans,{expectedVersion:0,name:planName,description:'Local workshop plan',active:true,graceDays:0},200);
 const opening=responseFor(page,enrollments,'GET');
 await navigate(page,mobile,'Membership');
 const {asOf}=await read(opening);
 await show(region(page,'Membership'),'Collection is disabled.');
 await enter(page,'Enroll member');
 const form=dialog(page,'Enroll member');
 await form.getByRole('combobox',{name:'Plan'}).selectOption(planId);
 const search=form.getByRole('searchbox',{name:'Find a member'});
 await search.fill(partyName);
 const match=form.getByRole('button',{name:new RegExp(person.partyId)});
 await match.waitFor();
 await search.press('Tab');
 await match.and(page.locator(':focus')).waitFor();
 await page.keyboard.press('Enter');
 const endsOn=addDays(asOf,8);
 await form.getByLabel(/^Start date/).fill(asOf);
 await form.getByLabel(/^End date/).fill(endsOn);
 await form.getByLabel(/^Reason/).fill('Local workshop enrollment');
 const posting=responseFor(page,enrollments,'POST');
 const openingDetail=page.waitForResponse(response=>response.request().method()==='GET'&&
  new URL(response.url()).pathname.startsWith(enrollments+'/')&&!new URL(response.url()).pathname.slice(enrollments.length+1).includes('/'));
 const loading=page.waitForResponse(response=>response.request().method()==='GET'&&new URL(response.url()).pathname.endsWith('/dues'));
 await enter(form,'Confirm enrollment');
 const {enrollmentId}=await read(posting);
 const detail=await read(openingDetail);
 const {enrollment}=detail;
 assert.equal(enrollment.enrollmentId,enrollmentId);
 assert.equal(enrollment.partyId,person.partyId);
 assert.equal(enrollment.access,true);
 const terms=await read(loading);
 assert.deepEqual(terms,{enrollmentId,enrollmentVersion:1,cancelled:false,page:1,hasMore:false,totals:[],
  terms:[{termVersion:1,planName,startsOn:asOf,endsOn,assessment:null}]});
 await show(row(page,1),'Not assessed');
 const path=enrollments+'/'+enrollmentId;
 return {path,endpoint:path+'/dues',terms,detail};
}

async function verifyTerms(page,actual,expected){
 assert.deepEqual(actual,expected);
 for(const {termVersion,assessment} of expected.terms){
  const scope=row(page,termVersion);
  if(!assessment){await show(scope,'Not assessed');continue;}
  await show(scope,assessment.status==='void'?'Void':'Assessed');
  const amount=[first,corrected,next].find(item=>item.amountMinor===assessment.amountMinor);
  await show(scope,amount.currency+' '+amount.text);
 }
 for(const {currency,assessedMinor} of expected.totals){
  const sample=[first,corrected,next].find(item=>String(item.amountMinor)===assessedMinor);
  const value=dues(page).locator('dl[aria-label="Assessed totals"] > div').filter({has:page.getByText(currency,{exact:true})}).locator('dd');
  await value.waitFor();
  assert.equal(await value.innerText(),sample.text);
 }
 assert.equal(await dues(page).locator('dl[aria-label="Assessed totals"] dd').count(),expected.totals.length);
 await noOverflow(page);
}

async function record(page,fixture,values,action='assess',loseReply=false){
 const {terms,endpoint,actor}=fixture;
 const {enrollmentId,enrollmentVersion:expectedTermVersion}=terms;
 const [term,...earlier]=terms.terms;
 const {termVersion}=term;
 const expectedVersion=term.assessment?.version??0;
 const {amountMinor,currency,currencyScale,text,reason}=values;
 const assess=action==='assess';
 const label=assess?'Assess dues':'Void dues';
 const submit=assess?'Confirm assessment':'Confirm void';
 const path=endpoint+'/'+termVersion;
 await enter(row(page,termVersion),label);
 const form=dialog(page,label);
 if(assess){
  const picker=form.getByRole('combobox',{name:/^Currency/});
  await picker.selectOption(currency);
  await picker.press('Tab');
  const amount=form.getByLabel(/^Amount/);
  await amount.and(page.locator(':focus')).waitFor();
  await amount.fill(text);
 }
 await form.getByLabel(/^Reason/).fill(reason);
 // The due date is prefilled from the term; a void sends none.
 const due=assess?{dueOn:await form.getByLabel('Due date').inputValue()}:{};
 if(assess)assert.match(due.dueOn,/^\d{4}-\d{2}-\d{2}$/);
 let original;
 if(loseReply){
  await checkPanel(page,form);
  // Commit to the local service. Interrupt only the browser response.
  await page.route('**'+path,async route=>{
   const response=await route.fetch();
   original={body:route.request().postDataJSON(),status:response.status(),result:await response.json()};
   await route.abort('failed');
  },{times:1});
  await enter(form,submit);
  await form.getByRole('alert').filter({hasText:'Save unconfirmed.'}).waitFor();
  assert.equal(original.status,200);
  assert.equal(original.result.replayed,false);
  await enter(form,'Keep for retry');
  await form.waitFor({state:'hidden'});
  await enter(page,'Resume save');
 }
 const posting=responseFor(page,path,'POST'),loading=responseFor(page,endpoint,'GET');
 await enter(form,loseReply?'Retry save':submit);
 const response=await posting,result=await read(response);
 const body=response.request().postDataJSON();
 const version=expectedVersion+1,status=assess?'assessed':'void';
 assert.deepEqual(body,{requestId:result.requestId,expectedTermVersion,expectedVersion,action,amountMinor,currency,currencyScale,reason,...due});
 assert.deepEqual(result,{requestId:body.requestId,enrollmentId,termVersion,version,status,replayed:loseReply});
 if(original){
  assert.deepEqual(body,original.body);
  assert.deepEqual(result,{...original.result,replayed:true});
 }
 await form.waitFor({state:'hidden'});
 const latest=await read(loading);
 const at=latest.terms[0].assessment.at;
 assert.ok(Number.isFinite(Date.parse(at)));
 const assessment={version,status,amountMinor,currency,currencyScale,reason,actorIdentityId:actor,at,
  dueOn:due.dueOn??term.assessment.dueOn};
 const updated=[{...term,assessment},...earlier];
 const totals=updated.map(item=>item.assessment).filter(item=>item.status==='assessed')
  .map(({currency,currencyScale,amountMinor})=>({currency,currencyScale,assessedMinor:String(amountMinor)}));
 await verifyTerms(page,latest,{...terms,terms:updated,totals});
 return {...fixture,terms:latest};
}

async function renew(page,fixture){
 const {path,endpoint,terms,detail}=fixture;
 await enter(page,'Renew membership');
 const form=dialog(page,'Renew membership');
 await show(form,planName+' · Current plan version 1');
 const endsOn=addDays(detail.enrollment.endsOn,12);
 await form.getByLabel(/^New end date/).fill(endsOn);
 await form.getByLabel(/^Reason/).fill('Second local workshop term');
 const posting=responseFor(page,path+'/renew','POST'),opening=responseFor(page,path,'GET'),loading=responseFor(page,endpoint,'GET');
 await enter(form,'Confirm renewal');
 assert.equal((await read(posting)).version,2);
 const renewed=await read(opening);
 assert.deepEqual(renewed.enrollment,{...detail.enrollment,endsOn,version:2});
 assert.deepEqual(renewed.events.slice(1),detail.events);
 const second={termVersion:2,startsOn:addDays(detail.enrollment.endsOn,1),endsOn,planName,assessment:null};
 const latest=await read(loading);
 await verifyTerms(page,latest,{...terms,enrollmentVersion:2,terms:[second,...terms.terms]});
 return {...fixture,terms:latest,detail:renewed};
}

async function persisted(page,fixture,events){
 const {path,endpoint,detail,terms}=fixture;
 await page.reload();
 const opening=responseFor(page,path,'GET'),loading=responseFor(page,endpoint,'GET');
 await enter(page,'Open enrollment');
 const current=await read(opening);
 // The enrollment carries the due date of its current term once that term is assessed.
 const owed=terms.terms.find(item=>item.termVersion===detail.enrollment.version)?.assessment;
 assert.deepEqual(current.enrollment,{...detail.enrollment,dueOn:owed?.status==='assessed'?owed.dueOn:null});
 assert.deepEqual(current.events,detail.events);
 await show(region(page,'Enrollment details'),'Access granted');
 await verifyTerms(page,await read(loading),terms);
 await checkPanel(page,dues(page),{alignStart:true});
 const reading=responseFor(page,endpoint+'/1','GET');
 await enter(row(page,1),'Dues history');
 const result=await read(reading);
 assert.deepEqual(result,{enrollmentId:terms.enrollmentId,termVersion:1,events,page:1,hasMore:false});
 const history=region(page,'Dues history');
 const items=history.getByRole('listitem');
 for(const [i,event] of events.entries())await show(items.nth(i),event.reason);
 assert.equal(await items.count(),events.length);
 await checkPanel(page,history,{alignStart:true});
}

async function denied(staff,mobile,fixture){
 const {path,endpoint,detail}=fixture;
 const reads=[];
 const watch=request=>{if(new URL(request.url()).pathname.startsWith(endpoint))reads.push(request.url());};
 staff.on('request',watch);
 await navigate(staff,mobile,'Membership');
 const opening=responseFor(staff,path,'GET');
 await enter(staff,'Open enrollment');
 assert.deepEqual((await read(opening)).enrollment,detail.enrollment);
 await show(region(staff,'Enrollment details'),'Access granted');
 assert.equal(await dues(staff).count(),0);
 assert.equal(await button(staff,'Assess dues').count(),0);
 const text=await region(staff,'Enrollment details').innerText();
 for(const value of [first,voided,corrected,next])assert.ok(!text.includes(value.reason));
 staff.off('request',watch);
 assert.deepEqual(reads,[]);
 const statuses=await staff.evaluate(paths=>Promise.all(paths.map(async path=>(await fetch(path)).status)),
  [endpoint+'?page=1',endpoint+'/1?page=1']);
 assert.deepEqual(statuses,[403,403]);
 await post(staff,endpoint+'/2',{expectedTermVersion:2,expectedVersion:1,action:'void',amountMinor:next.amountMinor,
  currency:next.currency,currencyScale:next.currencyScale,reason:'Local role boundary check'},403);
 await noOverflow(staff);
}

async function exercise(page,viewer,account,mobile,recipient,inbox,worker,helper,staff){
 const initial={...await enroll(page,mobile),actor:account.owner.identityId};
 const assessed=await record(page,initial,first,'assess',true);
 const removed=await record(page,assessed,voided,'void');
 const replacement=await record(page,removed,corrected);
 const events=[replacement,removed,assessed].map(item=>item.terms.terms[0].assessment);
 const renewed=await renew(page,replacement);
 const final=await record(page,renewed,next);
 assert.deepEqual(final.terms.totals,[{currency:'JPY',currencyScale:0,assessedMinor:'901'},
  {currency:'KWD',currencyScale:3,assessedMinor:'12346'}]);
 await denied(staff,mobile,final);
 await persisted(page,final,events);
 return {enrolled:true,assessed:true,exactRetry:true,voided:true,corrected:true,renewed:true,separateCurrencies:true,
  history:true,reloaded:true,accessUnchanged:true,staffDenied:true,duesAccessibility:true,keyboard:true,noOverflow:true};
}

export async function runMembershipDues(options){
 const journeys=[];
 let schemaVersion;
 for(const viewport of ['desktop','mobile']){
  const result=await runWorkspace(options,exercise,{includeMembership:true,includeStaff:true,includeStaffPage:true,viewports:[viewport]});
  assert.equal(result.cleanup,true);
  journeys.push(...result.journeys);
  schemaVersion=result.schemaVersion;
 }
 return {journeys,cleanup:true,schemaVersion};
}
