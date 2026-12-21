import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {login,logout,noOverflow,openPeople,responseFor} from './core-journey.mjs';
import {button,checkPanel,createParty,navigate,runWorkspace} from './core-workspace-browser.mjs';
import {configureDocumentStorage} from './document-storage-harness.mjs';

const root='/api/grants';
const name='Local education award';
const evidence=page=>page.getByRole('region',{name:'Evidence documents',exact:true});
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');

async function createGrant(page,mobile){
 await openPeople(page,mobile);
 const funder=await createParty(page,'organization','Harbor Arts');
 await navigate(page,mobile,'Grants');
 await button(page,'New grant').click();
 const form=page.getByRole('dialog',{name:'New grant',exact:true});
 await form.getByRole('searchbox',{name:/Funder/}).fill('Harbor');
 await form.getByRole('list',{name:'Matching organizations'}).getByRole('button',{name:/Harbor Arts/}).click();
 await form.getByLabel(/Grant name/).fill(name);
 await form.getByLabel(/^Currency/).fill('USD');
 await form.getByLabel(/^Requested amount/).fill('5000.00');
 await form.getByLabel(/^Application deadline/).fill('2030-06-30');
 const pending=responseFor(page,root,'POST');
 await button(form,'Create grant').click();
 const response=await pending;
 assert.equal(response.status(),201);
 const {grant}=await response.json();
 assert.equal(grant.funderPartyId,funder.partyId);
 assert.equal(grant.requestedCents,500000);
 await page.getByRole('heading',{name,exact:true}).waitFor();
 return grant;
}

async function upload(page,path,visibility){
 const admin=visibility==='admin',title=admin?'Restricted review':'Program outline';
 const bytes=Buffer.from(title+' — Local résumé\r\nSecond line.\n');
 const fileName=admin?'review.txt':'outline.txt';
 await button(page,'Upload evidence').click();
 const modal=page.getByRole('dialog',{name:'Upload evidence',exact:true});
 await modal.getByLabel(/^Document title/).fill(title);
 await modal.getByLabel(/^Category/).selectOption('proposal');
 await modal.getByLabel(/^Document status/).selectOption('final');
 await modal.getByLabel(/^Evidence date/).fill('2026-01-10');
 await modal.getByLabel(/^Visibility/).selectOption(visibility);
 await modal.getByLabel(/^Evidence file/).setInputFiles({name:fileName,mimeType:'text/plain',buffer:bytes});
 if(admin)await checkPanel(page,modal);
 let first;
 if(admin){
  // Lose the first successful reply after it has reached the real service.
  await page.route(url=>url.pathname===path,async route=>{
   const response=await route.fetch();
   first={url:route.request().url(),bytes:route.request().postDataBuffer(),status:response.status(),body:await response.json()};
   await route.abort('failed');
  },{times:1});
  await button(modal,'Upload file').click();
  await modal.getByRole('alert').waitFor();
  assert.equal(first.status,201);
  assert.equal(first.body.replayed,false);
 }
 const pending=responseFor(page,path,'POST');
 await button(modal,admin?'Retry upload':'Upload file').click();
 const response=await pending;
 assert.equal(response.status(),admin?200:201);
 const request=response.request(),result=await response.json();
 const query=Object.fromEntries(new URL(request.url()).searchParams);
 assert.deepEqual(query,{requestId:result.requestId,title,category:'proposal',docStatus:'final',evidenceDate:'2026-01-10',visibility,fileName,contentType:'text/plain;charset=utf-8'});
 assert.deepEqual(request.postDataBuffer(),bytes);
 assert.equal(result.sha256,sha256(bytes));
 assert.equal(result.replayed,admin);
 if(admin){
  assert.equal(request.url(),first.url);
  assert.deepEqual(first.bytes,bytes);
  assert.deepEqual(result,{...first.body,replayed:true});
 }
 await modal.waitFor({state:'hidden'});
 await button(evidence(page),'Download evidence '+title).waitFor();
 return {...result,bytes,query,url:path+'/'+result.documentId};
}

