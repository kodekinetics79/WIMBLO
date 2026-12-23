import assert from 'node:assert/strict';
import {ENTITY_MAPPINGS} from '../../shared/peopleCsvMapping.js';
import {createHash} from 'node:crypto';
import {openPeople,noOverflow,responseFor} from './core-journey.mjs';
import {button,checkPanel,runWorkspace} from './core-workspace-browser.mjs';

const base='/api/crm/imports';
const data={
 people:'external_key,display_name,first_name,last_name\nP1,Anita Silva,Anita,Silva\n',
 organizations:'external_key,display_name,legal_name\nO1,Oak Hill,Oak Hill Foundation\n',
 contacts:'external_key,party_type,party_external_key,type,value\nC1,people,P1,email,anita@example.test\n',
 relationships:'external_key,from_party_type,from_party_external_key,to_party_type,to_party_external_key,type,effective_from\nR1,people,P1,organizations,O1,employee,2026-01-01\n'
};
async function exercise(page,viewer,account,mobile){
 await openPeople(viewer,mobile);
 assert.equal(await button(viewer,'Import CSV').count(),0);
 await openPeople(page,mobile);
 const panel=page.getByRole('region',{name:'Import constituent records',exact:true});
 const form=panel.getByRole('form',{name:'Prepare constituent import'});
 const open=async()=>{
  await button(page,'Import CSV').press('Enter');
  await form.waitFor();
 };
 const mutate=async(path,trigger,expected=200)=>{
  const pending=responseFor(page,base+path,'POST');
  await trigger.click();
  const res=await pending;
  assert.equal(res.status(),expected,path);
  return res.json();
 };
 async function preview(kind,csv){
  await form.getByRole('combobox',{name:'Record type'}).selectOption(kind);
  await form.getByLabel('Source system').fill('community-crm');
  await form.getByLabel('CSV file').setInputFiles({name:kind+'.csv',mimeType:'text/csv',buffer:Buffer.from(csv)});
  const {batch}=await mutate('/preview',button(form,'Preview file'),201);
  assert.equal(batch.sourceSha256,createHash('sha256').update(csv).digest('hex'));
  assert.equal(batch.entityType,kind);
  await noOverflow(page);
  return batch;
 }
 const apply=button(panel,'Apply reviewed import');
 async function commit(kind,csv){
  const batch=await preview(kind,csv);
  assert.equal(batch.invalidCount,0,kind);
  assert.equal(batch.insertedCount,1);
  const confirmation=panel.getByRole('checkbox',{name:/I reviewed the proposed counts/});
  await confirmation.waitFor();
  assert.equal(await apply.isDisabled(),true);
  await confirmation.press('Space');
  const result=await mutate('/'+batch.batchId+'/commit',apply);
  assert.equal(result.batch.status,'committed');
  assert.equal(result.batch.batchId,batch.batchId);
  assert.equal(result.batch.insertedCount,1);
  await panel.getByRole('heading',{name:'Import complete'}).waitFor();
  await noOverflow(page);
  return result.batch;
 }
 await open();
 const bad=await preview('people',data.people+'P1,Another Example,Another,Example\n');
 assert.ok(bad.invalidCount>0);
 assert.equal(await apply.isDisabled(),true);
 const batches={};
 for(const [kind,csv] of Object.entries(data)){
  batches[kind]=await commit(kind,csv);
  await button(panel,'Return to directory').click();
  await open();
 }
 const history=async(batch,status)=>{
  await panel.getByLabel('Import batch ID').fill(batch.batchId);
  return mutate('/'+batch.batchId+'/reversal/review',button(panel,'Review previous import'),status);
 };
 await history(batches.organizations,409);
 await panel.getByRole('alert').first().waitFor();
 assert.equal(await button(panel,'Apply reviewed reversal').count(),0);
 await button(panel,'Close import').click();
 await open();
 const spare=await commit('organizations',data.organizations.replace('O1','O2').replaceAll('Oak Hill','Willow House'));
 const {review}=await mutate('/'+spare.batchId+'/reversal/review',button(panel,'Review this batch for reversal'));
 assert.equal(review.reversedCount,1);
 const reverse=button(panel,'Apply reviewed reversal');
 await panel.getByLabel('Reason for reversal').fill('Retire the isolated training record.');
 assert.equal(await reverse.isDisabled(),true);
 await panel.getByRole('checkbox',{name:/I reviewed this batch/}).press('Space');
 await checkPanel(page,panel,{alignStart:true});
 const {reversal}=await mutate('/'+spare.batchId+'/reversal/apply',reverse);
 assert.equal(reversal.reversedCount,1);
 await panel.getByRole('heading',{name:'Reversal confirmed'}).waitFor();
 await page.reload();
 await page.getByRole('heading',{name:'People & organizations',exact:true}).waitFor();
 const directory=page.locator('.party-list');
 await directory.getByRole('button',{name:/^Willow House organization · Import reversed$/}).waitFor();
 await directory.getByRole('button',{name:/^Oak Hill organization$/}).waitFor();
 const globalSearch=page.getByRole('textbox',{name:'Search people and organizations'});
 await globalSearch.fill('Willow House');
 await page.locator('.prod-search-results').getByRole('button',{name:/^Willow House organization · Import reversed$/}).waitFor();
 await globalSearch.press('Escape');
 await noOverflow(page);
 await open();
 const listing=responseFor(page,base+'/history','GET');
 await button(panel,'Browse imports').press('Enter');
 const response=await listing;
 assert.equal(response.status(),200);
 const {batches:recent}=await response.json();
 assert.equal(recent.length,5);
 assert.equal(recent.find(row=>row.batchId===spare.batchId).reversedAt,reversal.reversedAt);
 const historyPanel=panel.getByRole('region',{name:'Import history',exact:true});
 const search=historyPanel.getByRole('searchbox');
 await search.fill('no matching batch');
 await historyPanel.getByText('No matches on this page.').waitFor();
 await search.fill(spare.batchId.slice(0,12));
 assert.equal(await historyPanel.getByRole('listitem').count(),1);
 const row=historyPanel.getByRole('listitem').filter({hasText:spare.batchId});
 await row.waitFor();
 await checkPanel(page,historyPanel,{alignStart:true});
 const saved=await mutate('/'+spare.batchId+'/reversal/review',button(row,'View receipt'));
 assert.equal(saved.review.reversal.batchId,spare.batchId);
 assert.equal(saved.review.reversal.reversedAt,reversal.reversedAt);
 await panel.getByRole('heading',{name:'Reversal confirmed'}).waitFor();
 assert.equal(await reverse.count(),0);
 await noOverflow(page);
 return {kinds:Object.keys(batches),invalidDenied:true,viewerDenied:true,dependencyBlocked:true,retired:true,receiptReloaded:true,historyLookup:true,noOverflow:true};
}

