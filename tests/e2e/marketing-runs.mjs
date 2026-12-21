import assert from 'node:assert/strict';
import {noOverflow,responseFor} from './core-journey.mjs';
import {button,checkPanel,navigate,runWorkspace} from './core-workspace-browser.mjs';
import {prepare,decide,listing,draft,review,detail,open,request} from './marketing-campaigns.mjs';

const campaignPath=campaign=>'/api/marketing/campaigns/'+campaign.campaignId;
const runPath=campaign=>campaignPath(campaign)+'/test-run';
const panel=page=>page.getByRole('region',{name:'Test run',exact:true});
const dialog=page=>page.getByRole('dialog',{name:'Run simulation',exact:true});
const enter=(scope,label)=>button(scope,label).press('Enter');
const show=(scope,label)=>scope.getByText(label,{exact:true}).waitFor();
const metric=(page,label,value)=>panel(page).locator('dl > div').filter({has:page.getByText(label,{exact:true})})
 .locator('dd').filter({hasText:new RegExp('^'+value+'$')}).waitFor();
const command=campaign=>({expectedVersion:campaign.version,sourceDigest:campaign.sourceDigest});

async function status(page,pending,campaign){
 const response=await pending;
 assert.equal(response.status(),200);
 assert.equal(new URL(response.url()).searchParams.get('version'),String(campaign.version));
 const data=await response.json();
 assert.equal(data.mode,'test_only');
 assert.equal(data.sent,0);
 await show(panel(page),'Test only');
 await metric(page,'Sent',0);
 await noOverflow(page);
 return data;
}

async function approve(page,prior,granted){
 const {form,recipients,command}=await review(page,prior,granted);
 const path=campaignPath(prior);
 const posting=responseFor(page,path+'/approve','POST'),loading=responseFor(page,path,'GET');
 const checking=responseFor(page,runPath(prior),'GET');
 await enter(form,'Confirm approval');
 const response=await posting;
 assert.equal(response.status(),200);
 const {requestId}=response.request().postDataJSON();
 assert.deepEqual(response.request().postDataJSON(),{requestId,...command});
 const receipt={campaignId:prior.campaignId,version:prior.version+1,status:'approved',recipientCount:1,sourceDigest:command.sourceDigest};
 assert.deepEqual(await response.json(),{...receipt,requestId,replayed:false});
 const campaign={...prior,...receipt};
 await form.waitFor({state:'hidden'});
 await detail(page,loading,campaign,recipients);
 assert.deepEqual(await status(page,checking,campaign),{mode:'test_only',sent:0,current:true,eligible:true,run:null});
 await button(panel(page),'Run simulation').waitFor();
 return {campaign,recipients};
}

async function completed(page,pending,campaign,runId){
 const data=await status(page,pending,campaign);
 const {run}=data;
 assert.equal(run.runId,runId);
 assert.equal(run.version,campaign.version);
 assert.equal(run.simulatedCount,1);
 assert.equal(run.events.length,1);
 const [event]=run.events;
 assert.equal(event.kind,'simulation_completed');
 assert.match(event.eventId,/^[0-9a-f-]{36}$/);
 for(const item of [run,event])assert.ok(Number.isFinite(Date.parse(item.at)));
 await show(panel(page),'Simulation completed');
 await metric(page,'Simulated',1);
 for(const id of [runId,event.eventId])await panel(page).locator('code').filter({hasText:id}).waitFor();
 assert.equal(await button(panel(page),'Run simulation').count(),0);
 await noOverflow(page);
 return run;
}