async function download(page,item){
 const pending=responseFor(page,item.url,'GET');
 const downloaded=page.waitForEvent('download');
 await button(evidence(page),'Download evidence '+item.query.title).click();
 const response=await pending;
 assert.equal(response.status(),200);
 assert.match(response.headers()['content-disposition'],/^attachment;/);
 assert.match(response.headers()['cache-control'],/no-store/);
 assert.deepEqual(await response.body(),item.bytes);
 const file=await downloaded;
 assert.equal(file.suggestedFilename(),item.query.fileName);
 const stream=await file.createReadStream(),chunks=[];
 for await(const chunk of stream)chunks.push(chunk);
 assert.deepEqual(Buffer.concat(chunks),item.bytes);
}

async function exercise(page,viewer,account,mobile){
 const grant=await createGrant(page,mobile);
 const path=root+'/'+grant.grantId,uploadPath=path+'/evidence';
 const restricted=await upload(page,uploadPath,'admin');
 const shared=await upload(page,uploadPath,'staff');
 async function open(browser,admin){
  const pending=responseFor(browser,path,'GET');
  await button(browser,'View grant '+name).click();
  const response=await pending;
  assert.equal(response.status(),200);
  const detail=await response.json();
  assert.equal(detail.grant.version,grant.version);
  assert.equal(detail.documents.length,admin?2:1);
  for(const item of admin?[restricted,shared]:[shared]){
   const doc=detail.documents.find(row=>row.documentId===item.documentId);
   assert.equal(item.grantId,grant.grantId);
   assert.equal(doc.uploaded,true);
   assert.equal(doc.visibility,item.query.visibility);
   assert.equal(doc.fileName,item.query.fileName);
   assert.equal(doc.sha256,item.sha256);
   assert.equal(doc.sizeBytes,item.bytes.length);
   await evidence(browser).getByRole('rowheader',{name:item.query.title,exact:true}).waitFor();
  }
  if(!admin){
   for(const token of [restricted.documentId,restricted.query.title,restricted.query.fileName,restricted.sha256]){
    assert.ok(!JSON.stringify(detail).includes(token));
   }
   assert.equal(await evidence(browser).getByText(restricted.query.title).count(),0);
  }
  await noOverflow(browser);
 }
 await page.reload();
 await open(page,true);
 await checkPanel(page,evidence(page),{alignStart:true});
 await download(page,restricted);
 await download(page,shared);

 // Use each role's own authenticated session and CSRF token, with a new upload ID.
 async function denied(browser,item,role,status){
  const result=await browser.evaluate(async({uploadPath,query,url,content})=>{
   const me=await (await fetch('/api/auth/me')).json();
   const headers={'Content-Type':'application/octet-stream','X-CSRF-Token':me.csrfToken};
   const get=await fetch(url);
   const post=await fetch(uploadPath+'?'+new URLSearchParams({...query,requestId:crypto.randomUUID()}),{method:'POST',headers,body:new TextEncoder().encode(content)});
   return [me.membership.role,Boolean(me.csrfToken),get.status,post.status];
  },{uploadPath,query:item.query,url:item.url,content:item.bytes.toString()});
  assert.deepEqual(result,[role,true,status,403]);
 }
 await navigate(viewer,mobile,'Grants Read-only');
 await open(viewer,false);
 assert.equal(await button(viewer,'Upload evidence').count(),0);
 assert.equal(await viewer.getByRole('button',{name:/^Download evidence/}).count(),0);
 await denied(viewer,shared,'viewer',403);
 const origin=new URL(viewer.url()).origin;
 await logout(viewer,mobile);
 const staff=viewer;
 await login(staff,origin,account.staff,'staff');
 await navigate(staff,mobile,'Grants');
 await open(staff,false);
 await button(staff,'Upload evidence').waitFor();
 await download(staff,shared);
 await denied(staff,restricted,'staff',404);
 await noOverflow(staff);
 return {grantCreated:true,exactRetry:true,visibility:true,reloaded:true,byteFidelity:true,viewerDenied:true,staffRestricted:true,noOverflow:true};
}

export async function runGrantsEvidence(options){
 const journeys=[];
 let schemaVersion;
 // Keep each viewport's three sign-ins and storage in a separate disposable fixture.
 for(const viewport of ['desktop','mobile']){
  let store;
  const result=await runWorkspace(options,exercise,{includeGrants:true,includeStaff:true,viewports:[viewport],
   configureDocuments:async config=>{store=await configureDocumentStorage(config);return store;}});
  assert.equal(result.cleanup,true);
  assert.equal(store.cleaned,true);
  journeys.push(...result.journeys);
  schemaVersion=result.schemaVersion;
 }
 return {journeys,cleanup:true,schemaVersion};
}