export function runCoreConstituents(options){
 return runWorkspace(options,exercise);
}

async function exerciseMapped(page,viewer,account,mobile){
 await openPeople(viewer,mobile);
 assert.equal(await button(viewer,'Import CSV').count(),0);
 await openPeople(page,mobile);
 const panel=page.getByRole('region',{name:'Import constituent records',exact:true});
 const form=panel.getByRole('form',{name:'Prepare constituent import'});
 const preview=button(form,'Preview file'),apply=button(panel,'Apply reviewed import');
 const confirmation=panel.getByRole('checkbox',{name:/I reviewed the proposed counts/});
 const kinds=[];
 for(const [kind,template] of Object.entries(data)){
  await button(page,'Import CSV').press('Enter');
  await form.getByRole('combobox',{name:'Record type'}).selectOption(kind);
  await form.getByLabel('Source system').fill('mapped-crm');
  const fields=Object.keys(ENTITY_MAPPINGS[kind]);
  const map=Object.fromEntries(fields.map((key,i)=>[key,'Source '+(i+1)+' 名前']));
  const values=template.trim().split('\n')[1].split(',');
  const csv='\uFEFF'+[...Object.values(map).reverse(),'existing_party_id'].join(',')+'\r\n'+[...values.reverse(),'not-a-uuid'].join(',')+'\r\n';
  await form.getByLabel('CSV file').setInputFiles({name:kind+'.csv',mimeType:'text/csv',buffer:Buffer.from(csv)});
  await form.locator('[name="mapCsvColumns"]').press('Space');
  const choose=(key,value)=>form.locator('[name="importColumn-'+key+'"]').selectOption(value);
  assert.ok(await preview.isDisabled());
  for(const key of fields)await choose(key,map[key]);
  await choose(fields[0],map[fields[1]]);
  assert.ok(await preview.isDisabled());
  await choose(fields[0],map[fields[0]]);
  assert.match(await form.locator('#import-column-status').innerText(),/1 column will be ignored/);
  if(kind==='relationships')await checkPanel(page,panel,{alignStart:true});
  await noOverflow(page);
  async function send(path,trigger,expected){
   const pending=responseFor(page,base+path,'POST');
   await trigger.click();
   const res=await pending,req=res.request();
   assert.equal(res.status(),expected,kind+' '+path);
   assert.equal(req.headers()['x-column-mapping'],Buffer.from(JSON.stringify(map)).toString('base64url'));
   assert.ok(!req.url().includes('Source'));
   assert.deepEqual(req.postDataBuffer(),Buffer.from(csv));
   const {batch}=await res.json();
   assert.equal(batch.sourceSha256,createHash('sha256').update(csv).digest('hex'));
   assert.equal(batch.mappingSha256,createHash('sha256').update(JSON.stringify(map)).digest('hex'));
   assert.equal(batch.insertedCount,1);
   assert.equal(batch.invalidCount,0);
   return batch;
  }
  let review=await send('/preview',preview,201);
  assert.equal(review.ignoredColumnCount,1);
  await confirmation.press('Space');
  if(kind==='people'){
   await choose(fields[0],'existing_party_id');
   assert.equal(await confirmation.count(),0);
   await choose(fields[0],map[fields[0]]);
   const previous=review.batchId;
   review=await send('/preview',preview,201);
   assert.notEqual(review.batchId,previous);
   await confirmation.waitFor();
   assert.ok(await apply.isDisabled());
   await confirmation.press('Space');
  }
  const receipt=await send('/'+review.batchId+'/commit',apply,200);
  assert.equal(receipt.status,'committed');
  assert.equal(receipt.batchId,review.batchId);
  await panel.getByRole('heading',{name:'Import complete'}).waitFor();
  await noOverflow(page);
  await button(panel,'Return to directory').click();
  kinds.push(kind);
 }
 return {kinds,viewerDenied:true,approvalInvalidated:true,byteExact:true,noOverflow:true};
}

export function runMappedConstituents(options){
 return runWorkspace(options,exerciseMapped);
}