async function simulate(page,campaign){
 const path=runPath(campaign);
 const form=dialog(page);
 await enter(panel(page),'Run simulation');
 await checkPanel(page,form);
 let first;
 // Execute the real local simulation. Drop only its reply to the browser.
 await page.route('**'+path,async route=>{
  const response=await route.fetch();
  first={body:route.request().postDataJSON(),status:response.status(),result:await response.json()};
  await route.abort('failed');
 },{times:1});
 await enter(form,'Confirm simulation');
 await form.getByRole('alert').filter({hasText:'Save unconfirmed.'}).waitFor();
 assert.equal(first.status,200);
 const {requestId,runId}=first.result;
 assert.match(runId,/^[0-9a-f-]{36}$/);
 assert.deepEqual(first.body,{...command(campaign),requestId});
 assert.deepEqual(first.result,{requestId,campaignId:campaign.campaignId,version:campaign.version,runId,
  simulatedCount:1,sent:0,replayed:false});

 await enter(form,'Keep for retry');
 await form.waitFor({state:'hidden'});
 await enter(page,'Resume save');
 const posting=responseFor(page,path,'POST'),refresh=responseFor(page,path,'GET');
 await enter(form,'Retry save');
 const response=await posting;
 assert.equal(response.status(),200);
 assert.deepEqual(response.request().postDataJSON(),first.body);
 assert.deepEqual(await response.json(),{...first.result,replayed:true});
 await form.waitFor({state:'hidden'});
 const run=await completed(page,refresh,campaign,runId);
 // A different request key must never start a second simulation.
 await request(page,path,command(campaign),409);
 return run;
}

async function inspect(page,{campaign,recipients},run,historical=false){
 const checking=responseFor(page,runPath(campaign),'GET');
 await open(page,historical?'Previous version':'Open campaign',campaign,recipients,!historical);
 assert.deepEqual(await completed(page,checking,campaign,run.runId),run);
}

async function withdrawn(page,campaign,contactId){
 const path=runPath(campaign),form=dialog(page);
 await enter(panel(page),'Run simulation');
 await button(form,'Confirm simulation').waitFor();
 await decide(page,contactId,'withdraw',1);
 const posting=responseFor(page,path,'POST');
 await enter(form,'Confirm simulation');
 const response=await posting;
 assert.equal(response.status(),409);
 const body=response.request().postDataJSON();
 assert.deepEqual(body,{requestId:body.requestId,...command(campaign)});
 await form.waitFor({state:'hidden'});
 await page.getByRole('alert').filter({hasText:'Review required.'}).waitFor();
 const checking=responseFor(page,path,'GET');
 await enter(panel(page),'Refresh test run');
 assert.deepEqual(await status(page,checking,campaign),{mode:'test_only',current:true,eligible:false,sent:0,run:null});
 await show(panel(page),'Review required');
 assert.equal(await button(panel(page),'Run simulation').count(),0);
 await noOverflow(page);
}

async function exercise(page,viewer,account,mobile,recipient,inbox,worker,helper,staff){
 const {fields,granted}=await prepare(page,mobile);
 await navigate(page,mobile,'Marketing');
 await listing(page);
 const first=await approve(page,await draft(page,fields),granted);
 const run=await simulate(page,first.campaign);
 await page.reload();
 await listing(page,first.campaign);
 await inspect(page,first,run);
 await navigate(staff,mobile,'Marketing Read-only');
 await listing(staff,first.campaign);
 await inspect(staff,first,run);
 await request(staff,runPath(first.campaign),command(first.campaign),403);
 await request(viewer,runPath(first.campaign)+'?version=2',null,403);

 // The next revision still has an eligible recipient when the owner opens
 // the dialog. A withdrawal before confirmation must block the run.
 const next=await draft(page,fields,first.campaign);
 const second=await approve(page,next,granted);
 await withdrawn(page,second.campaign,granted.contactId);
 await open(page,'Previous version',next,[],false);
 await inspect(page,first,run,true);
 return {approved:true,simulated:true,exactRetry:true,singleEvent:true,zeroSent:true,reloaded:true,
  staffReadOnly:true,withdrawn:true,staleDenied:true,keyboard:true,noOverflow:true};
}

export async function runMarketingRuns(options){
 const journeys=[];
 let schemaVersion;
 for(const viewport of ['desktop','mobile']){
  const result=await runWorkspace(options,exercise,{includeMarketing:true,marketingTestOnly:true,
   includeStaff:true,includeStaffPage:true,viewports:[viewport]});
  assert.equal(result.cleanup,true);
  journeys.push(...result.journeys);
  schemaVersion=result.schemaVersion;
 }
 return {journeys,cleanup:true,schemaVersion};
}
