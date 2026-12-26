import assert from 'node:assert/strict';
import {noOverflow,responseFor} from './core-journey.mjs';
import {button,checkPanel,createParty,navigate,runWorkspace} from './core-workspace-browser.mjs';
import {fullDetail,pageGet} from './volunteer-reads.mjs';

const root='/api/volunteer/opportunities';
const name='Community garden day',shiftName='Welcome desk';
const dialog=(page,name)=>page.getByRole('dialog',{name,exact:true});
const shift=page=>page.getByRole('article',{name:shiftName,exact:true});
const row=(page,item)=>shift(page).getByRole('listitem').filter({hasText:item.signupId}).filter({hasText:item.partyId});
const enter=(scope,label)=>button(scope,label).press('Enter');
const fullOf=(page,path)=>fullDetail(pageGet(page),path);
const showSignups=page=>enter(shift(page),'Show signups');

async function read(pending,status=200){
 const response=await pending;
 assert.equal(response.status(),status,new URL(response.url()).pathname);
 return response.json();
}

async function send(page,scope,label,path,method='GET',status=200){
 const pending=responseFor(page,path,method);
 await enter(scope,label);
 return read(pending,status);
}

async function create(page,mobile){
 const list=responseFor(page,root,'GET');
 await navigate(page,mobile,'Volunteer');
 assert.deepEqual((await read(list)).items,[]);
 await page.getByText('No opportunities yet',{exact:true}).waitFor();
 await enter(page,'New opportunity');
 const form=dialog(page,'New opportunity');
 await form.getByLabel(/^Opportunity name/).fill(name);
 await form.getByLabel(/^Location/).fill('Garden entrance');
 await form.getByLabel(/^Description/).fill('Welcome volunteers and record their arrival.');
 await checkPanel(page,form);
 const {opportunityId}=await send(page,form,'Create opportunity',root,'POST',201);
 const path=root+'/'+opportunityId;
 await enter(page,'Add shift');
 const add=dialog(page,'Add shift');
 await add.getByLabel(/^Shift name/).fill(shiftName);
 await add.getByLabel(/^Starts \(UTC\)/).fill('2027-04-14T14:00');
 await add.getByLabel(/^Ends \(UTC\)/).fill('2027-04-14T15:30');
 await add.getByLabel(/^Capacity/).fill('1');
 const loading=responseFor(page,path,'GET');
 const {shiftId}=await send(page,add,'Save shift',path+'/shifts','POST',201);
 await read(loading);
 const detail=await fullOf(page,path);
 assert.equal(detail.shifts.length,1);
 const [saved]=detail.shifts;
 assert.equal(saved.shiftId,shiftId);
 assert.equal(saved.capacity,1);
 assert.equal(new Date(saved.startsAt).toISOString(),'2027-04-14T14:00:00.000Z');
 assert.equal(new Date(saved.endsAt).toISOString(),'2027-04-14T15:30:00.000Z');
 assert.deepEqual(detail.signups,[]);
 await shift(page).waitFor();
 await noOverflow(page);
 return {path,shiftId,signups:path+'/shifts/'+shiftId+'/signups'};
}

async function choose(page,person){
 await enter(shift(page),'Sign up volunteer');
 const form=dialog(page,'Sign up volunteer');
 const search=form.getByRole('searchbox',{name:/^Find a person/});
 await search.fill(person.displayName.split(' ')[0]);
 const match=form.getByRole('button',{name:new RegExp(person.displayName)}).filter({hasText:person.partyId});
 await match.waitFor();
 await search.press('Tab');
 await match.and(page.locator(':focus')).waitFor();
 await page.keyboard.press('Enter');
 await noOverflow(page);
 return form;
}

