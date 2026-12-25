import assert from 'node:assert/strict';
import {noOverflow,responseFor} from './core-journey.mjs';
import {button,checkPanel,navigate,runWorkspace} from './core-workspace-browser.mjs';
import {prepare,decide,listing,draft,review,open,request} from './marketing-campaigns.mjs';

const campaignPath=campaign=>'/api/marketing/campaigns/'+campaign.campaignId;
const panel=page=>page.getByRole('region',{name:'Campaign results',exact:true});
const show=(scope,text)=>scope.getByText(text,{exact:true}).waitFor();
const line=(page,label,value)=>panel(page).locator('dl > div').filter({has:page.getByText(label,{exact:true})})
 .locator('dd').filter({hasText:new RegExp('^'+value+'$')}).waitFor();
const tomorrow=new Date(Date.now()+86_400_000).toISOString().slice(0,10);

async function approve(page,prior,granted){
 const {form,recipients,command}=await review(page,prior,granted);
 const posting=responseFor(page,campaignPath(prior)+'/approve','POST');
 await button(form,'Confirm approval').press('Enter');
 assert.equal((await posting).status(),200);
 await form.waitFor({state:'hidden'});
 return {campaign:{...prior,campaignId:prior.campaignId,version:prior.version+1,status:'approved',recipientCount:1,sourceDigest:command.sourceDigest},recipients};
}

// A posted gift dated the day after the run, recorded through the real routes.
async function give(page,partyId){
 const status=await page.evaluate(async({partyId,giftDate})=>{
  const {csrfToken}=await (await fetch('/api/auth/me')).json();
  const send=async(url,method,body)=>{
   const response=await fetch(url,{method,headers:{'Content-Type':'application/json','X-CSRF-Token':csrfToken,'Idempotency-Key':crypto.randomUUID()},body:JSON.stringify(body)});
   if(!response.ok)throw new Error(url+' '+response.status);
   return response.json();
  };
  await send('/api/fundraising/settings','PUT',{baseCurrency:'USD',fiscalYearStartMonth:1,acknowledgementTaskEnabled:false,expectedVersion:0});
  const {designation:{designationId}}=await send('/api/fundraising/designations','POST',{name:'General'});
  await send('/api/fundraising/gifts','POST',{partyId,giftDate,amountCents:12500,currency:'USD',giftType:'cash',paymentMethod:'check',allocations:[{designationId,amountCents:12500}]});
  return 'posted';
 },{partyId,giftDate:tomorrow});
 assert.equal(status,'posted');
}

async function figures(page,{gifts,withdrawn}){
 await show(panel(page),'After the test run. No email was sent.');
 await line(page,'People with a posted gift',gifts);
 await line(page,'Consent withdrawn or email blocked',withdrawn);
 // These modules are not turned on here, so they are unavailable, never zero.
 for(const label of ['Event registrations including waitlist, not cancelled','Membership joins and renewals','Approved volunteer hours'])await line(page,label,'Unavailable');
 assert.equal(await panel(page).getByText(/because of|caused|thanks to/i).count(),0);
 await checkPanel(page,panel(page));
}

async function exercise(page,viewer,account,mobile,recipient,inbox,worker,helper,staff){
 const {fields,granted}=await prepare(page,mobile);
 await navigate(page,mobile,'Marketing');
 await listing(page);
 const {campaign,recipients}=await approve(page,await draft(page,fields),granted);
 await show(panel(page),'No email was sent, so there are no results.');
 assert.equal(await panel(page).locator('dl').count(),0);
 await checkPanel(page,panel(page));

 const testRun=page.getByRole('region',{name:'Test run',exact:true}),dialog=page.getByRole('dialog',{name:'Run simulation',exact:true});
 await button(testRun,'Run simulation').press('Enter');
 await button(dialog,'Confirm simulation').press('Enter');
 await dialog.waitFor({state:'hidden'});
 // The panel reloads by itself once the run is recorded.
 await figures(page,{gifts:'0 people',withdrawn:'0 people'});

 await give(page,granted.partyId);
 const refreshing=responseFor(page,campaignPath(campaign)+'/results','GET');
 await button(panel(page),'Refresh results').press('Enter');
 assert.equal((await refreshing).status(),200);
 await figures(page,{gifts:'1 person',withdrawn:'0 people'});
 const totals=panel(page).getByRole('list',{name:'Gift totals by currency'});
 await totals.getByText('USD · 1 gift').waitFor();
 await totals.getByText(/^Cash .*125\.00$/).waitFor();

 const choosing=page.waitForResponse(response=>new URL(response.url()).searchParams.get('days')==='7');
 await panel(page).getByLabel('Days after the test run').selectOption('7');
 assert.equal((await choosing).status(),200);
 await figures(page,{gifts:'1 person',withdrawn:'0 people'});

 // A lost reply shows an error that takes focus, and the same control retries.
 await page.route('**'+campaignPath(campaign)+'/results?*',route=>route.abort('failed'),{times:1});
 await button(panel(page),'Refresh results').press('Enter');
 const alert=panel(page).getByRole('alert');
 await alert.filter({hasText:'Could not load the results.'}).waitFor();
 await alert.and(page.locator(':focus')).waitFor();
 await button(panel(page),'Refresh results').press('Enter');
 await figures(page,{gifts:'1 person',withdrawn:'0 people'});
 // A successful refresh leaves focus on the control that asked for it.
 await button(panel(page),'Refresh results').press('Enter');
 await panel(page).locator('dl').waitFor();
 await button(panel(page),'Refresh results').and(page.locator(':focus')).waitFor();

 await navigate(staff,mobile,'Marketing Read-only');
 await listing(staff,campaign);
 await open(staff,'Open campaign',campaign,recipients);
 await figures(staff,{gifts:'1 person',withdrawn:'0 people'});
 await request(viewer,campaignPath(campaign)+'/results?version=2',null,403);

 await decide(page,granted.contactId,'withdraw',1);
 await button(panel(page),'Refresh results').press('Enter');
 await figures(page,{gifts:'1 person',withdrawn:'1 person'});
 await noOverflow(page);
 return {noTestRun:true,figures:true,unavailable:true,dayChoice:true,errorAndRetry:true,staffRead:true,viewerDenied:true,keyboard:true,noOverflow:true};
}

export async function runMarketingResults(options){
 const journeys=[];
 let schemaVersion;
 for(const viewport of ['desktop','mobile']){
  const result=await runWorkspace(options,exercise,{includeMarketing:true,marketingTestOnly:true,includeFundraising:true,
   includeStaff:true,includeStaffPage:true,viewports:[viewport]});
  assert.equal(result.cleanup,true);
  journeys.push(...result.journeys);
  schemaVersion=result.schemaVersion;
 }
 return {journeys,cleanup:true,schemaVersion};
}
