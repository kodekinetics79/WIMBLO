// A member of the public applies to volunteer; staff approve one application and decline another.
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {noOverflow,responseFor} from './core-journey.mjs';
import {button,checkPanel,navigate,runWorkspace} from './core-workspace-browser.mjs';

const root='/api/volunteer/applications';
const panel=page=>page.getByRole('region',{name:'Volunteer applications',exact:true});
const read=async(pending,status=200)=>{const response=await pending;assert.equal(response.status(),status,new URL(response.url()).pathname);return response.json();};
// Set WIMBLO_SHOTS to a folder to keep pictures of each step.
const shot=async(page,name)=>{if(process.env.WIMBLO_SHOTS)await page.screenshot({path:join(process.env.WIMBLO_SHOTS,name+'.png'),fullPage:true});};

async function open(page,mobile,label='Volunteer'){
 const list=responseFor(page,root,'GET');
 await navigate(page,mobile,label);
 return read(list);
}

async function send(page,address,label,email){
 await page.goto(address);
 await page.getByRole('button',{name:'Send application',exact:true}).waitFor();
 await page.getByLabel('First name',{exact:true}).fill('Ada');
 await page.getByLabel('Last name',{exact:true}).fill('Okafor');
 await page.getByLabel('Your email address',{exact:true}).fill(email);
 await page.getByLabel('Phone (optional)',{exact:true}).fill('0700 900123');
 await page.getByLabel('Message (optional)',{exact:true}).fill(label);
 await page.getByRole('checkbox').check();
 const posted=page.waitForResponse(response=>response.request().method()==='POST');
 await page.getByRole('button',{name:'Send application',exact:true}).press('Enter');
 // The page never reads this body, so only the status is taken; the route tests compare the replies byte for byte.
 const status=(await posted).status();
 await page.getByRole('status').filter({hasText:'Thank you. Your application has been sent.'}).waitFor();
 return [status,await page.getByRole('status').innerText()];
}

async function exercise(owner,viewer,account,mobile,recipient,inbox,cycle,helper,staff,harness){
 const size=mobile?'mobile':'desktop';
 const before=await open(owner,mobile);
 assert.equal(before.page,null);
 await panel(owner).getByText('The public application page is off.').waitFor();
 const turnedOn=responseFor(owner,root+'/page','POST');
 await button(panel(owner),'Turn on page').press('Enter');
 await read(turnedOn);
 const link=panel(owner).getByRole('link');
 await link.waitFor();
 const address=harness.origin+await link.getAttribute('href');
 await shot(owner,size+'-1-page-on');

 const visitor=await owner.context().browser().newContext({viewport:owner.viewportSize(),isMobile:mobile,hasTouch:mobile,ignoreHTTPSErrors:true,serviceWorkers:'block'});
 const errors=[];
 try{
  const form=await visitor.newPage();
  form.setDefaultTimeout(10000);
  form.on('pageerror',error=>errors.push(error.message));
  form.on('request',request=>{if(new URL(request.url()).origin!==harness.origin)errors.push('nonlocal request');});
  await form.goto(address);
  await form.getByRole('button',{name:'Send application',exact:true}).press('Enter');
  await form.getByText('Enter your first name.',{exact:true}).waitFor();
  await checkPanel(form,form.locator('main'));
  await shot(form,size+'-2-form-errors');
  const first=await send(form,address,'Weekends suit me.','ada@example.invalid');
  await noOverflow(form);
  await shot(form,size+'-3-sent');
  // Sending the same address again reads exactly the same.
  assert.equal(first[0],200);
  assert.deepEqual(await send(form,address,'Again.','ADA@example.invalid'),first);

  await owner.reload();
  const listed=await open(owner,mobile);
  // Both sends are waiting: the page answered them alike.
  assert.equal(listed.applications.length,2);
  await panel(owner).getByText('Weekends suit me.').waitFor();
  await checkPanel(owner,panel(owner),{allowStatusGlyphs:true});
  await shot(owner,size+'-4-waiting');
  const approved=responseFor(owner,root+'/'+listed.applications[0].applicationId+'/approve','POST');
  await button(panel(owner),'Create a new record and approve Ada Okafor').first().press('Enter');
  await read(approved);
  await panel(owner).getByRole('status').filter({hasText:'Approved. Ada Okafor can now be signed up for shifts.'}).waitFor();
  await shot(owner,size+'-5-approved');
  await panel(owner).locator('summary',{hasText:'Approved applications'}).press('Enter');
  await panel(owner).locator('details').filter({hasText:'Approved applications'}).getByText('ada@example.invalid',{exact:false}).waitFor();
  await button(panel(owner),'Remove details of Ada Okafor').press('Enter');
  await panel(owner).getByText('not on their person record will be lost',{exact:false}).waitFor();
  // Only the confirmation: the whole panel is taller than the screen, so its top would sit under the sticky bar.
  await checkPanel(owner,panel(owner).getByRole('group',{name:'Remove details of Ada Okafor'}));
  await noOverflow(owner);
  const removed=responseFor(owner,root+'/'+listed.applications[0].applicationId+'/remove-details','POST');
  await button(panel(owner),'Remove what they sent').press('Enter');
  await read(removed);
  await panel(owner).getByText('Details removed',{exact:true}).waitFor();
  await panel(owner).locator('summary',{hasText:'Page settings'}).press('Enter');
  await panel(owner).getByRole('spinbutton').waitFor();
  await checkPanel(owner,panel(owner).locator('details').filter({hasText:'Page settings'}));
  await noOverflow(owner);
  await shot(owner,size+'-5b-removed-and-settings');
 }catch(error){console.error('Visitor step failed:',error.stack);throw error;}
 finally{await visitor.close();}
 assert.deepEqual(errors,[]);

 // The second one is still waiting, and now the record made above is offered for it.
 await owner.reload();
 const again=await open(owner,mobile);
 assert.equal(again.applications[0].matches.length,1);
 await button(panel(owner),'Approve Ada Okafor as Ada Okafor').waitFor();
 await panel(owner).getByText('does not add their email or phone',{exact:false}).waitFor();
 await shot(owner,size+'-5c-existing-record');
 await button(panel(owner),'Decline Ada Okafor').press('Enter');
 await panel(owner).getByText('This cannot be undone.',{exact:false}).waitFor();
 await checkPanel(owner,panel(owner),{allowStatusGlyphs:true});
 await shot(owner,size+'-6-decline');
 const declined=responseFor(owner,root+'/'+again.applications[0].applicationId+'/decline','POST');
 await button(panel(owner),'Decline and delete details').press('Enter');
 await read(declined);
 await panel(owner).getByText('No applications are waiting.').waitFor();

 await navigate(viewer,mobile,'Volunteer Read-only');
 await viewer.getByRole('heading',{name:'Opportunities',exact:true}).waitFor();
 assert.equal(await panel(viewer).count(),0);
 assert.equal(await viewer.evaluate(async path=>(await fetch(path)).status,root),403);
 await noOverflow(viewer);
 return {turnedOn:true,applied:true,sameReply:true,approved:true,detailsRemoved:true,matched:true,declined:true,viewerDenied:true,keyboard:true,noOverflow:true};
}

export const runVolunteerApplications=options=>runWorkspace(options,exercise,{includeVolunteer:true});