async function race(page,people,{path,shiftId,signups}){
 const other=await page.context().newPage();
 const errors=[];
 other.on('pageerror',error=>errors.push(error.message));
 other.on('request',request=>{if(new URL(request.url()).origin!==new URL(page.url()).origin)errors.push('nonlocal request');});
 other.on('response',response=>{if(response.status()>=500)errors.push('server error');});
 // Both tabs choose from the same empty shift. Hold each real request until both have been submitted.
 const gate=Promise.withResolvers();
 let arrivals=0;
 try{
  await other.goto(page.url());
  await send(other,other,'Open '+name,path);
  assert.deepEqual((await fullOf(other,path)).signups,[]);
  const tabs=[page,other];
  const forms=[await choose(page,people[0]),await choose(other,people[1])];
  const results=await Promise.all(tabs.map(async(tab,i)=>{
   await tab.route('**'+signups,async route=>{
    if(++arrivals===2)gate.resolve();
    await gate.promise;
    await route.continue();
   },{times:1});
   const [response,refresh]=await Promise.all([
    responseFor(tab,signups,'POST'),responseFor(tab,path,'GET'),enter(forms[i],'Confirm signup')
   ]);
   const body=response.request().postDataJSON();
   const saved=await read(response,201);
   assert.equal(body.partyId,people[i].partyId);
   assert.equal(saved.requestId,body.requestId);
   assert.equal(saved.shiftId,shiftId);
   assert.equal(saved.replayed,false);
   await read(refresh);
   await forms[i].waitFor({state:'hidden'});
   return saved;
  }));
  assert.equal(arrivals,2);
  assert.deepEqual(results.map(result=>result.status).sort(),['confirmed','waitlisted']);
  assert.deepEqual(errors,[]);
  await send(page,page,'Refresh opportunity',path);
  const detail=await fullOf(page,path);
  assert.equal(detail.signups.length,2);
  await showSignups(page);
  for(const [i,saved] of results.entries()){
   const signup=detail.signups.find(item=>item.signupId===saved.signupId);
   assert.equal(signup.partyId,people[i].partyId);
   assert.equal(signup.status,saved.status);
   await row(page,signup).filter({hasText:people[i].displayName}).filter({hasText:saved.status==='confirmed'?'Confirmed':'Waitlisted'}).waitFor();
  }
  return detail;
 }finally{
  gate.resolve();
  await other.close();
 }
}

function assertCounts(detail,confirmed,waiting){
 for(const item of [detail.opportunity,detail.shifts[0]]){
  assert.equal(item.confirmedCount,confirmed);
  assert.equal(item.waitlistedCount,waiting);
 }
}

async function denied(viewer,mobile,{path,signups},full,confirmed){
 await navigate(viewer,mobile,'Volunteer Read-only');
 assert.equal(await button(viewer,'New opportunity').count(),0);
 await send(viewer,viewer,'Open '+name,path);
 assertCounts(await fullOf(viewer,path),1,1);
 await showSignups(viewer);
 await row(viewer,confirmed).filter({hasText:'Confirmed'}).waitFor();
 for(const label of ['Sign up volunteer','Cancel signup','Close opportunity','Add shift'])assert.equal(await button(viewer,label).count(),0);
 const statuses=await viewer.evaluate(async({path,signups,confirmed,version})=>{
  const me=await (await fetch('/api/auth/me')).json();
  const headers={'Content-Type':'application/json','X-CSRF-Token':me.csrfToken};
  const post=async(url,body)=>(await fetch(url,{method:'POST',headers,body:JSON.stringify({requestId:crypto.randomUUID(),...body})})).status;
  return [me.membership.role,Boolean(me.csrfToken),
   await post(signups,{partyId:confirmed.partyId}),
   await post(signups+'/'+confirmed.signupId+'/cancel',{expectedVersion:confirmed.version,reason:'Local role check'}),
   await post(path+'/close',{expectedVersion:version})];
 },{path,signups,confirmed,version:full.opportunity.version});
 assert.deepEqual(statuses,['viewer',true,403,403,403]);
 await noOverflow(viewer);
}

