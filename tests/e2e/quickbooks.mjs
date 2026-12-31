import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {join} from 'node:path';
import {openPeople,noOverflow,responseFor} from './core-journey.mjs';
import {button,navigate,checkPanel,createParty,runWorkspace} from './core-workspace-browser.mjs';
import {createFakeQuickBooks,FAKE_CLIENT} from '../helpers/fake-quickbooks.mjs';

const fundraising='/api/fundraising',api=fundraising+'/quickbooks';
const enter=(scope,label)=>button(scope,label).press('Enter');
const intuit=createFakeQuickBooks();

// Connect, map, preview, send with one refusal, retry, disconnect, and mark an entry that can no longer be checked. Intuit's sign-in page is answered by the browser
// itself and its API by the fake inside the server, so nothing leaves this machine.
async function exercise(page,viewer,account,mobile){
 const shots=process.env.WIMBLO_E2E_SCREENSHOTS;
 const capture=async(subject,name)=>{if(shots)await subject.screenshot({path:join(shots,(mobile?'mobile':'desktop')+'-'+name+'.png'),animations:'disabled'});};
 async function send(path,trigger,status=200,method='POST'){
  const pending=responseFor(page,path,method);
  await trigger.press('Enter');
  const res=await pending;
  assert.equal(res.status(),status,path);
  return res.json();
 }
 await page.route('https://appcenter.intuit.com/**',route=>{
  const asked=new URL(route.request().url()),back=new URL(asked.searchParams.get('redirect_uri'));
  back.search=new URLSearchParams({...intuit.authorize(),state:asked.searchParams.get('state')}).toString();
  return route.fulfill({status:200,contentType:'text/html',body:`<!doctype html><title>Intuit</title><a href="${back.href.replaceAll('&','&amp;')}">Allow Wimblo</a>`});
 });
 await openPeople(page,mobile);
 await createParty(page,'organization','Harbor Arts');

 await navigate(page,mobile,'Fundraising');
 const settings=page.getByRole('form',{name:'Fundraising setup'});
 await settings.getByLabel(/Organization currency/).fill('USD');
 await send(fundraising+'/settings',button(settings,'Save setup'),200,'PUT');
 await page.getByRole('tab',{name:'Designations',exact:true}).press('Enter');
 await enter(page,'Add designation');
 const add=page.getByRole('dialog',{name:'Add designation',exact:true});
 await add.getByLabel(/Designation name/).fill('Arts wing');
 await send(fundraising+'/designations',button(add,'Add designation'),201);
 await button(page,'Edit designation Arts wing').waitFor();
 await page.getByRole('tab',{name:'Gifts',exact:true}).press('Enter');
 await enter(page,'Record gift');
 const form=page.getByRole('form',{name:'Record gift',exact:true});
 await form.getByLabel(/^Donor/).fill('Harbor');
 await form.getByRole('list',{name:'Matching donors'}).getByRole('button',{name:/Harbor Arts/}).press('Enter');
 await form.getByLabel(/Gift date/).fill('2025-03-01');
 await form.getByLabel(/Gift amount/).fill('250.50');
 await form.getByLabel(/Designation 1/).selectOption({label:'Arts wing'});
 await enter(form,'Fill remainder 1');
 await send(fundraising+'/gifts',button(form,'Record gift'),201);
 await enter(page,'Done');

 await page.getByRole('tab',{name:'Accounting export',exact:true}).press('Enter');
 const section=page.getByRole('region',{name:'QuickBooks Online'});
 await section.getByText('Not connected.',{exact:true}).waitFor();
 const check=async name=>{await checkPanel(page,section,{alignStart:true,allowScrolledCells:true});await capture(page,name);};
 await check('1-not-connected');
 // The page leaves for Intuit as soon as the answer arrives, so only the status of that answer can be read.
 const connecting=responseFor(page,api+'/connect','POST');
 await button(section,'Connect QuickBooks').press('Enter');
 assert.equal((await connecting).status(),200);
 const completed=responseFor(page,api+'/complete','POST');
 await page.getByRole('link',{name:'Allow Wimblo'}).click();
 assert.equal((await completed).status(),200);
 await section.getByText(/Connected to Sandbox Company_US_1\. Choose/).waitFor();
 assert.doesNotMatch(page.url(),/code=|state=|quickbooks\/callback/);

 await send(api+'/accounts',button(section,'Choose accounts'),200,'GET');
 const accounts=section.getByRole('form',{name:'QuickBooks accounts'});
 await accounts.getByLabel('Deposit account').selectOption('35');
 await accounts.getByLabel('Income account for Arts wing').selectOption('79');
 await check('2-accounts');
 await send(api+'/mappings',button(accounts,'Save accounts'),200,'PUT');
 await section.getByText('Ready to send: 1 entry, $250.50.',{exact:true}).waitFor();
 await check('3-preview');

 intuit.fail(request=>request.path.endsWith('/journalentry'),{status:400,code:'6200',message:'Account period closed'});
 await send(api+'/sync',button(section,'Send to QuickBooks'));
 await section.getByText(/1 entry failed/).waitFor();
 await section.getByText(/closed the books/).waitFor();
 await check('4-failed');
 await send(api+'/retry',button(section,'Retry failed entries'));
 await section.getByText(/1 entry sent to QuickBooks\./).waitFor();
 await section.getByText('Nothing new to send.',{exact:true}).waitFor();
 assert.equal(intuit.state.journals.length,1);
 await check('5-sent');

 // A second gift whose send goes unanswered, then the connection is gone: it can only be marked on purpose.
 await page.getByRole('tab',{name:'Gifts',exact:true}).press('Enter');
 await enter(page,'Record gift');
 await form.getByLabel(/^Donor/).fill('Harbor');
 await form.getByRole('list',{name:'Matching donors'}).getByRole('button',{name:/Harbor Arts/}).press('Enter');
 await form.getByLabel(/Gift date/).fill('2025-03-02');
 await form.getByLabel(/Gift amount/).fill('40');
 await form.getByLabel(/Designation 1/).selectOption({label:'Arts wing'});
 await enter(form,'Fill remainder 1');
 await send(fundraising+'/gifts',button(form,'Record gift'),201);
 await enter(page,'Done');
 await page.getByRole('tab',{name:'Accounting export',exact:true}).press('Enter');
 await section.getByText('Ready to send: 1 entry, $40.00.',{exact:true}).waitFor();
 intuit.fail(request=>request.path.endsWith('/journalentry'),{network:true});
 await send(api+'/sync',button(section,'Send to QuickBooks'));
 await section.getByText(/1 entry failed/).waitFor();
 await enter(section,'Disconnect');
 await send(api+'/disconnect',button(section,'Yes, disconnect'));
 await section.getByText(/Disconnected\. Last connected to/).waitFor();
 await check('6-disconnected');
 const refused=page.waitForResponse(response=>new URL(response.url()).pathname.endsWith('/manual'));
 await section.getByRole('button',{name:/I entered it by hand for W2-1/}).press('Enter');
 assert.equal((await refused).status(),409);
 const confirm=section.getByRole('group',{name:'Mark W2-1 without a check'});
 await confirm.getByText(/booked twice/).waitFor();
 await check('7-mark-anyway');
 const marked=page.waitForResponse(response=>new URL(response.url()).pathname.endsWith('/manual'));
 await button(confirm,'I checked QuickBooks, mark it anyway').press('Enter');
 assert.equal((await marked).status(),200);
 await section.getByText('W2-1 marked as entered by hand.',{exact:true}).waitFor();
 await section.getByText(/Wimblo did not check QuickBooks/).waitFor();
 assert.equal(await confirm.count(),0);
 await check('8-marked');

 await navigate(viewer,mobile,'Fundraising Read-only').catch(()=>navigate(viewer,mobile,'Fundraising'));
 assert.equal(await viewer.getByRole('tab',{name:'Accounting export',exact:true}).count(),0);
 await noOverflow(viewer);
 intuit.state.journals.length=0;intuit.state.customers.length=0;
 return {connected:true,mapped:true,sent:true,retried:true,disconnected:true,markedAnyway:true,viewerHidden:true,noOverflow:true};
}

export function runQuickBooks(options){
 // The Intuit page is answered by the browser route above, so it is the one other origin allowed.
 return runWorkspace(options,exercise,{includeFundraising:true,answeredOrigins:['https://appcenter.intuit.com'],
  quickbooks:{clientId:FAKE_CLIENT.clientId,clientSecret:FAKE_CLIENT.clientSecret,tokenKey:randomBytes(32).toString('hex')},quickbooksFetch:intuit.fetch});
}

if(import.meta.url===`file://${process.argv[1]}`){
 const result=await runQuickBooks({root:process.cwd(),chrome:process.env.WIMBLO_E2E_CHROME||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});
 console.log(JSON.stringify(result));
}
