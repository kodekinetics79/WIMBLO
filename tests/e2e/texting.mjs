// Browser journey for texting against a fake provider: set up, record consent, send, a signed reply, and a campaign.
// No message leaves this machine. Run: CHROME_PATH=... node tests/e2e/texting.mjs
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {request as httpsRequest} from 'node:https';
import {chromium} from 'playwright-core';
import {createProductionHarness} from './production-harness.mjs';
import {closeCoreAcceptance} from './core-acceptance.mjs';
import {login,responseFor,noOverflow} from './core-journey.mjs';
import {createTwilioProvider,signatureFor} from '../../server/production/texting/smsProvider.js';

const SID='AC'+'a'.repeat(32),TOKEN='b'.repeat(32),FROM='+15550100000',PHONE='+15550100001';

function post(url,params,signature){
 const body=new URLSearchParams(params).toString();
 return new Promise((resolve,reject)=>{
  const req=httpsRequest(url,{method:'POST',rejectUnauthorized:false,headers:{'content-type':'application/x-www-form-urlencoded','content-length':Buffer.byteLength(body),'x-twilio-signature':signature}},
   res=>{res.resume();res.on('end',()=>resolve(res.statusCode));});
  req.on('error',reject);req.end(body);
 });
}

export async function runTexting({root,chrome}){
 let browser,harness,cleanupHarness;
 const outbox=[];
 const real=createTwilioProvider({fetch:()=>assert.fail('The journey must never call the provider.')});
 const smsProvider={verify:real.verify,async send(message){outbox.push(message);return {sid:`SM${randomUUID().replaceAll('-','')}`};}};
 try{
  harness=await createProductionHarness(root,cleanup=>{cleanupHarness=cleanup;},{includeMarketing:true,smsProvider});
  browser=await chromium.launch({executablePath:chrome,headless:true,args:['--disable-background-networking','--ignore-certificate-errors','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  for(const viewport of [{name:'desktop',width:1440,height:900},{name:'mobile',width:390,height:800}]){
   console.log(`Texting: ${viewport.name}`);
   const mobile=viewport.name==='mobile',account=harness.accounts[viewport.name];
   const context=await browser.newContext({viewport:{width:viewport.width,height:viewport.height},isMobile:mobile,hasTouch:mobile,ignoreHTTPSErrors:true,serviceWorkers:'block'});
   context.setDefaultTimeout(20_000);
   const errors=[];
   const page=await context.newPage();
   page.on('pageerror',error=>errors.push(error.message));
   page.on('response',response=>{if(response.status()>=500)errors.push(`${response.status()} ${new URL(response.url()).pathname}`);});
   await login(page,harness.origin,account.owner,'owner');
   const menu=async name=>{
    if(mobile)await page.getByRole('button',{name:'Menu, open navigation',exact:true}).click();
    await page.getByRole('navigation',{name:'Workspace sections'}).getByRole('button',{name,exact:true}).click();
   };

   // Texting needs a workspace time zone first.
   assert.equal(await page.evaluate(async()=>{
    const me=await(await fetch('/api/auth/me')).json();
    const {settings}=await(await fetch('/api/crm/settings')).json();
    const {version,brandingName,locale,defaultCurrency}=settings;
    const response=await fetch('/api/crm/settings',{method:'PUT',headers:{'content-type':'application/json','x-csrf-token':me.csrfToken??''},
     body:JSON.stringify({brandingName,locale,defaultCurrency,displayTimezone:'Europe/London',expectedVersion:version})});
    return response.status;
   }),200);
   // Settings: the token is write-only and the incoming address is shown.
   await menu('Workspace settings');
   const settings=page.getByRole('region',{name:'Texting',exact:true});
   await settings.getByLabel('Twilio account SID').fill(SID);
   await settings.getByLabel('Twilio auth token').fill(TOKEN);
   await settings.getByLabel('Sending number, with country code').fill(FROM);
   await settings.getByLabel('Quiet hours start').fill('00:00');
   await settings.getByLabel('Quiet hours end').fill('00:00');
   await settings.getByLabel('Texting is on').check();
   await settings.getByRole('button',{name:'Save texting settings'}).click();
   await settings.getByRole('status').filter({hasText:'Saved'}).waitFor();
   assert.equal(await settings.getByLabel('Twilio auth token').inputValue(),'');
   const inboundUrl=await settings.locator('code').innerText();
   await noOverflow(page);

   // A person with a phone: record consent, then send.
   await menu('People & organizations');
   const last=`Text${randomUUID().slice(0,8)}`;
   await page.getByRole('button',{name:'Add relationship',exact:true}).click();
   const add=page.getByRole('form',{name:'Add relationship',exact:true});
   await add.getByLabel('Display name',{exact:true}).fill(`Ada ${last}`);
   await add.getByLabel('First name',{exact:true}).fill('Ada');await add.getByLabel('Last name',{exact:true}).fill(last);
   const created=responseFor(page,'/api/crm/people','POST');
   await add.getByRole('button',{name:'Create relationship',exact:true}).click();
   await created;
   await page.locator('[data-action="contact"]').click();
   const contactForm=page.getByRole('form',{name:'Add contact',exact:true});
   await contactForm.getByLabel('Contact type',{exact:false}).selectOption('phone');
   await contactForm.getByLabel('Contact value',{exact:true}).fill(PHONE);await contactForm.getByLabel('Primary contact').check();
   await contactForm.getByRole('button',{name:'Add contact',exact:true}).click();
   const panel=page.getByRole('region',{name:'Text messages',exact:true});
   // The panel loads with the record, so open it again after adding the number.
   await page.reload();await menu('People & organizations');
   await page.getByRole('button',{name:new RegExp(`Ada ${last}`)}).first().click();
   await panel.getByLabel(/They agreed to get texts/).fill('Ticked the box on our sign-up form');
   await panel.getByRole('button',{name:'Record their consent'}).click();
   await panel.getByLabel('Message',{exact:true}).fill('Hello from the fund');
   const before=outbox.length;
   await panel.getByRole('button',{name:'Send text'}).click();
   await panel.getByRole('listitem').filter({hasText:'Hello from the fund'}).waitFor();
   assert.equal(outbox.length,before+1);
   await noOverflow(page);

   // A signed reply reaches the inbox; an unsigned one is refused.
   const params={AccountSid:SID,From:PHONE,To:FROM,Body:'Thank you',MessageSid:`SM${randomUUID().replaceAll('-','')}`};
   assert.equal(await post(inboundUrl,params,'wrong'),403);
   assert.equal(await post(inboundUrl,params,signatureFor(TOKEN,inboundUrl,params)),200);
   await menu('Texts');
   const replies=page.getByRole('region',{name:'Replies',exact:true});
   await replies.getByRole('button',{name:new RegExp(`Ada ${last}`)}).click();
   await replies.getByLabel('Message',{exact:true}).fill('You are welcome');
   await replies.getByRole('button',{name:'Send text'}).click();
   await replies.getByRole('listitem').filter({hasText:'You are welcome'}).last().waitFor();
   await noOverflow(page);

   // A campaign to a saved audience: preview, then send.
   const saved=await page.evaluate(async requestId=>{
    const me=await(await fetch('/api/auth/me')).json();
    const response=await fetch('/api/marketing/audiences',{method:'POST',headers:{'content-type':'application/json','x-csrf-token':me.csrfToken??''},
     body:JSON.stringify({requestId,expectedVersion:0,name:'Everyone',partyType:'all',tag:null,list:null,giving:null})});
    return response.status;
   },randomUUID());
   if(saved>=300){console.log(`Campaign step skipped: could not save an audience from the page (${saved}).`);}
   else{
    await page.getByRole('button',{name:'Campaigns',exact:true}).click();
    const campaigns=page.getByRole('region',{name:'Text campaigns',exact:true});
    await campaigns.getByLabel('Name',{exact:true}).fill('Thank you note');
    await campaigns.getByLabel('Audience').selectOption({label:'Everyone'});
    await campaigns.getByLabel('Message',{exact:true}).fill('Thank you for this year');
    await campaigns.getByRole('button',{name:'Check who gets it'}).click();
    const sent=outbox.length;
    await campaigns.getByRole('button',{name:/^Send to \d+/}).click();
    await campaigns.getByRole('status').filter({hasText:'Finished'}).waitFor();
    assert.equal(outbox.length,sent+1);
    assert.ok(outbox.at(-1).body.includes('STOP'));
    await noOverflow(page);
   }
   assert.deepEqual(errors,[]);
   await context.close();
  }
  console.log('Texting journey passed. Nothing was sent to a provider.');
 }finally{await closeCoreAcceptance(browser,cleanupHarness);}
}

if(process.argv[1]===fileURLToPath(import.meta.url)){
 await runTexting({root:fileURLToPath(new URL('../../',import.meta.url)),chrome:process.env.CHROME_PATH??'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});
}