async function cancel(page,{path,signups},confirmed,waiting){
 await enter(row(page,confirmed),'Cancel signup');
 const form=dialog(page,'Cancel signup');
 const reason='Volunteer changed availability';
 await form.getByLabel(/^Reason/).fill(reason);
 const endpoint=signups+'/'+confirmed.signupId+'/cancel';
 let first;
 // Lose the reply after the database has committed both cancellation and promotion.
 await page.route('**'+endpoint,async route=>{
  const response=await route.fetch();
  first={status:response.status(),body:route.request().postDataJSON(),result:await response.json()};
  await route.abort('failed');
 },{times:1});
 await enter(form,'Confirm cancellation');
 await form.getByRole('alert').filter({hasText:'Save unconfirmed.'}).waitFor();
 assert.equal(first.status,200);
 assert.equal(first.body.expectedVersion,confirmed.version);
 assert.equal(first.body.reason,reason);
 assert.equal(first.result.replayed,false);
 assert.equal(first.result.promotedSignupId,waiting.signupId);
 const pending=responseFor(page,endpoint,'POST');
 const reading=responseFor(page,path,'GET');
 await enter(form,'Retry save');
 const response=await pending;
 assert.deepEqual(response.request().postDataJSON(),first.body);
 assert.deepEqual(await read(response),{...first.result,replayed:true});
 await read(reading);
 const detail=await fullOf(page,path);
 assertCounts(detail,1,0);
 const saved=item=>detail.signups.find(signup=>signup.signupId===item.signupId);
 assert.equal(saved(confirmed).status,'cancelled');
 assert.equal(saved(confirmed).version,confirmed.version+1);
 assert.equal(saved(waiting).status,'confirmed');
 assert.equal(saved(waiting).version,waiting.version+1);
 await row(page,confirmed).filter({hasText:'Cancelled'}).waitFor();
 await row(page,waiting).filter({hasText:'Confirmed'}).waitFor();
 await checkPanel(page,shift(page),{alignStart:true});
}

async function exercise(page,viewer,account,mobile){
 await navigate(page,mobile,'People & organizations');
 const people=[await createParty(page,'person','Riley Morgan'),await createParty(page,'person','Avery Brooks')];
 const fixture=await create(page,mobile);
 const full=await race(page,people,fixture);
 assertCounts(full,1,1);
 const confirmed=full.signups.find(item=>item.status==='confirmed');
 const waiting=full.signups.find(item=>item.status==='waitlisted');
 await denied(viewer,mobile,fixture,full,confirmed);
 await cancel(page,fixture,confirmed,waiting);
 await enter(page,'Close opportunity');
 const closing=responseFor(page,fixture.path,'GET');
 await send(page,dialog(page,'Close opportunity'),'Confirm closure',fixture.path+'/close','POST',200);
 await read(closing);
 const closed=await fullOf(page,fixture.path);
 assert.equal(closed.opportunity.status,'closed');
 assert.equal(closed.opportunity.version,full.opportunity.version+1);
 assertCounts(closed,1,0);
 assert.deepEqual(closed.history.map(item=>item.action).sort(),['cancelled','closed','confirmed','created','promoted','shift_added','waitlisted']);
 await page.reload();
 await send(page,page,'Open '+name,fixture.path);
 assert.deepEqual(await fullOf(page,fixture.path),closed);
 await showSignups(page);
 await row(page,confirmed).filter({hasText:'Cancelled'}).waitFor();
 await row(page,waiting).filter({hasText:'Confirmed'}).waitFor();
 await button(row(page,waiting),'Cancel signup').waitFor();
 for(const label of ['Sign up volunteer','Add shift','Close opportunity'])assert.equal(await button(page,label).count(),0);
 await noOverflow(page);
 return {empty:true,opportunity:true,shift:true,raced:true,confirmed:true,waitlisted:true,cancelled:true,exactRetry:true,
  promoted:true,viewerDenied:true,closed:true,reloaded:true,keyboard:true,noOverflow:true};
}

export function runVolunteerScheduling(options){
 return runWorkspace(options,exercise,{includeVolunteer:true});
}
